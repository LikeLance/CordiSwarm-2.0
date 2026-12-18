/** 评测报告组装 + snake_case 落盘形态 + 纯函数（u-e31 W12）。
 *
 * - EvalReport（camelCase 内存形态）↔ EvalReportJson（snake_case，落盘 eval-report.json，
 *   audit `eval-metrics` 数据源），字段与设计 §7.9 一一对应；
 * - 纯函数（可独立单测，口径见设计 §7.5/§6）：improvePct / cv / noRegression /
 *   reductionPct / spearman（spearman 复用 quality.ts 的带平局实现）/ GOLD_ORACLE 声明特征分；
 * - 金标 oracle 口径（设计 §1.5）：`goldOracleScore` 按「声明特征」——tunables 均衡均值（权重 6）、
 *   模型档声明能力（model-a 1.0 / model-b 0.8，权重 2）、框架档声明顺序性
 *   （framework-x 1.0 / framework-y 0.9，权重 1）——给每候选一个确定性参考分；
 *   评测侧「实测复合质量序」与之独立计算 spearman_oracle（报告注明 oracle="gold-oracle-rubric"，
 *   任何对比文案不出现「人工标注」字样）；
 * - generated_at 由 seed 派生（确定性），不触碰真实时钟。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { fnv1aHex } from "../determinism.ts";
import type { EvaluableAgent } from "./agent-model.ts";
import type { EvalScenarioId } from "./agent-model.ts";
import type { EvalCaseKind } from "./eval-case.ts";
import { spearman } from "./quality.ts";
import type { ComponentAttribution, SuiteMetric } from "./quality.ts";

// ── 内存形态（camelCase）──

/** 单用例报告行 */
export interface EvalCaseRow {
  caseId: string;
  scenario: EvalScenarioId;
  kind: EvalCaseKind;
  /** 该用例实测全对（correctness=1 且 reliability=1） */
  passed: boolean;
  composite: number;
}

/** 套件聚合摘要 */
export interface SuiteAggregate {
  totalCases: number;
  totalRuns: number;
  composite: number;
}

/** 评测报告（camelCase 内存形态；落盘转 snake_case） */
export interface EvalReport {
  generatedAt: string;
  scenario: string; // "swarm-closed-loop+pipeline-inference"
  seed: number;
  suite: SuiteAggregate;
  fiveDim: SuiteMetric;
  spearmanOracle: { rho: number; n: number; oracle: string };
  attribution: ComponentAttribution[];
  componentIdentification: { accuracy: number };
  rootAttribution: { accuracy: number };
  drift: { total: number; accuracy: number; falsePositiveRate: number; confusion: Record<string, Record<string, number>> };
  evolution: {
    rounds: number;
    qualitySeries: number[];
    improvePct: number;
    cv: number;
    noRegression: boolean;
  };
  repeats: { count: number; compositeCv: number };
  manualEffort: { baselineManualSteps: number; manualSteps: number; reductionPct: number };
  cases: EvalCaseRow[];
}

// ── snake_case 落盘形态（audit eval-metrics 数据源，与设计 §7.9 一致）──

export interface EvalReportJson {
  scenario: string;
  generated_at: string;
  seed: number;
  dimension_count: number;
  dimensions: string[];
  suite: { total_cases: number; total_runs: number; composite: number };
  five_dim: { correctness: number; reliability: number; consistency: number; resource: number; roi: number };
  spearman_oracle: { rho: number; n: number; oracle: string };
  attribution: Array<{ ref: string; layer: string; delta: number; share: number }>;
  component_identification: { accuracy: number };
  root_attribution: { accuracy: number };
  drift: { total: number; accuracy: number; false_positive_rate: number; confusion: Record<string, Record<string, number>> };
  evolution: { rounds: number; quality_series: number[]; improve_pct: number; cv: number; no_regression: boolean };
  repeats: { count: number; composite_cv: number };
  manual_effort: { baseline_manual_steps: number; manual_steps: number; reduction_pct: number };
  cases: Array<{ case_id: string; scenario: string; kind: string; passed: boolean; composite: number }>;
}

// ── 纯函数（独立可单测，口径见设计 §6）──

/** 提升百分比：(evolved − cold) / cold ×100（cold ≤0 → 0，避免除零） */
export function computeImprovePct(cold: number, evolved: number): number {
  if (!Number.isFinite(cold) || !Number.isFinite(evolved)) {
    throw new Error(`computeImprovePct 需要 cold/evolved 形如有限数（收到：${String(cold)}/${String(evolved)}）`);
  }
  if (cold <= 0) return 0;
  return round6(((evolved - cold) / cold) * 100);
}

/** CV：std / mean（mean=0 视为一致 → 0） */
export function computeCv(values: readonly number[]): number {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  if (mean === 0) return 0;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
  return round6(Math.sqrt(variance) / mean);
}

/** 无退化：每轮 ≥ 上轮 − tolerance（缺省 3pp，同 DiagnosisEvolver 口径） */
export function checkNoRegression(series: readonly number[], tolerance = 0.03): boolean {
  if (!Array.isArray(series) || series.length === 0) return true;
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new Error(`checkNoRegression 需要 tolerance 形如非负数（收到：${String(tolerance)}）`);
  }
  for (let i = 1; i < series.length; i++) {
    if (series[i] < series[i - 1] - tolerance) return false;
  }
  return true;
}

/** 人工介入降幅：baseline = 全量 query 人工评分核对；manual = 评测后待人工项
 * （未归因缺陷 + 漂移误判 + 低质量/失败用例）。reductionPct = 1 − manual/baseline（基线 0 → 0）。 */
export function computeManualEffort(opts: {
  baselineManualSteps: number;
  unattributedDefects: number;
  driftMisclassified: number;
  lowQualityCases: number;
}): { baselineManualSteps: number; manualSteps: number; reductionPct: number } {
  const baseline = opts.baselineManualSteps;
  if (!Number.isInteger(baseline) || baseline < 0) {
    throw new Error(`computeManualEffort 需要 baselineManualSteps 形如非负整数（收到：${String(baseline)}）`);
  }
  const manual = opts.unattributedDefects + opts.driftMisclassified + opts.lowQualityCases;
  const reductionPct = baseline > 0 ? clamp01(round6(1 - manual / baseline)) : 0;
  return { baselineManualSteps: baseline, manualSteps: manual, reductionPct };
}

/** 确定性 generated_at（seed 派生，不触碰真实时钟） */
export function deterministicEvalGeneratedAt(seed: number, scenario: string): string {
  return `eval:${fnv1aHex(`${scenario}:${seed}`)}`;
}

/** 金标 oracle 声明特征分（设计 §1.5：声明特征与实测序独立；分数越高参考质量序越靠前） */
export function goldOracleScore(agent: EvaluableAgent): number {
  if (agent === undefined || agent === null || typeof agent !== "object") {
    throw new Error("goldOracleScore 需要 agent 形如 EvaluableAgent");
  }
  const tunableAvg = agent.tunables.reduce((s, t) => s + t.value, 0) / Math.max(1, agent.tunables.length);
  const modelF = agent.modelTier === "model-a" ? 1.0 : 0.8;
  const frameworkF = agent.frameworkTier === "framework-x" ? 1.0 : 0.9;
  return round6(6 * tunableAvg + 2 * modelF + 1 * frameworkF);
}

/** spearman_oracle 组装：实测复合质量序 vs GOLD_ORACLE 声明特征序（oracle 口径标注在字段） */
export function computeSpearmanOracle(
  pool: readonly EvaluableAgent[],
  measuredComposites: readonly number[],
): { rho: number; n: number; oracle: string } {
  if (!Array.isArray(pool) || pool.length < 2) {
    throw new Error("computeSpearmanOracle 需要 ≥2 候选的 pool");
  }
  if (pool.length !== measuredComposites.length) {
    throw new Error(`computeSpearmanOracle 需要 measuredComposites 与 pool 等长（收到 ${measuredComposites.length}/${pool.length}）`);
  }
  const oracleScores = pool.map((a) => goldOracleScore(a));
  return {
    rho: round6(spearman([...measuredComposites], oracleScores)),
    n: pool.length,
    oracle: "gold-oracle-rubric",
  };
}

// ── 组装（runner 计算中间量 → EvalReport → snake_case 落盘形态）──

/** EvalReport 输入（runner 侧计算的全部中间量；组装/转换在 report.ts 内完成，便于 W12 独立单测） */
export interface EvalReportInput {
  seed: number;
  scenario: string;
  suite: SuiteAggregate;
  fiveDim: SuiteMetric;
  cases: EvalCaseRow[];
  attribution: ComponentAttribution[];
  componentIdentificationAccuracy: number;
  rootAttributionAccuracy: number;
  drift: { total: number; accuracy: number; falsePositiveRate: number; confusion: Record<string, Record<string, number>> };
  evolution: { rounds: number; qualitySeries: number[]; improvePct: number; cv: number; noRegression: boolean };
  repeats: { count: number; compositeCv: number };
  manualEffort: { baselineManualSteps: number; manualSteps: number; reductionPct: number };
  spearmanOracle: { rho: number; n: number; oracle: string };
}

/** 组装 EvalReport（内存 camelCase 形态；字段完整性由 toEvalReportJson 落盘校验） */
export function assembleEvalReport(input: EvalReportInput): EvalReport {
  if (input === undefined || input === null || typeof input !== "object") {
    throw new Error("assembleEvalReport 需要 input 形如 EvalReportInput");
  }
  return {
    generatedAt: deterministicEvalGeneratedAt(input.seed, input.scenario),
    scenario: input.scenario,
    seed: input.seed,
    suite: { ...input.suite },
    fiveDim: { ...input.fiveDim },
    spearmanOracle: { ...input.spearmanOracle },
    attribution: input.attribution.map((a) => ({ ...a })),
    componentIdentification: { accuracy: input.componentIdentificationAccuracy },
    rootAttribution: { accuracy: input.rootAttributionAccuracy },
    drift: { ...input.drift, confusion: JSON.parse(JSON.stringify(input.drift.confusion)) as Record<string, Record<string, number>> },
    evolution: { ...input.evolution, qualitySeries: [...input.evolution.qualitySeries] },
    repeats: { ...input.repeats },
    manualEffort: { ...input.manualEffort },
    cases: input.cases.map((c) => ({ ...c })),
  };
}

/** 报告转 snake_case 落盘形态（eval-report.json；audit eval-metrics 数据源） */
export function toEvalReportJson(report: EvalReport): EvalReportJson {
  if (report === undefined || report === null || typeof report !== "object") {
    throw new Error("toEvalReportJson 需要 report 形如 EvalReport");
  }
  return {
    scenario: report.scenario,
    generated_at: report.generatedAt,
    seed: report.seed,
    dimension_count: 5,
    dimensions: ["correctness", "reliability", "consistency", "resource", "roi"],
    suite: { total_cases: report.suite.totalCases, total_runs: report.suite.totalRuns, composite: report.suite.composite },
    five_dim: { ...report.fiveDim },
    spearman_oracle: { ...report.spearmanOracle },
    attribution: report.attribution.map((a) => ({ ref: a.ref, layer: a.layer, delta: a.delta, share: a.share })),
    component_identification: { accuracy: report.componentIdentification.accuracy },
    root_attribution: { accuracy: report.rootAttribution.accuracy },
    drift: {
      total: report.drift.total,
      accuracy: report.drift.accuracy,
      false_positive_rate: report.drift.falsePositiveRate,
      confusion: report.drift.confusion,
    },
    evolution: {
      rounds: report.evolution.rounds,
      quality_series: report.evolution.qualitySeries,
      improve_pct: report.evolution.improvePct,
      cv: report.evolution.cv,
      no_regression: report.evolution.noRegression,
    },
    repeats: { count: report.repeats.count, composite_cv: report.repeats.compositeCv },
    manual_effort: {
      baseline_manual_steps: report.manualEffort.baselineManualSteps,
      manual_steps: report.manualEffort.manualSteps,
      reduction_pct: report.manualEffort.reductionPct,
    },
    cases: report.cases.map((c) => ({
      case_id: c.caseId,
      scenario: c.scenario,
      kind: c.kind,
      passed: c.passed,
      composite: c.composite,
    })),
  };
}

// ── 内部工具 ──

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

/** 浮点稳定到 6 位 */
function round6(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}
