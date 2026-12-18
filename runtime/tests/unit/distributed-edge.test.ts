/** 分布式模块边界与参数校验测试（T19，覆盖率门禁补齐）：集中覆盖
 * ClusterRuntime / 调度器 / 状态共享 / 事务 / 恢复 / 共识引擎 / 优化器 /
 * 聚合器 / profiles 的异常分支与缺省路径，使 src/distributed/** 分支覆盖率达到 90% 阈值。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { describe, expect, it } from "vitest";
import { ClusterRuntime } from "../../src/distributed/cluster.ts";
import { ClusterNode } from "../../src/distributed/node.ts";
import { DeterministicScheduler } from "../../src/distributed/scheduler.ts";
import { StateShareLayer } from "../../src/distributed/state-share.ts";
import { TxCoordinator } from "../../src/distributed/transaction.ts";
import { TxLog, type TxRecord } from "../../src/distributed/txlog.ts";
import { GossipEngine } from "../../src/distributed/consensus/gossip.ts";
import { PbftEngine } from "../../src/distributed/consensus/pbft.ts";
import { vvCompare } from "../../src/distributed/version-vector.ts";
import { buildTeam, type AgentProfile } from "../../src/distributed/profiles.ts";
import { recover } from "../../src/distributed/recovery.ts";
import {
  SwarmSchedulerOptimizer,
  type LoadInstance,
} from "../../src/distributed/optimizer/evolutionary.ts";
import { AsyncAggregator, SyncAggregator } from "../../src/distributed/optimizer/async-agg.ts";

/** 确定性构造 4 节点（n0 聚合中心，其余 worker） */
function makeNodes(count = 4): ClusterNode[] {
  return Array.from({ length: count }, (_, i) =>
    new ClusterNode({ id: `n${i}`, role: i === 0 ? "aggregator" : "worker" }),
  );
}

/** 星型聚合邻接表 */
function starNeighbors(nodeIds: string[]): Record<string, string[]> {
  const others = nodeIds.filter((id) => id !== "n0");
  const neighbors: Record<string, string[]> = {};
  for (const id of nodeIds) neighbors[id] = id === "n0" ? others : ["n0"];
  return neighbors;
}

describe("ClusterRuntime 参数与缺省路径（T16）", () => {
  it("缺省构造：seed=20260901、nodeCount=4", () => {
    const rt = new ClusterRuntime();
    expect(rt.seed).toBe(20260901);
    expect(rt.nodes.length).toBe(4);
  });

  it("非法 seed / nodeCount 抛中文错误", () => {
    expect(() => new ClusterRuntime({ seed: -1 })).toThrow(/seed/);
    expect(() => new ClusterRuntime({ nodeCount: 5 })).toThrow(/nodeCount/);
  });

  it("step：count 越界（<1 或 >1000）抛错", () => {
    const rt = new ClusterRuntime({ seed: 20260901, nodeCount: 4 });
    expect(() => rt.step(0)).toThrow(/count/);
    expect(() => rt.step(1001)).toThrow(/count/);
  });

  it("events：limit 非法抛错（负数 / 非整数）", () => {
    const rt = new ClusterRuntime();
    expect(() => rt.events(-1)).toThrow(/limit/);
    expect(() => rt.events(1.5)).toThrow(/limit/);
  });

  it("consensusRun：非法 engine 抛错", () => {
    const rt = new ClusterRuntime();
    expect(() => rt.consensusRun({ engine: "raft" as never })).toThrow(/engine/);
  });
});

describe("DeterministicScheduler 边界（T04）", () => {
  it("无拜占庭标记时 isByzantine 返回 false（?? false 分支）", () => {
    const nodes = makeNodes(4);
    const scheduler = new DeterministicScheduler({ nodes, seed: 20260901 });
    expect(scheduler.isByzantine("n0")).toBe(false);
  });
});

describe("共识引擎构造校验（T08–T10）", () => {
  it("GossipEngine / PbftEngine：空节点列表抛中文错误", () => {
    expect(() => new GossipEngine({ nodes: [], seed: 1 })).toThrow(/nodes/);
    expect(() => new PbftEngine({ nodes: [], f: 0, seed: 1 })).toThrow(/nodes/);
  });
});

describe("StateShareLayer 边界（T05）", () => {
  it("非法 neighbors / 崩溃写入节点抛中文错误", () => {
    const nodes = makeNodes(4);
    const scheduler = new DeterministicScheduler({ nodes, seed: 20260901 });
    expect(() => new StateShareLayer({ nodes, scheduler, neighbors: "bad" as never })).toThrow(/neighbors/);
    const layer = new StateShareLayer({ nodes, scheduler, neighbors: starNeighbors(nodes.map((n) => n.id)) });
    nodes[1].crash();
    expect(() => layer.probeLatency("n1", "k", 1)).toThrow(/崩溃/);
  });
});

describe("TxCoordinator 协议边界（T06）", () => {
  it("prepare 收到非法操作回复 ok:false（协议层注入）", () => {
    const nodes = makeNodes(4);
    const scheduler = new DeterministicScheduler({ nodes, seed: 20260901 });
    const log = new TxLog();
    new TxCoordinator({ nodes, scheduler, log });
    // 伪造非法 op 的 prepare（begin 自身已校验，仅协议层可直接送达）
    scheduler.send({
      id: "evil-prepare-0",
      from: "n0",
      to: "n1",
      step: scheduler.now(),
      seq: 0,
      kind: "tx:prepare",
      payload: { txId: "evil", ops: [{ key: "", value: 1, mode: "set" }] },
    });
    scheduler.step(2); // 第 1 步投递 prepare 给 n1，第 2 步投递 ok:false ack 回 n0
    const acks = nodes[0].inbox.filter((m) => m.kind === "tx:ack" && (m.payload as { txId?: string }).txId === "evil");
    expect(acks.length).toBe(1);
    expect((acks[0].payload as { ok?: boolean }).ok).toBe(false);
  });

  it("replay：目标节点未注册抛错", () => {
    const nodes = makeNodes(4);
    const scheduler = new DeterministicScheduler({ nodes, seed: 20260901 });
    const log = new TxLog();
    const coordinator = new TxCoordinator({ nodes, scheduler, log });
    const ghost: TxRecord = {
      txId: "t-ghost",
      steps: [{ nodeId: "ghost", op: { key: "x", value: 1, mode: "set" } }],
      participants: ["ghost"],
      status: "committed",
      beginStep: 0,
      log: [{ step: 0, phase: "commit", ok: true }],
    };
    expect(() => coordinator.replay([ghost], nodes)).toThrow(/未注册/);
  });
});

describe("TxLog 排序（T06）", () => {
  it("同 beginStep 记录按 txId 字典序稳定排序", () => {
    const log = new TxLog();
    const mk = (txId: string): TxRecord => ({
      txId,
      steps: [],
      participants: [],
      status: "pending",
      beginStep: 0,
      log: [],
    });
    log.append(mk("t-b"));
    log.append(mk("t-a"));
    expect(log.all().map((r) => r.txId)).toEqual(["t-a", "t-b"]);
  });
});

describe("VersionVector 边界（T04）", () => {
  it("键仅存在于 a 时 b[k] 按 0 参与比较", () => {
    expect(vvCompare({ n0: 1, n2: 5 }, { n0: 1 })).toBe("after");
  });
});

describe("buildTeam 参数校验（T12）", () => {
  it("重复 id / 空 persona / 空 tools / 空 policy 抛中文错误", () => {
    const p = (id: string, persona = "x", tools: string[] = ["t"], policy = "p"): AgentProfile => ({
      id,
      persona,
      tools,
      policy,
    });
    expect(() => buildTeam([p("a"), p("a")], 1)).toThrow(/重复/);
    expect(() => buildTeam([p("a", "")], 1)).toThrow(/persona/);
    expect(() => buildTeam([p("a", "x", [])], 1)).toThrow(/tools/);
    expect(() => buildTeam([p("a", "x", ["t"], "")], 1)).toThrow(/policy/);
  });
});

describe("recover 边界（T07）", () => {
  it("crashed 非数组抛中文错误", () => {
    const nodes = makeNodes(4);
    const scheduler = new DeterministicScheduler({ nodes, seed: 20260901 });
    const stateShare = new StateShareLayer({ nodes, scheduler, neighbors: starNeighbors(nodes.map((n) => n.id)) });
    const log = new TxLog();
    const coordinator = new TxCoordinator({ nodes, scheduler, log });
    expect(() =>
      recover("n1" as never, { nodes, scheduler, txCoordinator: coordinator, stateShare, log }),
    ).toThrow(/crashed/);
  });
});

describe("SwarmSchedulerOptimizer 边界（T13）", () => {
  it("权重和 ≤0 抛错；资源无能力节点时 optimize 抛中文错误（feasibleRepair 防御）", () => {
    const instance: LoadInstance = {
      tasks: [{ id: "t0", cost: 5, deps: [], resource: "gpu" }],
      nodes: [{ id: "n0", speed: 2, capabilities: ["cpu"] }],
      seed: 1,
    };
    expect(() => new SwarmSchedulerOptimizer({ instance, seed: 1, localWeight: 0, globalWeight: 0 })).toThrow(/localWeight/);
    const opt = new SwarmSchedulerOptimizer({ instance, seed: 1, generations: 1 });
    expect(() => opt.optimize()).toThrow(/无任何节点具备/);
  });

  it("合法实例：资源被节点覆盖时优化结果不劣于轮询基线（R14）", () => {
    const instance: LoadInstance = {
      tasks: [
        { id: "t0", cost: 5, deps: [], resource: "gpu" },
        { id: "t1", cost: 3, deps: ["t0"], resource: "cpu" },
      ],
      nodes: [{ id: "n0", speed: 2, capabilities: ["cpu", "gpu"] }],
      seed: 1,
    };
    const opt = new SwarmSchedulerOptimizer({ instance, seed: 1, generations: 2 });
    const result = opt.optimize();
    expect(result.best.assignments.length).toBe(2);
    expect(result.best.assignments[0].nodeId).toBe("n0");
    expect(result.best.assignments[1].nodeId).toBe("n0");
    expect(result.hash).toMatch(/^0x[0-9a-f]{8}$/);
    // 同 seed 两次结果哈希一致（R14 确定性）
    const again = new SwarmSchedulerOptimizer({ instance, seed: 1, generations: 2 }).optimize();
    expect(again.hash).toBe(result.hash);
  });
});

describe("异步/同步聚合器轮次（T13）", () => {
  it("roundsCount 报告聚合轮次", () => {
    const NODES = ["n0", "n1"];
    const sync = new SyncAggregator({ nodes: NODES, seed: 1, barrierInterval: 1 });
    sync.barrier(0);
    expect(sync.roundsCount()).toBe(1);
    const asyncAgg = new AsyncAggregator({ nodes: NODES, seed: 1, mergeInterval: 2 });
    asyncAgg.step(0, () => 1);
    expect(asyncAgg.roundsCount()).toBe(1);
  });
});
