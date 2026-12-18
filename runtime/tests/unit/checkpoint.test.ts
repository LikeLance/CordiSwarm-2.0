/** 检查点基座单测（u-e36 U01）：原子捕获 / 清单校验 / 恢复重建。 */

import { describe, expect, it } from "vitest";
import { captureCheckpoint, restoreNodeFrom, validateCheckpoint, type Checkpoint } from "../../src/distributed/checkpoint.ts";
import { ClusterNode } from "../../src/distributed/node.ts";
import { DeterministicScheduler } from "../../src/distributed/scheduler.ts";
import { StateShareLayer } from "../../src/distributed/state-share.ts";
import { TxCoordinator } from "../../src/distributed/transaction.ts";
import { TxLog } from "../../src/distributed/txlog.ts";
import type { StepBoundary } from "../../src/distributed/checkpoint.ts";

/** 4 节点星型集群 + 事务协调器（复用 chaos 构建约定） */
function build(seed: number) {
  const nodes = [
    new ClusterNode({ id: "n0", role: "aggregator" }),
    new ClusterNode({ id: "n1", role: "worker" }),
    new ClusterNode({ id: "n2", role: "worker" }),
    new ClusterNode({ id: "n3", role: "validator" }),
  ];
  const scheduler = new DeterministicScheduler({ nodes, seed });
  const stateShare = new StateShareLayer({
    nodes,
    scheduler,
    neighbors: { n0: ["n1", "n2", "n3"], n1: ["n0"], n2: ["n0"], n3: ["n0"] },
  });
  const log = new TxLog();
  const txCoordinator = new TxCoordinator({ nodes, scheduler, log });
  return { nodes, scheduler, stateShare, txCoordinator, log };
}

/** 简单任务边界清单：2 个事务步骤 + 1 个无事务步骤 */
function sampleBoundaries(seed: number): StepBoundary[] {
  return [
    { stepId: "task-1:0", taskId: "task-1", state: "done", nodeId: "n1", beginStep: 0, endStep: 2, txId: "t-a" },
    { stepId: "task-1:1", taskId: "task-1", state: "running", nodeId: "n2", beginStep: 3, txId: "t-b" },
    { stepId: "task-1:2", taskId: "task-1", state: "pending", nodeId: "n3", op: { key: "k-direct", value: "dv", mode: "set" } },
  ];
}

describe("checkpoint 检查点基座", () => {
  it("原子捕获：捕获推进 captureCostSteps 个记账步且不产生消息、不改既有状态", () => {
    const { nodes, scheduler, log } = build(20260901);
    nodes[1].apply({ key: "k1", value: "v1", mode: "set" });
    const before = scheduler.now();
    const eventsBefore = scheduler.eventLog().length;
    const cp = captureCheckpoint({ nodes, scheduler, log, taskId: "task-1", boundaries: sampleBoundaries(20260901), seed: 20260901 });
    // 捕获推进 1 步（缺省 captureCostSteps=1）
    expect(scheduler.now()).toBe(before + 1);
    // 无消息队列时捕获不产生事件（eventLog 长度不变）
    expect(scheduler.eventLog().length).toBe(eventsBefore);
    // 捕获期间不改既有状态
    expect(nodes[1].state["k1"]).toBe("v1");
    expect(validateCheckpoint(cp).ok).toBe(true);
    expect(cp.cpId).toBe("cp-task-1-0");
    expect(cp.txLogPointer).toBe(0);
    expect(cp.eventOffset).toBe(eventsBefore);
  });

  it("hash 匹配：同 seed 两次捕获的检查点 hash 相同", () => {
    const run = (): Checkpoint => {
      const { nodes, scheduler, log, txCoordinator } = build(20260901);
      txCoordinator.begin("t-a", [{ nodeId: "n1", op: { key: "x", value: 1, mode: "set" } }]);
      txCoordinator.run("t-a");
      return captureCheckpoint({ nodes, scheduler, log, taskId: "task-1", boundaries: sampleBoundaries(20260901), seed: 20260901 });
    };
    const a = run();
    const b = run();
    expect(a.hash).toBe(b.hash);
    expect(a.nodes).toEqual(b.nodes);
    expect(a.txLogPointer).toBe(b.txLogPointer);
  });

  it("事务水位：捕获时已收口事务计入 txLogPointer", () => {
    const { nodes, scheduler, log, txCoordinator } = build(20260902);
    txCoordinator.begin("t-a", [{ nodeId: "n1", op: { key: "x", value: 1, mode: "set" } }]);
    txCoordinator.run("t-a"); // committed
    txCoordinator.begin("t-b", [{ nodeId: "n2", op: { key: "y", value: 2, mode: "set" } }]);
    txCoordinator.run("t-b", { singlePhase: true }); // committing（未收口）
    const cp = captureCheckpoint({ nodes, scheduler, log, taskId: "task-1", boundaries: [], seed: 20260902 });
    expect(cp.txLogPointer).toBe(1); // 只有 t-a 收口
  });

  it("validate 检出损坏快照：篡改 hash 与篡改节点状态均失败", () => {
    const { nodes, scheduler, log } = build(20260903);
    nodes[1].apply({ key: "k", value: "v", mode: "set" });
    const cp = captureCheckpoint({ nodes, scheduler, log, taskId: "task-1", boundaries: [], seed: 20260903 });
    expect(validateCheckpoint(cp).ok).toBe(true);

    const tamperedHash: Checkpoint = { ...cp, hash: "0x00000000" };
    expect(validateCheckpoint(tamperedHash).ok).toBe(false);

    const tamperedNodes: Checkpoint = {
      ...cp,
      nodes: [{ ...cp.nodes[0], state: { ...cp.nodes[0].state, evil: true } }, ...cp.nodes.slice(1)],
    };
    expect(validateCheckpoint(tamperedNodes).ok).toBe(false);
  });

  it("validate 检出缺项：nodes 为空 / txLogPointer 非法 / 缺 hash", () => {
    const { nodes, scheduler, log } = build(20260904);
    const cp = captureCheckpoint({ nodes, scheduler, log, taskId: "task-1", boundaries: [], seed: 20260904 });
    expect(validateCheckpoint({ ...cp, nodes: [] }).ok).toBe(false);
    expect(validateCheckpoint({ ...cp, txLogPointer: -1 }).ok).toBe(false);
    const { hash: _hash, ...noHash } = cp;
    expect(validateCheckpoint(noHash as Checkpoint).ok).toBe(false);
  });

  it("restoreNodeFrom：从检查点重建节点状态（含已提交事务与普通写入）", () => {
    const { nodes, scheduler, stateShare, log, txCoordinator } = build(20260905);
    txCoordinator.begin("t-a", [{ nodeId: "n1", op: { key: "committed", value: "cv", mode: "set" } }]);
    txCoordinator.run("t-a");
    nodes[2].apply({ key: "plain", value: "pv", mode: "set" });
    stateShare.syncRound();
    scheduler.step(1);
    const cp = captureCheckpoint({ nodes, scheduler, log, taskId: "task-1", boundaries: [], seed: 20260905 });
    const rootBefore = nodes[1].stateRoot();

    // 模拟节点损坏（含状态污染与收件箱残留）
    nodes[1].state["committed"] = "corrupted";
    nodes[1].state["junk"] = "junk";
    nodes[1].inbox.push({ id: "m-x", from: "n0", to: "n1", step: 1, seq: 0, kind: "sync", payload: {} });
    nodes[1].crash();

    restoreNodeFrom(cp, "n1", nodes[1]);
    expect(nodes[1].alive).toBe(true);
    expect(nodes[1].stateRoot()).toBe(rootBefore);
    expect(nodes[1].state["committed"]).toBe("cv");
    expect(nodes[1].state["junk"]).toBeUndefined();
    expect(nodes[1].inbox.length).toBe(0);
  });

  it("restoreNodeFrom：节点 id 不匹配 / 快照缺失抛中文错误", () => {
    const { nodes, scheduler, log } = build(20260906);
    const cp = captureCheckpoint({ nodes, scheduler, log, taskId: "task-1", boundaries: [], seed: 20260906 });
    expect(() => restoreNodeFrom(cp, "ghost", nodes[0])).toThrow(/与节点不符/);
    const cp4 = { ...cp, nodes: cp.nodes.filter((n) => n.nodeId !== "n1") };
    expect(() => restoreNodeFrom(cp4, "n1", nodes[1])).toThrow(/未找到节点 n1/);
  });

  it("captureCostSteps 可配置：推进指定步数", () => {
    const { nodes, scheduler, log } = build(20260907);
    const before = scheduler.now();
    captureCheckpoint({ nodes, scheduler, log, taskId: "task-1", boundaries: [], seed: 20260907, captureCostSteps: 2 });
    expect(scheduler.now()).toBe(before + 2);
  });

  it("参数校验：空节点数组 / 非法 captureCostSteps 抛中文错误", () => {
    const { nodes, scheduler, log } = build(20260908);
    expect(() => captureCheckpoint({ nodes: [], scheduler, log, taskId: "t", boundaries: [] })).toThrow(/非空数组/);
    expect(() => captureCheckpoint({ nodes, scheduler, log, taskId: "t", boundaries: [], captureCostSteps: 0 })).toThrow(/正整数/);
    expect(() => captureCheckpoint({ nodes, scheduler, log, taskId: "", boundaries: [] })).toThrow(/非空字符串/);
  });
});
