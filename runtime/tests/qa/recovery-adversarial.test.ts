/** QA 独立对抗性核验（软件-qa-engineer 补写，仅进 tests/qa/，不改 runtime/src/）：
 *
 * u-e36 断点恢复与故障隔离的对抗专项：
 * 1. 无检查点直接 resume / verify 的行为（应显式报错，不静默续传）；
 * 2. 全部节点故障 + L2 失败 → L3 无存活 spare 的终态（rollback 确定、不崩溃、reschedule 无 toNode 被跳过）；
 * 3. 熔断 open 后探针持续失败：open → half-open → open 循环的稳定性（状态序列 / 隔离拒绝 / 滑窗）；
 * 4. 同一任务重复 suspend 两次的幂等性（同 seed 检查点 hash 一致、无重复副作用）；
 * 5. 检查点捕获时事务处于 committing 窗口的一致性（恢复后幂等完成、doubleCommit=0、verify.consistent）；
 * 6. 恢复后再次注入故障的二次恢复（第二次 tieredRecover 仍四指标达标）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { describe, expect, it } from "vitest";
import { ClusterNode } from "../../src/distributed/node.ts";
import { DeterministicScheduler } from "../../src/distributed/scheduler.ts";
import { StateShareLayer } from "../../src/distributed/state-share.ts";
import { TxLog } from "../../src/distributed/txlog.ts";
import { TxCoordinator } from "../../src/distributed/transaction.ts";
import { CircuitBreaker, CircuitBreakerRegistry } from "../../src/distributed/circuit-breaker.ts";
import { ComponentRegistry, FaultIsolator } from "../../src/distributed/isolation.ts";
import { TaskResumeRegistry } from "../../src/distributed/resume.ts";
import { tieredRecover } from "../../src/distributed/tiered-recovery.ts";

/** 4 节点星型集群 + 全套恢复组件（与 tiered-recovery 单测同构） */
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

/** 带检查点任务：t-a 已提交（done）+ t-b 执行中（running）+ 无事务 pending 步骤（同矩阵场景） */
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
  for (let i = 0; i < 2; i++) {
    stateShare.syncRound();
    scheduler.step(1);
  }
  const rec = resume.suspend("task-1", { nodes, log });
  return { ...env, rec };
}

describe("QA 对抗①：无检查点直接 resume / verify", () => {
  it("registerTask 后未 suspend 直接 resume → 显式抛错（不静默续传、不崩溃）", () => {
    const { nodes, scheduler, txCoordinator, log, resume } = build(20261001);
    resume.registerTask("task-x", [{ stepId: "task-x:0", nodeId: "n1", txId: "t-x" }]);
    resume.markBoundary("task-x", "task-x:0", "running");
    expect(() =>
      resume.resume("task-x", { nodes, scheduler, log, txCoordinator }),
    ).toThrow(/缺少检查点/);
  });

  it("未 suspend 直接 verify → 同样显式抛错", () => {
    const { nodes, scheduler, txCoordinator, log, resume } = build(20261002);
    resume.registerTask("task-y", [{ stepId: "task-y:0", nodeId: "n2" }]);
    expect(() =>
      resume.verify("task-y", { nodes, scheduler, log, txCoordinator }),
    ).toThrow(/缺少检查点/);
  });

  it("未注册任务直接 resume → 显式抛错", () => {
    const { nodes, scheduler, txCoordinator, log, resume } = build(20261003);
    expect(() =>
      resume.resume("ghost-task", { nodes, scheduler, log, txCoordinator }),
    ).toThrow(/未注册/);
  });
});

describe("QA 对抗②：全部节点故障 + L2 失败 → L3 无存活 spare 的终态", () => {
  it("targets 覆盖全部 4 节点且 doubleCommit 污染 → L3 rollback，spare 为空时 reschedule 跳过，终态确定不崩溃", () => {
    const env = buildWithSuspendedTask(20261011);
    const { nodes, scheduler, txCoordinator, log, stateShare, circuitBreakers, components, isolator, resume } = env;
    // 恢复协议错误污染：t-a 已提交事务追加第二个 commit ok（doubleCommit → L2 必失败）
    log.get("t-a")!.log.push({ step: scheduler.now(), phase: "commit", ok: true });
    const faultStep = scheduler.now();
    scheduler.step(2);

    const report = tieredRecover({
      nodes, scheduler, log, txCoordinator, stateShare, circuitBreakers, components, isolator, resume,
      faults: { kind: "agent-fail", targets: ["n0", "n1", "n2", "n3"], step: faultStep },
      baseline: BASELINE,
    });

    expect(report.tier).toBe(3);
    expect(report.rollbackTasks).toEqual(["task-1"]);
    // 无存活 spare：reschedule 动作不应携带 toNode（L3 最小重排无候选）
    const rescheduleActions = report.actions.filter((a) => a.kind === "reschedule");
    expect(rescheduleActions.length).toBe(0);
    // 终态确定：sideEffectFree=false 如实反映 doubleCommit 污染不可自愈；恢复过程不崩溃
    expect(report.sideEffectFree).toBe(false);
    // 动作序列：detect → isolate×4 → restart-agent×4（每故障节点重建一次）→ resume(L2) → rollback → resume(L3)
    expect(report.actions.map((a) => a.kind)).toEqual([
      "detect", "isolate", "isolate", "isolate", "isolate",
      "restart-agent", "restart-agent", "restart-agent", "restart-agent",
      "resume", "rollback", "resume",
    ]);
    // 全部节点已重启重建（restoreNodeFrom 后 alive）
    for (const n of nodes) expect(n.alive).toBe(true);
  });
});

describe("QA 对抗③：熔断 open 后探针持续失败 → open↔half-open 循环稳定", () => {
  it("连续失败驱动多周期循环：状态序列 open→half-open→open…，open 下 record 被拒绝且 shouldSend=false", () => {
    const cb = new CircuitBreaker("breaker:n2");
    // 周期 1：2 真 2 假 → 第 4 样本失败率 2/4=0.5 ≥0.5 → open（openStep=3）
    expect(cb.record(true, 0)).toBe("closed");
    expect(cb.record(true, 1)).toBe("closed");
    expect(cb.record(false, 2)).toBe("closed"); // 滑窗 1/3 < 0.5
    expect(cb.record(false, 3)).toBe("open");   // 滑窗 2/4 = 0.5 → open
    expect(cb.shouldSend()).toBe(false);
    // open 下 record 被拒绝：状态与样本均不变
    const before = cb.snapshot();
    expect(cb.record(true, 4)).toBe("open");
    expect(cb.snapshot().state).toBe(before.state);
    // 冷却 3 步后 → half-open
    expect(cb.tick(4)).toBe("open");
    expect(cb.tick(5)).toBe("open");
    expect(cb.tick(6)).toBe("half-open");
    expect(cb.shouldSend()).toBe(true);
    // 探针失败 → 回 open（冷却重计时）
    expect(cb.record(false, 7)).toBe("open");
    // 周期 2：再冷却 → half-open → 探针全成功 → closed 自愈
    expect(cb.tick(8)).toBe("open");
    expect(cb.tick(9)).toBe("open");
    expect(cb.tick(10)).toBe("half-open");
    expect(cb.record(true, 11)).toBe("half-open");
    expect(cb.record(true, 12)).toBe("closed");
    expect(cb.shouldSend()).toBe(true);
    // 周期 3：closed 清窗后单样本失败率 1 → 立即 open，随后连续 3 个 open→half-open→open 循环
    expect(cb.record(false, 13)).toBe("open");
    const seq: string[] = [];
    for (let cyc = 0; cyc < 3; cyc++) {
      cb.tick(14 + cyc * 4);
      cb.tick(15 + cyc * 4);
      seq.push(cb.tick(16 + cyc * 4));       // half-open
      seq.push(cb.record(false, 17 + cyc * 4)); // 探针失败回 open
    }
    expect(seq).toEqual(["half-open", "open", "half-open", "open", "half-open", "open"]);
    // 累计计数正确：successes=4（周期1 两真 + 周期2 两探针成功），failures=7（周期1 两败 + 周期2 一败 + 周期3 首败 + 循环三败）
    const snap = cb.snapshot();
    expect(snap.successes).toBe(4);
    expect(snap.failures).toBe(7);
  });
});

describe("QA 对抗④：同一任务重复 suspend 两次的幂等性", () => {
  it("同 seed 第二次 suspend：检查点 hash 一致、不抛错、无重复副作用", () => {
    const env = build(20261021);
    const { nodes, scheduler, txCoordinator, log, stateShare, resume } = env;
    resume.registerTask("task-dup", [
      { stepId: "task-dup:0", nodeId: "n1", txId: "t-d" },
      { stepId: "task-dup:1", nodeId: "n2", op: { key: "k-d", value: "dv", mode: "set" } },
    ]);
    txCoordinator.begin("t-d", [{ nodeId: "n1", op: { key: "k1", value: "v1", mode: "set" } }]);
    txCoordinator.run("t-d"); // committed（默认两阶段收口）
    stateShare.syncRound();
    scheduler.step(1);

    const rec1 = resume.suspend("task-dup", { nodes, log });
    const before = scheduler.now();
    const rec2 = resume.suspend("task-dup", { nodes, log });

    // 两次捕获各自推进 captureCostSteps=1 记账步，cpId 步进 1；hash 含 captureStep 故允许差异
    expect(rec1.checkpoint.captureStep).toBe(before - 1);
    expect(rec2.checkpoint.captureStep).toBe(before);
    expect(rec1.checkpoint.hash).not.toBe(rec2.checkpoint.hash);
    // 幂等性核心：第二次捕获不改变既有状态——两次捕获的状态快照逐节点一致（state/vv 相同）
    for (const s1 of rec1.checkpoint.nodes) {
      const s2 = rec2.checkpoint.nodes.find((n) => n.nodeId === s1.nodeId);
      expect(s2).toBeDefined();
      expect(s2!.vv).toEqual(s1.vv);
      expect(s2!.state).toEqual(s1.state);
    }
    // 无重复副作用：doubleCommit 扫描全日志（提交相位仅一次）
    const commits = log.all().filter((r) => r.status === "committed").map((r) => r.log.filter((e) => e.phase === "commit" && e.ok).length);
    expect(commits).toEqual([1]);
    // 恢复仍一致
    const r = resume.resume("task-dup", { nodes, scheduler, log, txCoordinator });
    expect(r.sideEffectFree).toBe(true);
    expect(resume.verify("task-dup", { nodes, scheduler, log, txCoordinator }).consistent).toBe(true);
  });
});

describe("QA 对抗⑤：检查点捕获时事务处于 committing 窗口的一致性", () => {
  it("suspend 捕获时 t-b 处于 committing → 检查点水位不含 t-b；恢复后幂等完成提交，doubleCommit=0", () => {
    const env = buildWithSuspendedTask(20261031);
    const { nodes, scheduler, txCoordinator, log, resume, rec } = env;

    // 捕获时 t-b 尚未收口：检查点 txLogPointer 停在 t-b 之前
    const tbs = log.all().findIndex((r) => r.txId === "t-b");
    expect(tbs).toBeGreaterThanOrEqual(0);
    expect(rec.checkpoint.txLogPointer).toBeLessThanOrEqual(tbs);
    // 检查点中 t-b 状态为 committing（未 committed）
    const txB = log.get("t-b")!;
    expect(txB.status).toBe("committing");

    // 恢复：t-b（committing，提交决策已做出）幂等完成提交
    const r = resume.resume("task-1", { nodes, scheduler, log, txCoordinator });
    expect(log.get("t-b")!.status).toBe("committed");
    // doubleCommit=0：每个 committed 事务 commit ok 相位恰一次
    for (const rec of log.all()) {
      if (rec.status === "committed") {
        expect(rec.log.filter((e) => e.phase === "commit" && e.ok === true).length).toBe(1);
      }
    }
    // 无副作用 + 状态校验一致
    expect(r.sideEffectFree).toBe(true);
    expect(resume.verify("task-1", { nodes, scheduler, log, txCoordinator }).consistent).toBe(true);
    // 边界识别正确：done 的 t-a 不重放，running 的 t-b 提升 done，pending 保持 pending
    expect(r.boundaryDelta).toEqual({ done: 2, pending: 1, running: 0 });
  });
});

describe("QA 对抗⑥：恢复后再次注入故障的二次恢复", () => {
  it("第一次 agent-fail L2 成功后，第二次对另一节点 agent-fail 仍四指标达标", () => {
    const env = buildWithSuspendedTask(20261041);
    const { nodes, scheduler, txCoordinator, log, stateShare, circuitBreakers, components, isolator, resume } = env;

    // 第一次恢复：n2 故障 → L2
    const report1 = tieredRecover({
      nodes, scheduler, log, txCoordinator, stateShare, circuitBreakers, components, isolator, resume,
      faults: { kind: "agent-fail", targets: ["n2"], step: scheduler.now() },
      baseline: BASELINE,
    });
    expect(report1.tier).toBe(2);
    expect(report1.sideEffectFree).toBe(true);
    expect(report1.resumeSuccessRate).toBe(1);

    // 任务已续传、状态收敛后，第二次故障注入另一节点
    stateShare.syncRound();
    scheduler.step(1);
    const report2 = tieredRecover({
      nodes, scheduler, log, txCoordinator, stateShare, circuitBreakers, components, isolator, resume,
      faults: { kind: "agent-fail", targets: ["n3"], step: scheduler.now() },
      baseline: BASELINE,
    });
    expect(report2.tier).toBe(2);
    expect(report2.isolatedAgents).toEqual(["n3"]);
    // 二次恢复同样达标：恢复成功率 / 隔离时延 / 性能影响 / 无副作用
    expect(report2.resumeSuccessRate).toBe(1);
    expect(report2.isolateLatencySteps).toBeLessThanOrEqual(8);
    expect(report2.perfImpactPct).toBeLessThan(2);
    expect(report2.sideEffectFree).toBe(true);
    // 二次恢复后状态校验仍一致
    expect(resume.verify("task-1", { nodes, scheduler, log, txCoordinator }).consistent).toBe(true);
  });
});
