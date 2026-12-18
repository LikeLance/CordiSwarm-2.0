import { describe, expect, it } from "vitest";
import { consensusContractSuite, type ContractTestHarness } from "../../src/distributed/consensus/engine.ts";
import { GossipEngine } from "../../src/distributed/consensus/gossip.ts";

const harness: ContractTestHarness = { test: (name, fn) => it(name, fn) };

function make(opts: {
  nodes: string[];
  f: number;
  seed: number;
  byzantine?: string[];
  lossRate?: number;
  maxRounds?: number;
}): GossipEngine {
  return new GossipEngine({
    nodes: opts.nodes,
    seed: opts.seed,
    lossRate: opts.lossRate,
    maxRounds: opts.maxRounds,
  });
}

describe("gossip 契约（R08）", () => {
  consensusContractSuite((o) => make(o), harness);
});

describe("gossip 聚合收敛（R09）", () => {
  it("N=16、10% 丢包：单提案 ≤8 轮收敛且 agreement=1、valid=true", () => {
    const engine = new GossipEngine({ nodes: Array.from({ length: 16 }, (_, i) => `n${i}`), seed: 20260901, lossRate: 0.1 });
    engine.propose({ id: "p1", value: "v1", proposer: "n0" });
    for (let i = 0; i < 8 && engine.decided().decided === null; i++) engine.round();
    const stats = engine.decided();
    expect(stats.decided).toBe("v1");
    expect(stats.agreementRate).toBe(1);
    expect(stats.valid).toBe(true);
    expect(stats.rounds).toBeLessThanOrEqual(8);
  });

  it("多数聚合：10 票 v1 / 6 票 v2 收敛到 v1（多数胜出）", () => {
    const engine = new GossipEngine({ nodes: Array.from({ length: 16 }, (_, i) => `n${i}`), seed: 20260902, lossRate: 0.1 });
    for (let i = 0; i < 10; i++) engine.propose({ id: `a${i}`, value: "v1", proposer: `n${i}` });
    for (let i = 10; i < 16; i++) engine.propose({ id: `b${i}`, value: "v2", proposer: `n${i}` });
    for (let i = 0; i < 8 && engine.decided().decided === null; i++) engine.round();
    const stats = engine.decided();
    expect(stats.decided).toBe("v1");
    expect(stats.valid).toBe(true);
    expect(stats.agreementRate).toBe(1);
  });

  it("消息计数上限：messages ≤ N×(N-1)×rounds（push 全互连逐轮上界）", () => {
    const engine = new GossipEngine({ nodes: Array.from({ length: 16 }, (_, i) => `n${i}`), seed: 20260903, lossRate: 0.1 });
    engine.propose({ id: "p1", value: "v1", proposer: "n0" });
    for (let i = 0; i < 8 && engine.decided().decided === null; i++) engine.round();
    const stats = engine.decided();
    expect(stats.messages).toBeLessThanOrEqual(16 * 15 * Math.max(stats.rounds, 1));
    expect(stats.messages).toBeGreaterThan(0);
  });

  it("确定性：同 seed 两次运行事件摘要一致，不同 seed（有丢包）摘要分化", () => {
    const run = (seed: number): string => {
      const engine = new GossipEngine({ nodes: Array.from({ length: 8 }, (_, i) => `n${i}`), seed, lossRate: 0.3 });
      engine.propose({ id: "p1", value: "v1", proposer: "n0" });
      for (let i = 0; i < 8 && engine.decided().decided === null; i++) engine.round();
      return engine.digest();
    };
    expect(run(20260904)).toBe(run(20260904));
    expect(run(20260904)).not.toBe(run(20260905));
  });

  it("decided() 幂等：收敛后继续 round() 不改变统计", () => {
    const engine = new GossipEngine({ nodes: ["n0", "n1", "n2"], seed: 20260906, lossRate: 0.1 });
    engine.propose({ id: "p1", value: "v1", proposer: "n0" });
    for (let i = 0; i < 8 && engine.decided().decided === null; i++) engine.round();
    const before = engine.decided();
    engine.round();
    engine.round();
    expect(engine.decided()).toEqual(before);
  });

  it("10% 丢包 + N=16 多提案场景 ≤8 轮收敛（M4 验收口径）", () => {
    for (const seed of [20260901, 20260907, 20260908]) {
      const engine = new GossipEngine({ nodes: Array.from({ length: 16 }, (_, i) => `n${i}`), seed, lossRate: 0.1 });
      engine.propose({ id: "p1", value: "alpha", proposer: "n0" });
      engine.propose({ id: "p2", value: "alpha", proposer: "n7" });
      engine.propose({ id: "p3", value: "beta", proposer: "n15" });
      for (let i = 0; i < 8 && engine.decided().decided === null; i++) engine.round();
      const stats = engine.decided();
      expect(stats.decided).toBe("alpha");
      expect(stats.rounds).toBeLessThanOrEqual(8);
    }
  });
});
