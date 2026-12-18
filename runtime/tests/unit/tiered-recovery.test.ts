/** 分级恢复编排单测（u-e36 U08）：L1 组件切换 / L2 检查点重启续传 / L3 回滚重调度。 */

import { describe, expect, it } from "vitest";
import { tieredRecover, type TieredRecoveryReport } from "../../src/distributed/tiered-recovery.ts";
import { CircuitBreakerRegistry } from "../../src/distributed/circuit-breaker.ts";
import { ComponentRegistry, FaultIsolator } from "../../src/distributed/isolation.ts";
import { ClusterNode } from "../../src/distributed/node.ts";
import { DeterministicScheduler } from "../../src/distributed/scheduler.ts";
import { StateShareLayer } from "../../src/distributed/state-share.ts";
import { TaskResumeRegistry } from "../../src/distributed/resume.ts";
import { TxCoordinator } from "../../src/distributed/transaction.ts";
import { TxLog } from "../../src/distributed/txlog.ts";

/** 4 节点星型集群 + 共享层 + 事务协调器 */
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
  const circuitBreakers = new CircuitBreakerRegistry();
  const components = new ComponentRegistry();
  const isolator = new FaultIsolator({ nodes, stateShare, scheduler });
  const resume = new TaskResumeRegistry({ scheduler, seed });
  return { nodes, scheduler, stateShare, txCoordinator, log, circuitBreakers, components, isolator, resume };
}

const BASELINE = { baseSteps: 500, cpCount: 4, captureCostSteps: 1 };

/** 带检查点任务的集群：t-a 已提交（done）+ t-b 执行中（running）+ 无事务 pending 步骤 */
function buildWithSuspendedTask(seed: number) {
  const env = build(seed);
  const { nodes, scheduler, stateShare, txCoordinator, log, resume } = env;
  resume.registerTask("task-1", [
    { stepId: "task-1:0", nodeId: "n1", txId: "t-a" },
    { stepId: "task-1:1", nodeId: "n2", txId: "t-b" },
    { stepId: "task-1:2", nodeId: "n3", op: { key: "k-direct", value: "dv", mode: "set" } },
  ]);
  resume.markBoundary("task-1", "task-1:0", "done");
  resume.markBoundary("task-1", "task-1:1", "running");
  txCoordinator.begin("t-a", [{ nodeId: "n1", op: { key: "k1", value: "v1", mode: "set" } }]);
  txCoordinator.run("t-a"); // committed
  txCoordinator.begin("t-b", [{ nodeId: "n2", op: { key: "k2", value: "v2", mode: "set" } }]);
  txCoordinator.run("t-b", { singlePhase: true }); // committing
  // 状态收敛（全部存活节点一致，恢复后 verify 基准）
  for (let i = 0; i < 2; i++) {
    stateShare.syncRound();
    scheduler.step(1);
  }
  const rec = resume.suspend("task-1", { nodes, log });
  return { ...env, rec };
}

describe("tieredRecover L1 组件热切换", () => {
  it("comp-fail：degrade 切 fallback，tier=1，actions 全记录", () => {
    const { nodes, scheduler, txCoordinator, log, stateShare, circuitBreakers, components, isolator, resume } = build(20263001);
    components.register({ id: "tool-search", kind: "tool", primary: "srv-a", fallbacks: ["srv-b", "srv-c"], active: "srv-a" });
    const step = scheduler.now();
    const report = tieredRecover({
      nodes, scheduler, log, txCoordinator, stateShare, circuitBreakers, components, isolator, resume,
      faults: { kind: "comp-fail", targets: ["tool-search"], step },
      baseline: BASELINE,
    });
    expect(report.tier).toBe(1);
    expect(report.fallbackSwitches).toHaveLength(1);
    expect(report.fallbackSwitches[0]).toMatchObject({ componentId: "tool-search", from: "srv-a", to: "srv-b" });
    expect(report.actions[0]).toMatchObject({ kind: "detect", faults: ["tool-search"] });
    expect(report.actions[1]).toMatchObject({ kind: "degrade", componentId: "tool-search", to: "srv-b" });
    expect(report.isolateLatencySteps).toBe(0);
    expect(report.resumeSuccessRate).toBe(1);
    expect(report.perfImpactPct).toBeCloseTo(0.8); // 1×4/500×100
    expect(report.sideEffectFree).toBe(true);
  });

  it("breaker-open：熔断目标冷却推进（半开放行探针），tier=1", () => {
    const { nodes, scheduler, txCoordinator, log, stateShare, circuitBreakers, components, isolator, resume } = build(20263002);
    circuitBreakers.record("breaker:n2", true, 0);
    circuitBreakers.record("breaker:n2", true, 1);
    circuitBreakers.record("breaker:n2", false, 2);
    circuitBreakers.record("breaker:n2", false, 3); // → open
    expect(circuitBreakers.states()["breaker:n2"]).toBe("open");
    const step = scheduler.now();
    const report = tieredRecover({
      nodes, scheduler, log, txCoordinator, stateShare, circuitBreakers, components, isolator, resume,
      faults: { kind: "breaker-open", targets: ["breaker:n2"], step },
      baseline: BASELINE,
    });
    expect(report.tier).toBe(1);
    expect(report.actions[0]).toMatchObject({ kind: "detect" });
    expect(report.sideEffectFree).toBe(true);
  });
});

describe("tieredRecover L2 检查点重启续传", () => {
  it("agent-fail：isolate + restoreNodeFrom + resume，tier=2，四指标达标", () => {
    const { nodes, scheduler, txCoordinator, log, stateShare, circuitBreakers, components, isolator, resume } = buildWithSuspendedTask(20263010);
    const faultStep = scheduler.now();
    scheduler.step(2); // 故障检测耗时 2 步
    const report = tieredRecover({
      nodes, scheduler, log, txCoordinator, stateShare, circuitBreakers, components, isolator, resume,
      faults: { kind: "agent-fail", targets: ["n2"], step: faultStep },
      baseline: BASELINE,
    });
    expect(report.tier).toBe(2);
    expect(report.isolatedAgents).toEqual(["n2"]);
    expect(nodes.find((n) => n.id === "n2")!.alive).toBe(true); // 重启重建后可服务
    // 恢复后 t-b 幂等完成、n2 状态补齐
    expect(log.get("t-b")!.status).toBe("committed");
    expect(report.checkpointId).toMatch(/^cp-task-1-/);
    expect(report.resumedTasks).toEqual(["task-1"]);
    expect(report.rollbackTasks).toEqual([]);
    // 四指标
    expect(report.isolateLatencySteps).toBeLessThanOrEqual(8);
    expect(report.resumeSuccessRate).toBe(1);
    expect(report.perfImpactPct).toBeLessThan(2);
    expect(report.sideEffectFree).toBe(true);
    // actions 全记录：detect → isolate → restart-agent → resume
    expect(report.actions.map((a) => a.kind)).toEqual(["detect", "isolate", "restart-agent", "resume"]);
    const resumeAction = report.actions.find((a) => a.kind === "resume");
    expect(resumeAction?.kind === "resume" && resumeAction.sideEffectFree).toBe(true);
  });

  it("agent-cascade：多节点级联故障同走 L2 恢复", () => {
    const { nodes, scheduler, txCoordinator, log, stateShare, circuitBreakers, components, isolator, resume } = buildWithSuspendedTask(20263011);
    const faultStep = scheduler.now();
    scheduler.step(1);
    const report = tieredRecover({
      nodes, scheduler, log, txCoordinator, stateShare, circuitBreakers, components, isolator, resume,
      faults: { kind: "agent-cascade", targets: ["n2", "n3"], step: faultStep },
      baseline: BASELINE,
    });
    expect(report.tier).toBe(2);
    expect(report.isolatedAgents.sort()).toEqual(["n2", "n3"]);
    expect(report.sideEffectFree).toBe(true);
  });
});

describe("tieredRecover L3 回滚与重调度", () => {
  it("L2 失败（doubleCommit 副作用污染）→ L3：rollback + reschedule + 重试", () => {
    const { nodes, scheduler, txCoordinator, log, stateShare, circuitBreakers, components, isolator, resume } = buildWithSuspendedTask(20263020);
    // 模拟恢复协议错误：给已提交事务追加第二个 commit ok（doubleCommit 污染）
    log.get("t-a")!.log.push({ step: scheduler.now(), phase: "commit", ok: true });
    const faultStep = scheduler.now();
    scheduler.step(2);
    const report = tieredRecover({
      nodes, scheduler, log, txCoordinator, stateShare, circuitBreakers, components, isolator, resume,
      faults: { kind: "agent-fail", targets: ["n2"], step: faultStep },
      baseline: BASELINE,
    });
    expect(report.tier).toBe(3);
    expect(report.rollbackTasks).toEqual(["task-1"]);
    expect(report.sideEffectFree).toBe(false);
    const kinds = report.actions.map((a) => a.kind);
    expect(kinds).toContain("rollback");
    expect(kinds).toContain("reschedule");
    expect(kinds.filter((k) => k === "resume").length).toBeGreaterThanOrEqual(2); // L2 尝试 + L3 重试
    // pending 步骤被重分配到存活非故障节点（task-1:2 原在 n3，重排到存活节点）
    const toNode = report.actions.find((a) => a.kind === "reschedule" && a.taskId === "task-1");
    expect(toNode && toNode.kind === "reschedule" && toNode.toNode.length > 0).toBe(true);
  });
});

describe("tieredRecover 参数校验", () => {
  it("非法输入抛中文错误", () => {
    const env = build(20263030);
    const { nodes, scheduler, txCoordinator, log, stateShare, circuitBreakers, components, isolator, resume } = env;
    const base = { nodes, scheduler, log, txCoordinator, stateShare, circuitBreakers, components, isolator, resume };
    expect(() =>
      tieredRecover({ ...base, faults: { kind: "", targets: ["n1"], step: 0 }, baseline: BASELINE }),
    ).toThrow(/faults.kind/);
    expect(() =>
      tieredRecover({ ...base, faults: { kind: "agent-fail", targets: [], step: 0 }, baseline: BASELINE }),
    ).toThrow(/targets/);
    expect(() =>
      tieredRecover({ ...base, faults: { kind: "agent-fail", targets: ["n1"], step: -1 }, baseline: BASELINE }),
    ).toThrow(/faults.step/);
    expect(() =>
      tieredRecover({ ...base, faults: { kind: "agent-fail", targets: ["ghost"], step: 0 }, baseline: BASELINE }),
    ).not.toThrow(); // 未注册节点跳过隔离，不抛错
  });

  it("缺少 opts、检查点或性能基线边界均可处理", () => {
    expect(() => tieredRecover(null as never)).toThrow(/opts.nodes/);

    const env = build(20263031);
    env.resume.registerTask("task-no-checkpoint", [{ stepId: "task-no-checkpoint:0", nodeId: "n1" }]);
    const report = tieredRecover({
      ...env,
      faults: { kind: "agent-fail", targets: ["n1"], step: env.scheduler.now() },
      baseline: { baseSteps: 0, cpCount: 0, captureCostSteps: 0 },
    });
    expect(report.tier).toBe(2);
    expect(report.resumedTasks).toEqual([]);
    expect(report.perfImpactPct).toBe(0);
  });

  it("恢复目标包含未知节点时跳过该节点并继续恢复", () => {
    const env = buildWithSuspendedTask(20263032);
    const report = tieredRecover({
      ...env,
      faults: { kind: "agent-fail", targets: ["n2", "ghost"], step: env.scheduler.now() },
      baseline: BASELINE,
    });
    expect(report.isolatedAgents).toEqual(["n2"]);
    expect(report.resumedTasks).toEqual(["task-1"]);
  });
});

/** 确保报告类型可读（TS 编译期使用，避免 unused 告警） */
void (null as TieredRecoveryReport | null);
