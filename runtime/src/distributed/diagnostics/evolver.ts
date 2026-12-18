/** 诊断策略自进化（u-e30 V10）：DiagnosisEvolver。
 *
 * 基于历史成败自动调整分类规则权重（正确 +lr、错误 -lr，lr 固定学习步长），
 * 配合「经验先验」per-fault 记忆（只信 correct 经验，检索 top-k 作为分类打分先验），
 * 驱动「越用越准、多轮收敛、无退化」：
 * - 冷启动规则对模糊对（step-timeout → skill-logic/prompt-defect、tool-error →
 *   tool-call/external-dep）偏向一侧，部分用例误分类（见 classifier.test 冷启动基线 8/12）；
 * - 每轮评估沉淀经验（与 groundTruth 机器比对 → correct|wrong），step 按经验 ±lr 更新权重；
 * - 权重翻转后模糊对收敛到正确；已记住的 fault 由 correct 先验钉住，不受全局权重翻转牵连
 *   （线性不可分用例靠 per-fault 记忆解决，避免极限环震荡）；
 * - noRegression：每轮 accuracy ≥ 上轮 − tolerance（3pp）；cv：同 faultId 派生 ≥5 个
 *   variantSeed 重复诊断，变异系数 = std/mean。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { deriveSeed } from "../determinism.ts";
import { AnomalyDetector } from "./anomaly.ts";
import type { Anomaly } from "./anomaly.ts";
import { DEFAULT_RULES, ROOT_TYPE_ORDER, RootCauseClassifier } from "./classifier.ts";
import type { ClassifierRule, RootCauseType } from "./classifier.ts";
import { computeTraceSignature, DiagnosisExperienceStore } from "./experience.ts";
import type { DiagnosisExperience } from "./experience.ts";
import type { DiagFaultSpec, TraceFixture } from "./fault-library.ts";
import { LinkTracer } from "./link-tracer.ts";

/** 自进化策略快照 */
export interface EvolverStrategy {
  /** 规则名 → 权重（自优化对象；冷启动 = DEFAULT_RULES 各权重） */
  ruleWeights: Record<string, number>;
  /** 经验检索 top-k（冷启动 0，进化后 3） */
  topK: number;
  /** 低置信根因标记阈值 */
  confidenceThreshold: number;
  /** 已进行轮次 */
  rounds: number;
}

/** 自进化结果（指标 4/5 数据源） */
export interface EvolutionOutcome {
  /** 实际评估轮数（含冷启动） */
  rounds: number;
  /** 每轮 attributionAccuracy（收敛曲线，冷启动在前） */
  accuracySeries: number[];
  /** 同一故障重复诊断 accuracy 变异系数（指标 5，std/mean） */
  cv: number;
  /** (evolved − cold) / cold ×100（指标 4） */
  improvePct: number;
  /** 每轮 ≥ 上轮 − tolerance（无显著退化） */
  noRegression: boolean;
}

/** 自进化默认值（主理人拍板：设计 §7.5） */
export const EVOLVER_DEFAULTS = {
  /** 固定学习步长 */
  lr: 0.1,
  /** 最大轮次 */
  maxRounds: 10,
  /** 无退化容忍（3pp） */
  noRegressionTolerance: 0.03,
  /** 进化后经验检索 top-k */
  topK: 3,
  /** 低置信根因标记阈值 */
  confidenceThreshold: 0.6,
  /** CV 口径：同 faultId 重复诊断次数（≥5，主理人拍板） */
  variants: 5,
  /** 经验先验单条权重（correct 经验对分类的加分） */
  priorWeight: 1,
  /** 权重更新下限 / 上限（防权重发散） */
  minWeight: 0.1,
  maxWeight: 3,
} as const;

/** 单轮评估结果（accuracy + per-fault 变体 0/1 序列，供 CV） */
interface RoundEvaluation {
  accuracy: number;
  perFault: Map<string, number[]>;
}

/** 诊断策略自进化器（确定性） */
export class DiagnosisEvolver {
  private readonly store: DiagnosisExperienceStore;
  private readonly library: readonly DiagFaultSpec[];
  private readonly seed: number;
  private readonly lr: number;
  private readonly maxRounds: number;
  private readonly noRegressionTolerance: number;
  private readonly detector: AnomalyDetector;
  private readonly tracer: LinkTracer;

  constructor(opts: {
    store: DiagnosisExperienceStore;
    library: DiagFaultSpec[];
    seed: number;
    lr?: number;
    maxRounds?: number;
    noRegressionTolerance?: number;
  }) {
    if (!(opts.store instanceof DiagnosisExperienceStore)) {
      throw new Error("DiagnosisEvolver 需要 store 形如 DiagnosisExperienceStore 实例");
    }
    if (!Array.isArray(opts.library) || opts.library.length === 0) {
      throw new Error("DiagnosisEvolver 需要 library 形如非空 DiagFaultSpec[]");
    }
    if (!Number.isInteger(opts.seed) || opts.seed < 0) {
      throw new Error(`DiagnosisEvolver 需要 seed 形如非负整数（收到：${String(opts.seed)}）`);
    }
    const lr = opts.lr ?? EVOLVER_DEFAULTS.lr;
    if (!Number.isFinite(lr) || lr <= 0) {
      throw new Error(`DiagnosisEvolver 需要 lr 形如正数（收到：${String(lr)}）`);
    }
    const maxRounds = opts.maxRounds ?? EVOLVER_DEFAULTS.maxRounds;
    if (!Number.isInteger(maxRounds) || maxRounds <= 0) {
      throw new Error(`DiagnosisEvolver 需要 maxRounds 形如正整数（收到：${String(maxRounds)}）`);
    }
    const tol = opts.noRegressionTolerance ?? EVOLVER_DEFAULTS.noRegressionTolerance;
    if (!Number.isFinite(tol) || tol < 0) {
      throw new Error(`DiagnosisEvolver 需要 noRegressionTolerance 形如非负数（收到：${String(tol)}）`);
    }
    this.store = opts.store;
    this.library = opts.library;
    this.seed = opts.seed;
    this.lr = lr;
    this.maxRounds = maxRounds;
    this.noRegressionTolerance = tol;
    this.detector = new AnomalyDetector({ seed: opts.seed });
    this.tracer = new LinkTracer();
  }

  /** 冷启动策略：DEFAULT_RULES 权重 + topK=0（无经验先验） */
  coldStart(): EvolverStrategy {
    const ruleWeights: Record<string, number> = {};
    for (const rule of DEFAULT_RULES) ruleWeights[rule.name] = rule.weight;
    return {
      ruleWeights,
      topK: 0,
      confidenceThreshold: EVOLVER_DEFAULTS.confidenceThreshold,
      rounds: 0,
    };
  }

  /**
   * 按「上一轮沉淀经验」（round === strategy.rounds）更新权重（确定性 ±lr）：
   * - 正确经验：命中规则中 target === groundTruth 者 +lr（强化正确识别）；
   * - 错误经验：贡献错误结论的规则（target === 分类结论）-lr，同时 groundTruth 方向
   *   的命中规则 +lr（鼓励正确方向）；
   * 同一规则同方向只应用一次，权重收敛于 [minWeight, maxWeight]。
   */
  step(strategy: EvolverStrategy): EvolverStrategy {
    if (strategy === undefined || strategy === null || typeof strategy !== "object") {
      throw new Error("DiagnosisEvolver.step 需要 strategy 形如 EvolverStrategy");
    }
    const groundTruthByFault = new Map(this.library.map((f) => [f.id, f.rootType]));
    const deltas = new Map<string, number>(); // 规则名 → 累积更新量
    const applied = new Set<string>(); // `expId|rule|dir` 防同一经验同一规则重复应用

    for (const exp of this.store.list().filter((e) => e.round === strategy.rounds)) {
      const gt = groundTruthByFault.get(exp.faultId);
      if (gt === undefined) continue;
      const conclType = exp.rootCauseType;
      for (const rule of this.matchedRulesOf(exp)) {
        if (exp.outcome === "correct") {
          if (rule.target !== gt) continue; // 未参与正确结论，不动
          const key = `${exp.id}|${rule.name}|+`;
          if (applied.has(key)) continue;
          applied.add(key);
          deltas.set(rule.name, (deltas.get(rule.name) ?? 0) + this.lr);
        } else {
          // 错误经验：惩罚贡献错误结论的规则，鼓励 groundTruth 方向规则
          if (rule.target === conclType) {
            const key = `${exp.id}|${rule.name}|-`;
            if (applied.has(key)) continue;
            applied.add(key);
            deltas.set(rule.name, (deltas.get(rule.name) ?? 0) - this.lr);
          }
          if (rule.target === gt) {
            const key = `${exp.id}|${rule.name}|+`;
            if (applied.has(key)) continue;
            applied.add(key);
            deltas.set(rule.name, (deltas.get(rule.name) ?? 0) + this.lr);
          }
        }
      }
    }

    const ruleWeights: Record<string, number> = {};
    for (const rule of DEFAULT_RULES) {
      const delta = deltas.get(rule.name) ?? 0;
      const next = (strategy.ruleWeights[rule.name] ?? rule.weight) + delta;
      ruleWeights[rule.name] = Math.min(
        EVOLVER_DEFAULTS.maxWeight,
        Math.max(EVOLVER_DEFAULTS.minWeight, next),
      );
    }

    const rounds = strategy.rounds + 1;
    return {
      ruleWeights,
      topK: rounds >= 1 ? EVOLVER_DEFAULTS.topK : 0,
      confidenceThreshold: strategy.confidenceThreshold,
      rounds,
    };
  }

  /**
   * 自进化主循环：冷启动评估 → step 更新权重 → 再评估，直到收敛或 maxRounds。
   * 收敛 = 连续两轮 accuracy 持平且 ≥0.95（接近全对提前终止）；否则跑满 maxRounds。
   */
  run(
    fixtureFactory: (fault: DiagFaultSpec, variantSeed: number) => TraceFixture,
    rounds?: number,
  ): { series: EvolverStrategy[]; outcome: EvolutionOutcome } {
    if (typeof fixtureFactory !== "function") {
      throw new Error("DiagnosisEvolver.run 需要 fixtureFactory 形如函数");
    }
    const maxRounds = rounds ?? this.maxRounds;
    if (!Number.isInteger(maxRounds) || maxRounds <= 0) {
      throw new Error(`DiagnosisEvolver.run 需要 rounds 形如正整数（收到：${String(maxRounds)}）`);
    }

    const series: EvolverStrategy[] = [];
    const accuracySeries: number[] = [];
    let perFault: Map<string, number[]> = new Map();

    let strategy = this.coldStart();
    series.push(strategy);
    const first = this.evaluate(strategy, fixtureFactory, strategy.rounds);
    accuracySeries.push(first.accuracy);
    perFault = first.perFault;

    for (let i = 1; i < maxRounds; i++) {
      strategy = this.step(strategy);
      series.push(strategy);
      const res = this.evaluate(strategy, fixtureFactory, strategy.rounds);
      accuracySeries.push(res.accuracy);
      perFault = res.perFault;
      // 收敛：连续两轮持平且已 ≥0.95
      if (accuracySeries.length >= 2 && accuracySeries[accuracySeries.length - 1] === accuracySeries[accuracySeries.length - 2]) {
        if (accuracySeries[accuracySeries.length - 1] >= 0.95) break;
      }
    }

    const cold = accuracySeries[0];
    const evolved = accuracySeries[accuracySeries.length - 1];
    const outcome: EvolutionOutcome = {
      rounds: accuracySeries.length,
      accuracySeries,
      cv: this.computeCV(perFault),
      improvePct: cold > 0 ? ((evolved - cold) / cold) * 100 : 0,
      noRegression: this.noRegression(accuracySeries),
    };
    return { series, outcome };
  }

  /** 种子（确定性约定位） */
  seedValue(): number {
    return this.seed;
  }

  /** 从经验诊断路径提取命中的规则 */
  private matchedRulesOf(exp: DiagnosisExperience): ClassifierRule[] {
    const byName = new Map(DEFAULT_RULES.map((r) => [r.name, r]));
    const names = new Set<string>();
    for (const p of exp.diagnosticPath) {
      if (p.startsWith("rule:")) names.add(p.slice(5));
    }
    const rules: ClassifierRule[] = [];
    for (const n of names) {
      const rule = byName.get(n);
      if (rule) rules.push(rule);
    }
    return rules;
  }

  /** 按策略权重构造分类器规则表 */
  private rulesFor(strategy: EvolverStrategy): ClassifierRule[] {
    return DEFAULT_RULES.map((r) => ({
      ...r,
      weight: strategy.ruleWeights[r.name] ?? r.weight,
    }));
  }

  /** 经验先验：只取 correct 经验（可信记忆），同类型合并为一条，权重 = priorWeight */
  private buildPriors(fixture: TraceFixture, strategy: EvolverStrategy): Array<{ type: RootCauseType; weight: number }> {
    if (strategy.topK <= 0) return [];
    const exps = this.store.retrieve(
      { signature: computeTraceSignature(fixture.spans), faultId: fixture.groundTruth.faultId },
      strategy.topK,
    );
    const priors: Array<{ type: RootCauseType; weight: number }> = [];
    const seen = new Set<string>();
    for (const e of exps) {
      if (e.outcome !== "correct") continue;
      if (seen.has(e.rootCauseType)) continue;
      seen.add(e.rootCauseType);
      priors.push({ type: e.rootCauseType, weight: EVOLVER_DEFAULTS.priorWeight });
    }
    return priors;
  }

  /** 单轮评估：全库 × variants 次诊断（检测→追踪→检索先验→分类），沉淀经验，返回 accuracy 与 per-fault 序列 */
  private evaluate(strategy: EvolverStrategy, fixtureFactory: (fault: DiagFaultSpec, variantSeed: number) => TraceFixture, round: number): RoundEvaluation {
    const classifier = new RootCauseClassifier({ rules: this.rulesFor(strategy), seed: this.seed });
    const perFault = new Map<string, number[]>();
    let total = 0;
    let correct = 0;

    for (const fault of this.library) {
      const arr: number[] = [];
      for (let v = 0; v < EVOLVER_DEFAULTS.variants; v++) {
        const variantSeed = deriveSeed(this.seed, `diag:${fault.id}:${v}`);
        const fixture = fixtureFactory(fault, variantSeed);
        const anomalies = this.detector.detect(fixture.spans, fixture.groundTruth.failedSpans).anomalies;
        const links = this.tracer.trace(fixture.spans, anomalies);
        const priors = this.buildPriors(fixture, strategy);
        const rep = classifier.classify(fixture.spans, anomalies, links, priors, fixture.groundTruth.rootType);
        const ok = rep.attributionAccuracy === 1;
        arr.push(ok ? 1 : 0);
        total += 1;
        if (ok) correct += 1;
        this.recordExperience(fixture, rep, anomalies, links, ok, round);
      }
      perFault.set(fault.id, arr);
    }

    return { accuracy: total > 0 ? correct / total : 0, perFault };
  }

  /** 沉淀一条经验（同轮同签名+outcome 去重，跨轮保留）。
   *  diagnosticPath 记录**全部命中规则**（所有 causes 的 matchedRules），
   *  使 step 能从错误经验中识别 groundTruth 方向规则并 +lr。 */
  private recordExperience(
    fixture: TraceFixture,
    rep: { causes: Array<{ type: RootCauseType; score: number; matchedRules: string[] }> },
    anomalies: Anomaly[],
    links: { links: Array<{ id: string }> },
    ok: boolean,
    round: number,
  ): void {
    const top = rep.causes[0];
    const path: string[] = [];
    const seenRules = new Set<string>();
    for (const c of rep.causes) {
      for (const m of c.matchedRules) {
        if (seenRules.has(m)) continue;
        seenRules.add(m);
        path.push(`rule:${m}`);
      }
    }
    for (const a of anomalies) path.push(`anom:${a.pattern}@${a.spanId}`);
    for (const l of links.links) path.push(`link:${l.id}`);
    path.push(`concl:${top?.type ?? "unknown"}`);
    this.store.record({
      id: `dexp:${fixture.groundTruth.faultId}:${round}`,
      traceSignature: computeTraceSignature(fixture.spans),
      faultId: fixture.groundTruth.faultId,
      rootCauseType: top?.type ?? "unknown",
      diagnosticPath: path,
      outcome: ok ? "correct" : "wrong",
      score: top?.score ?? 0,
      round,
    });
  }

  /** CV：同 faultId 各变体 0/1 序列的 std/mean，对全库取均值（mean=0 视为一致，cv=0） */
  private computeCV(perFault: Map<string, number[]>): number {
    const cvs: number[] = [];
    for (const arr of perFault.values()) {
      const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
      if (mean === 0) {
        cvs.push(0);
        continue;
      }
      const variance = arr.reduce((a, b) => a + (b - mean) ** 2, 0) / arr.length;
      cvs.push(Math.sqrt(variance) / mean);
    }
    if (cvs.length === 0) return 0;
    return cvs.reduce((a, b) => a + b, 0) / cvs.length;
  }

  /** 无退化：每轮 ≥ 上轮 − tolerance */
  private noRegression(accuracySeries: number[]): boolean {
    for (let i = 1; i < accuracySeries.length; i++) {
      if (accuracySeries[i] < accuracySeries[i - 1] - this.noRegressionTolerance) return false;
    }
    return true;
  }
}

/** ROOT_TYPE_ORDER 再导出（供报告/CLI 使用，避免循环依赖） */
export { ROOT_TYPE_ORDER };
