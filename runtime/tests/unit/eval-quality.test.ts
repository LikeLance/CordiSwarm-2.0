/** 五维质量纯函数 / composite / ablation 归因 / spearman 单测（u-e31 W05）。 */

import { describe, expect, it } from "vitest";
import { auditForbidden } from "../../src/distributed/determinism.ts";
import { EVAL_SEED, buildEvaluableAgents, withTunableValues } from "../../src/distributed/evaluation/agent-model.ts";
import type { EvaluableAgent } from "../../src/distributed/evaluation/agent-model.ts";
import { EVAL_CASE_LIBRARY, seededCases } from "../../src/distributed/evaluation/eval-case.ts";
import type { EvalCase } from "../../src/distributed/evaluation/eval-case.ts";
import { runAgentCase } from "../../src/distributed/evaluation/executor.ts";
import type { AgentRunResult } from "../../src/distributed/evaluation/executor.ts";
import { withTunableValues } from "../../src/distributed/evaluation/agent-model.ts";
import { ScenarioPerturber } from "../../src/distributed/evaluation/perturber.ts";
import { deriveSeed } from "../../src/distributed/determinism.ts";
import {
  EVAL_COMPOSITE_WEIGHTS,
  EVAL_DIMENSIONS,
  ablationAttribution,
  ablationCase,
  aggregateSuite,
  averageRank,
  classifyRunRootCause,
  componentIdentificationAccuracy,
  composite,
  evaluateCaseMetric,
  evaluateRun,
  perturbConsistency,
  rootAttributionAccuracy,
  spearman,
  topCulprit,
} from "../../src/distributed/evaluation/quality.ts";
import type { CaseMetric } from "../../src/distributed/evaluation/quality.ts";

const SEED = EVAL_SEED;

/** 场景 → 参考 agent（model-a × framework-x；归因/识别口径的标准参照） */
function referenceAgent(agents: EvaluableAgent[], scenario: "swarm-closed-loop" | "pipeline-inference"): EvaluableAgent {
  const a = agents.find(
    (x) => x.id.startsWith(`evalagent:${scenario}:`) && x.modelTier === "model-a" && x.frameworkTier === "framework-x",
  );
  if (a === undefined) throw new Error(`场景 ${scenario} 缺少 model-a×framework-x 参考候选`);
  return a;
}

/** 五维是否均在 [0,1] 且非 NaN */
function inUnitInterval(m: { correctness: number; reliability: number; consistency: number; resource: number; roi: number }): boolean {
  return EVAL_DIMENSIONS.every((d) => Number.isFinite(m[d]) && m[d] >= 0 && m[d] <= 1);
}

describe("五维 metric 纯函数（u-e31 W05）", () => {
  const agents = buildEvaluableAgents(SEED);

  it("EVAL_DIMENSIONS 长度 5；composite 权重合计 = 1 且各 ∈(0,1)", () => {
    expect(EVAL_DIMENSIONS).toEqual(["correctness", "reliability", "consistency", "resource", "roi"]);
    const sum = EVAL_DIMENSIONS.reduce((acc, d) => acc + EVAL_COMPOSITE_WEIGHTS[d], 0);
    expect(sum).toBeCloseTo(1, 9);
    for (const d of EVAL_DIMENSIONS) {
      expect(EVAL_COMPOSITE_WEIGHTS[d]).toBeGreaterThan(0);
      expect(EVAL_COMPOSITE_WEIGHTS[d]).toBeLessThan(1);
    }
  });

  it("clean 用例（参考 agent）evaluateRun 五维 ∈[0,1]：correctness=1、reliability=1、resource/roi ∈(0,1)", () => {
    for (const c of EVAL_CASE_LIBRARY.filter((x) => x.kind === "clean")) {
      const agent = referenceAgent(agents, c.scenario);
      const r = runAgentCase(agent, c, { variantSeed: SEED });
      const m = evaluateRun(r);
      expect(inUnitInterval(m), `用例 ${c.id} 五维 ∈[0,1]`).toBe(true);
      expect(m.correctness, `用例 ${c.id} correctness`).toBeCloseTo(1, 6);
      expect(m.reliability, `用例 ${c.id} reliability`).toBe(1);
      expect(m.resource, `用例 ${c.id} resource`).toBeGreaterThan(0);
      expect(m.resource, `用例 ${c.id} resource`).toBeLessThan(1);
      expect(m.roi, `用例 ${c.id} roi`).toBeGreaterThan(0);
      expect(m.roi, `用例 ${c.id} roi`).toBeLessThan(1);
      expect(m.consistency, `用例 ${c.id} base consistency`).toBe(1);
    }
  });

  it("seeded 用例（参考 agent）evaluateRun：correctness<1；致命缺陷用例 reliability=0；漂移型（model-hallucination）reliability=1", () => {
    for (const c of seededCases()) {
      const agent = referenceAgent(agents, c.scenario);
      const r = runAgentCase(agent, c, { variantSeed: SEED });
      const m = evaluateRun(r);
      expect(inUnitInterval(m), `用例 ${c.id} 五维 ∈[0,1]`).toBe(true);
      expect(m.correctness, `用例 ${c.id} correctness<1`).toBeLessThan(1);
      if (c.groundTruth.rootType === "model-hallucination") {
        expect(m.reliability, `用例 ${c.id} 漂移非致命 → reliability=1`).toBe(1);
      } else {
        expect(m.reliability, `用例 ${c.id} 致命 → reliability=0`).toBe(0);
      }
    }
  });

  it("aggregateSuite 为维度均值；composite = 加权和且 ∈[0,1]", () => {
    const metrics: CaseMetric[] = EVAL_CASE_LIBRARY.map((c) => {
      const agent = referenceAgent(agents, c.scenario);
      return evaluateRun(runAgentCase(agent, c, { variantSeed: SEED }));
    });
    const suite = aggregateSuite(metrics);
    expect(inUnitInterval(suite)).toBe(true);
    const expectedCorrectness = metrics.reduce((a, m) => a + m.correctness, 0) / metrics.length;
    expect(suite.correctness).toBeCloseTo(expectedCorrectness, 9);
    const c = composite(suite);
    const weighted = EVAL_DIMENSIONS.reduce((acc, d) => acc + EVAL_COMPOSITE_WEIGHTS[d] * suite[d], 0);
    expect(c).toBeCloseTo(weighted, 9);
    expect(c).toBeGreaterThanOrEqual(0);
    expect(c).toBeLessThanOrEqual(1);
  });

  it("perturbConsistency 只罚退化不奖增益：增益不计、退化按落差均摊、无变体 = 1", () => {
    expect(perturbConsistency(0.8, [])).toBe(1);
    expect(perturbConsistency(0.8, [0.9])).toBe(1); // 增益不奖
    expect(perturbConsistency(0.8, [0.6])).toBeCloseTo(0.8, 9); // 1 − 0.2
    expect(perturbConsistency(0.8, [0.6, 0.8, 0.7])).toBeCloseTo(1 - (0.2 + 0 + 0.1) / 3, 9);
    expect(perturbConsistency(0.8, [0.4, 0.5])).toBeCloseTo(1 - (0.4 + 0.3) / 2, 9);
  });

  it("evaluateRun 与 aggregateSuite 全程确定性（同一输入两次一致）", () => {
    const a = evaluateRun(runAgentCase(referenceAgent(agents, "swarm-closed-loop"), EVAL_CASE_LIBRARY[0], { variantSeed: 9 }));
    const b = evaluateRun(runAgentCase(referenceAgent(agents, "swarm-closed-loop"), EVAL_CASE_LIBRARY[0], { variantSeed: 9 }));
    expect(a).toEqual(b);
  });
});

/** consistency 真实扰动接线（QA P2）：evaluateCaseMetric = base + ScenarioPerturber 4 变体折叠。
 *  本组用例是「接线成立」的单元级证明——若退回 evaluateRun 的基线硬编码 1.0，第三/四条立即失败。 */
describe("evaluateCaseMetric：consistency 真实扰动接线（QA P2）", () => {
  const agents = buildEvaluableAgents(SEED);

  it("consistency == perturbConsistency(base, 4 变体达成率) 且其余四维 == evaluateRun(base)", () => {
    const agent = referenceAgent(agents, "swarm-closed-loop");
    const c = EVAL_CASE_LIBRARY[0];
    const metric = evaluateCaseMetric(agent, c, SEED);

    // 逐项重算接线口径（与 quality.ts:98-113 同源，独立重跑避免自证）
    const variantSeed = deriveSeed(SEED, `evalcase-metric:${agent.id}:${c.id}`);
    const base = runAgentCase(agent, c, { variantSeed });
    const rate = (r: AgentRunResult): number => (r.totalQueries > 0 ? r.matchedQueries / r.totalQueries : 0);
    const variants = new ScenarioPerturber(SEED).perturb(c);
    expect(variants.length).toBe(4);
    const expected = perturbConsistency(rate(base), variants.map((v) => rate(runAgentCase(agent, v.case, { variantSeed, perturbKey: v.perturbKey }))));
    expect(metric.consistency).toBeCloseTo(expected, 9);

    const em = evaluateRun(base);
    for (const d of EVAL_DIMENSIONS.filter((x) => x !== "consistency")) {
      expect(metric[d], `维度 ${d} 与 evaluateRun(base) 一致`).toBeCloseTo(em[d], 12);
    }
  });

  it("非硬编码满分：冷启动（全 0.5）与提档 0.8 的参考 agent 在部分用例上 consistency < 1", () => {
    const agent = referenceAgent(agents, "swarm-closed-loop");
    const cold = withTunableValues(agent, {});
    const evolvedLike = withTunableValues(agent, {
      "orchestration:plan-order": 0.8,
      "prompt:constraint-clarity": 0.8,
      "context:window": 0.9,
      "tools:param-order": 0.8,
      "skill:recipe-weights": 0.8,
    });
    const coldDropped = EVAL_CASE_LIBRARY.filter((c) => evaluateCaseMetric(cold, c, SEED).consistency < 1);
    const evolvedDropped = EVAL_CASE_LIBRARY.filter((c) => evaluateCaseMetric(evolvedLike, c, SEED).consistency < 1);
    // 冷启动：clean 用例 base 全达成 → adversarial/env 变体必然暴露退化
    expect(coldDropped.length, `冷启动掉位用例数 ${coldDropped.length}`).toBeGreaterThan(0);
    // 进化后档位（0.8/0.9）低于注入上限 0.9 → seeded 缺陷层 0.75 被加压后仍掉位，维度非恒 1
    expect(evolvedDropped.length, `进化后档位掉位用例数 ${evolvedDropped.length}`).toBeGreaterThan(0);
    // 提档 1.0 的鲁棒 agent 应完全抗住扰动（可达性未被破坏）
    const robust = withTunableValues(agent, {
      "orchestration:plan-order": 1,
      "prompt:constraint-clarity": 1,
      "context:window": 1,
      "tools:param-order": 1,
      "skill:recipe-weights": 1,
    });
    for (const c of EVAL_CASE_LIBRARY) {
      expect(evaluateCaseMetric(robust, c, SEED).consistency, `用例 ${c.id} 提档 1.0 抗扰动`).toBeCloseTo(1, 9);
    }
  });

  it("确定性：同 (agent, case, seed) 两次 evaluateCaseMetric 逐字段一致；seed 非法抛错", () => {
    const agent = referenceAgent(agents, "swarm-closed-loop");
    const c = EVAL_CASE_LIBRARY[2];
    expect(evaluateCaseMetric(agent, c, SEED)).toEqual(evaluateCaseMetric(agent, c, SEED));
    expect(() => evaluateCaseMetric(agent, c, -1)).toThrow(/seed 形如非负整数/);
    expect(() => evaluateCaseMetric(agent, c, 1.5)).toThrow(/seed 形如非负整数/);
  });

  it("确定性纪律：接线评测全程不触碰 Date.now / Math.random", () => {
    const agent = referenceAgent(agents, "swarm-closed-loop");
    const audit = auditForbidden(() => {
      for (const c of EVAL_CASE_LIBRARY) evaluateCaseMetric(agent, c, SEED);
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });
});

describe("ablation 归因 + 组件识别（u-e31 W05）", () => {
  const agents = buildEvaluableAgents(SEED);

  it("per-case 归因：seeded 用例 topCulprit == groundTruth.culprit（参考 agent）", () => {
    for (const c of seededCases()) {
      const agent = referenceAgent(agents, c.scenario);
      const atts = ablationCase(agent, c, SEED);
      expect(atts.length).toBe(5);
      const top = topCulprit(atts);
      expect(top, `用例 ${c.id} topCulprit==culprit(${c.groundTruth.culprit})`).toBe(c.groundTruth.culprit);
      // 提档真凶必产生正向 delta
      const culpritAtt = atts.find((a) => a.ref === c.groundTruth.culprit);
      expect(culpritAtt?.delta).toBeGreaterThan(0);
      // 非真凶层在单缺陷用例下不应有 delta（单缺陷库）
      for (const a of atts) {
        if (a.ref !== c.groundTruth.culprit) expect(a.delta).toBe(0);
      }
    }
  });

  it("clean 用例（参考 agent）归因全 0：按 ref 字典序占位、share 恒 0", () => {
    for (const c of EVAL_CASE_LIBRARY.filter((x) => x.kind === "clean")) {
      const agent = referenceAgent(agents, c.scenario);
      const atts = ablationCase(agent, c, SEED);
      expect(atts.every((a) => a.delta === 0)).toBe(true);
      expect(atts.every((a) => a.share === 0)).toBe(true);
      const refs = atts.map((a) => a.ref);
      expect(refs).toEqual([...refs].sort());
    }
  });

  it("ablation 确定性：同一 (agent, case, seed) 两次归因逐项一致；suite 聚合 share 合计 ≈1", () => {
    const agent = referenceAgent(agents, "pipeline-inference");
    const suite = EVAL_CASE_LIBRARY.filter((c) => c.scenario === "pipeline-inference");
    const a1 = ablationAttribution(agent, suite, SEED);
    const a2 = ablationAttribution(agent, suite, SEED);
    expect(a1).toEqual(a2);
    expect(a1.length).toBe(5);
    // suite 内含 seeded 用例 → 至少一个真凶层 delta > 0
    expect(a1.some((x) => x.delta > 0)).toBe(true);
    const positiveShare = a1.reduce((acc, x) => acc + (x.share > 0 ? x.share : 0), 0);
    expect(positiveShare).toBeCloseTo(1, 6);
    expect([...a1].sort((x, y) => y.share - x.share).map((x) => x.ref)).toEqual(a1.map((x) => x.ref));
  });

  it("确定性纪律：评测 + 归因全程不触碰真实时钟 / 全局随机源", () => {
    const audit = auditForbidden(() => {
      const agent = referenceAgent(agents, "swarm-closed-loop");
      for (const c of EVAL_CASE_LIBRARY) {
        const r = runAgentCase(agent, c, { variantSeed: SEED });
        evaluateRun(r);
      }
      ablationAttribution(agent, EVAL_CASE_LIBRARY, SEED);
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });
});

describe("averageRank + spearman（u-e31 W05）", () => {
  it("averageRank：平局取平均秩（升序位置 1..n）", () => {
    expect(averageRank([1, 2, 3])).toEqual([1, 2, 3]);
    expect(averageRank([3, 1, 2])).toEqual([3, 1, 2]); // 升序 1,2,3 → 原序值 3 的秩 = 3
    expect(averageRank([10, 20, 20, 40])).toEqual([1, 2.5, 2.5, 4]);
    expect(averageRank([1, 1, 1])).toEqual([2, 2, 2]);
    expect(averageRank([0.5, 0.5, 1, 2])).toEqual([1.5, 1.5, 3, 4]);
  });

  it("spearman：完全单调 = ±1；带噪声 ∈(-1,1)；平移不敏感", () => {
    expect(spearman([1, 2, 3, 4], [1, 2, 3, 4])).toBeCloseTo(1, 9);
    expect(spearman([1, 2, 3, 4], [4, 3, 2, 1])).toBeCloseTo(-1, 9);
    expect(spearman([1, 2, 3], [2, 4, 6])).toBeCloseTo(1, 9);
    expect(spearman([10, 20, 30, 40], [1, 2, 3, 4])).toBeCloseTo(1, 9);
    const noisy = spearman([1, 2, 3, 4, 5], [1, 3, 2, 5, 4]);
    expect(noisy).toBeGreaterThan(-1);
    expect(noisy).toBeLessThan(1);
  });

  it("spearman 平局平均秩：多平局输入得 NaN（零方差）或合理分数", () => {
    // 全平局：秩零方差 → NaN
    expect(Number.isNaN(spearman([1, 1, 1], [2, 2, 2]))).toBe(true);
    // 部分平局但整体有排序 → 定义良好
    const v = spearman([1, 2, 2, 3], [1, 1, 2, 3]);
    expect(Number.isFinite(v)).toBe(true);
  });

  it("spearman 参数校验：长度不等抛错；空/单元素 NaN", () => {
    expect(() => spearman([1], [1, 2])).toThrow();
    expect(Number.isNaN(spearman([1], [1]))).toBe(true);
    expect(() => averageRank([])).toThrow();
  });

  it("排序语义自洽：machine 序与 oracle 序同向 → ρ 接近 1（金标等价口径回归探测）", () => {
    // 参考实现自检：构造已知两序
    const machine = [0.9, 0.8, 0.7, 0.6];
    const oracle = [0.92, 0.85, 0.66, 0.55];
    expect(spearman(machine, oracle)).toBeCloseTo(1, 9);
  });
});

describe("既有诊断复用适配：根因归因 + 组件识别（u-e31 W09）", () => {
  const agents = buildEvaluableAgents(SEED);

  it("seeded 用例执行轨迹分类结论 == groundTruth.rootType（逐用例机器比对）", () => {
    for (const c of seededCases()) {
      const agent = referenceAgent(agents, c.scenario);
      const r = runAgentCase(agent, c, { variantSeed: SEED });
      const root = classifyRunRootCause(r, SEED);
      expect(root, `用例 ${c.id} 根因分类==${c.groundTruth.rootType}`).toBe(c.groundTruth.rootType);
    }
  });

  it("clean 用例（参考 agent 全达成）无异常 → 根因分类兜底 unknown", () => {
    for (const c of EVAL_CASE_LIBRARY.filter((x) => x.kind === "clean")) {
      const agent = referenceAgent(agents, c.scenario);
      const r = runAgentCase(agent, c, { variantSeed: SEED });
      expect(classifyRunRootCause(r, SEED), `用例 ${c.id} clean 判 unknown`).toBe("unknown");
    }
  });

  it("组件级缺陷识别准确率 ≥0.85 且根因归因准确率 ≥0.80（每场景 seeded 集）", () => {
    for (const scenario of ["swarm-closed-loop", "pipeline-inference"] as const) {
      const agent = referenceAgent(agents, scenario);
      const cases = EVAL_CASE_LIBRARY.filter((c) => c.scenario === scenario);
      expect(componentIdentificationAccuracy(agent, cases, SEED), `场景 ${scenario} 组件识别 ≥0.85`).toBeGreaterThanOrEqual(0.85);
      expect(rootAttributionAccuracy(agent, cases, SEED), `场景 ${scenario} 根因归因 ≥0.80`).toBeGreaterThanOrEqual(0.8);
    }
  });

  it("归因复用适配确定性：同 (run, seed) 两次分类一致；accuracy 两次一致；seed 非法抛错", () => {
    const agent = referenceAgent(agents, "swarm-closed-loop");
    const c = seededCases().find((x) => x.scenario === "swarm-closed-loop") as EvalCase;
    const r = runAgentCase(agent, c, { variantSeed: SEED });
    expect(classifyRunRootCause(r, SEED)).toBe(classifyRunRootCause(r, SEED));
    const suite = EVAL_CASE_LIBRARY.filter((x) => x.scenario === "swarm-closed-loop");
    expect(rootAttributionAccuracy(agent, suite, SEED)).toBe(rootAttributionAccuracy(agent, suite, SEED));
    expect(componentIdentificationAccuracy(agent, suite, SEED)).toBe(componentIdentificationAccuracy(agent, suite, SEED));
    expect(() => classifyRunRootCause(r, -1)).toThrow();
    expect(() => rootAttributionAccuracy(agent, [], SEED)).toThrow();
    expect(() => componentIdentificationAccuracy(agent, [], SEED)).toThrow();
  });

  it("确定性纪律：归因复用适配全程不触碰真实时钟 / 全局随机源", () => {
    const audit = auditForbidden(() => {
      for (const scenario of ["swarm-closed-loop", "pipeline-inference"] as const) {
        const agent = referenceAgent(agents, scenario);
        const suite = EVAL_CASE_LIBRARY.filter((c) => c.scenario === scenario);
        componentIdentificationAccuracy(agent, suite, SEED);
        rootAttributionAccuracy(agent, suite, SEED);
      }
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });
});
