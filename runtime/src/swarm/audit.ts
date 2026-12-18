import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveWithin } from "../shared/path-containment.ts";
import { loadConfig, type RuntimeConfig } from "../config.ts";
import { SwarmCoordinator } from "./coordinator.ts";
import { DeterministicBrain, type Brain } from "./brain.ts";
import { SwarmStore } from "./store.ts";
import { runExperiment } from "./synthetic-experiment.ts";
import { nowIso } from "../shared/ids.ts";
import type { TeamRunSummary } from "./types.ts";
import { writeJsonAtomic } from "../shared/json-store.ts";

/**
 * 独立审计：对蜂群闭环做「反欺骗 + 一致性 + 复现性 + 稳定性」的机器可验证检查，
 * 输出 audit-report.json，供系统论文/投稿前的证据链审计使用。
 *
 * 审计项：
 * 1. no-crash        所有轮次必须完整收敛
 * 2. verdict-legal   verdict 必须 ∈ {approved, invalidated}
 * 3. gates-consistency  verdict=approved ⇔ gates.pass=true（合成实验门禁与结论一致，防「结论与证据不符」）
 * 4. goal-mode-consistency  approved→complete / invalidated→blocked
 * 5. experience-recorded  每轮闭环必须沉淀经验（自省证据链）
 * 6. determinism-reproducible  同 id 同 seed 的合成实验指标完全一致
 * 7. feedback-bounded  被动反馈注入条数不超过上限（限流生效）
 * 8. intent-alignment  人类意图拟合状态与最终结论一致
 * 9. chaos-consistency  混沌矩阵 24 用例全通过且收尾一致率 100%（读取 chaos-report.json）
 * 10. recovery-metrics  断点恢复四指标达标（读取 recovery-report.json：恢复成功率≥0.99 /
 *    隔离时延≤8 / 性能影响<2% / 无副作用，u-e36）
 * 11. diag-metrics      诊断七指标达标（读取 diagnostics-report.json：覆盖≥6类 / 检测≥85% /
 *    归因≥80% / 提升≥30% / CV≤10% / 降幅≥50% / 场景≥2，u-e30）
 * 12. eval-metrics      评测量化指标达标（读取 eval-report.json：五维=5 / Spearman≥0.8 /
 *    组件识别≥85% / 根因≥80% / 漂移≥85%&误报≤15% / 提升≥30% / 无退化 / CV≤10% /
 *    重复优化≥5 / 降幅≥50% / 场景≥2 / 用例全绿，u-e31）
 * 13. doc-references     机制完整性文档引用可解析（tests/ 测试文件、报告字段、npm 命令）
 */

export interface AuditCheck {
  id: string;
  label: string;
  pass: boolean;
  detail: string;
}

export interface AuditReport {
  generatedAt: string;
  ok: boolean;
  rounds: number;
  summary: {
    rounds: number;
    completed: number;
    crashes: number;
    approved: number;
    invalidated: number;
    experiences: number;
    outcomes: number;
  };
  checks: AuditCheck[];
}

export interface AuditOptions {
  /** 稳定性轮数（缺省 30；CI 用 3~5） */
  rounds?: number;
  /** 研究目标（所有轮共用，合成实验种子随轮次变化） */
  goal?: string;
  /** 隔离 store（缺省用配置） */
  storeDir?: string;
  brain?: Brain;
  cfg?: RuntimeConfig;
  reportsDir?: string;
  /** 报告输出路径；不传则不落盘 */
  out?: string;
}

/** 反馈限流上限（与 coordinator 一致：perSource=4, total=8） */
const FEEDBACK_LIMIT_TOTAL = 8;

/**
 * RPC 契约字段白名单：cluster.* 各 RPC 与 state-share.metrics() 的真实输出字段
 * （docs/MECHANISM-COMPLETENESS.md §6「报告字段索引」与 §1.3 标注）。
 * 文档中标注为「报告字段」的引用必须能解析到落盘报告文件，
 * 或属于这些代码契约字段；两者皆非即判定为不可解析。
 */
const RPC_CONTRACT_FIELDS = new Set([
  // cluster.status
  "step",
  "seed",
  "node_count",
  "alive_count",
  "tx_count",
  "pending_claims",
  "violations",
  "consistent",
  "digest",
  // cluster.consensus_run
  "rounds",
  "messages",
  "agreement_rate",
  "valid",
  // cluster.schedule_run
  "task_count",
  "load_std_dev",
  "fitness",
  "generations",
  "hash",
  // state-share.metrics()
  "share_latency_p95",
  "share_latency_p100",
  "msg_per_round",
]);

/** 文档引用检查依赖的落盘报告文件（字段从这些文件递归解析） */
const REPORT_FILES = [
  "benchmark-comparison.json",
  "chaos-report.json",
  "recovery-report.json",
  "diagnostics-report.json",
  "eval-report.json",
];

/** camelCase → snake_case（报告文件字段与文档引用字段对齐） */
function camelToSnake(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

/** 递归收集 JSON 全部键（数组元素并入），规范化为 snake_case */
function collectJsonKeys(obj: unknown, acc: Set<string>): void {
  if (Array.isArray(obj)) {
    for (const item of obj) collectJsonKeys(item, acc);
    return;
  }
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      acc.add(camelToSnake(k));
      collectJsonKeys(v, acc);
    }
  }
}

/** 文档中作为 RPC 方法名引用（非字段）的标识符，独立块提取时排除 */
const RPC_METHOD_NAMES = new Set([
  "consensus_run",
  "schedule_run",
  "chaos_inject",
  "bench_run",
  "chaos_run",
  "node_state",
]);

/**
 * 从文档「报告字段」语境行提取字段引用。
 * 语境行 = 含「报告字段」「chaos-report.json」「benchmark-comparison.json」「实测报告」的行
 *（排除完整性约定中的「报告字段」书名号示例）。
 * 反引号块内按结构提取：`{a, b}` 大括号、`a / b` 斜杠分隔的字段列表、纯 snake_case 独立块；
 * 含 `.`/`-` 的块视为文件名或 RPC 路径，跳过。
 */
function extractDocFieldRefs(doc: string): string[] {
  const refs = new Set<string>();
  const collect = (seg: string): void => {
    for (const t of seg.match(/[a-z][a-z0-9_]*/g) ?? []) {
      if (!RPC_METHOD_NAMES.has(t)) refs.add(t);
    }
  };
  for (const line of doc.split(/\r?\n/)) {
    if (line.includes("「报告字段」")) continue;
    if (!/报告字段|chaos-report\.json|benchmark-comparison\.json|实测报告/.test(line)) continue;
    for (const block of line.match(/`([^`]*)`/g) ?? []) {
      const body = block.slice(1, -1);
      // 测试文件路径、目录引用与命令块归 A/D 类检查，非报告字段
      if (
        body.startsWith("tests/") ||
        body.startsWith("runtime/") ||
        body.startsWith("docs/") ||
        body.startsWith("cd ")
      ) {
        continue;
      }
      if (body.includes("{") && body.includes("}")) {
        const inner = body.slice(body.indexOf("{") + 1, body.lastIndexOf("}"));
        for (const seg of inner.split(/[,，]/)) collect(seg);
      } else if (body.includes("/") && !/[=()+\u00b7%]/.test(body)) {
        // 字段列表（如 `a / b / c`）；含运算符的表达式块（如 `commRounds = 3 + ceil(G / asyncInterval)`）跳过
        for (const seg of body.split("/")) collect(seg);
      } else if (/[.\-]/.test(body)) {
        continue; // 文件名 / RPC 路径（chaos-report.json、cluster.schedule_run 等）
      } else if (/^[a-z][a-z0-9_]*_[a-z0-9_]+$/.test(body)) {
        collect(body); // 纯 snake_case 独立块
      }
    }
  }
  return [...refs];
}

/**
 * 校验机制完整性文档引用可解析（M9 闭环）：
 *   A) docs/MECHANISM-COMPLETENESS.md 必须存在；
 *   B) `tests/` 引用的测试文件必须存在于 runtime/tests/；
 *   C) 「报告字段」引用的字段必须能解析到 benchmark-comparison.json / chaos-report.json
 *      的真实键（camelCase 规范化）或 RPC 契约字段；
 *   D) `npm (run) <script>` 命令引用必须存在于 runtime/ 或 web/ 的 package.json scripts。
 * 任一引用无法解析 → fail。
 */
export function verifyDocReferences(
  repoRoot: string,
  reportsDir = path.join(repoRoot, "runtime", "reports"),
): { pass: boolean; detail: string } {
  const docPath = path.join(repoRoot, "docs", "MECHANISM-COMPLETENESS.md");
  if (!existsSync(docPath)) {
    return { pass: false, detail: "docs/MECHANISM-COMPLETENESS.md 不存在（T22 机制完整性文档缺失）" };
  }
  const doc = readFileSync(docPath, "utf8");
  const problems: string[] = [];

  // B) 测试文件引用 → runtime/tests/ 下必须真实存在
  const testRefs = [...new Set(doc.match(/tests\/[\w./-]+\.test\.ts/g) ?? [])];
  for (const ref of testRefs) {
    if (!existsSync(path.join(repoRoot, "runtime", ref))) {
      problems.push(`测试引用不可解析：${ref}`);
    }
  }

  // C) 报告字段：报告文件真实键 ∪ RPC 契约字段
  const reportKeys = new Set<string>();
  const missingReports: string[] = [];
  for (const f of REPORT_FILES) {
    const p = resolveWithin(reportsDir, f);
    if (existsSync(p)) {
      collectJsonKeys(JSON.parse(readFileSync(p, "utf8")), reportKeys);
    } else {
      missingReports.push(f);
    }
  }
  const fieldRefs = extractDocFieldRefs(doc);
  const unresolvedFields: string[] = [];
  for (const ref of fieldRefs) {
    const norm = camelToSnake(ref);
    if (!reportKeys.has(norm) && !RPC_CONTRACT_FIELDS.has(norm)) {
      unresolvedFields.push(ref);
    }
  }

  // D) npm 命令引用 → runtime/ 或 web/ scripts
  const scriptNames = new Set<string>();
  for (const pkg of [path.join(repoRoot, "runtime", "package.json"), path.join(repoRoot, "web", "package.json")]) {
    if (!existsSync(pkg)) continue;
    const pkgJson = JSON.parse(readFileSync(pkg, "utf8")) as { scripts?: Record<string, string> };
    for (const name of Object.keys(pkgJson.scripts ?? {})) scriptNames.add(name);
  }
  const cmdRefs = [...new Set(doc.match(/npm (?:run )?([a-z][a-z-]*)/g) ?? [])].map((m) =>
    m.replace(/^npm (?:run )?/, ""),
  );
  const unresolvedCmds: string[] = [];
  for (const name of cmdRefs) {
    if (!scriptNames.has(name)) unresolvedCmds.push(name);
  }

  // 汇总
  const resolvedFields = fieldRefs.length - unresolvedFields.length;
  if (missingReports.length > 0) {
    problems.push(`报告文件缺失：${missingReports.join("、")}（需先运行 npm run bench / npm run chaos）`);
  }
  for (const f of unresolvedFields) problems.push(`报告字段不可解析：${f}`);
  for (const c of unresolvedCmds) problems.push(`命令引用不可解析：npm run ${c}`);

  if (problems.length > 0) {
    return {
      pass: false,
      detail: `问题 ${problems.length} 项：${problems.slice(0, 5).join("；")}${problems.length > 5 ? "…" : ""}`,
    };
  }
  return {
    pass: true,
    detail: `文档存在；测试引用 ${testRefs.length} 个可解析；命令引用 ${cmdRefs.length} 个有效；报告字段 ${fieldRefs.length} 个可解析（落盘报告 + RPC 契约）`,
  };
}

/** 纯函数：把各检查项汇总为报告 */
export function aggregateAudit(
  checks: AuditCheck[],
  summary: AuditReport["summary"],
  generatedAt: string,
): AuditReport {
  return {
    generatedAt,
    ok: checks.every((c) => c.pass),
    rounds: summary.rounds,
    summary,
    checks,
  };
}

/** 运行审计 */
export async function runAudit(opts: AuditOptions = {}): Promise<AuditReport> {
  const rounds = opts.rounds ?? 30;
  const goal = opts.goal ?? "医学影像二分类统计报告验证";
  const cfg = opts.cfg ?? loadConfig();
  const store = opts.storeDir ? new SwarmStore(opts.storeDir) : new SwarmStore(cfg.storeDir);
  const reportsDir = opts.reportsDir ?? path.join(cfg.repoRoot, "runtime", "reports");
  const coordinator = new SwarmCoordinator({
    cfg,
    store,
    brain: opts.brain ?? new DeterministicBrain(),
  });

  const summaries: TeamRunSummary[] = [];
  const crashes: Array<{ index: number; error: string }> = [];
  for (let i = 0; i < rounds; i++) {
    try {
      const { team } = await coordinator.createTeam(goal);
      summaries.push(await coordinator.dispatch(team.id));
    } catch (err) {
      crashes.push({ index: i, error: String(err) });
    }
  }

  // ---- 6) 复现性：同 id 同 seed 两次运行指标必须一致 ----
  let reproducible = false;
  let reproDetail = "未执行";
  try {
    const a = await runExperiment("audit-repro-exp", { samples: 60, iterations: 200 });
    const b = await runExperiment("audit-repro-exp", { samples: 60, iterations: 200 });
    reproducible = a.metrics.auc === b.metrics.auc;
    reproDetail = `auc=${a.metrics.auc} vs ${b.metrics.auc}`;
  } catch (err) {
    reproDetail = `异常: ${String(err)}`;
  }

  const experiences = await coordinator.experiences();
  const outcomes = store.readOutcomes();

  // ---- 混沌一致性：读取 chaos-report.json，校验 24 用例全通过且一致率 100% ----
  let chaosOk = false;
  let chaosDetail = "未执行";
  try {
    const reportPath = path.join(reportsDir, "chaos-report.json");
    if (!existsSync(reportPath)) {
      chaosDetail = "未找到 chaos-report.json（需先运行 npm run chaos）";
    } else {
      const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
        total?: number;
        passed?: number;
        cases?: Array<{ pass?: boolean; consistencyRate?: number }>;
      };
      const cases = Array.isArray(report.cases) ? report.cases : [];
      const total = typeof report.total === "number" ? report.total : cases.length;
      const passed = typeof report.passed === "number" ? report.passed : cases.filter((c) => c.pass).length;
      const allPass = total >= 24 && passed === total && cases.length > 0 && cases.every((c) => c.pass === true);
      const avgConsistency =
        cases.length === 0
          ? 1
          : cases.reduce((s, c) => s + (typeof c.consistencyRate === "number" ? c.consistencyRate : 0), 0) /
            cases.length;
      chaosOk = allPass && avgConsistency >= 1 - 1e-9;
      chaosDetail = `total=${total}, passed=${passed}, 平均一致率=${(avgConsistency * 100).toFixed(0)}%`;
    }
  } catch (err) {
    chaosDetail = `读取 chaos-report.json 异常：${String(err)}`;
  }

  // ---- 断点恢复指标：读取 recovery-report.json，校验四指标（u-e36 U12） ----
  let recoveryOk = false;
  let recoveryDetail = "未执行";
  try {
    const reportPath = path.join(reportsDir, "recovery-report.json");
    if (!existsSync(reportPath)) {
      recoveryDetail = "未找到 recovery-report.json（需先运行 npm run recovery）";
    } else {
      const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
        total?: number;
        passed?: number;
        cases?: Array<{
          pass?: boolean;
          resumeSuccessRate?: number;
          isolateLatencySteps?: number;
          perfImpactPct?: number;
          sideEffectFree?: boolean;
        }>;
      };
      const cases = Array.isArray(report.cases) ? report.cases : [];
      const total = typeof report.total === "number" ? report.total : cases.length;
      const passed = typeof report.passed === "number" ? report.passed : cases.filter((c) => c.pass).length;
      const allPass = total >= 6 && passed === total && cases.length > 0 && cases.every((c) => c.pass === true);
      // 四指标逐项复核（防 pass 判定被篡改绕过，与 chaos-consistency 同风格）
      const allMetrics = cases.every(
        (c) =>
          (c.resumeSuccessRate ?? 0) >= 0.99 &&
          (c.isolateLatencySteps ?? 99) <= 8 &&
          (c.perfImpactPct ?? 99) < 2 &&
          c.sideEffectFree === true,
      );
      recoveryOk = allPass && allMetrics;
      recoveryDetail = `total=${total}, passed=${passed}, 四指标全达标=${allMetrics}（resume≥0.99 / isolate≤8 / perf<2% / sideEffectFree）`;
    }
  } catch (err) {
    recoveryDetail = `读取 recovery-report.json 异常：${String(err)}`;
  }

  // ---- 诊断七指标：读取 diagnostics-report.json，逐项机器复核（u-e30 V18） ----
  let diagOk = false;
  let diagDetail = "未执行";
  try {
    const reportPath = path.join(reportsDir, "diagnostics-report.json");
    if (!existsSync(reportPath)) {
      diagDetail = "未找到 diagnostics-report.json（需先运行 npm run diag）";
    } else {
      const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
        total?: number;
        passed?: number;
        covered_types?: string[];
        cold_start?: { detection_accuracy?: number; attribution_accuracy?: number };
        evolved?: { detection_accuracy?: number; attribution_accuracy?: number };
        evolution?: { improve_pct?: number; cv?: number; no_regression?: boolean };
        manual_effort?: { reduction_pct?: number };
        cases?: Array<{ scenario?: string }>;
      };
      const covered = Array.isArray(report.covered_types) ? report.covered_types.length : 0;
      const coldDet = report.cold_start?.detection_accuracy ?? 0;
      const evolvedDet = report.evolved?.detection_accuracy ?? 0;
      const evolvedAttr = report.evolved?.attribution_accuracy ?? 0;
      const improvePct = report.evolution?.improve_pct ?? 0;
      const noRegression = report.evolution?.no_regression === true;
      const cv = report.evolution?.cv ?? 1;
      const reductionPct = report.manual_effort?.reduction_pct ?? 0;
      const scenarioCount = new Set((report.cases ?? []).map((c) => c.scenario)).size;
      diagOk =
        covered >= 6 &&
        coldDet >= 0.85 &&
        evolvedDet >= 0.85 &&
        evolvedAttr >= 0.8 &&
        improvePct >= 30 &&
        noRegression &&
        cv <= 0.1 &&
        reductionPct >= 0.5 &&
        scenarioCount >= 2;
      diagDetail =
        `covered=${covered} 检测=${evolvedDet.toFixed(3)} 归因=${evolvedAttr.toFixed(3)} ` +
        `提升=${improvePct.toFixed(1)}% 无退化=${noRegression} cv=${cv.toFixed(3)} ` +
        `降幅=${reductionPct.toFixed(3)} 场景=${scenarioCount}`;
    }
  } catch (err) {
    diagDetail = `读取 diagnostics-report.json 异常：${String(err)}`;
  }

  // ---- 评测量化指标：读取 eval-report.json，逐项机器复核（u-e31 W18） ----
  let evalOk = false;
  let evalDetail = "未执行";
  try {
    const reportPath = path.join(reportsDir, "eval-report.json");
    if (!existsSync(reportPath)) {
      evalDetail = "未找到 eval-report.json（需先运行 npm run eval）";
    } else {
      const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
        dimension_count?: number;
        dimensions?: string[];
        five_dim?: Record<string, number>;
        /** consistency 真实扰动接线复核（QA P2）：进化后矩阵须 ∈(0,1)，恒 1 = 退回硬编码基线 */
        spearman_oracle?: { rho?: number; n?: number; oracle?: string };
        component_identification?: { accuracy?: number };
        root_attribution?: { accuracy?: number };
        drift?: { accuracy?: number; false_positive_rate?: number };
        evolution?: { improve_pct?: number; cv?: number; no_regression?: boolean; rounds?: number };
        repeats?: { count?: number; composite_cv?: number };
        manual_effort?: { reduction_pct?: number };
        suite?: { composite?: number };
        cases?: Array<{ scenario?: string; passed?: boolean }>;
      };
      const dimCount = report.dimension_count ?? 0;
      const rho = report.spearman_oracle?.rho ?? 0;
      const oracleLabel = report.spearman_oracle?.oracle ?? "(none)";
      const compId = report.component_identification?.accuracy ?? 0;
      const root = report.root_attribution?.accuracy ?? 0;
      const driftAcc = report.drift?.accuracy ?? 0;
      const driftFp = report.drift?.false_positive_rate ?? 1;
      const improvePct = report.evolution?.improve_pct ?? 0;
      const noRegression = report.evolution?.no_regression === true;
      const cv = report.evolution?.cv ?? 1;
      const repeatCount = report.repeats?.count ?? 0;
      const compositeCv = report.repeats?.composite_cv ?? 1;
      const reductionPct = report.manual_effort?.reduction_pct ?? 0;
      const caseList = Array.isArray(report.cases) ? report.cases : [];
      const scenarioCount = new Set(caseList.map((c) => c.scenario)).size;
      const passedCases = caseList.filter((c) => c.passed === true).length;
      // consistency 真实扰动接线（QA P2）：五维必须落在 (0,1) 开区间——
      // 恒等于 1 即退回 evaluateRun 的基线硬编码（未跑 perturb 变体），判不达标。
      const consistency = report.five_dim?.consistency ?? 1;
      const consistencyWired = consistency > 0 && consistency < 1;
      evalOk =
        dimCount === 5 &&
        rho >= 0.8 &&
        rho < 1 &&
        compId >= 0.85 &&
        root >= 0.8 &&
        driftAcc >= 0.85 &&
        driftFp <= 0.15 &&
        improvePct >= 30 &&
        noRegression &&
        cv <= 0.1 &&
        repeatCount >= 5 &&
        compositeCv <= 0.1 &&
        reductionPct >= 0.5 &&
        scenarioCount >= 2 &&
        passedCases === caseList.length &&
        caseList.length >= 12 &&
        consistencyWired;
      evalDetail =
        `dimensions=${dimCount} 场景=${scenarioCount} cases=${passedCases}/${caseList.length} ` +
        `spearman=${rho.toFixed(4)}(${oracleLabel}) comp_id=${compId.toFixed(3)} root=${root.toFixed(3)} ` +
        `drift=${driftAcc.toFixed(3)}/fp${driftFp.toFixed(3)} improve=${improvePct.toFixed(1)}% ` +
        `noReg=${noRegression} cv=${cv.toFixed(3)} repeats=${repeatCount}/cv${compositeCv.toFixed(3)} ` +
        `reduction=${reductionPct.toFixed(3)} consistency=${consistency.toFixed(4)}${consistencyWired ? "" : "(未接线/恒1)"}`;
    }
  } catch (err) {
    evalDetail = `读取 eval-report.json 异常：${String(err)}`;
  }

  const approved = summaries.filter((s) => s.verdict === "approved").length;
  const invalidated = summaries.filter((s) => s.verdict === "invalidated").length;
  // 证据链：outcome 每轮必落（不重复），经验为去重后的可复用沉淀（至少 1 条即成立）
  const experienceRecorded = outcomes.length >= summaries.length && experiences.length >= 1;
  const feedbackBounded = summaries.every(
    (s) => (s.feedbackCount ?? 0) <= FEEDBACK_LIMIT_TOTAL,
  );
  const intentAlignmentConsistent = summaries.every((s) => {
    const alignment = s.alignment;
    if (!alignment) return false;
    if (s.verdict === "approved") return alignment.status === "aligned" && alignment.requiredAligned;
    return alignment.status === "blocked" || alignment.status === "adjusting";
  });
  const gatesConsistent = summaries.every(
    (s) => s.experiment !== undefined && s.experiment.gates.pass === (s.verdict === "approved"),
  );
  const goalModeConsistent = summaries.every(
    (s) =>
      (s.verdict === "approved" && s.goalMode?.kind === "complete") ||
      (s.verdict === "invalidated" && s.goalMode?.kind === "blocked"),
  );

  const checks: AuditCheck[] = [
    {
      id: "no-crash",
      label: "稳定性：全部轮次完整收敛",
      pass: crashes.length === 0,
      detail: `rounds=${rounds}, completed=${summaries.length}, crashes=${crashes.length}${
        crashes[0] ? `（首个错误：${crashes[0].error}）` : ""
      }`,
    },
    {
      id: "verdict-legal",
      label: "verdict 合法性",
      pass: summaries.every((s) => ["approved", "invalidated"].includes(s.verdict)),
      detail: `approved=${approved}, invalidated=${invalidated}`,
    },
    {
      id: "gates-consistency",
      label: "门禁与结论一致性（反欺骗）",
      pass: gatesConsistent,
      detail: `符合 ${summaries.filter((s) => s.experiment?.gates.pass === (s.verdict === "approved")).length}/${summaries.length}`,
    },
    {
      id: "goal-mode-consistency",
      label: "Goal Mode 与 verdict 一致性",
      pass: goalModeConsistent,
      detail: `符合 ${summaries.filter((s) =>
        (s.verdict === "approved" && s.goalMode?.kind === "complete") ||
        (s.verdict === "invalidated" && s.goalMode?.kind === "blocked"),
      ).length}/${summaries.length}`,
    },
    {
      id: "experience-recorded",
      label: "闭环留痕并沉淀经验（自省证据链）",
      pass: experienceRecorded,
      detail: `outcomes=${outcomes.length}, experiences=${experiences.length}, rounds=${summaries.length}`,
    },
    {
      id: "determinism-reproducible",
      label: "合成实验确定性可复现",
      pass: reproducible,
      detail: reproDetail,
    },
    {
      id: "feedback-bounded",
      label: "被动反馈注入限流",
      pass: feedbackBounded,
      detail: `上限 ${FEEDBACK_LIMIT_TOTAL}，全部轮次通过=${summaries.length}`,
    },
    {
      id: "intent-alignment",
      label: "人类意图拟合与结论一致性",
      pass: intentAlignmentConsistent,
      detail:
        "拟合快照 " +
        summaries.filter((s) => s.alignment).length +
        "/" +
        summaries.length +
        "，通过结论 aligned=" +
        summaries.filter((s) => s.verdict === "approved" && s.alignment?.status === "aligned").length,
    },
    {
      id: "chaos-consistency",
      label: "混沌一致性（故障注入矩阵 24/24 且一致率 100%）",
      pass: chaosOk,
      detail: chaosDetail,
    },
    {
      id: "recovery-metrics",
      label: "断点恢复指标（u-e36：恢复成功率≥0.99 / 隔离时延≤8 / 性能影响<2% / 无副作用）",
      pass: recoveryOk,
      detail: recoveryDetail,
    },
    {
      id: "diag-metrics",
      label: "诊断七指标（u-e30：覆盖≥6类 / 检测≥85% / 归因≥80% / 提升≥30% / 无退化 / CV≤10% / 降幅≥50% / 场景≥2）",
      pass: diagOk,
      detail: diagDetail,
    },
    {
      id: "eval-metrics",
      label: "评测量化指标（u-e31：五维=5 / Spearman≥0.8 / 组件识别≥85% / 根因≥80% / 漂移≥85%&误报≤15% / 提升≥30% / 无退化 / CV≤10% / 重复≥5 / 降幅≥50% / 场景≥2）",
      pass: evalOk,
      detail: evalDetail,
    },
  ];

  // ---- 9) 机制完整性文档引用可解析（M9 闭环） ----
  const docRefs = verifyDocReferences(cfg.repoRoot, reportsDir);
  checks.push({
    id: "doc-references",
    label: "机制完整性文档引用可解析（T22/M9 闭环）",
    pass: docRefs.pass,
    detail: docRefs.detail,
  });

  const summary: AuditReport["summary"] = {
    rounds,
    completed: summaries.length,
    crashes: crashes.length,
    approved,
    invalidated,
    experiences: experiences.length,
    outcomes: outcomes.length,
  };
  const report = aggregateAudit(checks, summary, nowIso());

  if (opts.out) {
    writeJsonAtomic(opts.out, report);
  }
  return report;
}

export default runAudit;
