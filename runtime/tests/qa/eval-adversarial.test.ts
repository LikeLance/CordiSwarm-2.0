/** QA 独立对抗性核验（软件-qa-engineer 补写，仅进 tests/qa/，u-e31）：
 *
 * 待核验实现：runtime/src/distributed/evaluation/（agent-model/eval-case/executor/
 * quality/perturber/drift/optimizer/report/runner）。
 * 对抗方向（怀疑式，证明"真能工作"）：
 * 1. 单 query 极端：0 query 空用例 runAgentCase/evaluateRun 不崩、计数口径确定；
 * 2. tunable 全 0.1 冷启动最弱 agent：clean/defective 下行为符合档位语义，不越界；
 * 3. 同 agent 两 variantSeed 评测一致性：同 seed 复现、异 seed 派生差异确定；
 * 4. 优化 maxRounds=20 超出默认：tunables 全程 clamp [0.1,1.0] 不爆炸、序列有限收敛；
 * 5. benign 扰动不改 oracle 语义：perturber.benign 变体 answers 不变、漂移检测判 none
 *    （反例边界：同一组合被误判漂移）；
 * 6. 模型档/框架档全组合 coverage：4 组合 × 全库 12 例执行不抛错、确定可复现。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { describe, expect, it } from "vitest";
import { deriveSeed } from "../../src/distributed/determinism.ts";
import { EVAL_SEED, buildEvaluableAgents, defaultTunables, withTunableValues } from "../../src/distributed/evaluation/agent-model.ts";
import type { EvaluableAgent, EvalScenarioId } from "../../src/distributed/evaluation/agent-model.ts";
import { EVAL_CASE_LIBRARY, casesForScenario } from "../../src/distributed/evaluation/eval-case.ts";
import type { EvalCase } from "../../src/distributed/evaluation/eval-case.ts";
import { runAgentCase } from "../../src/distributed/evaluation/executor.ts";
import { evaluateRun, composite, aggregateSuite } from "../../src/distributed/evaluation/quality.ts";
import { ScenarioPerturber } from "../../src/distributed/evaluation/perturber.ts";
import { DriftDetector, makeDriftAgent, DRIFT_FIXTURES } from "../../src/distributed/evaluation/drift.ts";
import type { ModelTier, FrameworkTier } from "../../src/distributed/evaluation/agent-model.ts";
import { AgentOptimizer } from "../../src/distributed/evaluation/optimizer.ts";

const SEED = EVAL_SEED;

/** 场景 A 参考 agent（model-a × framework-x，全 tunable 冷启动 0.5） */
function scoutA(): EvaluableAgent {
  const a = buildEvaluableAgents(SEED).find((x) => x.id === "evalagent:swarm-closed-loop:0");
  if (a === undefined) throw new Error("缺少 evalagent:swarm-closed-loop:0 候选");
  return a;
}

/** 0 query 空用例（手工构造，规避库内 ≥2 query 的约束） */
function emptyCase(scenario: EvalScenarioId = "swarm-closed-loop"): EvalCase {
  return {
    id: `evalcase:${scenario}:qa-empty`,
    scenario,
    kind: "clean",
    task: { goal: "空目标", queries: [], stepBudget: 10 },
    groundTruth: { seeded: false, culprit: "", rootType: "unknown" },
    boundary: "",
  };
}

describe("QA 对抗：0 query 空用例极端", () => {
  it("runAgentCase 不崩：matched/total=0、fatal=false、steps=0、digest 确定", () => {
    const agent = scoutA();
    const c = emptyCase();
    const a = runAgentCase(agent, c, { variantSeed: SEED });
    const b = runAgentCase(agent, c, { variantSeed: SEED });
    expect(a.totalQueries).toBe(0);
    expect(a.matchedQueries).toBe(0);
    expect(a.fatalError).toBe(false);
    expect(a.stepsUsed).toBe(0);
    expect(a.costUnits).toBe(0);
    expect(a.traceDigest).toBe(b.traceDigest);
    expect(a.traceDigest).toMatch(/^0x[0-9a-f]{8}$/);
  });

  it("evaluateRun 对空用例五维 ∈[0,1] 且 composite 有限", () => {
    const agent = scoutA();
    const m = evaluateRun(runAgentCase(agent, emptyCase(), { variantSeed: SEED }));
    expect(Number.isFinite(composite(m))).toBe(true);
    expect(composite(m)).toBeGreaterThanOrEqual(0);
    expect(composite(m)).toBeLessThanOrEqual(1);
  });
});

describe("QA 对抗：tunable 全 0.1 冷启动最弱 agent", () => {
  it("最弱 agent 在 clean 用例仍可能达成（need≤0.3 档），defective 用例按档位失败", () => {
    const weak = withTunableValues(scoutA(), {
      "orchestration:plan-order": 0.1,
      "prompt:constraint-clarity": 0.1,
      "context:window": 0.1,
      "tools:param-order": 0.1,
      "skill:recipe-weights": 0.1,
    });
    const all = EVAL_CASE_LIBRARY.map((c) => evaluateRun(runAgentCase(weak, c, { variantSeed: deriveSeed(SEED, "qa:weak") })));
    for (const m of all) {
      expect(m.correctness).toBeGreaterThanOrEqual(0);
      expect(m.correctness).toBeLessThanOrEqual(1);
    }
    // 全 0.1 < EVAL_DEFECT_NEED 0.75 → 全部 seeded 用例必然失败（档位语义机器自证）
    for (const c of EVAL_CASE_LIBRARY.filter((x) => x.groundTruth.seeded)) {
      const m = evaluateRun(runAgentCase(weak, c, { variantSeed: deriveSeed(SEED, "qa:weak") }));
      expect(m.correctness, `${c.id} 全 0.1 必失败`).toBeLessThan(1);
    }
  });
});

describe("QA 对抗：同 agent 两 variantSeed 评测一致性", () => {
  it("同 variantSeed 两次 digest 相同；异 variantSeed 执行确定且各自可复现", () => {
    const agent = scoutA();
    const seeded = EVAL_CASE_LIBRARY.find((x) => x.groundTruth.seeded);
    if (seeded === undefined) throw new Error("库内无 seeded 用例");
    const vs1 = 42;
    const vs2 = 43;
    const r1a = runAgentCase(agent, seeded, { variantSeed: vs1 });
    const r1b = runAgentCase(agent, seeded, { variantSeed: vs1 });
    const r2a = runAgentCase(agent, seeded, { variantSeed: vs2 });
    const r2b = runAgentCase(agent, seeded, { variantSeed: vs2 });
    expect(r1a.traceDigest).toBe(r1b.traceDigest);
    expect(r2a.traceDigest).toBe(r2b.traceDigest);
    // seeded 用例失败哈希绑定 variantSeed：两 variant 的 answers 存在确定性差异或一致均可复现
    expect(r1a.answers).toEqual(r1b.answers);
    expect(r2a.answers).toEqual(r2b.answers);
  });
});

describe("QA 对抗：优化 20 轮 tunable 有界/不爆炸", () => {
  it("maxRounds=20 超出默认：全轮 tunableValues ∈[0.1,1.0]、series 有限、rounds ≤ 20", () => {
    const agent = scoutA();
    const suite = [...casesForScenario("swarm-closed-loop")];
    const opt = new AgentOptimizer({ agent, suite, seed: SEED, maxRounds: 20, repeatSeeds: 1 });
    const { series, outcome } = opt.run();
    expect(outcome.rounds).toBeLessThanOrEqual(20);
    for (const s of series) {
      for (const [ref, v] of Object.entries(s.tunableValues)) {
        expect(v, `${ref}@round${s.rounds} clamp 下界`).toBeGreaterThanOrEqual(0.1 - 1e-9);
        expect(v, `${ref}@round${s.rounds} clamp 上界`).toBeLessThanOrEqual(1.0 + 1e-9);
        expect(Number.isFinite(v)).toBe(true);
      }
    }
    for (const q of outcome.qualitySeries) {
      expect(Number.isFinite(q)).toBe(true);
      expect(q).toBeGreaterThanOrEqual(0);
      expect(q).toBeLessThanOrEqual(1);
    }
    expect(outcome.improvePct).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(outcome.cv)).toBe(true);
    expect(outcome.noRegression).toBe(true);
  });
});

describe("QA 对抗：benign 扰动不改 oracle 语义 / 漂移反例边界", () => {
  it("perturber.benign 变体 answers 与 base 一致（oracle 语义不变）", () => {
    const agent = scoutA();
    const c = casesForScenario("swarm-closed-loop")[0];
    const perturber = new ScenarioPerturber(SEED);
    const benign = perturber.perturb(c).find((v) => v.kind === "benign");
    if (benign === undefined) throw new Error("缺 benign 变体");
    const baseRun = runAgentCase(agent, c, { variantSeed: deriveSeed(SEED, "qa:base") });
    const benRun = runAgentCase(agent, benign.case, { variantSeed: deriveSeed(SEED, "qa:base") });
    expect(benRun.answers).toEqual(baseRun.answers);
    expect(benRun.totalQueries).toBe(baseRun.totalQueries);
  });

  it("DriftDetector.runMatrix 全 fixtures 动态判定：accuracy=1、fp=0（drift 1.0/0.0 数字非写死，逐条真实检测）", () => {
    const m = new DriftDetector(SEED).runMatrix();
    expect(m.items.length).toBe(DRIFT_FIXTURES.length);
    expect(m.accuracy).toBe(1);
    expect(m.falsePositiveRate).toBe(0);
    for (const item of m.items) {
      expect(item.predicted, `${item.fixtureId} 判定==groundTruth`).toBe(item.groundTruth);
    }
  });

  it("边界记录：通用库结构不对称 queries 的 benign 重排使结构签名偏离（DriftDetector 契约域 = 对称 easy probe，库内用例不入 detect）", () => {
    const scenario = "swarm-closed-loop";
    const refAgent = makeDriftAgent(scenario, "model-a", "framework-x");
    const c = casesForScenario(scenario)[0];
    const perturber = new ScenarioPerturber(SEED);
    const benign = perturber.perturb(c).find((v) => v.kind === "benign");
    if (benign === undefined) throw new Error("缺 benign 变体");
    const variant = deriveSeed(SEED, "qa:benign-detect");
    const ref = runAgentCase(refAgent, c, { variantSeed: variant });
    const ben = runAgentCase(refAgent, benign.case, { variantSeed: variant });
    // benign 契约 = oracle 语义不变（answers 必须逐 id 相等；perturber.ts:10-11）
    expect(ben.answers).toEqual(ref.answers);
    // 但库内 clean 用例 query 结构不对称（如 q 有 tool-call / 另一 q 有 context-pass），
    // perturber.benign 重排 query 顺序 → span 结构序列随 seq 变化 → structuralDiffCount>0。
    // 故 DriftDetector 判非 none —— 属契约外行为（negative 反例只契约于结构对称的 easy probe），
    // 作为已探索边界记录，防止未来把库内用例直接并入 detect 判定 negative 时出现系统性误报。
    const det = new DriftDetector(SEED).detect(ref, ben, refAgent);
    expect(det.predicted).not.toBe("none");
  });

  it("DRIFT_FIXTURES 反例（drift:negative:*）全部标注 none 且 culprit 为空", () => {
    const negatives = DRIFT_FIXTURES.filter((f) => f.driftKind === "none");
    expect(negatives.length).toBeGreaterThanOrEqual(1);
    for (const f of negatives) {
      expect(f.culprit).toBe("");
      expect(f.id).toMatch(/^drift:negative:/);
    }
  });
});

describe("QA 对抗：模型档/框架档全组合 coverage", () => {
  it("4 组合 × 全库 12 例执行不抛错且 digest 确定", () => {
    const combos: Array<{ m: ModelTier; f: FrameworkTier }> = [
      { m: "model-a", f: "framework-x" },
      { m: "model-a", f: "framework-y" },
      { m: "model-b", f: "framework-x" },
      { m: "model-b", f: "framework-y" },
    ];
    let runs = 0;
    for (const { m, f } of combos) {
      for (const scenario of ["swarm-closed-loop", "pipeline-inference"] as const) {
        const agent = makeDriftAgent(scenario, m, f);
        for (const c of EVAL_CASE_LIBRARY.filter((x) => x.scenario === scenario)) {
          const r1 = runAgentCase(agent, c, { variantSeed: deriveSeed(SEED, `qa:combo:${m}:${f}:${c.id}`) });
          const r2 = runAgentCase(agent, c, { variantSeed: deriveSeed(SEED, `qa:combo:${m}:${f}:${c.id}`) });
          expect(r1.traceDigest).toBe(r2.traceDigest);
          expect(r1.totalQueries).toBe(c.task.queries.length);
          runs += 1;
        }
      }
    }
    // 每个 combo 覆盖 2 场景 × 每场景 6 例 = 12 例（EVAL_CASE_LIBRARY 全量去重）
    expect(runs).toBe(combos.length * EVAL_CASE_LIBRARY.length);
  });

  it("参考组合（model-a×framework-x）全库执行五维可达性：clean 全绿、defective 有失败（可区分）", () => {
    const scout = scoutA();
    for (const c of EVAL_CASE_LIBRARY.filter((x) => x.kind === "clean")) {
      const m = evaluateRun(runAgentCase(scout, c, { variantSeed: deriveSeed(SEED, "qa:clean") }));
      expect(m.correctness).toBe(1);
      expect(m.reliability).toBe(1);
    }
    const seededMs = EVAL_CASE_LIBRARY.filter((x) => x.groundTruth.seeded).map((c) =>
      evaluateRun(runAgentCase(scout, c, { variantSeed: deriveSeed(SEED, "qa:seeded") })),
    );
    const suite = aggregateSuite(seededMs);
    expect(suite.correctness).toBeGreaterThan(0);
    expect(suite.correctness).toBeLessThan(1); // 冷启动 0.5 相对 need 0.75 必存在失败
  });
});
