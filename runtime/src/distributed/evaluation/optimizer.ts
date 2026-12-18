/** 可控自进化 AgentOptimizer（u-e31 W10/W11）。
 *
 * 镜像 DiagnosisEvolver（u-e30 V10）的结构：strategy / step / run / outcome，
 * 学习对象是 Agent 自身 tunables（编排/Prompt/上下文/工具/Skill 五层组件），
 * 不改既有 evolver 一行代码：
 * - `coldStart()`：策略 = agent 原 tunables（冷启动值，rounds=0）；
 * - 每轮 `evaluate` 跑套件：对每个**未全对**的用例做 ablation 归因（复用 quality.ts，
 *   机器自证哪个 tunable 提档能改善该用例，即「结论 culprit」），并以用例级 groundTruth
 *   标注经验 outcome（concluded === gt.culprit → correct，否则 wrong；clean 用例无 gt，
 *   归因结论自证为 correct）；
 * - `step`：**正确经验命中 tunable +lr**（修复被正确识别的薄弱组件）；**错误经验**
 *   负责方向（误判 culprit）−lr、groundTruth 方向 +lr——只在归因错判时发生，纠偏防震荡；
 * - 学习闭环：薄弱组件逐轮 +lr 越过用例 need 后该用例转全对，经验消失 → composite 上升，
 *   noRegression（每轮 ≥ 上轮 − tolerance）由「tunable 只升不降」保证单调；
 * - W11：同 agent `repeatSeeds≥5` 个派生 seed 独立 run()，对 final composite 取
 *   cv = std/mean（确定性执行 → 各 seed 一致 → cv 极小）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { deriveSeed } from "../determinism.ts";
import { clampTunable, withTunableValues } from "./agent-model.ts";
import type { EvaluableAgent } from "./agent-model.ts";
import type { EvalCase } from "./eval-case.ts";
import { ablationCase, aggregateSuite, composite, evaluateCaseMetric, topCulprit } from "./quality.ts";

/** 自进化策略快照 */
export interface AgentEvolverStrategy {
  /** ref → 0-1 组件取值（冷启动 = agent 原 tunables） */
  tunableValues: Record<string, number>;
  /** 已进行轮次 */
  rounds: number;
}

/** 自优化结果（质量提升 / 无退化 / 重复优化 CV） */
export interface AgentEvolutionOutcome {
  /** 实际评估轮数（含冷启动） */
  rounds: number;
  /** 每轮 suite composite（收敛曲线，冷启动在前） */
  qualitySeries: number[];
  /** (evolved − cold) / cold ×100（指标：自优化后综合质量提升） */
  improvePct: number;
  /** 同 agent ≥5 seed 重复优化 final composite 变异系数（std/mean） */
  cv: number;
  /** 每轮 ≥ 上轮 − tolerance（无显著退化） */
  noRegression: boolean;
}

/** 单条自优化经验（由 evaluate 沉淀、step 消费；round 排序、归因结论 + gt 方向） */
export interface AgentExperience {
  id: string; // `aexp:<caseId>:<round>`
  caseId: string;
  round: number;
  /** 归因结论 ref（ablation top-1；机器自证需提档的组件） */
  ref: string;
  /** 用例 groundTruth.culprit（clean 用例为空串，归因自证 correct） */
  gtRef: string;
  outcome: "correct" | "wrong";
}

/** 自优化默认值（决策 5：对齐 evolver；§7.5） */
export const OPTIMIZER_DEFAULTS = {
  /** 固定学习步长 */
  lr: 0.1,
  /** 最大轮次 */
  maxRounds: 10,
  /** 无退化容忍（3pp） */
  noRegressionTolerance: 0.03,
  /** 重复优化次数（同 agent 各 seed 独立 run()，指标 CV） */
  repeatSeeds: 5,
} as const;

/**
 * 重复优化派生 seed（唯一定义处；runner.evalEvolve 复用）。
 * QA P2 接线后 consistency 依赖扰动集（变体幅度由 seed 派生），冷启动 composite 必须与
 * 优化器首轮取同一 seed 口径，否则 `coldComposite` 与 `qualitySeries[0]` 会出现口径漂移。
 */
export function optimizerRepSeed(seed: number, agentId: string, rep: number): number {
  return deriveSeed(seed, `evalopt-rep:${agentId}:${rep}`);
}

/** 单轮评估结果（quality + 沉淀的经验） */
interface RoundEvaluation {
  quality: number;
  experiences: AgentExperience[];
}

/** Agent 可控自进化器（确定性） */
export class AgentOptimizer {
  private readonly agent: EvaluableAgent;
  private readonly suite: readonly EvalCase[];
  private readonly seed: number;
  private readonly lr: number;
  private readonly maxRounds: number;
  private readonly noRegressionTolerance: number;
  private readonly repeatSeeds: number;
  /** round → 该轮沉淀的经验（step 消费；跨 rep 覆盖不影响主序列已捕获的快照） */
  private readonly roundExperiences = new Map<number, AgentExperience[]>();

  constructor(opts: {
    agent: EvaluableAgent;
    suite: EvalCase[];
    seed: number;
    lr?: number;
    maxRounds?: number;
    noRegressionTolerance?: number;
    repeatSeeds?: number;
  }) {
    if (!Array.isArray(opts.agent.tunables) || opts.agent.tunables.length === 0) {
      throw new Error("AgentOptimizer 需要 agent 含非空 tunables");
    }
    if (!Array.isArray(opts.suite) || opts.suite.length === 0) {
      throw new Error("AgentOptimizer 需要 suite 形如非空 EvalCase[]");
    }
    if (!Number.isInteger(opts.seed) || opts.seed < 0) {
      throw new Error(`AgentOptimizer 需要 seed 形如非负整数（收到：${String(opts.seed)}）`);
    }
    const lr = opts.lr ?? OPTIMIZER_DEFAULTS.lr;
    if (!Number.isFinite(lr) || lr <= 0) {
      throw new Error(`AgentOptimizer 需要 lr 形如正数（收到：${String(lr)}）`);
    }
    const maxRounds = opts.maxRounds ?? OPTIMIZER_DEFAULTS.maxRounds;
    if (!Number.isInteger(maxRounds) || maxRounds <= 0) {
      throw new Error(`AgentOptimizer 需要 maxRounds 形如正整数（收到：${String(maxRounds)}）`);
    }
    const tol = opts.noRegressionTolerance ?? OPTIMIZER_DEFAULTS.noRegressionTolerance;
    if (!Number.isFinite(tol) || tol < 0) {
      throw new Error(`AgentOptimizer 需要 noRegressionTolerance 形如非负数（收到：${String(tol)}）`);
    }
    const repeatSeeds = opts.repeatSeeds ?? OPTIMIZER_DEFAULTS.repeatSeeds;
    if (!Number.isInteger(repeatSeeds) || repeatSeeds <= 0) {
      throw new Error(`AgentOptimizer 需要 repeatSeeds 形如正整数（收到：${String(repeatSeeds)}）`);
    }
    this.agent = opts.agent;
    this.suite = opts.suite;
    this.seed = opts.seed;
    this.lr = lr;
    this.maxRounds = maxRounds;
    this.noRegressionTolerance = tol;
    this.repeatSeeds = repeatSeeds;
  }

  /** 冷启动策略：agent 原 tunables（rounds=0） */
  coldStart(): AgentEvolverStrategy {
    const tunableValues: Record<string, number> = {};
    for (const t of this.agent.tunables) tunableValues[t.ref] = t.value;
    return { tunableValues, rounds: 0 };
  }

  /**
   * 按上一轮沉淀经验（round === strategy.rounds）更新 tunable 取值（确定性 ±lr）：
   * - 正确经验：命中 tunable（归因结论 == gt 或 clean 自证）→ +lr（修复薄弱组件）；
   * - 错误经验：归因误判方向（ref）−lr，groundTruth 方向（gtRef）→ +lr（纠偏防震荡）；
   * 同一经验内同 ref 只作用一次；取值收敛于组件 bounds（clamp）。
   */
  step(strategy: AgentEvolverStrategy): AgentEvolverStrategy {
    if (strategy === undefined || strategy === null || typeof strategy !== "object") {
      throw new Error("AgentOptimizer.step 需要 strategy 形如 AgentEvolverStrategy");
    }
    const experiences = this.roundExperiences.get(strategy.rounds) ?? [];
    const deltas = experienceDeltas(experiences, this.lr);
    const tunableValues: Record<string, number> = {};
    for (const t of this.agent.tunables) {
      const prev = strategy.tunableValues[t.ref] ?? t.value;
      const delta = deltas[t.ref] ?? 0;
      const next = prev + delta;
      // clamp 到组件自身 bounds（默认 [0.1, 1.0]；收敛于 bounds 内）
      const min = t.bounds[0];
      const max = t.bounds[1];
      tunableValues[t.ref] = round6(Math.min(max, Math.max(min, next)));
    }
    return { tunableValues, rounds: strategy.rounds + 1 };
  }

  /**
   * 自优化主循环：单 seed 优化 → 计算 repeatSeeds 个派生 seed 的独立 run() final composite
   * 变异系数。收敛 = 该轮无未全对用例（经验为空）或跑满 maxRounds；noRegression 每轮校验。
   */
  run(): { series: AgentEvolverStrategy[]; outcome: AgentEvolutionOutcome } {
    const finals: number[] = [];
    let primary: { series: AgentEvolverStrategy[]; qualitySeries: number[] } | null = null;

    for (let rep = 0; rep < this.repeatSeeds; rep++) {
      const repSeed = optimizerRepSeed(this.seed, this.agent.id, rep);
      const res = this.optimizeOnce(repSeed);
      finals.push(res.qualitySeries[res.qualitySeries.length - 1]);
      if (rep === 0) primary = res;
    }
    if (primary === null) throw new Error("AgentOptimizer.run 内部错误：主序列缺失");

    const qualitySeries = primary.qualitySeries;
    const cold = qualitySeries[0];
    const evolved = qualitySeries[qualitySeries.length - 1];
    const outcome: AgentEvolutionOutcome = {
      rounds: qualitySeries.length,
      qualitySeries,
      improvePct: cold > 0 ? round6(((evolved - cold) / cold) * 100) : 0,
      cv: this.computeCV(finals),
      noRegression: this.checkNoRegression(qualitySeries),
    };
    return { series: primary.series, outcome };
  }

  /** 种子（确定性约定位） */
  seedValue(): number {
    return this.seed;
  }

  /** 单 seed 全优化：冷启动评估 → step 更新 → 再评估，直到全对收敛或 maxRounds */
  private optimizeOnce(seed: number): { series: AgentEvolverStrategy[]; qualitySeries: number[] } {
    const series: AgentEvolverStrategy[] = [];
    const qualitySeries: number[] = [];

    let strategy = this.coldStart();
    series.push(strategy);
    let res = this.evaluate(strategy, seed);
    qualitySeries.push(res.quality);
    this.roundExperiences.set(strategy.rounds, res.experiences);

    // 收敛：本轮经验为空 = 无未全对用例（薄弱组件已全部越过 need）
    if (res.experiences.length > 0) {
      for (let i = 1; i < this.maxRounds; i++) {
        strategy = this.step(strategy);
        series.push(strategy);
        res = this.evaluate(strategy, seed);
        qualitySeries.push(res.quality);
        this.roundExperiences.set(strategy.rounds, res.experiences);
        if (res.experiences.length === 0) break; // 全部用例通过 → 收敛
      }
    }

    return { series, qualitySeries };
  }

  /** 单轮评估：全套件确定性执行（consistency 真实口径，QA P2）+ ablation 归因沉淀经验 → suite composite */
  private evaluate(strategy: AgentEvolverStrategy, seed: number): RoundEvaluation {
    const agent = withTunableValues(this.agent, strategy.tunableValues);
    const metrics = [];
    const experiences: AgentExperience[] = [];
    const round = strategy.rounds;

    for (const c of this.suite) {
      // 与 runner.runCaseMetric 共用 quality.evaluateCaseMetric：base + 4 perturb 变体 →
      // 真实 consistency 参与 composite（qualitySeries 与 runEvalSuite 的 suite.composite 等值）
      const metric = evaluateCaseMetric(agent, c, seed);
      metrics.push(metric);

      // correctness===1 ⟺ matched==total（且 fatalError 必伴随失败 query → 也已被排除），等价于原 fullyPassed
      const fullyPassed = metric.correctness === 1;
      if (fullyPassed) continue; // 已全对 → 无学习信号

      // 机器自证归因：提档哪个组件能改善该用例（不改 groundTruth 明文读取）
      const variantSeed = deriveSeed(seed, `evalopt:${this.agent.id}:${c.id}:${round}`);
      const atts = ablationCase(agent, c, variantSeed);
      const ref = topCulprit(atts);
      const gtRef = c.groundTruth.culprit;
      // gt 为空（clean 用例）→ 归因自证 correct；seeded → 与 gt 比对判 correct/wrong
      const outcome: "correct" | "wrong" = gtRef === "" || ref === gtRef ? "correct" : "wrong";
      experiences.push({
        id: `aexp:${c.id}:${round}`,
        caseId: c.id,
        round,
        ref,
        gtRef,
        outcome,
      });
    }

    const suiteMetric = aggregateSuite(metrics);
    return { quality: composite(suiteMetric), experiences };
  }

  /** CV：repeatSeeds 个 final composite 的 std/mean（mean=0 视为一致，cv=0） */
  private computeCV(finals: number[]): number {
    const mean = finals.reduce((a, b) => a + b, 0) / finals.length;
    if (mean === 0) return 0;
    const variance = finals.reduce((a, b) => a + (b - mean) ** 2, 0) / finals.length;
    return round6(Math.sqrt(variance) / mean);
  }

  /** 无退化：每轮 ≥ 上轮 − tolerance */
  private checkNoRegression(qualitySeries: number[]): boolean {
    for (let i = 1; i < qualitySeries.length; i++) {
      if (qualitySeries[i] < qualitySeries[i - 1] - this.noRegressionTolerance) return false;
    }
    return true;
  }
}

/** 经验 → 逐 ref 更新量（纯函数；供 step 与单测复用）：
 *  correct → ref +lr；wrong → ref −lr（误判方向）+ gtRef +lr（groundTruth 方向）。 */
export function experienceDeltas(experiences: readonly AgentExperience[], lr: number): Record<string, number> {
  if (!Array.isArray(experiences)) {
    throw new Error("experienceDeltas 需要 experiences 形如 AgentExperience[]");
  }
  if (!Number.isFinite(lr) || lr <= 0) {
    throw new Error(`experienceDeltas 需要 lr 形如正数（收到：${String(lr)}）`);
  }
  const deltas: Record<string, number> = {};
  const bump = (ref: string, delta: number): void => {
    if (ref === "") return; // clean 用例无 gt 方向
    deltas[ref] = round6((deltas[ref] ?? 0) + delta);
  };
  for (const e of experiences) {
    if (e.outcome === "correct") {
      bump(e.ref, lr);
    } else {
      bump(e.ref, -lr); // 错误方向 −lr
      bump(e.gtRef, lr); // groundTruth 方向 +lr
    }
  }
  return deltas;
}

/** 浮点稳定到 6 位（避免 FP 抖动破坏确定性比较/排序） */
function round6(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}
