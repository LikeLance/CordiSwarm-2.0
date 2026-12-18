/** e2e 断点续传全链路（u-e36 U16）：挂起 → 故障注入 → 分级恢复 → 续传 → 状态校验；
 * 同 seed 两次运行 digest 与恢复结果逐位一致（M10）。 */

import { describe, expect, it } from "vitest";
import { ClusterNode } from "../../src/distributed/node.ts";
import { DeterministicScheduler } from "../../src/distributed/scheduler.ts";
import { StateShareLayer } from "../../src/distributed/state-share.ts";
import { TxCoordinator } from "../../src/distributed/transaction.ts";
import { TxLog } from "../../src/distributed/txlog.ts";
import { CircuitBreakerRegistry } from "../../src/distributed/circuit-breaker.ts";
import { ComponentRegistry, FaultIsolator } from "../../src/distributed/isolation.ts";
import { TaskResumeRegistry } from "../../src/distributed/resume.ts";
import { tieredRecover, type TieredRecoveryReport } from "../../src/distributed/tiered-recovery.ts";

const SEED = 20260910;
const BASELINE = { baseSteps: 500, cpCount: 4, captureCostSteps: 1 };

/** 星型邻居表（n0 聚合中心） */
function starNeighbors(nodeIds: string[]): Record<string, string[]> {
  const others = nodeIds.filter((id) => id !== "n0");
  const neighbors: Record<string, string[]> = {};
  for (const id of nodeIds) neighbors[id] = id === "n0" ? others : ["n0"];
  return neighbors;
}

/** 全链路一次运行：任务注册（t-a done / t-b running / 无事务 pending）→ 跑事务 → 收敛 →
 * suspend 落检查点 → 注入 n2 故障 → tieredRecover 分级恢复 → verify 状态校验。
 * 返回恢复报告、校验结果与调度器 digest（复现凭据）。 */
function fullCycle(seed: number): {
  report: TieredRecoveryReport;
  verifyConsistent: boolean;
  verifyDetail: string;
  digest: string;
} {
  const nodes = [
    new ClusterNode({ id: "n0", role: "aggregator" }),
    new ClusterNode({ id: "n1", role: "worker" }),
    new ClusterNode({ id: "n2", role: "worker" }),
    new ClusterNode({ id: "n3", role: "validator" }),
  ];
  const scheduler = new DeterministicScheduler({ nodes, seed });
  const stateShare = new StateShareLayer({ nodes, scheduler, neighbors: starNeighbors(nodes.map((n) => n.id)) });
  const log = new TxLog();
  const txCoordinator = new TxCoordinator({ nodes, scheduler, log });
  const circuitBreakers = new CircuitBreakerRegistry();
  const components = new ComponentRegistry();
  const isolator = new FaultIsolator({ nodes, stateShare, scheduler });
  const resume = new TaskResumeRegistry({ scheduler, seed });

  // ── 任务注册与边界标记（与 setupSuspendedTask 同构）──
  resume.registerTask("task-1", [
    { stepId: "task-1:0", nodeId: "n1", txId: "t-a" },
    { stepId: "task-1:1", nodeId: "n2", txId: "t-b" },
    { stepId: "task-1:2", nodeId: "n3", op: { key: "k-direct", value: "dv", mode: "set" } },
  ]);
  resume.markBoundary("task-1", "task-1:0", "done");
  resume.markBoundary("task-1", "task-1:1", "running");

  // ── 执行阶段：t-a 完整提交、t-b 单阶段提交，星型收敛 2 轮 ──
  txCoordinator.begin("t-a", [{ nodeId: "n1", op: { key: "k1", value: "v1", mode: "set" } }]);
  txCoordinator.run("t-a");
  txCoordinator.begin("t-b", [{ nodeId: "n2", op: { key: "k2", value: "v2", mode: "set" } }]);
  txCoordinator.run("t-b", { singlePhase: true });
  for (let i = 0; i < 2; i++) {
    stateShare.syncRound();
    scheduler.step(1);
  }

  // ── 挂起：捕获检查点 + 任务置 suspended ──
  const suspendRec = resume.suspend("task-1", { nodes, log });
  expect(suspendRec.status).toBe("suspended");

  // ── 故障注入：n2 crash + 摘除（隔离时延从此度量）──
  const injectStep = scheduler.now();
  isolator.isolate("n2", "agent-fail:e2e");

  // ── 分级恢复（L2 预期）：隔离 → 重启重建 → 日志收口重放 → 续传 ──
  const report = tieredRecover({
    nodes,
    scheduler,
    log,
    txCoordinator,
    stateShare,
    circuitBreakers,
    components,
    isolator,
    resume,
    faults: { kind: "agent-fail", targets: ["n2"], step: injectStep },
    baseline: BASELINE,
  });

  // ── 状态校验（verify.consistent ⇔ sideEffectFree）──
  const v = resume.verify("task-1", { nodes, scheduler, log, txCoordinator });

  return { report, verifyConsistent: v.consistent, verifyDetail: v.detail, digest: scheduler.digest() };
}

describe("e2e 断点续传全链路（U16）", () => {
  it("挂起→故障→分级恢复→续传→状态校验：resumeSuccess + sideEffectFree + verify.consistent", () => {
    const { report, verifyConsistent } = fullCycle(SEED);

    // 恢复成功且四指标达标（机器断言真实流程）
    expect(report.resumeSuccessRate).toBeGreaterThanOrEqual(0.99);
    expect(report.sideEffectFree).toBe(true);
    expect(report.isolateLatencySteps).toBeLessThanOrEqual(8);
    expect(report.perfImpactPct).toBeLessThan(2);

    // L2 分级正确：隔离 n2 → 检查点重启重建 → 续传任务 task-1
    expect(report.tier).toBe(2);
    expect(report.isolatedAgents).toContain("n2");
    expect(report.checkpointId).toMatch(/^cp-task-1-/);
    expect(report.resumedTasks).toContain("task-1");
    expect(report.actions.map((a) => a.kind)).toEqual(
      expect.arrayContaining(["detect", "isolate", "restart-agent", "resume"]),
    );

    // 状态校验：恢复后一致（sideEffectFree + 状态哈希 == 预期）
    expect(verifyConsistent).toBe(true);
  });

  it("同 seed 两次运行：digest 与恢复结果逐位一致（M10 复现凭据）", () => {
    const a = fullCycle(SEED);
    const b = fullCycle(SEED);
    expect(a.digest).toBe(b.digest);
    expect(a.digest).toMatch(/^0x[0-9a-f]{8}$/);
    expect(a.report.resumeSuccessRate).toBe(b.report.resumeSuccessRate);
    expect(a.report.sideEffectFree).toBe(b.report.sideEffectFree);
    expect(a.report.tier).toBe(b.report.tier);
    expect(a.report.actions).toEqual(b.report.actions);
    expect(a.verifyConsistent).toBe(true);
  });

  it("恢复后无副作用：doubleCommit=0 且每个存活节点状态哈希与预期一致", () => {
    const { report } = fullCycle(SEED);
    // sideEffectFree 由 computeSideEffectFree 判定：TxLog 无双提交 + 存活节点状态 == 检查点+水位重放预期
    expect(report.sideEffectFree).toBe(true);
    expect(report.hungTxs).toBe(0);
    // L2 成功且无 L3 回滚
    expect(report.rollbackTasks).toEqual([]);
    expect(report.tier).toBe(2);
  });
});
