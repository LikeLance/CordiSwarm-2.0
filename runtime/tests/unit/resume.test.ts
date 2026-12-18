/** 任务级断点续传单测（u-e36 U03/U04）：三类边界识别 / 挂起恢复 / 幂等完成 / 状态校验。 */

import { describe, expect, it } from "vitest";
import { classifyStep, TaskResumeRegistry, type ResumeContext } from "../../src/distributed/resume.ts";
import type { Checkpoint, StepBoundary } from "../../src/distributed/checkpoint.ts";
import { ClusterNode } from "../../src/distributed/node.ts";
import { DeterministicScheduler } from "../../src/distributed/scheduler.ts";
import { StateShareLayer } from "../../src/distributed/state-share.ts";
import { TxCoordinator } from "../../src/distributed/transaction.ts";
import { TxLog, type TxRecord } from "../../src/distributed/txlog.ts";

/** 4 节点星型集群 + 状态共享 + 事务协调器（复用 chaos 构建约定） */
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

/** resume/verify 的运行时上下文 */
function context(
  seed: number,
  opts: { reschedule?: Record<string, string> } = {},
): {
  nodes: ClusterNode[];
  scheduler: DeterministicScheduler;
  log: TxLog;
  txCoordinator: TxCoordinator;
  stateShare: StateShareLayer;
  ctx: ResumeContext;
} {
  const { nodes, scheduler, stateShare, txCoordinator, log } = build(seed);
  const ctx: ResumeContext = { nodes, scheduler, log, txCoordinator, reschedule: opts.reschedule };
  return { nodes, scheduler, stateShare, txCoordinator, log, ctx };
}

/** 三步骤任务：t-a 已提交（done）+ t-b 执行中（running）+ 无事务写入（pending） */
function threeStepTask(registry: TaskResumeRegistry) {
  registry.registerTask("task-1", [
    { stepId: "task-1:0", nodeId: "n1", txId: "t-a" },
    { stepId: "task-1:1", nodeId: "n2", txId: "t-b" },
    { stepId: "task-1:2", nodeId: "n3", op: { key: "k-direct", value: "dv", mode: "set" } },
  ]);
  registry.markBoundary("task-1", "task-1:0", "done");
  registry.markBoundary("task-1", "task-1:1", "running");
  // task-1:2 保持 pending
}

describe("classifyStep 三类边界识别", () => {
  const n1 = new ClusterNode({ id: "n1", role: "worker" });

  function tx(status: TxRecord["status"]): TxRecord {
    return {
      txId: "t-x",
      steps: [{ nodeId: "n1", op: { key: "k", value: 1, mode: "set" } }],
      participants: ["n1"],
      status,
      beginStep: 0,
      log: [{ step: 0, phase: "begin" }],
    };
  }

  it("done 永不重放（副作用已落地）", () => {
    const b: StepBoundary = { stepId: "s", taskId: "t", state: "done", nodeId: "n1", txId: "t-x" };
    expect(classifyStep(b, tx("pending"), n1)).toBe("done");
    expect(classifyStep(b, undefined, n1)).toBe("done");
  });

  it("pending 保持执行", () => {
    const b: StepBoundary = { stepId: "s", taskId: "t", state: "pending", nodeId: "n1", txId: "t-x" };
    expect(classifyStep(b, tx("committed"), n1)).toBe("pending");
  });

  it("running 按事务状态裁决：committed → done（不重放）", () => {
    const b: StepBoundary = { stepId: "s", taskId: "t", state: "running", nodeId: "n1", txId: "t-x" };
    expect(classifyStep(b, tx("committed"), n1)).toBe("done");
  });

  it("running + committing/hanging → done（提交决策已做出，恢复幂等完成）", () => {
    const b: StepBoundary = { stepId: "s", taskId: "t", state: "running", nodeId: "n1", txId: "t-x" };
    expect(classifyStep(b, tx("committing"), n1)).toBe("done");
    expect(classifyStep(b, tx("hanging"), n1)).toBe("done");
  });

  it("running + pending/aborted → pending（试执行未落状态，无残留可重做）", () => {
    const b: StepBoundary = { stepId: "s", taskId: "t", state: "running", nodeId: "n1", txId: "t-x" };
    expect(classifyStep(b, tx("pending"), n1)).toBe("pending");
    expect(classifyStep(b, tx("aborted"), n1)).toBe("pending");
    expect(classifyStep(b, undefined, n1)).toBe("pending");
  });

  it("running 无事务步骤：目标键已含该写入值 → done，否则 pending", () => {
    n1.apply({ key: "k2", value: "v2", mode: "set" });
    const done: StepBoundary = {
      stepId: "s", taskId: "t", state: "running", nodeId: "n1",
      op: { key: "k2", value: "v2", mode: "set" },
    };
    const pending: StepBoundary = {
      stepId: "s2", taskId: "t", state: "running", nodeId: "n1",
      op: { key: "k3", value: "v3", mode: "set" },
    };
    expect(classifyStep(done, undefined, n1)).toBe("done");
    expect(classifyStep(pending, undefined, n1)).toBe("pending");
  });

  it("running 无事务 del：键已删 → done，键仍在 → pending", () => {
    n1.apply({ key: "gone", value: "g", mode: "set" });
    n1.apply({ key: "gone", mode: "del" });
    n1.apply({ key: "still", value: "s", mode: "set" });
    const done: StepBoundary = {
      stepId: "s", taskId: "t", state: "running", nodeId: "n1",
      op: { key: "gone", mode: "del" },
    };
    const pending: StepBoundary = {
      stepId: "s2", taskId: "t", state: "running", nodeId: "n1",
      op: { key: "still", mode: "del" },
    };
    expect(classifyStep(done, undefined, n1)).toBe("done");
    expect(classifyStep(pending, undefined, n1)).toBe("pending");
  });

  it("参数校验：b 缺失抛中文错误", () => {
    expect(() => classifyStep(undefined as unknown as StepBoundary, undefined, n1)).toThrow(/需要 b 形如 StepBoundary/);
  });
});

describe("TaskResumeRegistry 注册与边界标记", () => {
  it("注册任务生成 pending 边界清单，stepId 唯一", () => {
    const { scheduler } = build(20261001);
    const registry = new TaskResumeRegistry({ scheduler, seed: 20261001 });
    threeStepTask(registry);
    const boundaries = registry.boundariesOf("task-1");
    expect(boundaries).toHaveLength(3);
    expect(boundaries.map((b) => b.state)).toEqual(["done", "running", "pending"]);
    expect(registry.taskIds()).toEqual(["task-1"]);
  });

  it("重复注册 / 空 steps / 重复 stepId / 缺 nodeId 均抛中文错误", () => {
    const { scheduler } = build(20261002);
    const registry = new TaskResumeRegistry({ scheduler, seed: 20261002 });
    registry.registerTask("t", [{ stepId: "s", nodeId: "n1" }]);
    expect(() => registry.registerTask("t", [{ stepId: "s2", nodeId: "n1" }])).toThrow(/拒绝重复注册/);
    expect(() => registry.registerTask("t2", [])).toThrow(/至少一步/);
    expect(() => registry.registerTask("t3", [{ stepId: "s", nodeId: "n1" }, { stepId: "s", nodeId: "n2" }])).toThrow(/stepId 重复/);
    expect(() => registry.registerTask("t4", [{ stepId: "s" } as never])).toThrow(/缺少 nodeId/);
  });

  it("markBoundary 记录 beginStep/endStep（scheduler.now()），非法状态抛错", () => {
    const { scheduler } = build(20261003);
    const registry = new TaskResumeRegistry({ scheduler, seed: 20261003 });
    registry.registerTask("t", [{ stepId: "s", nodeId: "n1" }]);
    scheduler.step(3);
    const t = scheduler.now();
    registry.markBoundary("t", "s", "running");
    expect(registry.boundariesOf("t")[0].beginStep).toBe(t);
    scheduler.step(2);
    registry.markBoundary("t", "s", "done");
    expect(registry.boundariesOf("t")[0].endStep).toBe(t + 2);
    expect(() => registry.markBoundary("t", "s", "bogus" as never)).toThrow(/state ∈/);
    expect(() => registry.markBoundary("t", "ghost", "done")).toThrow(/未找到步骤/);
  });
});

describe("挂起与续传（resume）", () => {
  it("完整续传：done 不重放、committing 幂等完成、pending 保持，sideEffectFree=true", () => {
    const { nodes, scheduler, txCoordinator, log, ctx } = context(20261010);
    const registry = new TaskResumeRegistry({ scheduler, seed: 20261010 });
    threeStepTask(registry);

    // t-a 提交（step0 done 的副作用）
    txCoordinator.begin("t-a", [{ nodeId: "n1", op: { key: "k1", value: "v1", mode: "set" } }]);
    txCoordinator.run("t-a");
    expect(log.get("t-a")!.status).toBe("committed");

    // t-b 推进到 committing（prepare 已 yes，commit 消息未发）
    txCoordinator.begin("t-b", [{ nodeId: "n2", op: { key: "k2", value: "v2", mode: "set" } }]);
    txCoordinator.run("t-b", { singlePhase: true });
    expect(log.get("t-b")!.status).toBe("committing");

    // 挂起（检查点捕获推进 1 记账步）
    const rec = registry.suspend("task-1", { nodes, log });
    expect(rec.status).toBe("suspended");
    expect(rec.checkpoint.txLogPointer).toBe(1); // t-a 收口，t-b 未收口

    // n2 在挂起后崩溃 → 恢复：t-b 由幂等完成收口
    nodes[2].crash();
    const result = registry.resume("task-1", ctx);
    expect(result.resumed).toBe(true);
    expect(result.boundaryDelta).toEqual({ done: 2, pending: 1, running: 0 });
    expect(log.get("t-b")!.status).toBe("committed");
    // 幂等完成只追加一次 commit ok（doubleCommit=0）
    expect(log.get("t-b")!.log.filter((e) => e.phase === "commit" && e.ok === true)).toHaveLength(1);
    // n2 崩溃未应用 t-b，n1 的 t-a 未被重复应用
    expect(nodes[1].state["k1"]).toBe("v1");
    expect(nodes[2].state["k2"]).toBeUndefined();
    expect(result.sideEffectFree).toBe(true);
    // 挂起状态已提升为 resumed
    expect(registry.checkpointOf("task-1")).toBeDefined();
  });

  it("resume 后 registry 边界同步：pending 步骤保持 pending 可继续执行", () => {
    const { nodes, scheduler, txCoordinator, log, ctx } = context(20261011);
    const registry = new TaskResumeRegistry({ scheduler, seed: 20261011 });
    threeStepTask(registry);
    txCoordinator.begin("t-a", [{ nodeId: "n1", op: { key: "k1", value: "v1", mode: "set" } }]);
    txCoordinator.run("t-a");
    txCoordinator.begin("t-b", [{ nodeId: "n2", op: { key: "k2", value: "v2", mode: "set" } }]);
    txCoordinator.run("t-b", { singlePhase: true });
    registry.suspend("task-1", { nodes, log });
    registry.resume("task-1", ctx);
    const boundaries = registry.boundariesOf("task-1");
    expect(boundaries.map((b) => b.state)).toEqual(["done", "done", "pending"]);
  });

  it("无事务 pending 步骤重调度到存活节点（L3 最小重排）", () => {
    const { nodes, scheduler, txCoordinator, log } = context(20261012, {
      reschedule: { "task-1:2": "n2" },
    });
    const registry = new TaskResumeRegistry({ scheduler, seed: 20261012 });
    threeStepTask(registry);
    txCoordinator.begin("t-a", [{ nodeId: "n1", op: { key: "k1", value: "v1", mode: "set" } }]);
    txCoordinator.run("t-a");
    txCoordinator.begin("t-b", [{ nodeId: "n2", op: { key: "k2", value: "v2", mode: "set" } }]);
    txCoordinator.run("t-b", { singlePhase: true });
    registry.suspend("task-1", { nodes, log });
    // 故障节点 n3 崩溃，pending 步骤重分配到 n2
    nodes[3].crash();
    registry.resume("task-1", { nodes, scheduler, log, txCoordinator, reschedule: { "task-1:2": "n2" } });
    const boundaries = registry.boundariesOf("task-1");
    expect(boundaries.find((b) => b.stepId === "task-1:2")!.nodeId).toBe("n2");
  });

  it("hanging 事务恢复幂等完成并标记 committed（真实崩溃场景）", () => {
    const { nodes, scheduler, txCoordinator, log, ctx } = context(20261013);
    const registry = new TaskResumeRegistry({ scheduler, seed: 20261013 });
    threeStepTask(registry);
    txCoordinator.begin("t-a", [{ nodeId: "n1", op: { key: "k1", value: "v1", mode: "set" } }]);
    txCoordinator.run("t-a");

    // t-b prepare 后 n2 崩溃 → commit 收不到 applied-ACK → hanging
    txCoordinator.begin("t-b", [{ nodeId: "n2", op: { key: "k2", value: "v2", mode: "set" } }]);
    txCoordinator.run("t-b", { singlePhase: true });
    registry.suspend("task-1", { nodes, log });
    nodes[2].crash();
    txCoordinator.run("t-b");
    expect(log.get("t-b")!.status).toBe("hanging");

    const result = registry.resume("task-1", ctx);
    expect(result.sideEffectFree).toBe(true);
    expect(log.get("t-b")!.status).toBe("committed");
    expect(result.boundaryDelta).toEqual({ done: 2, pending: 1, running: 0 });
  });

  it("参数校验：未注册任务 / 缺检查点 / 空节点数组均抛中文错误", () => {
    const { nodes, scheduler, log, ctx } = context(20261014);
    const registry = new TaskResumeRegistry({ scheduler, seed: 20261014 });
    expect(() => registry.resume("ghost", ctx)).toThrow(/未注册任务/);
    registry.registerTask("t", [{ stepId: "s", nodeId: "n1" }]);
    expect(() => registry.resume("t", ctx)).toThrow(/缺少检查点/);
    expect(() => registry.suspend("t", { nodes: [], log })).toThrow(/非空数组/);
    // suspend 不要求既有检查点：正常创建检查点并推进 1 记账步
    const before = scheduler.now();
    registry.suspend("t", { nodes, log });
    expect(scheduler.now()).toBe(before + 1);
  });
});

describe("状态校验（verify）与反欺骗", () => {
  /** 构造已收敛的可校验场景：t-a 提交 + 状态共享收敛 + t-b committing 挂起 */
  function convergeAndSuspend(seed: number) {
    const { nodes, scheduler, stateShare, txCoordinator, log, ctx } = context(seed);
    const registry = new TaskResumeRegistry({ scheduler, seed });
    threeStepTask(registry);
    txCoordinator.begin("t-a", [{ nodeId: "n1", op: { key: "k1", value: "v1", mode: "set" } }]);
    txCoordinator.run("t-a");
    // 状态收敛：2 轮 gossip 同步使全部存活节点持有相同状态（星型拓扑）
    for (let i = 0; i < 2; i++) {
      stateShare.syncRound();
      scheduler.step(1);
    }
    txCoordinator.begin("t-b", [{ nodeId: "n2", op: { key: "k2", value: "v2", mode: "set" } }]);
    txCoordinator.run("t-b", { singlePhase: true });
    registry.suspend("task-1", { nodes, log });
    return { nodes, scheduler, stateShare, txCoordinator, log, ctx, registry };
  }

  it("恢复后 verify.consistent=true（sideEffectFree 且存活节点根哈希一致）", () => {
    const { nodes, scheduler, txCoordinator, log, ctx, registry } = convergeAndSuspend(20261020);
    registry.resume("task-1", ctx);
    const v = registry.verify("task-1", ctx);
    expect(v.consistent).toBe(true);
    expect(v.detail).toContain("一致");
  });

  it("污染存活节点状态 → verify.consistent=false（反欺骗机器断言）", () => {
    const { nodes, scheduler, txCoordinator, log, ctx, registry } = convergeAndSuspend(20261021);
    registry.resume("task-1", ctx);
    nodes[1].state["k1"] = "tampered"; // 手工污染，模拟重复写入
    const v = registry.verify("task-1", ctx);
    expect(v.consistent).toBe(false);
    expect(v.detail).toContain("不一致");
  });

  it("doubleCommit 检测：同一事务出现两次 commit ok 相位 → sideEffectFree=false", () => {
    const { nodes, scheduler, txCoordinator, log, ctx, registry } = convergeAndSuspend(20261022);
    // 模拟恢复协议错误：给已提交事务追加第二个 commit ok 相位（重复提交）
    log.get("t-a")!.log.push({ step: scheduler.now(), phase: "commit", ok: true });
    const result = registry.resume("task-1", ctx);
    expect(result.sideEffectFree).toBe(false);
    const v = registry.verify("task-1", ctx);
    expect(v.consistent).toBe(false);
  });

  it("verify 缺检查点 / 未注册任务抛中文错误", () => {
    const { scheduler, ctx } = context(20261023);
    const registry = new TaskResumeRegistry({ scheduler, seed: 20261023 });
    expect(() => registry.verify("ghost", ctx)).toThrow(/未注册任务/);
    registry.registerTask("t", [{ stepId: "s", nodeId: "n1" }]);
    expect(() => registry.verify("t", ctx)).toThrow(/缺少检查点/);
  });
});

describe("回滚与查询（rollback/tasksForNode）", () => {
  it("rollback 返回最近检查点并标记 rolled-back（L3 回滚基座）", () => {
    const { nodes, scheduler, txCoordinator, log } = context(20261030);
    const registry = new TaskResumeRegistry({ scheduler, seed: 20261030 });
    threeStepTask(registry);
    txCoordinator.begin("t-a", [{ nodeId: "n1", op: { key: "k1", value: "v1", mode: "set" } }]);
    txCoordinator.run("t-a");
    txCoordinator.begin("t-b", [{ nodeId: "n2", op: { key: "k2", value: "v2", mode: "set" } }]);
    txCoordinator.run("t-b", { singlePhase: true });
    const rec = registry.suspend("task-1", { nodes, log });
    const cp = registry.rollback("task-1");
    expect(cp).toBe(rec.checkpoint);
    expect(cp.cpId).toBe(`cp-task-1-${rec.checkpoint.captureStep}`); // 由 scheduler.now() 决定
    expect(registry.checkpointOf("task-1")).toBe(cp);
    expect(() => registry.rollback("ghost")).toThrow(/未注册任务/);
  });

  it("tasksForNode 定位涉及节点任务，任务外注册无检查点回滚抛错", () => {
    const { nodes, scheduler, txCoordinator, log } = context(20261031);
    const registry = new TaskResumeRegistry({ scheduler, seed: 20261031 });
    threeStepTask(registry);
    expect(registry.tasksForNode("n1")).toEqual(["task-1"]);
    expect(registry.tasksForNode("n9")).toEqual([]);
    const other = new TaskResumeRegistry({ scheduler, seed: 20261031 });
    other.registerTask("t-x", [{ stepId: "s", nodeId: "n1" }]);
    expect(() => other.rollback("t-x")).toThrow(/缺少检查点/);
    expect(() => other.tasksForNode("")).toThrow(/非空字符串/);
  });
});

/** 检查点 hash 在恢复链路中的确定性（辅助断言用，非独立用例） */
function _cpHash(cp: Checkpoint): string {
  return cp.hash;
}
void _cpHash;
