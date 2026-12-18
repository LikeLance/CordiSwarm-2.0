/** AgentOptimizer 自优化闭环单测（u-e31 W10–W11）：
 *  - W10：同 seed 两次 step 一致 / correct 经验命中 tunable +lr、wrong 误判方向 −lr、
 *    groundTruth 方向 +lr / 权重收敛于 bounds（clamp 不越界）/ noRegression=true；
 *  - W11：cold 套件 composite 与 evolved 存在 ≥30% 差值（improvePct ≥30）、
 *    repeatSeeds≥5 的 final composite cv ≤10%、rounds ≤ maxRounds；
 *  - 审计：coldStart/step/run/experienceDeltas 全程不触碰 Date.now / Math.random。 */

import { describe, expect, it } from "vitest";
import { auditForbidden } from "../../src/distributed/determinism.ts";
import { EVAL_SEED, buildEvaluableAgents } from "../../src/distributed/evaluation/agent-model.ts";
import type { EvaluableAgent } from "../../src/distributed/evaluation/agent-model.ts";
import { EVAL_CASE_LIBRARY, casesForScenario } from "../../src/distributed/evaluation/eval-case.ts";
import type { EvalCase } from "../../src/distributed/evaluation/eval-case.ts";
import {
  AgentOptimizer,
  OPTIMIZER_DEFAULTS,
  experienceDeltas,
} from "../../src/distributed/evaluation/optimizer.ts";
import type { AgentEvolutionOutcome, AgentEvolverStrategy, AgentExperience } from "../../src/distributed/evaluation/optimizer.ts";

const SEED = EVAL_SEED;

/** 场景 A 参考 agent（model-a × framework-x，全 tunable 冷启动 0.5）：自优化默认被测对象 */
function scoutAgent(): EvaluableAgent {
  const a = buildEvaluableAgents(SEED).find((x) => x.id === "evalagent:swarm-closed-loop:0");
  if (a === undefined) throw new Error("缺少 evalagent:swarm-closed-loop:0 候选");
  return a;
}

/** 造一条经验（id 形如 aexp:<caseId>:<round>） */
function makeExperience(over: Partial<AgentExperience> & { caseId: string }): AgentExperience {
  return {
    id: `aexp:${over.caseId}:${over.round ?? 0}`,
    round: 0,
    ref: "skill:recipe-weights",
    gtRef: "",
    outcome: "correct",
    ...over,
  };
}

/** 单测探针：写入某轮沉淀经验（TypeScript private 仅编译期约束，运行时字段名不变） */
function seedRoundExperiences(opt: AgentOptimizer, round: number, exps: AgentExperience[]): void {
  (opt as unknown as { roundExperiences: Map<number, AgentExperience[]> }).roundExperiences.set(round, exps);
}

describe("AgentOptimizer（u-e31 W10）", () => {
  it("构造校验：agent tunables / suite / seed / lr / maxRounds / tolerance / repeatSeeds 非法抛中文错误", () => {
    const agent = scoutAgent();
    const suite = [...casesForScenario("swarm-closed-loop")];
    const bare = (over: Record<string, unknown>) => new AgentOptimizer({ agent, suite, seed: SEED, ...over });

    expect(() => bare({ agent: { ...agent, tunables: [] } })).toThrow(/tunables/);
    expect(() => bare({ suite: [] })).toThrow(/非空 EvalCase\[\]/);
    expect(() => bare({ seed: -1 })).toThrow(/非负整数/);
    expect(() => bare({ seed: 1.5 })).toThrow(/非负整数/);
    expect(() => bare({ lr: 0 })).toThrow(/lr 形如正数/);
    expect(() => bare({ maxRounds: 0 })).toThrow(/maxRounds 形如正整数/);
    expect(() => bare({ noRegressionTolerance: -0.01 })).toThrow(/noRegressionTolerance 形如非负数/);
    expect(() => bare({ repeatSeeds: 0 })).toThrow(/repeatSeeds 形如正整数/);
  });

  it("coldStart：tunableValues = agent 原 tunables，rounds=0", () => {
    const agent = scoutAgent();
    const opt = new AgentOptimizer({ agent, suite: [...casesForScenario("swarm-closed-loop")], seed: SEED });
    const cs = opt.coldStart();
    expect(cs.rounds).toBe(0);
    for (const t of agent.tunables) {
      expect(cs.tunableValues[t.ref]).toBe(t.value);
    }
    // 默认缺省与 OPTIMIZER_DEFAULTS 一致
    expect(OPTIMIZER_DEFAULTS.lr).toBe(0.1);
    expect(OPTIMIZER_DEFAULTS.maxRounds).toBe(10);
    expect(OPTIMIZER_DEFAULTS.repeatSeeds).toBe(5);
  });

  it("step 确定性：同 seed 独立 optimizer 两次 step(coldStart()) 逐字段一致", () => {
    const mk = () => new AgentOptimizer({ agent: scoutAgent(), suite: [...casesForScenario("swarm-closed-loop")], seed: SEED });
    const a = mk().step(mk().coldStart());
    const b = mk().step(mk().coldStart());
    expect(a).toEqual(b);
    expect(a.rounds).toBe(1);
  });

  it("step：correct 经验命中 tunable +lr；wrong 经验误判方向 −lr、groundTruth 方向 +lr", () => {
    const agent = scoutAgent();
    const opt = new AgentOptimizer({ agent, suite: [...casesForScenario("swarm-closed-loop")], seed: SEED });
    // 模拟一轮沉淀：skill 缺陷正确 +lr；tools 缺陷被误判为 context（wrong）→ context −lr、tools(gt) +lr
    seedRoundExperiences(opt, 0, [
      makeExperience({ caseId: "evalcase:swarm-closed-loop:2", ref: "skill:recipe-weights", outcome: "correct" }),
      makeExperience({
        caseId: "evalcase:swarm-closed-loop:4",
        ref: "context:window",
        gtRef: "tools:param-order",
        outcome: "wrong",
      }),
    ]);
    const s1 = opt.step(opt.coldStart());
    expect(s1.rounds).toBe(1);
    // 冷启动全 0.5
    expect(s1.tunableValues["skill:recipe-weights"]).toBeCloseTo(0.5 + OPTIMIZER_DEFAULTS.lr, 6);
    expect(s1.tunableValues["context:window"]).toBeCloseTo(0.5 - OPTIMIZER_DEFAULTS.lr, 6);
    expect(s1.tunableValues["tools:param-order"]).toBeCloseTo(0.5 + OPTIMIZER_DEFAULTS.lr, 6);
    // 未命中的 tunable 保持不变
    expect(s1.tunableValues["prompt:constraint-clarity"]).toBe(0.5);
    expect(s1.tunableValues["orchestration:plan-order"]).toBe(0.5);
  });

  it("step：clean 用例（gtRef=''）错误经验只对误判方向 −lr，不引入 gt 方向", () => {
    const agent = scoutAgent();
    const opt = new AgentOptimizer({ agent, suite: [...casesForScenario("swarm-closed-loop")], seed: SEED });
    seedRoundExperiences(opt, 0, [
      makeExperience({ caseId: "evalcase:swarm-closed-loop:0", ref: "context:window", gtRef: "", outcome: "wrong" }),
    ]);
    const s1 = opt.step(opt.coldStart());
    expect(s1.tunableValues["context:window"]).toBeCloseTo(0.5 - OPTIMIZER_DEFAULTS.lr, 6);
  });

  it("step clamp：correct 经验海量堆积 → 取值封顶于 bounds.max（1.0），不越界", () => {
    const agent = scoutAgent();
    const opt = new AgentOptimizer({ agent, suite: [...casesForScenario("swarm-closed-loop")], seed: SEED });
    // 同一轮 40 条 correct 经验全部命中 context:window → +4.0，远超上限
    const flood: AgentExperience[] = Array.from({ length: 40 }, (_, i) =>
      makeExperience({ caseId: `evalcase:swarm-closed-loop:3`, id: `aexp:cw:${i}`, ref: "context:window", outcome: "correct" }),
    );
    seedRoundExperiences(opt, 0, flood);
    const s1 = opt.step(opt.coldStart());
    expect(s1.tunableValues["context:window"]).toBe(1.0); // 0.5+4.0 → clamp 1.0
  });

  it("experienceDeltas：correct → ref +lr；wrong → ref −lr 且 gtRef +lr；空 gtRef 跳过", () => {
    const lr = OPTIMIZER_DEFAULTS.lr;
    const d1 = experienceDeltas(
      [makeExperience({ caseId: "a", ref: "skill:recipe-weights", outcome: "correct" })],
      lr,
    );
    expect(d1["skill:recipe-weights"]).toBeCloseTo(lr, 6);

    const d2 = experienceDeltas(
      [
        makeExperience({ caseId: "b", ref: "context:window", gtRef: "tools:param-order", outcome: "wrong" }),
        makeExperience({ caseId: "c", ref: "context:window", gtRef: "", outcome: "wrong" }), // clean：仅误判方向
      ],
      lr,
    );
    // 两条 wrong 都命中 context:window（误判方向）→ −2lr；tools 方向来自 b 的 gtRef → +lr
    expect(d2["context:window"]).toBeCloseTo(-2 * lr, 6);
    expect(d2["tools:param-order"]).toBeCloseTo(lr, 6);
  });

  it("experienceDeltas 校验：非数组 / lr 非正抛中文错误", () => {
    expect(() => experienceDeltas(null as unknown as AgentExperience[], 0.1)).toThrow(/AgentExperience\[\]/);
    expect(() => experienceDeltas([], 0)).toThrow(/lr 形如正数/);
  });

  it("run：冷启动 composite 到进化后存在 ≥30% 提升，noRegression=true，cv≤10%，收敛轮数 ≤ maxRounds", () => {
    const opt = new AgentOptimizer({ agent: scoutAgent(), suite: [...casesForScenario("swarm-closed-loop")], seed: SEED });
    const { series, outcome } = opt.run();

    expect(series.length).toBe(outcome.rounds);
    expect(series.length).toBe(outcome.qualitySeries.length);
    expect(series[0].rounds).toBe(0);
    expect(outcome.rounds).toBeLessThanOrEqual(OPTIMIZER_DEFAULTS.maxRounds);

    // cold 套件 composite 与 evolved 存在 ≥30% 差值（W11 / W14 门禁口径）
    const cold = outcome.qualitySeries[0];
    const evolved = outcome.qualitySeries[outcome.qualitySeries.length - 1];
    expect(cold).toBeGreaterThan(0);
    expect(evolved).toBeGreaterThan(cold);
    expect(outcome.improvePct).toBeGreaterThanOrEqual(30);
    expect(evolved - cold).toBeGreaterThanOrEqual(0.3 * cold);

    // W10 无退化：每轮 ≥ 上轮 − tolerance
    expect(outcome.noRegression).toBe(true);

    // W11：repeatSeeds ≥5 的重复优化 final composite cv ≤10%（确定性 → cv≈0）
    expect(OPTIMIZER_DEFAULTS.repeatSeeds).toBeGreaterThanOrEqual(5);
    expect(outcome.cv).toBeLessThanOrEqual(0.1);
  });

  it("run 确定性：同 seed 独立 optimizer 两次 run 逐字段一致（qualitySeries/improvePct/cv/noRegression）", () => {
    const runOnce = (): { series: AgentEvolverStrategy[]; outcome: AgentEvolutionOutcome } => {
      const opt = new AgentOptimizer({ agent: scoutAgent(), suite: [...casesForScenario("swarm-closed-loop")], seed: SEED });
      return opt.run();
    };
    const a = runOnce();
    const b = runOnce();
    expect(a).toEqual(b);
  });

  it("审计：coldStart/step/run 全程不触碰 Date.now / Math.random", () => {
    const opt = new AgentOptimizer({ agent: scoutAgent(), suite: [...casesForScenario("swarm-closed-loop")], seed: SEED });
    const audit = auditForbidden(() => {
      opt.coldStart();
      seedRoundExperiences(opt, 0, [
        makeExperience({ caseId: "evalcase:swarm-closed-loop:2", ref: "skill:recipe-weights", outcome: "correct" }),
      ]);
      opt.step(opt.coldStart());
      const fresh = new AgentOptimizer({ agent: scoutAgent(), suite: [...casesForScenario("swarm-closed-loop")], seed: SEED });
      fresh.run();
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });
});

describe("AgentOptimizer 参数化（W10/W11 口径）", () => {
  it("错误经验触发纠偏：groundTruth 方向被提升后，后续正确经验仍单调收敛于 bounds", () => {
    const agent = scoutAgent();
    const suite = [...casesForScenario("swarm-closed-loop")];
    const opt = new AgentOptimizer({ agent, suite, seed: SEED });
    // 一轮错误归因（tools 误判为 context）→ context 下降
    seedRoundExperiences(opt, 0, [
      makeExperience({
        caseId: "evalcase:swarm-closed-loop:4",
        ref: "context:window",
        gtRef: "tools:param-order",
        outcome: "wrong",
      }),
    ]);
    const s1 = opt.step(opt.coldStart());
    expect(s1.tunableValues["context:window"]).toBeCloseTo(0.4, 6);
    // 后续多轮正确（context 缺陷确凿）→ 逐步回升且不越界（收敛于 bounds.max）
    let strat = s1;
    for (let i = 1; i < 20; i++) {
      seedRoundExperiences(opt, i, [
        makeExperience({ caseId: "evalcase:swarm-closed-loop:4", round: i, ref: "context:window", outcome: "correct" }),
      ]);
      strat = opt.step(strat);
      expect(strat.tunableValues["context:window"]).toBeLessThanOrEqual(1.0 + 1e-9);
      expect(strat.tunableValues["context:window"]).toBeGreaterThanOrEqual(0.1 - 1e-9);
    }
    expect(strat.tunableValues["context:window"]).toBe(1.0);
    expect(strat.rounds).toBe(20);
  });

  it("step 同 seed 两次结果一致（含经验注入后）", () => {
    const mk = (): AgentOptimizer => new AgentOptimizer({ agent: scoutAgent(), suite: [...casesForScenario("swarm-closed-loop")], seed: SEED });
    const a = mk();
    const b = mk();
    seedRoundExperiences(a, 0, [
      makeExperience({ caseId: "evalcase:swarm-closed-loop:2", ref: "skill:recipe-weights", outcome: "correct" }),
    ]);
    seedRoundExperiences(b, 0, [
      makeExperience({ caseId: "evalcase:swarm-closed-loop:2", ref: "skill:recipe-weights", outcome: "correct" }),
    ]);
    expect(a.step(a.coldStart())).toEqual(b.step(b.coldStart()));
  });
});
