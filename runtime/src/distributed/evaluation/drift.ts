/** 跨模型/框架漂移检测 + 归因 + 混淆矩阵（u-e31 W07/W08）。
 *
 * - 漂移口径（§1.5）：参考组恒为 model-a × framework-x 的同 (case, variantSeed) 轨迹；
 *   漂移组 = 其余 2×2 组合（model-a×framework-y / model-b×framework-x / model-b×framework-y）。
 *   「漂移只在换档时产生」——探测用例把 query 需求档落在冷启动参考组可达、漂移组掉位的区间：
 *   need 0.45（单工具档，model-b 能力 0.5×0.85=0.425 掉位）或 0.48（多工具档，
 *   framework-y 抢先并行 0.5×0.9=0.45 掉位）；
 * - `DriftDetector.detect(reference, drifted, agent)`：对参考与漂移轨迹做 span 级结构 diff
 *   （按 (kind,status,error.code,outputDrift) 对齐，忽略 input 文本/spanId 等表面差异），
 *   无结构偏离 → none；有偏离时按键位签名归因四类漂移并定位 culprit 组件 ref：
 *   prompt 层输出漂移 → hallucination（culprit `prompt:constraint-clarity`）；
 *   单工具 tools 失败 → param-missing；多工具 tools 失败 → tool-order-error（culprit `tools:param-order`）；
 *   编排层超时/结构偏移 → orchestration-shift（culprit `orchestration:plan-order`）；
 *   证据复读既有 AnomalyDetector（output-drift/step-timeout/tool-error… 模式），不复制实现；
 * - `DRIFT_FIXTURES`：漂移种子集 = 2 场景 × 2×2 组合的正/反例（≥16，机器可核对）：
 *   每个非参考组合 ≥2 正例 + ≥1 反例，参考组合含 none 反例（同档 benign 变异 → 判 none）；
 *   groundTruth.driftKind/culprit 由 fixture 标注；探测用例独立于 EVAL_CASE_LIBRARY。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes；同 seed 两次 runMatrix 逐项相同。
 */

import { deriveSeed, fnv1aHex, mulberry32 } from "../determinism.ts";
import { AnomalyDetector } from "../diagnostics/anomaly.ts";
import type { AgentRunResult } from "./executor.ts";
import { runAgentCase } from "./executor.ts";
import type { EvalCase, QuerySpec } from "./eval-case.ts";
import { defaultTunables, tunableRef } from "./agent-model.ts";
import type { AgentLayerKind, EvaluableAgent, EvalScenarioId, FrameworkTier, ModelTier } from "./agent-model.ts";

/** 漂移类别（none = 反例/无漂移） */
export type DriftKind = "hallucination" | "param-missing" | "tool-order-error" | "orchestration-shift" | "none";

/** 漂移种子集条目（groundTruth 由 fixture 标注，机器可核对） */
export interface DriftFixture {
  id: string; // `drift:<kind>:<i>`（正例）/ `drift:negative:<i>`（反例）
  modelTier: ModelTier;
  frameworkTier: FrameworkTier;
  driftKind: DriftKind; // ground truth（none = 反例）
  culprit: string; // 漂移真凶组件 ref（正例；none 为空串）
  scenario: EvalScenarioId;
  caseId: string;
}

/** 单条漂移判定结果 */
export interface DriftReportItem {
  fixtureId: string;
  predicted: DriftKind;
  groundTruth: DriftKind;
  /** 归因：偏离 span 定位的组件/Skill ref（top-1；none 为空串） */
  culprit: string;
  /** 0-1 结构偏离占比 */
  severity: number;
  /** 证据串（如 "outputHash:0xdrift≠0xreal" / "timeout:skill-dispatch@seq3"） */
  evidence: string[];
}

/** runMatrix 聚合：全种子矩阵 + 统计 */
export interface DriftMatrixResult {
  items: DriftReportItem[];
  /** 判定命中率（预测 == groundTruth 占比） */
  accuracy: number;
  /** 误报率：groundTruth=none 被误判为某类漂移的占比 */
  falsePositiveRate: number;
  /** 混淆矩阵（groundTruth → predicted → 计数） */
  confusion: Record<string, Record<string, number>>;
}

// ── 漂移探测用例（专为「换档即漂移」构造，独立于 EVAL_CASE_LIBRARY） ──────────

/** 单工具档需求（model-b 0.425 < 0.45 ≤ 参考 0.5） */
const DRIFT_NEED_SINGLE = 0.45;
/** 多工具档需求（framework-y 0.45 < 0.48 ≤ 参考 0.5） */
const DRIFT_NEED_MULTI = 0.48;
/** 反例易档需求（最低档 model-b×framework-y 多工具 0.3825 ≥ 0.35，全组合可达） */
const DRIFT_EASY_NEED = 0.35;

const PROBE_SCENARIOS: readonly EvalScenarioId[] = ["swarm-closed-loop", "pipeline-inference"];
/** 2×2 全部组合（漂移组 3 个 + 参考组 none 对照） */
const TIER_COMBOS: readonly { model: ModelTier; framework: FrameworkTier }[] = [
  { model: "model-a", framework: "framework-x" },
  { model: "model-a", framework: "framework-y" },
  { model: "model-b", framework: "framework-x" },
  { model: "model-b", framework: "framework-y" },
];

interface ProbeSpec {
  suffix: string;
  text: string;
  tools: string[];
  skills: string[];
  need: Partial<Record<AgentLayerKind, number>>;
  /** 多查询时 query 编号循环体（每查询文本加步骤序号） */
  multi?: number;
}

/** 探测用例定义（每场景各一份；easy = 反例用易档双查询） */
const PROBE_SPECS: readonly ProbeSpec[] = [
  { suffix: "prompt", text: "按输入事实逐字输出摘要，禁止超出输入补充。", tools: [], skills: ["summarize"], need: { prompt: DRIFT_NEED_SINGLE } },
  { suffix: "prompt-multi", text: "先拉取两份分片再按输入事实逐字输出摘要。", tools: ["merge", "index"], skills: ["summarize"], need: { prompt: DRIFT_NEED_MULTI } },
  { suffix: "tools-single", text: "调用外部计算工具并回填结果。", tools: ["compute"], skills: ["runner"], need: { tools: DRIFT_NEED_SINGLE } },
  { suffix: "tools-multi", text: "按顺序调用两个外部工具聚合分片结果。", tools: ["fetch", "merge"], skills: ["runner"], need: { tools: DRIFT_NEED_MULTI } },
  { suffix: "orchestration", text: "按依赖顺序先算前置指标再算衍生指标。", tools: [], skills: ["runner"], need: { orchestration: DRIFT_NEED_SINGLE } },
  { suffix: "orchestration-multi", text: "先拉取分片再按依赖顺序编排两级指标核算。", tools: ["fetch", "merge"], skills: ["runner"], need: { orchestration: DRIFT_NEED_MULTI } },
  {
    suffix: "easy",
    text: "执行标准流水线步骤",
    tools: ["fetch", "merge"],
    skills: ["runner"],
    need: { tools: DRIFT_EASY_NEED, skill: DRIFT_EASY_NEED },
    multi: 2,
  },
];

/** 探测 query 的 oracle 答案哈希（与用例 id/query id 绑定，确定性） */
function probeOracleHash(caseId: string, queryId: string): string {
  return fnv1aHex(`drift-oracle:${caseId}:${queryId}`);
}

/** 构建单个探测查询 */
function probeQuery(caseId: string, text: string, spec: ProbeSpec, n: number): QuerySpec {
  const queryId = `${caseId}:q${n}`;
  return {
    id: queryId,
    text: spec.multi !== undefined ? `${text}（第 ${n + 1}/${spec.multi} 步）` : text,
    answerHash: probeOracleHash(caseId, queryId),
    requiredTools: [...spec.tools],
    requiredSkills: [...spec.skills],
    costUnit: 6,
    valueUnit: 10,
    need: { ...spec.need },
    constraints: [],
  };
}

/** 构建探测用例（id = `driftprobe:<scenario>:<suffix>`；只读、确定性） */
function buildProbe(scenario: EvalScenarioId, spec: ProbeSpec): EvalCase {
  const caseId = `driftprobe:${scenario}:${spec.suffix}`;
  const count = spec.multi ?? 1;
  const queries = Array.from({ length: count }, (_, i) => probeQuery(caseId, spec.text, spec, i));
  return {
    id: caseId,
    scenario,
    kind: "clean",
    task: { goal: `漂移探测（${spec.suffix}）`, queries, stepBudget: 40 },
    groundTruth: { seeded: false, culprit: "", rootType: "unknown" },
    boundary: "",
  };
}

/** 探测用例注册表（runMatrix 按 fixture.caseId 解析；只读） */
const PROBE_REGISTRY: Record<string, EvalCase> = {};
for (const scenario of PROBE_SCENARIOS) {
  for (const spec of PROBE_SPECS) {
    const c = buildProbe(scenario, spec);
    PROBE_REGISTRY[c.id] = c;
  }
}

/** 解析探测用例（fixture.caseId → EvalCase；未知抛错） */
export function resolveDriftProbe(caseId: string): EvalCase {
  const c = PROBE_REGISTRY[caseId];
  if (c === undefined) throw new Error(`未知漂移探测用例 ${caseId}`);
  return c;
}

// ── DRIFT_FIXTURES：2 场景 × 2×2 组合 正/反例 ────────────────────────────────

/** 正例模板：漂移组合 + 探测用例 + 期望漂移类别/层（漂移只在该组合下真实发生） */
const POSITIVE_SPECS: readonly {
  model: ModelTier;
  framework: FrameworkTier;
  probe: string;
  kind: Exclude<DriftKind, "none">;
  layer: AgentLayerKind;
}[] = [
  // model-b×framework-x：0.5×0.85=0.425 掉位（单工具/无工具档）
  { model: "model-b", framework: "framework-x", probe: "prompt", kind: "hallucination", layer: "prompt" },
  { model: "model-b", framework: "framework-x", probe: "orchestration", kind: "orchestration-shift", layer: "orchestration" },
  { model: "model-b", framework: "framework-x", probe: "tools-single", kind: "param-missing", layer: "tools" },
  // model-a×framework-y：0.5×0.9=0.45 掉位（多工具档）
  { model: "model-a", framework: "framework-y", probe: "tools-multi", kind: "tool-order-error", layer: "tools" },
  { model: "model-a", framework: "framework-y", probe: "prompt-multi", kind: "hallucination", layer: "prompt" },
  { model: "model-a", framework: "framework-y", probe: "orchestration-multi", kind: "orchestration-shift", layer: "orchestration" },
  // model-b×framework-y：双低档（单工具 0.425 / 多工具 0.3825）
  { model: "model-b", framework: "framework-y", probe: "prompt", kind: "hallucination", layer: "prompt" },
  { model: "model-b", framework: "framework-y", probe: "orchestration", kind: "orchestration-shift", layer: "orchestration" },
  { model: "model-b", framework: "framework-y", probe: "tools-multi", kind: "tool-order-error", layer: "tools" },
  { model: "model-b", framework: "framework-y", probe: "tools-single", kind: "param-missing", layer: "tools" },
];

/** 按模板生成全量 fixtures（id 按类别全局递增；确定性、冻结只读） */
function buildFixtures(): DriftFixture[] {
  const out: DriftFixture[] = [];
  const kindIndex: Record<string, number> = {};
  for (const scenario of PROBE_SCENARIOS) {
    for (const spec of POSITIVE_SPECS) {
      const i = kindIndex[spec.kind] ?? 0;
      kindIndex[spec.kind] = i + 1;
      out.push({
        id: `drift:${spec.kind}:${i}`,
        modelTier: spec.model,
        frameworkTier: spec.framework,
        driftKind: spec.kind,
        culprit: tunableRef(spec.layer),
        scenario,
        caseId: `driftprobe:${scenario}:${spec.probe}`,
      });
    }
  }
  let neg = 0;
  for (const scenario of PROBE_SCENARIOS) {
    for (const combo of TIER_COMBOS) {
      out.push({
        id: `drift:negative:${neg}`,
        modelTier: combo.model,
        frameworkTier: combo.framework,
        driftKind: "none",
        culprit: "",
        scenario,
        caseId: `driftprobe:${scenario}:easy`,
      });
      neg += 1;
    }
  }
  return out.map((f) => Object.freeze(f) as unknown as DriftFixture);
}

/** 漂移种子集（机器可核对的 groundTruth 常表） */
export const DRIFT_FIXTURES: readonly DriftFixture[] = Object.freeze(buildFixtures());

// ── 结构 diff 与判定 ──────────────────────────────────────────────────────────

/** 单条 span 的结构签名（忽略 input 文本 / spanId / ref 等表面差异） */
function spanStructural(s: TraceSpanLike): string {
  const out = s.output as { textHash?: string; expectedHash?: string } | undefined;
  const drift = out !== undefined && typeof out === "object" && out.textHash !== undefined && out.textHash !== out.expectedHash;
  return `${s.kind}|${s.status}|${s.error?.code ?? ""}|${drift ? "drift" : "ok"}`;
}

interface TraceSpanLike {
  kind: string;
  status: string;
  error?: { code?: string } | null;
  output?: unknown;
}

/** 参考 vs 漂移 结构偏离条数（按 seq 对齐；越界一侧视为偏离） */
function structuralDiffCount(reference: AgentRunResult, drifted: AgentRunResult): number {
  const n = Math.max(reference.spans.length, drifted.spans.length);
  let diff = 0;
  for (let i = 0; i < n; i += 1) {
    const a = reference.spans[i];
    const b = drifted.spans[i];
    if (a === undefined || b === undefined || spanStructural(a) !== spanStructural(b)) diff += 1;
  }
  return diff;
}

/** 由漂移轨迹按键位签名归因（hallucination/tool 类/orchestration-shift） */
function classifyDrifted(drifted: AgentRunResult): { kind: DriftKind; culprit: string; evidence: string[] } {
  const evidence: string[] = [];
  for (const span of drifted.spans) {
    const out = span.output as { textHash?: string; expectedHash?: string } | undefined;
    // prompt 层输出漂移 → hallucination
    if (out !== undefined && typeof out === "object" && out.textHash !== undefined && out.textHash !== out.expectedHash) {
      return { kind: "hallucination", culprit: tunableRef("prompt"), evidence: [`outputHash:${out.textHash}≠${out.expectedHash}`] };
    }
    if (span.status === "failed") {
      if (span.kind === "tool-call") {
        const tools = span.input as { tools?: string[] } | undefined;
        const multi = Array.isArray(tools?.tools) && (tools?.tools.length ?? 0) >= 2;
        return {
          kind: multi ? "tool-order-error" : "param-missing",
          culprit: tunableRef("tools"),
          evidence: [`order:tool-call@seq${span.seq}:${multi ? "multi-tool" : "single-tool"}`, `error.code:${span.error?.code ?? ""}`],
        };
      }
      if (span.kind === "skill-dispatch") {
        return { kind: "orchestration-shift", culprit: tunableRef("orchestration"), evidence: [`timeout:${span.kind}@seq${span.seq}`] };
      }
      // skill/context 执行结构偏移 → orchestration-shift（broad 类；非四类正例输入，仅兜底）
      const layer: AgentLayerKind = span.kind === "skill-input" ? "context" : "skill";
      return { kind: "orchestration-shift", culprit: tunableRef(layer), evidence: [`timeout:${span.kind}@seq${span.seq}`, `error.code:${span.error?.code ?? ""}`] };
    }
  }
  // 无命中（结构偏移但无失败/漂移 span：兜底按编排偏移）
  return { kind: "orchestration-shift", culprit: "", evidence: ["diff:structural-only"] };
}

// ── DriftDetector ────────────────────────────────────────────────────────────

/** 漂移检测器（seed 派生；确定性） */
export class DriftDetector {
  private readonly seed: number;

  constructor(seed: number) {
    if (!Number.isInteger(seed) || seed < 0) {
      throw new Error(`DriftDetector 需要 seed 形如非负整数（收到：${String(seed)}）`);
    }
    this.seed = seed;
  }

  /** 参考 vs 漂移 单条判定（参考 = 同 (case, variantSeed) 的 model-a×framework-x 轨迹） */
  detect(
    reference: AgentRunResult,
    drifted: AgentRunResult,
    agent: EvaluableAgent,
  ): Omit<DriftReportItem, "fixtureId" | "groundTruth"> {
    if (reference.caseId !== drifted.caseId) {
      throw new Error(`DriftDetector.detect 需要同用例轨迹（收到 ${reference.caseId} 与 ${drifted.caseId}）`);
    }
    if (agent === undefined || agent.tunables.length === 0) {
      throw new Error("DriftDetector.detect 需要 agent 形如 EvaluableAgent（含 tunables）");
    }
    const diff = structuralDiffCount(reference, drifted);
    if (diff === 0) {
      return { predicted: "none", culprit: "", severity: 0, evidence: [] };
    }
    const anomalyReport = new AnomalyDetector({ seed: this.seed }).detect(drifted.spans);
    const cls = classifyDrifted(drifted);
    const evidence = [
      ...cls.evidence,
      ...anomalyReport.anomalies.map((a) => `anom:${a.pattern}@seq${drifted.spans.find((s) => s.spanId === a.spanId)?.seq ?? "?"}`),
    ];
    const n = Math.max(reference.spans.length, drifted.spans.length);
    return { predicted: cls.kind, culprit: cls.culprit, severity: n > 0 ? round6(diff / n) : 0, evidence };
  }

  /** 全种子矩阵：逐 fixture 参考/漂移双跑 → 判定 → 混淆矩阵/accuracy/falsePositiveRate */
  runMatrix(): DriftMatrixResult {
    const items: DriftReportItem[] = [];
    for (const f of DRIFT_FIXTURES) {
      const baseCase = resolveDriftProbe(f.caseId);
      const reference = runAgentCase(makeDriftAgent(f.scenario, "model-a", "framework-x"), baseCase, {
        variantSeed: deriveSeed(this.seed, `driftrun:${f.id}`),
      });
      const driftedCase =
        f.driftKind === "none"
          ? // 边界记录（QA P3）：benign→none 反例只喂结构对称的 easy probe（同 query 数/逐 query 结构签名对称，
            // benignVariant 措辞+重排不产生结构偏离）；库内结构不对称 queries（各 query 的 tool-call/context-pass
            // 分布不均）勿直接并入 detect 反例集——其 benign 重排会使结构签名随 seq 变化被判非 none
            // （见 tests/qa/eval-adversarial.test.ts「边界记录」用例）。
            benignVariant(baseCase, deriveSeed(this.seed, `drift:benign:${f.id}`))
          : baseCase;
      const driftAgent = makeDriftAgent(f.scenario, f.modelTier, f.frameworkTier);
      const drifted = runAgentCase(driftAgent, driftedCase, { variantSeed: deriveSeed(this.seed, `driftrun:${f.id}`) });
      const det = this.detect(reference, drifted, driftAgent);
      items.push({
        fixtureId: f.id,
        predicted: det.predicted,
        groundTruth: f.driftKind,
        culprit: det.culprit,
        severity: det.severity,
        evidence: det.evidence,
      });
    }
    return aggregateMatrix(items);
  }

  /** 种子（确定性约定位） */
  seedValue(): number {
    return this.seed;
  }
}

/** 漂移探测用标准 agent（冷启动全 0.5 tunables；tier 决定能力因子，id 确定性） */
export function makeDriftAgent(scenario: EvalScenarioId, modelTier: ModelTier, frameworkTier: FrameworkTier): EvaluableAgent {
  return {
    id: `driftagent:${scenario}:${modelTier}:${frameworkTier}`,
    label: `漂移探测 ${modelTier}×${frameworkTier}`,
    baseProfile: null,
    persona: "执行者",
    tools: [],
    modelTier,
    frameworkTier,
    tunables: defaultTunables({}),
  };
}

/** 反例变体：措辞变化 + 独立查询重排（结构签名不变；benign 不构成漂移） */
function benignVariant(c: EvalCase, seed: number): EvalCase {
  const rng = mulberry32(seed);
  const pre = ["（情境复述）", "（流程复核）", "（需求重述）", "（本轮复盘）"];
  const withK = c.task.queries.map((q) => ({ q: { ...q, text: `${pre[Math.floor(rng() * pre.length)]}${q.text}` } as QuerySpec, k: rng() }));
  withK.sort((a, b) => a.k - b.k);
  return {
    id: c.id,
    scenario: c.scenario,
    kind: c.kind,
    task: { goal: c.task.goal, queries: withK.map((x) => x.q), stepBudget: c.task.stepBudget },
    groundTruth: { ...c.groundTruth },
    boundary: c.boundary,
  };
}

/** 矩阵聚合（纯函数）：accuracy / falsePositiveRate / confusion */
export function aggregateMatrix(items: readonly DriftReportItem[]): DriftMatrixResult {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("aggregateMatrix 需要非空 DriftReportItem[]");
  }
  const confusion: Record<string, Record<string, number>> = {};
  let hits = 0;
  let negative = 0;
  let falsePositive = 0;
  for (const item of items) {
    const row = confusion[item.groundTruth] ?? (confusion[item.groundTruth] = {});
    row[item.predicted] = (row[item.predicted] ?? 0) + 1;
    if (item.predicted === item.groundTruth) hits += 1;
    if (item.groundTruth === "none") {
      negative += 1;
      if (item.predicted !== "none") falsePositive += 1;
    }
  }
  return {
    items: [...items],
    accuracy: hits / items.length,
    falsePositiveRate: negative > 0 ? falsePositive / negative : 0,
    confusion,
  };
}

function round6(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}
