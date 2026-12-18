/** 五维质量评测 + 分层归因 + 秩相关（u-e31 W05）。
 *
 * - 五维口径（§1.6）：correctness（oracle 命中占比）/ reliability（无致命错误且不超步数预算）
 *   / consistency（1 − mean(perturb 集上低于 base 的达成率落差)，只罚退化不奖增益，决策 4）/
 *   resource（1 − costUnits/costBudget）/ roi（(valueEarned − costUnits)/expectedValue）；
 *   composite 权重常量 §7.5（0.30/0.20/0.15/0.15/0.20）；
 * - `evaluateRun(r)`：单次执行 → CaseMetric 的确定性纯函数。单次 base 运行不带扰动比对，
 *   consistency 记基线 1.0（一致基准）；扰动集口径由 `perturbConsistency(base, variantRates)`
 *   折叠（runner / optimizer / evalEvolve 共用 `evaluateCaseMetric`：每用例跑 base + 4 个
 *   ScenarioPerturber 变体后覆盖该字段，见 §4.1 时序与 evaluateCaseMetric 注释）；
 * - ablation 归因：逐 tunable 提档 1.0 重跑取 composite delta → ComponentAttribution
 *   （share = delta/Σdelta；全 0 按 ref 字典序占位）；per-case 归因供组件识别
 *   （topCulprit == groundTruth.culprit 机器比对，反欺骗：culprit 只存于用例级）；
 * - averageRank/spearman：带平局平均秩（人工标注等价口径 = 金标 oracle 规则排序）。
 * - W09 复用适配：classifyRunRootCause 对 eval 轨迹跑既有 AnomalyDetector + LinkTracer +
 *   RootCauseClassifier（不改既有实现）；componentIdentificationAccuracy / rootAttributionAccuracy
 *   为 seeded 用例的整体→组件识别与根因归因的机器比对组装（指标 ≥85% / ≥80%）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { deriveSeed } from "../determinism.ts";
import { runAgentCase } from "./executor.ts";
import type { AgentRunResult } from "./executor.ts";
import type { EvalCase } from "./eval-case.ts";
import { ScenarioPerturber } from "./perturber.ts";
import { withTunableValues } from "./agent-model.ts";
import type { AgentLayerKind, EvaluableAgent } from "./agent-model.ts";
import { EVAL_LAYER_ORDER } from "./agent-model.ts";
import { AnomalyDetector } from "../diagnostics/anomaly.ts";
import { LinkTracer } from "../diagnostics/link-tracer.ts";
import { DEFAULT_RULES, RootCauseClassifier } from "../diagnostics/classifier.ts";
import type { RootCauseType } from "../diagnostics/classifier.ts";

/** 质量维度（报告 dimension_count = 长度 = 5） */
export type EvalDimension = "correctness" | "reliability" | "consistency" | "resource" | "roi";

/** 五维聚合度量 */
export interface SuiteMetric {
  correctness: number;
  reliability: number;
  consistency: number;
  resource: number;
  roi: number;
}

export const EVAL_DIMENSIONS: readonly EvalDimension[] = ["correctness", "reliability", "consistency", "resource", "roi"];

/** composite 权重（§7.5 固化：0.30/0.20/0.15/0.15/0.20） */
export const EVAL_COMPOSITE_WEIGHTS: Record<EvalDimension, number> = {
  correctness: 0.3,
  reliability: 0.2,
  consistency: 0.15,
  resource: 0.15,
  roi: 0.2,
};

/** 单 agent 单用例聚合（来自 AgentRunResult 原始指标；caseId 保留供用例级报告/归因定位） */
export interface CaseMetric extends SuiteMetric {
  caseId: string;
}

/** 单次执行 → 五维 CaseMetric（确定性纯函数） */
export function evaluateRun(r: AgentRunResult): CaseMetric {
  if (!Number.isInteger(r.totalQueries) || r.totalQueries < 0) {
    throw new Error(`evaluateRun 需要 totalQueries 形如非负整数（收到：${String(r.totalQueries)}）`);
  }
  const correctness = r.totalQueries > 0 ? r.matchedQueries / r.totalQueries : 0;
  const reliability = !r.fatalError && r.stepsUsed <= r.stepBudget ? 1 : 0;
  const resource = r.costBudget > 0 ? clamp01(1 - r.costUnits / r.costBudget) : 0;
  const roi = r.expectedValue > 0 ? clamp01((r.valueEarned - r.costUnits) / r.expectedValue) : 0;
  return {
    caseId: r.caseId,
    correctness,
    reliability,
    // base 运行（未叠加扰动比对）= 一致基线 1.0；扰动退化口径由 evaluateCaseMetric 覆盖
    consistency: 1,
    resource,
    roi,
  };
}

/**
 * consistency 真实接线的单用例五维评测（QA P2 修复口径）：
 * 对每用例跑 1 次 base + ScenarioPerturber(seed).perturb(c) 的 4 个确定性变体
 * （input-shift / env-config / benign / adversarial，§4.1 时序的 perturbKey 变体轨迹），
 * 以 matched/total 达成率作输入经 `perturbConsistency` 折叠出真实 consistency
 * （只罚退化不奖增益：变体低于 base 的落差均摊，增益不计），覆盖 evaluateRun 的基线 1.0。
 *
 * 接线面：`runEvalSuite` / `evalSuiteMatrix`（runner.runCaseMetric）、`evalEvolve` 的
 * evolvedMetrics、`AgentOptimizer.evaluate` 的 qualitySeries 全部经本函数取得 CaseMetric，
 * 保证 report.five_dim.consistency / suite.composite / qualitySeries[last] 三处等值；
 * consistency 恒为 1 的假满分不复存在。
 *
 * 灵敏度校准（QA P2）：扰动注入档上限 ADVERSARIAL_NEED=0.9 高于参考组优化收敛值
 * （orchestration/prompt/tools/skill=0.8，context=0.9），故进化后矩阵仍存在真实退化余量
 * （默认 seed：five_dim.consistency≈0.757、冷启动池≈0.86；10 seed 稳定 <1）。
 * 若日后优化收敛至全层 1.0 令该维度回到 1，须重校准 ADVERSARIAL_NEED 而非恢复硬编码。
 *
 * 确定性：同 (agent, case, seed) 两次逐字段一致（base 与变体 variantSeed 均由 seed 派生，
 * 同 seed 生成相同变体）；auditForbidden 覆盖范围内不触碰 Date.now / Math.random。
 */
export function evaluateCaseMetric(agent: EvaluableAgent, c: EvalCase, seed: number): CaseMetric {
  if (!Number.isInteger(seed) || seed < 0) {
    throw new Error(`evaluateCaseMetric 需要 seed 形如非负整数（收到：${String(seed)}）`);
  }
  const variantSeed = deriveSeed(seed, `evalcase-metric:${agent.id}:${c.id}`);
  const base = runAgentCase(agent, c, { variantSeed });
  const metric = evaluateRun(base);
  const rate = (r: AgentRunResult): number => (r.totalQueries > 0 ? r.matchedQueries / r.totalQueries : 0);
  const baseRate = rate(base);
  const variants = new ScenarioPerturber(seed).perturb(c);
  metric.consistency = perturbConsistency(
    baseRate,
    variants.map((v) => rate(runAgentCase(agent, v.case, { variantSeed, perturbKey: v.perturbKey }))),
  );
  return metric;
}

/** 维度均值聚合（每 CaseMetric 等权） */
export function aggregateSuite(metrics: readonly CaseMetric[]): SuiteMetric {
  if (!Array.isArray(metrics) || metrics.length === 0) {
    throw new Error("aggregateSuite 需要非空 CaseMetric[]");
  }
  return {
    correctness: mean(metrics.map((m) => m.correctness)),
    reliability: mean(metrics.map((m) => m.reliability)),
    consistency: mean(metrics.map((m) => m.consistency)),
    resource: mean(metrics.map((m) => m.resource)),
    roi: mean(metrics.map((m) => m.roi)),
  };
}

/** 加权综合分（权重合计 = 1；结果 ∈[0,1]） */
export function composite(m: SuiteMetric): number {
  return EVAL_DIMENSIONS.reduce((acc, d) => acc + EVAL_COMPOSITE_WEIGHTS[d] * m[d], 0);
}

/** 整体→组件分层归因（单用例）：逐 tunable 提档 1.0 重跑取 composite delta */
export function ablationCase(agent: EvaluableAgent, c: EvalCase, seed: number): ComponentAttribution[] {
  const base = composite(evaluateRun(runAgentCase(agent, c, { variantSeed: seed })));
  const atts: ComponentAttribution[] = [];
  let total = 0;
  for (const layer of EVAL_LAYER_ORDER) {
    const ref = `${layer}:${tunableSuffix(layer)}`;
    const boosted = withTunableValues(agent, { [ref]: 1.0 });
    const metric = composite(evaluateRun(runAgentCase(boosted, c, { variantSeed: seed })));
    const delta = round6(metric - base);
    if (delta > 0) total += delta;
    atts.push({ ref, layer, delta, share: 0 });
  }
  return finalizeAttribution(atts, total);
}

/** 整体→组件分层归因（suite 聚合）：各用例 delta 求和 → ComponentAttribution[]（share 降序） */
export function ablationAttribution(agent: EvaluableAgent, suite: readonly EvalCase[], seed: number): ComponentAttribution[] {
  if (!Array.isArray(suite) || suite.length === 0) {
    throw new Error("ablationAttribution 需要非空 EvalCase[]");
  }
  const summed = new Map<string, { layer: AgentLayerKind; delta: number }>();
  for (const c of suite) {
    for (const att of ablationCase(agent, c, seed)) {
      const prev = summed.get(att.ref) ?? { layer: att.layer, delta: 0 };
      summed.set(att.ref, { layer: att.layer, delta: prev.delta + att.delta });
    }
  }
  const total = [...summed.values()].reduce((a, b) => a + (b.delta > 0 ? b.delta : 0), 0);
  const atts = EVAL_LAYER_ORDER.map((layer) => {
    const ref = `${layer}:${tunableSuffix(layer)}`;
    const s = summed.get(ref) ?? { layer, delta: 0 };
    return { ref, layer, delta: round6(s.delta), share: 0 };
  });
  return finalizeAttribution(atts, round6(total));
}

/** 组件级缺陷识别：top-1 delta 组件 ref（与 groundTruth.culprit 比对） */
export function topCulprit(atts: readonly ComponentAttribution[]): string {
  if (!Array.isArray(atts) || atts.length === 0) {
    throw new Error("topCulprit 需要非空 ComponentAttribution[]");
  }
  return [...atts].sort((a, b) => b.delta - a.delta || a.ref.localeCompare(b.ref))[0].ref;
}

// ── 既有诊断复用适配（u-e31 W09）────────────────────────────────────────────

/**
 * 对 eval 执行轨迹做既有根因归因（只读复用，不改既有实现）：
 * AnomalyDetector 检测异常 → LinkTracer 链路 → RootCauseClassifier(DEFAULT_RULES) 分类。
 * 返回最高分根因类型（无异常 → "unknown"）。确定性：同 (r, seed) 两次必相同。
 */
export function classifyRunRootCause(r: AgentRunResult, seed: number): RootCauseType {
  if (!Number.isInteger(seed) || seed < 0) {
    throw new Error(`classifyRunRootCause 需要 seed 形如非负整数（收到：${String(seed)}）`);
  }
  if (!Array.isArray(r.spans)) {
    throw new Error("classifyRunRootCause 需要 AgentRunResult 含 spans");
  }
  const detector = new AnomalyDetector({ seed });
  const anomalyReport = detector.detect(r.spans);
  const links = new LinkTracer().trace(r.spans, anomalyReport.anomalies);
  const classifier = new RootCauseClassifier({ rules: [...DEFAULT_RULES], seed });
  const report = classifier.classify(r.spans, anomalyReport.anomalies, links);
  return report.causes.length > 0 ? report.causes[0].type : "unknown";
}

/** 组件级缺陷识别准确率：seeded 用例 ablation top-1 == groundTruth.culprit 占比（指标 ≥85%） */
export function componentIdentificationAccuracy(agent: EvaluableAgent, cases: readonly EvalCase[], seed: number): number {
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new Error("componentIdentificationAccuracy 需要非空 EvalCase[]");
  }
  const seeded = cases.filter((c) => c.groundTruth.seeded);
  if (seeded.length === 0) {
    throw new Error("componentIdentificationAccuracy 需要含 seeded 用例");
  }
  const hits = seeded.filter((c) => topCulprit(ablationCase(agent, c, seed)) === c.groundTruth.culprit).length;
  return hits / seeded.length;
}

/** 根因归因准确率：seeded 用例执行轨迹经既有诊断分类 == groundTruth.rootType 占比（指标 ≥80%） */
export function rootAttributionAccuracy(agent: EvaluableAgent, cases: readonly EvalCase[], seed: number): number {
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new Error("rootAttributionAccuracy 需要非空 EvalCase[]");
  }
  const seeded = cases.filter((c) => c.groundTruth.seeded);
  if (seeded.length === 0) {
    throw new Error("rootAttributionAccuracy 需要含 seeded 用例");
  }
  const hits = seeded.filter((c) => {
    const run = runAgentCase(agent, c, { variantSeed: seed });
    return classifyRunRootCause(run, seed) === c.groundTruth.rootType;
  }).length;
  return hits / seeded.length;
}

/** 秩相关（Spearman）：带平局平均秩（人工标注等价口径 = 金标 oracle 排序） */
export function averageRank(values: readonly number[]): number[] {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error("averageRank 需要非空 number[]");
  }
  const indexed = values.map((v, i) => ({ v, i }));
  indexed.sort((a, b) => a.v - b.v || a.i - b.i);
  const ranks = new Array<number>(values.length);
  let i = 0;
  while (i < indexed.length) {
    let j = i;
    while (j + 1 < indexed.length && indexed[j + 1].v === indexed[i].v) j += 1;
    const avg = (i + 1 + j + 1) / 2; // 平局占 (1..n) 的平均秩
    for (let k = i; k <= j; k += 1) ranks[indexed[k].i] = avg;
    i = j + 1;
  }
  return ranks;
}

/** Spearman ρ（平局用平均秩；n<2 时返回 NaN；长度不等抛错） */
export function spearman(xs: readonly number[], ys: readonly number[]): number {
  if (xs.length !== ys.length) {
    throw new Error(`spearman 需要等长序列（收到 ${xs.length} 与 ${ys.length}）`);
  }
  const n = xs.length;
  if (n < 2) return Number.NaN;
  const rx = averageRank(xs);
  const ry = averageRank(ys);
  const mx = mean(rx);
  const my = mean(ry);
  let cov = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = rx[i] - mx;
    const dy = ry[i] - my;
    cov += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  const denom = Math.sqrt(vx * vy);
  return denom === 0 ? Number.NaN : cov / denom;
}

/** perturb 一致性口径（决策 4：只罚退化不奖增益）：1 − mean(低于 base 的达成率落差) */
export function perturbConsistency(base: number, variantRates: readonly number[]): number {
  if (!Array.isArray(variantRates) || variantRates.length === 0) return 1;
  const drops = variantRates.map((v) => Math.max(0, base - v));
  return clamp01(1 - drops.reduce((a, b) => a + b, 0) / variantRates.length);
}

// ── 内部工具 ────────────────────────────────────────────────────────

/** 整体→组件归因条目（share = delta / Σpositive delta） */
export interface ComponentAttribution {
  ref: string; // `<layer>:<id>`，如 skill:recipe-weights
  layer: AgentLayerKind;
  delta: number; // score′ − score0（提档 1.0 重跑相对 base）
  share: number; // delta / Σdelta（全 0 时为 0）
}

/** 分层 ref 后缀映射（与 agent-model EVAL_TUNABLE_REFS 词汇表一致的唯一定义，避免循环 import） */
const LAYER_SUFFIX: Record<AgentLayerKind, string> = {
  orchestration: "plan-order",
  prompt: "constraint-clarity",
  context: "window",
  tools: "param-order",
  skill: "recipe-weights",
};

function tunableSuffix(layer: AgentLayerKind): string {
  return LAYER_SUFFIX[layer];
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

function mean(values: readonly number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/** 浮点稳定到 6 位（避免 delta 的 FP 抖动破坏确定性排序） */
function round6(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

/** 按 delta 填 share（Σdelta>0 时 share=delta/Σdelta），再按 share 降序、ref 字典序破序 */
function finalizeAttribution(atts: ComponentAttribution[], totalPositiveDelta: number): ComponentAttribution[] {
  const total = totalPositiveDelta > 0 ? totalPositiveDelta : 0;
  const withShare = atts.map((a) => ({ ...a, share: total > 0 ? round6(a.delta / total) : 0 }));
  withShare.sort((a, b) => b.share - a.share || a.ref.localeCompare(b.ref));
  return withShare;
}
