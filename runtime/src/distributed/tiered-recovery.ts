/** 分级恢复编排器（u-e36 U08）：自动感知故障并逐级升级 L1 → L2 → L3。
 *
 * - L1 组件热切换：影响面仅组件（comp-fail）→ ComponentRegistry.degrade 切 fallback，1 步完成；
 *   breaker-open（熔断目标）→ CircuitBreakerRegistry.tick 推进冷却，半开放行探针，tier=1；
 * - L2 Agent 重启与状态重建：节点故障（agent-fail / agent-cascade）→ FaultIsolator.isolate 摘除 +
 *   restoreNodeFrom(最近检查点) 重建状态 + 日志收口重放 + TaskResumeRegistry.resume 续传；
 * - L3 任务级回滚与重调度：L2 失败（sideEffectFree=false / verify 不一致 / 级联失效）→
 *   rollback(最近检查点) + pending 步骤重分配到存活节点（最小重排）→ resume 重试；
 * - 全部恢复动作记录为 RecoveryAction[]（可观测性），恢复串行单步提交（原子性）；
 * - 报告 TieredRecoveryReport extends RecoveryReport（既有字段兼容）+ 四项指标；
 *   确定性纪律：step 一律取 scheduler.now()，无 Date.now / Math.random。
 */

import { restoreNodeFrom, type Checkpoint } from "./checkpoint.ts";
import type { CircuitBreakerRegistry } from "./circuit-breaker.ts";
import type { DeterministicScheduler } from "./scheduler.ts";
import type { ComponentRegistry, DegradeEvent } from "./isolation.ts";
import type { FaultIsolator } from "./isolation.ts";
import type { ClusterNode } from "./node.ts";
import type { RecoveryReport } from "./recovery.ts";
import type { TaskResumeRegistry } from "./resume.ts";
import type { StateShareLayer } from "./state-share.ts";
import type { TxCoordinator } from "./transaction.ts";
import type { TxLog } from "./txlog.ts";

export type RecoveryTier = 1 | 2 | 3;

/** 恢复动作（可观测性：进入调度器事件日志），恢复串行单步提交保证原子性 */
export type RecoveryAction =
  | { kind: "detect"; step: number; faults: string[] }
  | { kind: "isolate"; step: number; nodeId: string; reason: string }
  | { kind: "degrade"; step: number; componentId: string; from: string; to: string }
  | { kind: "restart-agent"; step: number; nodeId: string; checkpointId: string }
  | { kind: "rollback"; step: number; taskId: string; checkpointId: string }
  | { kind: "reschedule"; step: number; taskId: string; toNode: string }
  | { kind: "resume"; step: number; taskId: string; sideEffectFree: boolean };

/** 分级恢复报告：兼容既有 RecoveryReport 字段 + 新指标（snake_case 落盘见 §7.7） */
export interface TieredRecoveryReport extends RecoveryReport {
  tier: RecoveryTier;
  checkpointId?: string;
  isolatedAgents: string[];
  fallbackSwitches: DegradeEvent[];
  rollbackTasks: string[];
  resumedTasks: string[];
  /** 指标 2：故障注入步 → 隔离生效步 */
  isolateLatencySteps: number;
  /** 指标 1：成功恢复 / 尝试恢复 */
  resumeSuccessRate: number;
  /** 指标 3：captureCostSteps×cpCount / baseSteps ×100 */
  perfImpactPct: number;
  /** 指标 4：非幂等无副作用 */
  sideEffectFree: boolean;
  actions: RecoveryAction[];
}

export interface TieredRecoverOptions {
  nodes: ClusterNode[];
  scheduler: DeterministicScheduler;
  log: TxLog;
  txCoordinator: TxCoordinator;
  stateShare: StateShareLayer;
  circuitBreakers: CircuitBreakerRegistry;
  components: ComponentRegistry;
  isolator: FaultIsolator;
  resume: TaskResumeRegistry;
  /** 故障注入信息（kind ∈ comp-fail / agent-fail / agent-cascade / breaker-open） */
  faults: { kind: string; targets: string[]; step: number };
  /** 性能影响口径（U15 同 seed 有/无检查点对比） */
  baseline: { baseSteps: number; cpCount: number; captureCostSteps: number };
}

/** 分级恢复编排：检测 → 影响面分析 → 逐级升级恢复 */
export function tieredRecover(opts: TieredRecoverOptions): TieredRecoveryReport {
  if (!opts || !Array.isArray(opts.nodes) || opts.nodes.length === 0) {
    throw new Error("tieredRecover 需要 opts.nodes 形如 ClusterNode[]（非空数组）");
  }
  if (typeof opts.faults?.kind !== "string" || opts.faults.kind.length === 0) {
    throw new Error("tieredRecover 需要 opts.faults.kind 形如非空字符串");
  }
  if (!Array.isArray(opts.faults.targets) || opts.faults.targets.length === 0) {
    throw new Error("tieredRecover 需要 opts.faults.targets 形如 string[]（非空数组）");
  }
  if (!Number.isInteger(opts.faults.step) || opts.faults.step < 0) {
    throw new Error(`tieredRecover 需要 opts.faults.step 形如非负整数（收到：${String(opts.faults.step)}）`);
  }

  const { nodes, scheduler, log, txCoordinator, stateShare, circuitBreakers, components, isolator, resume, faults, baseline } = opts;
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const actions: RecoveryAction[] = [];
  const detectStep = faults.step;
  actions.push({ kind: "detect", step: detectStep, faults: [...faults.targets] });

  const isolatedAgents: string[] = [];
  const fallbackSwitches: DegradeEvent[] = [];
  const rollbackTasks: string[] = [];
  const resumedTasks: string[] = [];
  let tier: RecoveryTier;
  let checkpointId: string | undefined;
  let sideEffectFree = true;
  let resumeAttempts = 0;
  let resumeSuccesses = 0;

  if (faults.kind === "comp-fail") {
    // ── L1：组件热切换（影响面仅组件）──
    tier = 1;
    for (const cid of faults.targets) {
      const ev = components.degrade(cid, scheduler.now());
      if (ev) {
        actions.push({ kind: "degrade", step: ev.step, componentId: ev.componentId, from: ev.from, to: ev.to });
        fallbackSwitches.push(ev);
      }
    }
  } else if (faults.kind === "breaker-open") {
    // ── L1：熔断目标冷却推进，半开放行探针（通信级隔离自动放行）──
    tier = 1;
    circuitBreakers.tick(scheduler.now());
  } else {
    // ── agent-fail / agent-cascade：L2/L3 ──
    tier = 2;
    const taskIds = [...new Set(faults.targets.flatMap((nid) => resume.tasksForNode(nid)))];

    // ① 隔离故障节点（crash + 邻居表剔除，隔离时延由此度量）
    for (const nid of faults.targets) {
      if (!nodeById.has(nid)) continue;
      const ev = isolator.isolate(nid, `${faults.kind}:${faults.step}`);
      actions.push({ kind: "isolate", step: ev.step, nodeId: ev.nodeId, reason: ev.reason });
      isolatedAgents.push(nid);
    }

    // ② L2 尝试：基于最近检查点重启重建 + 日志收口重放 + 续传
    const reschedule: Record<string, string> = {};
    let l2Failed = false;
    for (const tid of taskIds) {
      const cp = resume.checkpointOf(tid);
      if (!cp) continue; // 无检查点任务无法续传
      checkpointId = cp.cpId;
      for (const nid of faults.targets) {
        const node = nodeById.get(nid);
        if (!node) continue;
        actions.push({ kind: "restart-agent", step: scheduler.now(), nodeId: nid, checkpointId: cp.cpId });
        restoreNodeFrom(cp, nid, node); // 重启 + 检查点状态重建 + 收件箱清空
      }
      // 日志收口重放：水位后已提交事务幂等补齐（重建节点状态 == 恢复预期）
      txCoordinator.replay(log.all(), nodes);
      const r = resume.resume(tid, { nodes, scheduler, log, txCoordinator });
      resumeAttempts += 1;
      actions.push({ kind: "resume", step: scheduler.now(), taskId: tid, sideEffectFree: r.sideEffectFree });
      const v = resume.verify(tid, { nodes, scheduler, log, txCoordinator });
      if (r.sideEffectFree && v.consistent) {
        resumeSuccesses += 1;
        resumedTasks.push(tid);
      } else {
        sideEffectFree = false;
        l2Failed = true;
      }
    }

    // ③ L2 失败 → L3：回滚到最近检查点 + pending 步骤重分配存活节点（最小重排）+ 续传重试
    if (l2Failed && taskIds.length > 0) {
      tier = 3;
      const spare = nodes.filter((n) => n.alive && !faults.targets.includes(n.id)).map((n) => n.id).sort();
      const toNode = spare[0];
      for (const tid of taskIds) {
        const cp = resume.rollback(tid);
        actions.push({ kind: "rollback", step: scheduler.now(), taskId: tid, checkpointId: cp.cpId });
        rollbackTasks.push(tid);
        if (toNode) {
          const pending = resume.boundariesOf(tid).filter((b) => b.state === "pending");
          for (const b of pending) reschedule[b.stepId] = toNode;
          actions.push({ kind: "reschedule", step: scheduler.now(), taskId: tid, toNode });
        }
      }
      for (const tid of taskIds) {
        const r = resume.resume(tid, { nodes, scheduler, log, txCoordinator, reschedule });
        actions.push({ kind: "resume", step: scheduler.now(), taskId: tid, sideEffectFree: r.sideEffectFree });
        const v = resume.verify(tid, { nodes, scheduler, log, txCoordinator });
        if (r.sideEffectFree && v.consistent) {
          resumeSuccesses += 1;
          resumedTasks.push(tid);
        } else {
          sideEffectFree = false;
        }
      }
    }
  }

  // ── 指标与收尾 ──
  const isolateLatencySteps = isolator.latencySteps(faults.step);
  const resumeSuccessRate = resumeAttempts === 0 ? 1 : resumeSuccesses / resumeAttempts;
  const perfImpactPct =
    baseline && baseline.baseSteps > 0 ? (baseline.captureCostSteps * baseline.cpCount / baseline.baseSteps) * 100 : 0;
  const check = stateShare.check();
  const roots = Object.values(check.roots);
  const modal = roots.length > 0 ? roots[0] : "";
  const consistencyRate = roots.length === 0 ? 1 : roots.filter((r) => r === modal).length / roots.length;

  return {
    tier,
    injectStep: faults.step,
    detectStep,
    recoverStep: scheduler.now(),
    consistencyRate,
    hungTxs: txCoordinator.hanging().length,
    checkpointId,
    isolatedAgents,
    fallbackSwitches,
    rollbackTasks,
    resumedTasks,
    isolateLatencySteps,
    resumeSuccessRate,
    perfImpactPct,
    sideEffectFree,
    actions,
  };
}

/** 导出 Checkpoint 类型别名（编排器外部可读） */
export type { Checkpoint };
