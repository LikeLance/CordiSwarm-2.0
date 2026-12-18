import { describe, expect, it } from "vitest";
import { consensusContractSuite, type ContractTestHarness } from "../../src/distributed/consensus/engine.ts";
import { PbftEngine, type ByzantineBehavior } from "../../src/distributed/consensus/pbft.ts";

const harness: ContractTestHarness = { test: (name, fn) => it(name, fn) };

function make(o: { nodes: string[]; f: number; seed: number; byzantine?: string[]; lossRate?: number; maxRounds?: number }): PbftEngine {
  return new PbftEngine({
    nodes: o.nodes,
    f: o.f,
    seed: o.seed,
    byzantine: o.byzantine,
    maxRounds: o.maxRounds,
  });
}

function runUntilDecided(engine: PbftEngine, maxRounds = 8): void {
  for (let i = 0; i < maxRounds && engine.decided().decided === null; i++) engine.round();
}

describe("pbft 契约（R08）", () => {
  consensusContractSuite(make, harness);
});

describe("pbft 三阶段收敛（R10）", () => {
  it("N=7 F=2 无拜占庭：诚实主节点 1 轮决议", () => {
    const engine = new PbftEngine({ nodes: Array.from({ length: 7 }, (_, i) => `n${i}`), f: 2, seed: 20260901 });
    engine.propose({ id: "p1", value: "v1", proposer: "n0" });
    runUntilDecided(engine);
    const stats = engine.decided();
    expect(stats.decided).toBe("v1");
    expect(stats.rounds).toBe(1);
    expect(stats.agreementRate).toBe(1);
    expect(stats.valid).toBe(true);
  });

  it("N=7 F=2 含 2 个拜占庭节点（seed 行为脚本）：≤4 轮收敛", () => {
    for (const seed of [20260901, 20260902, 20260903]) {
      const engine = new PbftEngine({
        nodes: Array.from({ length: 7 }, (_, i) => `n${i}`),
        f: 2,
        seed,
        byzantine: ["n5", "n6"],
      });
      engine.propose({ id: "p1", value: "v1", proposer: "n0" });
      runUntilDecided(engine);
      const stats = engine.decided();
      expect(stats.decided).toBe("v1");
      expect(stats.rounds).toBeLessThanOrEqual(4);
      expect(stats.agreementRate).toBe(1);
      expect(stats.valid).toBe(true);
    }
  });

  it("N=4 F=1：三类拜占庭行为（沉默/伪造/双重投票）下均 ≤4 轮收敛", () => {
    const behaviors: ByzantineBehavior[] = ["silent", "fake", "dup"];
    for (const behavior of behaviors) {
      const engine = new PbftEngine({
        nodes: ["n0", "n1", "n2", "n3"],
        f: 1,
        seed: 20260904,
        byzantine: ["n3"],
        byzantineBehaviors: { n3: behavior },
      });
      engine.propose({ id: "p1", value: "v1", proposer: "n0" });
      runUntilDecided(engine);
      const stats = engine.decided();
      expect(stats.decided).toBe("v1");
      expect(stats.rounds).toBeLessThanOrEqual(4);
      expect(stats.valid).toBe(true);
    }
  });

  it("N=4 F=1：伪造值主节点触发视图切换后仍收敛，且决议必为诚实提案值", () => {
    const engine = new PbftEngine({
      nodes: ["n0", "n1", "n2", "n3"],
      f: 1,
      seed: 20260905,
      byzantine: ["n0"],
      byzantineBehaviors: { n0: "fake" },
    });
    engine.propose({ id: "p1", value: "v1", proposer: "n1" });
    runUntilDecided(engine);
    const stats = engine.decided();
    expect(stats.decided).toBe("v1");
    expect(stats.rounds).toBeGreaterThanOrEqual(2); // 视图切换发生
    expect(stats.rounds).toBeLessThanOrEqual(4);
    expect(stats.valid).toBe(true);
  });

  it("N=4 F=1：沉默主节点触发视图切换后收敛", () => {
    const engine = new PbftEngine({
      nodes: ["n0", "n1", "n2", "n3"],
      f: 1,
      seed: 20260906,
      byzantine: ["n0"],
      byzantineBehaviors: { n0: "silent" },
    });
    engine.propose({ id: "p1", value: "v1", proposer: "n2" });
    runUntilDecided(engine);
    const stats = engine.decided();
    expect(stats.decided).toBe("v1");
    expect(stats.rounds).toBe(2); // view0 失败 → view1（n1 诚实主节点）决议
    expect(stats.valid).toBe(true);
  });

  it("伪造值票数不足 quorum：决议值永远不在伪造集合中", () => {
    const engine = new PbftEngine({
      nodes: ["n0", "n1", "n2", "n3"],
      f: 1,
      seed: 20260907,
      byzantine: ["n3"],
      byzantineBehaviors: { n3: "fake" },
    });
    engine.propose({ id: "p1", value: "v1", proposer: "n0" });
    runUntilDecided(engine);
    const stats = engine.decided();
    expect(stats.decided).toBe("v1");
    expect(stats.decided).not.toBe("fake:n3");
  });

  it("确定性：同 seed 两次运行事件摘要一致", () => {
    const run = (seed: number): string => {
      const engine = new PbftEngine({
        nodes: Array.from({ length: 7 }, (_, i) => `n${i}`),
        f: 2,
        seed,
        byzantine: ["n5", "n6"],
      });
      engine.propose({ id: "p1", value: "v1", proposer: "n0" });
      runUntilDecided(engine);
      return engine.digest();
    };
    expect(run(20260908)).toBe(run(20260908));
  });

  it("拜占庭提案者的伪造提案不进入诚实提案池（validity 保护）", () => {
    const engine = new PbftEngine({
      nodes: ["n0", "n1", "n2", "n3"],
      f: 1,
      seed: 20260909,
      byzantine: ["n3"],
    });
    engine.propose({ id: "p1", value: "v1", proposer: "n0" });
    engine.propose({ id: "p2", value: "evil", proposer: "n3" }); // 拜占庭提案
    runUntilDecided(engine);
    const stats = engine.decided();
    expect(stats.decided).toBe("v1");
    expect(stats.valid).toBe(true);
  });

  it("reachQuorum：票数并列时选择字典序更小的值", () => {
    const engine = new PbftEngine({ nodes: ["n0", "n1", "n2", "n3"], f: 0, seed: 1 });
    const reachQuorum = (engine as unknown as {
      reachQuorum(votes: Map<string, string>, quorum: number): string | null;
    }).reachQuorum.bind(engine);
    expect(reachQuorum(new Map([
      ["n0", "b"],
      ["n1", "b"],
      ["n2", "a"],
      ["n3", "a"],
    ]), 2)).toBe("a");
  });
});
