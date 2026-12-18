/** QA 独立对抗性核验（软件-qa-engineer 补写，仅进 tests/qa/）：
 *
 * 主理人批准的偏差 3「PBFT 拜占庭节点取队尾 → 初始提案者恒为诚实节点」的对抗验证，
 * 以及既有测试未覆盖的薄弱点：
 * 1. N=1 单节点共识（PBFT / Gossip）：单节点能否在预算内自决；
 * 2. 全节点崩溃后的恢复：donors=0 分支（无供体）不抛错、终态一致；
 * 3. 调度器丢包率 100%：事件流全为 drop、无 deliver、事件不泄漏 PRNG（不同 seed 事件一致）；
 * 4. Gossip 丢包率 100%：消息不可达时引擎不挂、decided=null、rounds 停在预算；
 * 5. PBFT N=4 F=1：拜占庭节点为「双投 / 伪造 / 沉默」主节点时，诚实节点仍一致决议。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { describe, expect, it } from "vitest";
import { ClusterNode } from "../../src/distributed/node.ts";
import { DeterministicScheduler } from "../../src/distributed/scheduler.ts";
import { StateShareLayer } from "../../src/distributed/state-share.ts";
import { TxLog } from "../../src/distributed/txlog.ts";
import { TxCoordinator } from "../../src/distributed/transaction.ts";
import { recover } from "../../src/distributed/recovery.ts";
import { PbftEngine, type ByzantineBehavior } from "../../src/distributed/consensus/pbft.ts";
import { GossipEngine } from "../../src/distributed/consensus/gossip.ts";
import { ClusterRuntime } from "../../src/distributed/cluster.ts";
import { loadPipelineScenario, buildInstance } from "../../src/distributed/scenarios/pipeline.ts";

function makeNodes(count: number): ClusterNode[] {
  return Array.from({ length: count }, (_, i) =>
    new ClusterNode({ id: `n${i}`, role: i === 0 ? "aggregator" : "worker" }),
  );
}

function starNeighbors(nodeIds: string[]): Record<string, string[]> {
  const others = nodeIds.filter((id) => id !== "n0");
  const neighbors: Record<string, string[]> = {};
  for (const id of nodeIds) neighbors[id] = id === "n0" ? others : ["n0"];
  return neighbors;
}

describe("QA 对抗：N=1 单节点共识", () => {
  it("PbftEngine N=1 F=0：单节点 1 轮内决议，agreement=1 / valid=true", () => {
    const engine = new PbftEngine({ nodes: ["n0"], f: 0, seed: 20260901 });
    engine.propose({ id: "p1", value: "v1", proposer: "n0" });
    for (let i = 0; i < 8 && engine.decided().decided === null; i++) engine.round();
    const s = engine.decided();
    expect(s.decided).toBe("v1");
    expect(s.rounds).toBeLessThanOrEqual(1);
    expect(s.agreementRate).toBe(1);
    expect(s.valid).toBe(true);
  });

  it("GossipEngine N=1：单节点自收敛为自身提案", () => {
    const engine = new GossipEngine({ nodes: ["n0"], seed: 20260901, maxRounds: 4 });
    engine.propose({ id: "p1", value: "v1", proposer: "n0" });
    for (let i = 0; i < 4 && engine.decided().decided === null; i++) engine.round();
    const s = engine.decided();
    expect(s.decided).toBe("v1");
    expect(s.agreementRate).toBe(1);
    expect(s.valid).toBe(true);
  });
});

describe("QA 对抗：全节点崩溃后的恢复（donors=0 分支）", () => {
  it("全部节点崩溃：恢复不抛错、全部重启、consistencyRate=1、悬挂清零", () => {
    const nodes = makeNodes(4);
    const scheduler = new DeterministicScheduler({ nodes, seed: 20260901 });
    const stateShare = new StateShareLayer({ nodes, scheduler, neighbors: starNeighbors(nodes.map((n) => n.id)) });
    const log = new TxLog();
    const tx = new TxCoordinator({ nodes, scheduler, log });

    tx.begin("t1", [
      { nodeId: "n0", op: { key: "a", value: 1, mode: "set" } },
      { nodeId: "n1", op: { key: "b", value: 2, mode: "set" } },
    ]);
    tx.run("t1");
    stateShare.syncRound();
    scheduler.step(1);
    stateShare.syncRound();

    // 全部节点崩溃
    for (const n of nodes) n.crash();

    const report = recover(
      nodes.map((n) => n.id),
      { nodes, scheduler, txCoordinator: tx, stateShare, log },
    );
    expect(report.consistencyRate).toBe(1);
    expect(report.hungTxs).toBe(0);
    expect(nodes.every((n) => n.alive)).toBe(true);
    // 已提交事务无残留破坏
    expect(nodes.every((n) => n.state["a"] === 1)).toBe(true);
    expect(stateShare.check().consistent).toBe(true);
  });
});

describe("QA 对抗：调度器丢包率 100% 的终态", () => {
  it("事件序列全为 drop、无 deliver、不同 seed 事件一致（事件不泄漏 PRNG）", () => {
    const run = (seed: number): { events: ReturnType<DeterministicScheduler["eventLog"]>; digest: string } => {
      const nodes = makeNodes(4);
      const scheduler = new DeterministicScheduler({ nodes, seed, faults: { lossRate: 1 } });
      for (let k = 0; k < 5; k++) {
        for (const to of ["n1", "n2", "n3"]) {
          scheduler.send({ id: "", from: "n0", to, step: scheduler.now(), seq: k, kind: "sync", payload: { v: k } });
        }
        scheduler.step(1);
      }
      return { events: scheduler.eventLog(), digest: scheduler.digest() };
    };
    const a = run(20260901);
    const b = run(20260902);
    expect(a.events.length).toBeGreaterThan(0);
    expect(a.events.every((e) => e.kind === "drop")).toBe(true);
    expect(a.events.some((e) => e.kind === "deliver")).toBe(false);
    expect(a.events).toEqual(b.events); // 丢包率 1 饱和：事件序列与 seed 无关
    expect(a.digest).toBe(b.digest);
    expect(a.digest).toMatch(/^0x[0-9a-f]{8}$/);
  });
});

describe("QA 对抗：Gossip 丢包率 100% 不收敛", () => {
  it("消息不可达：decided=null、rounds 停在预算、无异常", () => {
    const engine = new GossipEngine({ nodes: ["n0", "n1", "n2", "n3"], seed: 20260901, lossRate: 1, maxRounds: 4 });
    engine.propose({ id: "p1", value: "v1", proposer: "n0" });
    for (let i = 0; i < 4; i++) engine.round();
    const s = engine.decided();
    expect(s.decided).toBeNull();
    expect(s.rounds).toBe(4);
    expect(s.messages).toBeGreaterThan(0); // 消息已 send（随后被丢包）
    expect(s.agreementRate).toBe(0.25); // 仅 n0 有 belief
  });
});

describe("QA 对抗：PBFT N=4 F=1 拜占庭主节点三类行为", () => {
  it.each<ByzantineBehavior>(["silent", "fake", "dup"])(
    "拜占庭主节点 %s：诚实节点仍一致决议 v1，agreement=1 / valid=true / ≤4 轮",
    (behavior) => {
      const engine = new PbftEngine({
        nodes: ["n0", "n1", "n2", "n3"],
        f: 1,
        seed: 20260902,
        byzantine: ["n0"], // n0 为 view0 主节点（拜占庭），验证偏差 3 的兜底安全性
        byzantineBehaviors: { n0: behavior },
      });
      engine.propose({ id: "p1", value: "v1", proposer: "n1" });
      engine.propose({ id: "p2", value: "v1", proposer: "n2" });
      for (let i = 0; i < 8 && engine.decided().decided === null; i++) engine.round();
      const s = engine.decided();
      expect(s.decided).toBe("v1");
      expect(s.agreementRate).toBe(1);
      expect(s.valid).toBe(true);
      expect(s.rounds).toBeLessThanOrEqual(4);
    },
  );
});

describe("QA 规模合理性（R17）", () => {
  it("pipeline 场景：42 任务 / 8 节点 / 依赖深度 ≥4（seed 20260901）", () => {
    const scenario = loadPipelineScenario();
    const instance = buildInstance(scenario, 20260901);
    expect(instance.tasks.length).toBe(42);
    expect(instance.nodes.length).toBe(8);
    expect(maxDepth(instance.tasks)).toBeGreaterThanOrEqual(4);
  });
});

describe("QA 复现（M10 cluster.run 口径）", () => {
  it("同 seed 两次 cluster.run 完整会话事件摘要一致", () => {
    const run = (seed: number): string => {
      const rt = new ClusterRuntime({ seed, nodeCount: 4 });
      rt.txCoordinator.begin("t1", [
        { nodeId: "n1", op: { key: "a", value: 1, mode: "set" } },
        { nodeId: "n2", op: { key: "b", value: 2, mode: "set" } },
      ]);
      rt.txCoordinator.run("t1");
      for (let i = 0; i < 5; i++) {
        rt.step(1);
        rt.stateShare.syncRound();
      }
      return rt.status().digest;
    };
    expect(run(20260901)).toBe(run(20260901));
  });
});

/** 依赖图最大深度（含根，根深度=1） */
function maxDepth(tasks: Array<{ id: string; deps: string[] }>): number {
  const depth = new Map<string, number>();
  const walk = (id: string): number => {
    if (depth.has(id)) return depth.get(id)!;
    const t = tasks.find((x) => x.id === id)!;
    const d = t.deps.length === 0 ? 1 : 1 + Math.max(...t.deps.map(walk));
    depth.set(id, d);
    return d;
  };
  return Math.max(...tasks.map((t) => walk(t.id)));
}
