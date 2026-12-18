/** 自进化闭环单测（u-e30 V09–V10）：经验沉淀/去重/检索 + 权重 ±lr 更新 / 收敛 / 策略快照。 */

import { describe, expect, it } from "vitest";
import { auditForbidden } from "../../src/distributed/determinism.ts";
import { DEFAULT_RULES } from "../../src/distributed/diagnostics/classifier.ts";
import type { RootCauseType } from "../../src/distributed/diagnostics/classifier.ts";
import { computeTraceSignature, DiagnosisExperienceStore } from "../../src/distributed/diagnostics/experience.ts";
import type { DiagnosisExperience } from "../../src/distributed/diagnostics/experience.ts";
import { DiagnosisEvolver, EVOLVER_DEFAULTS } from "../../src/distributed/diagnostics/evolver.ts";
import type { EvolverStrategy } from "../../src/distributed/diagnostics/evolver.ts";
import { DIAG_FAULT_LIBRARY, normalTraceBuilder } from "../../src/distributed/diagnostics/fault-library.ts";
import type { DiagFaultSpec, TraceFixture } from "../../src/distributed/diagnostics/fault-library.ts";

const SEED = 20260930;

function makeExperience(over: Partial<DiagnosisExperience>): DiagnosisExperience {
  return {
    id: "dexp:fault-a:0",
    traceSignature: "0x1234",
    faultId: "fault-a",
    rootCauseType: "skill-logic",
    diagnosticPath: ["rule:logic-loop-timeout", "concl:skill-logic"],
    outcome: "correct",
    score: 0.8,
    round: 0,
    ...over,
  };
}

/** 全库 fixtureFactory：真实注入（variantSeed 透传，与 evolver.run 同口径） */
function fixtureFactory(fault: DiagFaultSpec, variantSeed: number): TraceFixture {
  return fault.inject(normalTraceBuilder(fault, SEED), { seed: SEED, variantSeed });
}

describe("DiagnosisExperienceStore（u-e30 V09）", () => {
  it("record 校验：非法字段抛中文错误", () => {
    const store = new DiagnosisExperienceStore();
    expect(() => store.record(makeExperience({ id: "" }))).toThrow(/id 形如非空字符串/);
    expect(() => store.record(makeExperience({ traceSignature: "" }))).toThrow(/traceSignature 形如非空字符串/);
    expect(() => store.record(makeExperience({ faultId: "" }))).toThrow(/faultId 形如非空字符串/);
    expect(() => store.record(makeExperience({ outcome: "bad" as "correct" }))).toThrow(/outcome 为 correct\|wrong/);
    expect(() => store.record(makeExperience({ round: -1 }))).toThrow(/round 形如非负整数/);
    expect(() => store.record(makeExperience({ score: 1.5 }))).toThrow(/score ∈ \[0,1\]/);
    expect(() => store.record(makeExperience({ diagnosticPath: "x" as unknown as string[] }))).toThrow(/diagnosticPath 形如 string\[\]/);
  });

  it("record 去重：同轮同签名+outcome 判重返回 false；跨轮保留", () => {
    const store = new DiagnosisExperienceStore();
    const base = makeExperience({});
    expect(store.record(base)).toBe(true);
    // 同轮同签名+outcome → 去重拒绝
    expect(store.record(makeExperience({ id: "dexp:fault-a:0:dup", score: 0.9 }))).toBe(false);
    // 同轮不同 outcome → 允许
    expect(store.record(makeExperience({ id: "dexp:fault-a:0:w", outcome: "wrong", score: 0.5 }))).toBe(true);
    // 跨轮同 outcome → 允许（供 step 增量学习）
    expect(store.record(makeExperience({ id: "dexp:fault-a:1", round: 1 }))).toBe(true);
    expect(store.size()).toBe(3);
  });

  it("list 按 round 升序 + id 字典序稳定排序", () => {
    const store = new DiagnosisExperienceStore();
    store.record(makeExperience({ id: "dexp:fault-b:2", faultId: "fault-b", round: 2 }));
    store.record(makeExperience({ id: "dexp:fault-a:1", round: 1 }));
    store.record(makeExperience({ id: "dexp:fault-a:0", round: 0 }));
    const ids = store.list().map((e) => e.id);
    expect(ids).toEqual(["dexp:fault-a:0", "dexp:fault-a:1", "dexp:fault-b:2"]);
  });

  it("retrieve 按签名命中 + faultId 兜底命中，round 降序 → score 降序稳定，topK 截断", () => {
    const store = new DiagnosisExperienceStore();
    store.record(makeExperience({ id: "dexp:a:0", round: 0, score: 0.6, faultId: "a" }));
    // 上面一条用默认签名 0x1234；再录同签名不同 fault + 同 fault 不同签名
    store.record(makeExperience({ id: "dexp:b:2", faultId: "b", round: 2, score: 0.9, traceSignature: "0x9999" }));
    store.record(makeExperience({ id: "dexp:a:1", faultId: "a", round: 1, score: 0.7, traceSignature: "0xabcd" }));
    // 同签名检索：命中 dexp:a:0（0x1234）
    const bySig = store.retrieve({ signature: "0x1234" });
    expect(bySig.map((e) => e.id)).toEqual(["dexp:a:0"]);
    // faultId 兜底：fault a 命中两条（签名 0x1234 + 0xabcd），round 降序
    const byFault = store.retrieve({ signature: "0x0000", faultId: "a" });
    expect(byFault.map((e) => e.id)).toEqual(["dexp:a:1", "dexp:a:0"]);
    // topK 截断
    const top1 = store.retrieve({ signature: "0x0000", faultId: "a" }, 1);
    expect(top1.map((e) => e.id)).toEqual(["dexp:a:1"]);
  });

  it("computeTraceSignature：同 fault 不同 variantSeed 的轨迹指纹相同；不同故障结构指纹不同", () => {
    const a1 = DIAG_FAULT_LIBRARY.find((s) => s.id === "skill-logic-calc-a")!;
    const fx1 = a1.inject(normalTraceBuilder(a1, SEED), { seed: SEED, variantSeed: 11 });
    const fx2 = a1.inject(normalTraceBuilder(a1, SEED), { seed: SEED, variantSeed: 99 });
    expect(computeTraceSignature(fx1.spans)).toBe(computeTraceSignature(fx2.spans));
    const p1 = DIAG_FAULT_LIBRARY.find((s) => s.id === "prompt-defect-vague-a")!;
    const fxp = p1.inject(normalTraceBuilder(p1, SEED), { seed: SEED, variantSeed: 11 });
    expect(computeTraceSignature(fxp.spans)).not.toBe(computeTraceSignature(fx1.spans));
  });

  it("审计：store 全程不触碰 Date.now / Math.random", () => {
    const store = new DiagnosisExperienceStore();
    const audit = auditForbidden(() => {
      store.record(makeExperience({}));
      store.retrieve({ signature: "0x1234" });
      store.list();
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });
});

describe("DiagnosisEvolver（u-e30 V10）", () => {
  it("coldStart：权重 = DEFAULT_RULES，topK=0，rounds=0，confidenceThreshold=0.6", () => {
    const evolver = new DiagnosisEvolver({ store: new DiagnosisExperienceStore(), library: [...DIAG_FAULT_LIBRARY], seed: SEED });
    const cs = evolver.coldStart();
    for (const rule of DEFAULT_RULES) {
      expect(cs.ruleWeights[rule.name]).toBe(rule.weight);
    }
    expect(cs.topK).toBe(0);
    expect(cs.rounds).toBe(0);
    expect(cs.confidenceThreshold).toBe(EVOLVER_DEFAULTS.confidenceThreshold);
  });

  it("step 确定性：同 seed 两次 step 结果一致；按 ±lr 更新权重", () => {
    const store = new DiagnosisExperienceStore();
    // 模拟一轮沉淀：skill-logic-calc-a 正确（无权重变化），external-dep-api-a 错误（tool-call 贡献 -lr、external-dep 方向 +lr）
    store.record(
      makeExperience({
        id: "dexp:skill-logic-calc-a:0",
        faultId: "skill-logic-calc-a",
        rootCauseType: "skill-logic",
        diagnosticPath: ["rule:logic-loop-timeout", "rule:prompt-vague-timeout", "concl:skill-logic"],
        outcome: "correct",
        round: 0,
      }),
    );
    store.record(
      makeExperience({
        id: "dexp:external-dep-api-a:0",
        faultId: "external-dep-api-a",
        rootCauseType: "tool-call",
        diagnosticPath: ["rule:tool-api-error", "rule:ext-dep-timeout", "concl:tool-call"],
        outcome: "wrong",
        round: 0,
      }),
    );
    const evolver = new DiagnosisEvolver({ store, library: [...DIAG_FAULT_LIBRARY], seed: SEED });
    const a = evolver.step(evolver.coldStart());
    const b = evolver.step(evolver.coldStart());
    expect(a).toEqual(b);
    expect(a.rounds).toBe(1);
    expect(a.topK).toBe(EVOLVER_DEFAULTS.topK);
    // 正确经验：logic-loop-timeout +lr；错误经验：tool-api-error -lr、ext-dep-timeout +lr
    expect(a.ruleWeights["logic-loop-timeout"]).toBeCloseTo(1 + EVOLVER_DEFAULTS.lr, 6);
    expect(a.ruleWeights["tool-api-error"]).toBeCloseTo(1 - EVOLVER_DEFAULTS.lr, 6);
    expect(a.ruleWeights["ext-dep-timeout"]).toBeCloseTo(0.3 + EVOLVER_DEFAULTS.lr, 6);
    expect(a.ruleWeights["prompt-vague-timeout"]).toBe(0.3);
  });

  it("step 权重 clamp：权重不越界", () => {
    const store = new DiagnosisExperienceStore();
    // 让 context-loss 规则多次正确 → 权重封顶 maxWeight；构造 30 条不同轮 correct 经验
    for (let r = 0; r < 30; r++) {
      store.record(
        makeExperience({
          id: `dexp:context-loss-split-a:${r}`,
          faultId: "context-loss-split-a",
          rootCauseType: "context-loss",
          diagnosticPath: ["rule:ctx-hash-mismatch"],
          outcome: "correct",
          round: r,
        }),
      );
    }
    const evolver = new DiagnosisEvolver({ store, library: [...DIAG_FAULT_LIBRARY], seed: SEED });
    // step 只处理 round === strategy.rounds(=0) 的经验，只更新一次 +lr
    const s1 = evolver.step(evolver.coldStart());
    expect(s1.ruleWeights["ctx-hash-mismatch"]).toBeCloseTo(1 + EVOLVER_DEFAULTS.lr, 6);
    // 直接构造封顶验证：clamp 生效于 maxWeight
    const fat = new DiagnosisExperienceStore();
    for (let r = 0; r < 60; r++) {
      fat.record(
        makeExperience({
          id: `dexp:context-loss-split-a:${r}`,
          faultId: "context-loss-split-a",
          rootCauseType: "context-loss",
          diagnosticPath: ["rule:ctx-hash-mismatch"],
          outcome: "correct",
          round: r,
        }),
      );
    }
    const ev2 = new DiagnosisEvolver({ store: fat, library: [...DIAG_FAULT_LIBRARY], seed: SEED });
    let strat: EvolverStrategy = ev2.coldStart();
    for (let i = 0; i < 50; i++) {
      strat = ev2.step(strat);
      expect(strat.ruleWeights["ctx-hash-mismatch"]).toBeLessThanOrEqual(EVOLVER_DEFAULTS.maxWeight + 1e-9);
      expect(strat.ruleWeights["ctx-hash-mismatch"]).toBeGreaterThanOrEqual(EVOLVER_DEFAULTS.minWeight - 1e-9);
    }
  });

  it("run：自进化收敛（越用越准）——冷启动后准确率上升 ≥30%、收敛无退化、cv ≤10%", () => {
    const evolver = new DiagnosisEvolver({ store: new DiagnosisExperienceStore(), library: [...DIAG_FAULT_LIBRARY], seed: SEED });
    const { series, outcome } = evolver.run(fixtureFactory);
    expect(series.length).toBe(outcome.rounds);
    expect(series[0].rounds).toBe(0);
    expect(series[0].topK).toBe(0);
    expect(series[series.length - 1].topK).toBe(EVOLVER_DEFAULTS.topK);

    // 冷启动归因基线 8/12
    expect(outcome.accuracySeries[0]).toBeCloseTo(8 / 12, 6);
    // 自进化后全对（4 个模糊对翻转；已记住 fault 由 correct 先验钉住）
    expect(outcome.accuracySeries[outcome.accuracySeries.length - 1]).toBe(1);
    // 提升 ≥30%（指标 4）与无退化（指标 4）
    expect(outcome.improvePct).toBeGreaterThanOrEqual(30);
    expect(outcome.noRegression).toBe(true);
    // 收敛轮数 ≤ maxRounds
    expect(outcome.rounds).toBeLessThanOrEqual(EVOLVER_DEFAULTS.maxRounds);
    // 同一故障重复诊断 cv ≤10%（指标 5）
    expect(outcome.cv).toBeLessThanOrEqual(0.1);
  });

  it("run 确定性：同 seed 独立 store 两次 run 逐字段一致", () => {
    const runOnce = (): ReturnType<DiagnosisEvolver["run"]> => {
      const evolver = new DiagnosisEvolver({ store: new DiagnosisExperienceStore(), library: [...DIAG_FAULT_LIBRARY], seed: SEED });
      return evolver.run(fixtureFactory);
    };
    const a = runOnce();
    const b = runOnce();
    expect(a).toEqual(b);
  });

  it("run 审计：全程不触碰 Date.now / Math.random；非法参数抛中文错误", () => {
    const audit = auditForbidden(() => {
      const evolver = new DiagnosisEvolver({ store: new DiagnosisExperienceStore(), library: [...DIAG_FAULT_LIBRARY], seed: SEED });
      evolver.run(fixtureFactory);
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
    expect(() => new DiagnosisEvolver({ store: new DiagnosisExperienceStore(), library: [], seed: 1 })).toThrow(/非空 DiagFaultSpec\[\]/);
    expect(() => new DiagnosisEvolver({ store: new DiagnosisExperienceStore(), library: [...DIAG_FAULT_LIBRARY], seed: -1 })).toThrow(/非负整数/);
    expect(() => new DiagnosisEvolver({ store: new DiagnosisExperienceStore(), library: [...DIAG_FAULT_LIBRARY], seed: 1, lr: 0 })).toThrow(/lr 形如正数/);
  });
});
