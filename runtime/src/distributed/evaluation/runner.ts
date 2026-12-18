/** 评测全链路顶层入口（u-e31 W13）：冷启动矩阵 + 归因 + 漂移矩阵 + 优化闭环 + 进化后矩阵。
 *
 * - `runEvalSuite(opts)`：seed 派生确定性执行——
 *   1) 冷启动矩阵：候选池（6）× 全库（12）逐用例确定性执行 → 每候选 composite
 *      （与 GOLD_ORACLE 声明特征序独立计算 spearman_oracle）；
 *   2) 归因与识别：参考 agent（场景 A model-a×framework-x）对 seeded 用例做
 *      ablation 分层归因 + 既有诊断根因分类（component_identification / root_attribution）；
 *   3) 漂移矩阵：DriftDetector.runMatrix（2×2 档位组合 × 正/反例 → accuracy/fp/confusion）；
 *   4) 优化闭环：AgentOptimizer 对参考 agent × 全库自进化（±lr 收敛 / repeatSeeds≥5 重复优化）；
 *   5) 进化后矩阵：最终策略重评全套件 → suite.composite / five_dim / cases[]；
 *   6) 组装 EvalReport（camelCase）→ 落盘 eval-report.json（snake_case，audit eval-metrics 数据源）。
 *
 * - `evalSuiteMatrix(opts)`：冷启动候选池矩阵视图（cluster.eval_suite 数据源）——
 *   逐候选 composite + 池级五维聚合 + 归因/识别（无进化环节）。
 *
 * - manual_effort（设计 §6）：baseline = 全库 query 数（人工逐条评分核对的基线工作量）；
 *   manual = 未归因缺陷 + 漂移误判 + 进化后低质量/失败用例（全自动管线留给人工的残余项）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes；
 * 同 seed 两次 runEvalSuite / evalSuiteMatrix 产出完全一致（可复现黄金）。
 */

import path from "node:path";
import { loadConfig } from "../../config.ts";
import { writeJsonAtomic } from "../../shared/json-store.ts";
import { buildEvaluableAgents, withTunableValues } from "./agent-model.ts";
import type { EvaluableAgent, FrameworkTier, ModelTier } from "./agent-model.ts";
import { EVAL_CASE_LIBRARY, seededCases } from "./eval-case.ts";
import type { EvalCase } from "./eval-case.ts";
import {
  ablationAttribution,
  aggregateSuite,
  componentIdentificationAccuracy,
  composite,
  evaluateCaseMetric,
  rootAttributionAccuracy,
} from "./quality.ts";
import type { CaseMetric, ComponentAttribution, SuiteMetric } from "./quality.ts";
import { DriftDetector } from "./drift.ts";
import type { DriftMatrixResult } from "./drift.ts";
import { AgentOptimizer, OPTIMIZER_DEFAULTS, optimizerRepSeed } from "./optimizer.ts";
import {
  assembleEvalReport,
  computeManualEffort,
  computeSpearmanOracle,
  toEvalReportJson,
} from "./report.ts";
import type { EvalCaseRow, EvalReportInput } from "./report.ts";
import type { EvalReportJson } from "./report.ts";

/** runEvalSuite 缺省顶层 seed（与 EVAL_SEED 一致，黄金/CLI/测试共用） */
export const EVAL_RUN_SEED = 20261007;

/**
 * 单用例评测（consistency 真实接线；确定性：variantSeed/变体均由 seed 派生）。
 * 统一入口：poolColdStart / evalEvolve / runEvalSuite 的进化后矩阵全部经此函数，
 * 与 `AgentOptimizer.evaluate`（optimizer.ts）共用 quality.evaluateCaseMetric →
 * suite.composite / five_dim.consistency / qualitySeries 三处等值（QA P2 口径）。
 */
function runCaseMetric(agent: EvaluableAgent, c: EvalCase, seed: number): CaseMetric {
  return evaluateCaseMetric(agent, c, seed);
}

/** 候选池冷启动矩阵中间量（runEvalSuite 与 evalSuiteMatrix 共享，避免重复计算） */
interface PoolColdStart {
  pool: EvaluableAgent[];
  scout: EvaluableAgent;
  library: EvalCase[];
  poolComposites: number[];
  poolSuite: SuiteMetric;
  attribution: ComponentAttribution[];
  idAccuracy: number;
  rootAccuracy: number;
}

/** 池级冷启动矩阵（确定性；候选池 × 全库逐用例执行 + 参考 agent 归因/识别） */
function poolColdStart(seed: number): PoolColdStart {
  const pool = buildEvaluableAgents(seed);
  const scout = pool.find((a) => a.id === "evalagent:swarm-closed-loop:0");
  if (scout === undefined) throw new Error("runEvalSuite 缺少场景 A 参考 agent（evalagent:swarm-closed-loop:0）");
  const library = [...EVAL_CASE_LIBRARY];
  const seeded = seededCases();

  const perAgent = pool.map((a) => ({ agent: a, metrics: library.map((c) => runCaseMetric(a, c, seed)) }));
  const poolComposites = perAgent.map((x) => composite(aggregateSuite(x.metrics)));
  const poolSuite = aggregateSuite(perAgent.flatMap((x) => x.metrics));
  const attribution = ablationAttribution(scout, library, seed);
  const idAccuracy = componentIdentificationAccuracy(scout, seeded, seed);
  const rootAccuracy = rootAttributionAccuracy(scout, seeded, seed);
  return { pool, scout, library, poolComposites, poolSuite, attribution, idAccuracy, rootAccuracy };
}

/** 冷启动候选池矩阵视图（cluster.eval_suite 数据源；无进化环节的评测矩阵） */
export interface EvalSuiteAgentRow {
  agentId: string;
  label: string;
  modelTier: ModelTier;
  frameworkTier: FrameworkTier;
  /** 该候选在全库上的冷启动 composite */
  composite: number;
}

export interface EvalSuiteMatrix {
  seed: number;
  scenario: string;
  agents: EvalSuiteAgentRow[];
  suite: { totalCases: number; totalRuns: number; composite: number };
  fiveDim: SuiteMetric;
  attribution: ComponentAttribution[];
  componentIdentification: { accuracy: number };
  rootAttribution: { accuracy: number };
  spearmanOracle: { rho: number; n: number; oracle: string };
}

/** 冷启动候选池矩阵（确定性） */
export function evalSuiteMatrix(opts?: { seed?: number }): EvalSuiteMatrix {
  const seed = opts?.seed ?? EVAL_RUN_SEED;
  if (!Number.isInteger(seed) || seed < 0) {
    throw new Error(`evalSuiteMatrix 需要 seed 形如非负整数（收到：${String(seed)}）`);
  }
  const { pool, library, poolComposites, poolSuite, attribution, idAccuracy, rootAccuracy } = poolColdStart(seed);
  return {
    seed,
    scenario: "swarm-closed-loop+pipeline-inference",
    agents: pool.map((a, i) => ({
      agentId: a.id,
      label: a.label,
      modelTier: a.modelTier,
      frameworkTier: a.frameworkTier,
      composite: poolComposites[i],
    })),
    suite: { totalCases: library.length, totalRuns: library.length * pool.length, composite: composite(poolSuite) },
    fiveDim: poolSuite,
    attribution,
    componentIdentification: { accuracy: idAccuracy },
    rootAttribution: { accuracy: rootAccuracy },
    spearmanOracle: computeSpearmanOracle(pool, poolComposites),
  };
}

/** 漂移矩阵单独入口（cluster.drift_run 数据源；与 eval-report 内 drift 段同口径） */
export function evalDriftRun(opts?: { seed?: number }): { seed: number; drift: DriftMatrixResult } {
  const seed = opts?.seed ?? EVAL_RUN_SEED;
  if (!Number.isInteger(seed) || seed < 0) {
    throw new Error(`evalDriftRun 需要 seed 形如非负整数（收到：${String(seed)}）`);
  }
  return { seed, drift: new DriftDetector(seed).runMatrix() };
}

/** 优化闭环单独视图（cluster.eval_evolve 数据源；复用 runEvalSuite 的参考 agent × 全库自进化） */
export interface EvalEvolutionView {
  seed: number;
  agentId: string;
  /** 参考 agent 冷启动 composite（进化前） */
  coldComposite: number;
  /** 最终策略全库 composite（进化后） */
  evolvedComposite: number;
  rounds: number;
  qualitySeries: number[];
  improvePct: number;
  cv: number;
  noRegression: boolean;
}

/** 参考 agent 自进化闭环（确定性；供 cluster.eval_evolve 单独调用） */
export function evalEvolve(opts?: { seed?: number; rounds?: number }): EvalEvolutionView {
  const seed = opts?.seed ?? EVAL_RUN_SEED;
  if (!Number.isInteger(seed) || seed < 0) {
    throw new Error(`evalEvolve 需要 seed 形如非负整数（收到：${String(seed)}）`);
  }
  const maxRounds = opts?.rounds;
  if (maxRounds !== undefined && (!Number.isInteger(maxRounds) || maxRounds <= 0)) {
    throw new Error(`evalEvolve 需要 rounds 形如正整数（收到：${String(maxRounds)}）`);
  }
  const { scout, library } = poolColdStart(seed);
  // 冷启动 composite 取优化器首轮同口径（rep=0 派生 seed）：QA P2 接线后 consistency 依赖
  // 扰动集（变体幅度随 seed 派生），主 seed 与 rep seed 的变体不同 → 同口径才与 qualitySeries[0] 自洽
  const coldComposite = composite(aggregateSuite(library.map((c) => runCaseMetric(scout, c, optimizerRepSeed(seed, scout.id, 0)))));
  const optimizer = new AgentOptimizer({ agent: scout, suite: library, seed, maxRounds });
  const { series, outcome } = optimizer.run();
  const finalStrategy = series[series.length - 1];
  const evolvedAgent = withTunableValues(scout, finalStrategy.tunableValues);
  const evolvedComposite = composite(aggregateSuite(library.map((c) => runCaseMetric(evolvedAgent, c, seed))));
  return {
    seed,
    agentId: scout.id,
    coldComposite: round6(coldComposite),
    evolvedComposite: round6(evolvedComposite),
    rounds: outcome.rounds,
    qualitySeries: outcome.qualitySeries,
    improvePct: outcome.improvePct,
    cv: outcome.cv,
    noRegression: outcome.noRegression,
  };
}

/**
 * 顶层评测运行：冷启动矩阵 → 归因/漂移 → 优化闭环 → 进化后矩阵 → 落盘 eval-report.json。
 * 返回 snake_case JSON（落盘内容）；同时写入 `runtime/reports/eval-report.json`。
 */
export function runEvalSuite(opts?: { seed?: number; rounds?: number; outDir?: string }): EvalReportJson {
  const seed = opts?.seed ?? EVAL_RUN_SEED;
  if (!Number.isInteger(seed) || seed < 0) {
    throw new Error(`runEvalSuite 需要 seed 形如非负整数（收到：${String(seed)}）`);
  }
  const maxRounds = opts?.rounds;
  if (maxRounds !== undefined && (!Number.isInteger(maxRounds) || maxRounds <= 0)) {
    throw new Error(`runEvalSuite 需要 rounds 形如正整数（收到：${String(maxRounds)}）`);
  }

  const { pool, scout, library, poolComposites, attribution, idAccuracy, rootAccuracy } = poolColdStart(seed);

  // 3) 漂移矩阵（2×2 档位组合 × 正/反例种子集）
  const drift = new DriftDetector(seed).runMatrix();

  // 4) 优化闭环（参考 agent × 全库自进化；repeatSeeds≥5 重复优化 → composite_cv）
  const optimizer = new AgentOptimizer({ agent: scout, suite: library, seed, maxRounds });
  const { series, outcome } = optimizer.run();
  const finalStrategy = series[series.length - 1];

  // 5) 进化后矩阵：最终策略重评全套件 → five_dim / suite.composite / cases[]
  const evolvedAgent = withTunableValues(scout, finalStrategy.tunableValues);
  const evolvedMetrics = library.map((c) => runCaseMetric(evolvedAgent, c, seed));
  const suiteMetric = aggregateSuite(evolvedMetrics);
  const suiteComposite = composite(suiteMetric);
  const rows: EvalCaseRow[] = evolvedMetrics.map((m, i) => {
    const c = library[i];
    return {
      caseId: c.id,
      scenario: c.scenario,
      kind: c.kind,
      passed: m.correctness === 1 && m.reliability === 1,
      composite: round6(composite(m)),
    };
  });

  // 6) 人工介入工作量：全自动管线留给人工的残余项
  const seededCount = library.filter((c) => c.groundTruth.seeded).length;
  const identifiedHits = Math.round(idAccuracy * seededCount);
  const driftHits = Math.round(drift.accuracy * drift.items.length);
  const manualEffort = computeManualEffort({
    baselineManualSteps: library.reduce((s, c) => s + c.task.queries.length, 0),
    unattributedDefects: seededCount - identifiedHits,
    driftMisclassified: drift.items.length - driftHits,
    lowQualityCases: rows.filter((r) => !r.passed).length,
  });

  const input: EvalReportInput = {
    seed,
    scenario: "swarm-closed-loop+pipeline-inference",
    suite: { totalCases: library.length, totalRuns: library.length, composite: suiteComposite },
    fiveDim: suiteMetric,
    cases: rows,
    attribution,
    componentIdentificationAccuracy: idAccuracy,
    rootAttributionAccuracy: rootAccuracy,
    drift: {
      total: drift.items.length,
      accuracy: drift.accuracy,
      falsePositiveRate: drift.falsePositiveRate,
      confusion: drift.confusion,
    },
    evolution: {
      rounds: outcome.rounds,
      qualitySeries: outcome.qualitySeries,
      improvePct: outcome.improvePct,
      cv: outcome.cv,
      noRegression: outcome.noRegression,
    },
    repeats: { count: OPTIMIZER_DEFAULTS.repeatSeeds, compositeCv: outcome.cv },
    manualEffort,
    spearmanOracle: computeSpearmanOracle(pool, poolComposites),
  };

  const report = assembleEvalReport(input);
  const json = toEvalReportJson(report);

  const outDir = opts?.outDir ?? path.join(loadConfig().repoRoot, "runtime", "reports");
  writeJsonAtomic(path.join(outDir, "eval-report.json"), json);
  return json;
}

/** 浮点稳定到 6 位 */
function round6(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}
