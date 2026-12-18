/** TaskResumeRegistry：任务级确定性断点续传（u-e36 U03/U04）。
 *
 * - registerTask/markBoundary 维护任务步骤边界清单（done/pending/running）；
 * - suspend(taskId) → captureCheckpoint 捕获检查点并标记挂起；
 * - resume(taskId) → 基于检查点续传：classifyStep 识别三类边界（done 不重放 /
 *   running 按事务状态裁决 / pending 保持），非幂等无副作用由「done 永不重放 +
 *   running 仅提交决策已做出才幂等完成 + 其余按未执行处理」保证；
 * - verify(taskId) → 状态校验：恢复后状态哈希 == 「检查点 + 水位后已提交重放 + 无事务步骤写入」预期；
 * - rollback(taskId) → 返回最近检查点（L3 回滚基座，恢复动作由编排器执行）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { canonicalJson, fnv1aHex } from "./determinism.ts";
import { captureCheckpoint, type Checkpoint, type StepBoundary, type StepState } from "./checkpoint.ts";
import type { ClusterNode } from "./node.ts";
import type { DeterministicScheduler } from "./scheduler.ts";
import type { TxLog, TxRecord } from "./txlog.ts";
import type { TxCoordinator } from "./transaction.ts";
import type { StateOp } from "./types.ts";

export type TaskStatus = "running" | "suspended" | "resumed" | "rolled-back";

/** 注册步骤：事务内步骤填 txId；无事务步骤填 op（直接落状态的写入，running 判定与副作用校验依据） */
export interface RegisteredStep {
  stepId: string;
  nodeId: string;
  txId?: string;
  op?: StateOp;
}

export interface TaskSuspendRecord {
  taskId: string;
  status: TaskStatus;
  checkpoint: Checkpoint;
  resumeStep?: number;
}

/** 恢复上下文：运行时组件 + 可选重调度映射（stepId → 新负责节点，L3 最小重排） */
export interface ResumeContext {
  nodes: ClusterNode[];
  scheduler: DeterministicScheduler;
  log: TxLog;
  txCoordinator: TxCoordinator;
  /** stepId → 重分配到的存活节点（仅对 pending 步骤生效） */
  reschedule?: Record<string, string>;
}

export interface ResumeResult {
  taskId: string;
  resumeStep: number;
  /** 三类边界识别结果（恢复后各状态步骤数） */
  boundaryDelta: { done: number; pending: number; running: number };
  /** 恢复后未重复应用 effect（指标 4） */
  sideEffectFree: boolean;
  resumed: boolean;
}

export interface VerifyResult {
  taskId: string;
  consistent: boolean;
  detail: string;
}

interface TaskEntry {
  taskId: string;
  steps: RegisteredStep[];
  boundaries: Map<string, StepBoundary>;
  status: TaskStatus;
  checkpoint?: Checkpoint;
}

export class TaskResumeRegistry {
  private readonly scheduler: DeterministicScheduler;
  private readonly seed: number;
  private readonly tasks = new Map<string, TaskEntry>();

  constructor(opts: { scheduler: DeterministicScheduler; seed?: number }) {
    if (!opts?.scheduler) throw new Error("TaskResumeRegistry 需要 opts.scheduler 形如 DeterministicScheduler");
    const seed = opts.seed ?? 0;
    if (!Number.isInteger(seed) || seed < 0) {
      throw new Error(`TaskResumeRegistry 需要 seed 形如非负整数（收到：${String(seed)}）`);
    }
    this.scheduler = opts.scheduler;
    this.seed = seed;
  }

  /** 注册任务步骤清单：每步生成 StepBoundary{state:"pending"}，stepId 必须唯一 */
  registerTask(taskId: string, steps: RegisteredStep[]): void {
    if (typeof taskId !== "string" || taskId.length === 0) {
      throw new Error("TaskResumeRegistry.registerTask 需要 taskId 形如非空字符串");
    }
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new Error(`TaskResumeRegistry.registerTask(${taskId}) 需要 steps 形如 RegisteredStep[]（至少一步）`);
    }
    if (this.tasks.has(taskId)) {
      throw new Error(`TaskResumeRegistry.registerTask 拒绝重复注册 taskId=${taskId}`);
    }
    const boundaries = new Map<string, StepBoundary>();
    for (const s of steps) {
      if (typeof s?.stepId !== "string" || s.stepId.length === 0) {
        throw new Error(`TaskResumeRegistry.registerTask(${taskId}) 的步骤缺少 stepId`);
      }
      if (boundaries.has(s.stepId)) {
        throw new Error(`TaskResumeRegistry.registerTask(${taskId}) 的 stepId 重复：${s.stepId}`);
      }
      if (typeof s.nodeId !== "string" || s.nodeId.length === 0) {
        throw new Error(`TaskResumeRegistry.registerTask(${taskId}) 步骤 ${s.stepId} 缺少 nodeId`);
      }
      boundaries.set(s.stepId, { stepId: s.stepId, taskId, state: "pending", nodeId: s.nodeId, txId: s.txId, op: s.op });
    }
    this.tasks.set(taskId, { taskId, steps: [...steps], boundaries, status: "running" });
  }

  /** 标记步骤边界：done 记录 endStep，running 记录 beginStep */
  markBoundary(taskId: string, stepId: string, state: StepState): void {
    const task = this.requireTask(taskId);
    const b = task.boundaries.get(stepId);
    if (!b) throw new Error(`TaskResumeRegistry.markBoundary 未找到步骤 ${stepId}（任务 ${taskId}）`);
    if (state !== "done" && state !== "pending" && state !== "running") {
      throw new Error(`TaskResumeRegistry.markBoundary 需要 state ∈ {"done","pending","running"}（收到：${String(state)}）`);
    }
    b.state = state;
    if (state === "running" && b.beginStep === undefined) b.beginStep = this.scheduler.now();
    if (state === "done" && b.endStep === undefined) b.endStep = this.scheduler.now();
  }

  /** 挂起：捕获检查点 + 标记 suspended（registry 内部维护边界清单） */
  suspend(
    taskId: string,
    opts: { nodes: ClusterNode[]; log: TxLog; captureCostSteps?: number },
  ): TaskSuspendRecord {
    const task = this.requireTask(taskId);
    if (!Array.isArray(opts?.nodes) || opts.nodes.length === 0) {
      throw new Error(`TaskResumeRegistry.suspend(${taskId}) 需要 opts.nodes 形如 ClusterNode[]（非空数组）`);
    }
    const cp = captureCheckpoint({
      nodes: opts.nodes,
      scheduler: this.scheduler,
      log: opts.log,
      taskId,
      boundaries: [...task.boundaries.values()],
      seed: this.seed,
      captureCostSteps: opts.captureCostSteps,
    });
    task.checkpoint = cp;
    task.status = "suspended";
    return { taskId, status: task.status, checkpoint: cp };
  }

  /** 基于检查点续传：幂等完成提交决策已做出的事务 + classifyStep 识别三类边界 + 重调度 */
  resume(taskId: string, ctx: ResumeContext): ResumeResult {
    const task = this.requireTask(taskId);
    if (!task.checkpoint) throw new Error(`TaskResumeRegistry.resume(${taskId}) 缺少检查点（需先 suspend）`);
    const nodeById = new Map(ctx.nodes.map((n) => [n.id, n]));
    const cp = task.checkpoint;

    // ① 幂等完成：running 步骤的 hanging/committing 事务（提交决策已做出，同键同值重复 apply 结果不变）
    for (const b of cp.boundaries) {
      if (b.state !== "running" || !b.txId) continue;
      const tx = ctx.log.get(b.txId);
      if (tx && (tx.status === "hanging" || tx.status === "committing")) {
        for (const s of tx.steps) {
          const n = nodeById.get(s.nodeId);
          if (n && n.alive) n.apply(s.op);
        }
        tx.log.push({ step: ctx.scheduler.now(), phase: "commit", ok: true });
        tx.status = "committed";
        tx.endStep = ctx.scheduler.now();
      }
    }

    // ② 三类边界识别 + 重调度（pending 步骤的最小重排）
    const boundaryDelta = { done: 0, pending: 0, running: 0 };
    for (const b of cp.boundaries) {
      const tx = b.txId ? ctx.log.get(b.txId) : undefined;
      const node = nodeById.get(b.nodeId);
      const next = classifyStep(b, tx, node);
      // 重调度：仅对恢复后仍 pending 的步骤，映射到存活节点
      if (next === "pending" && ctx.reschedule && typeof ctx.reschedule[b.stepId] === "string") {
        const to = ctx.reschedule[b.stepId];
        if (nodeById.has(to)) {
          b.nodeId = to;
          const reg = task.steps.find((s) => s.stepId === b.stepId);
          if (reg) reg.nodeId = to;
        }
      }
      this.syncBoundary(task, b, next);
      boundaryDelta[next] += 1;
    }

    const sideEffectFree = computeSideEffectFree(cp, ctx.log, ctx.nodes);
    const resumeStep = ctx.scheduler.now();
    task.status = "resumed";
    return { taskId, resumeStep, boundaryDelta, sideEffectFree, resumed: true };
  }

  /** 状态校验：恢复后状态哈希与「检查点 + 水位后已提交重放」预期一致（U04 判定：
   * verify.consistent=true 等价于 sideEffectFree=true，即每个存活节点状态 == 其期望且无
   * doubleCommit。集群收敛由状态共享层负责，不属于 verify 职责。） */
  verify(taskId: string, ctx: ResumeContext): VerifyResult {
    const task = this.requireTask(taskId);
    if (!task.checkpoint) throw new Error(`TaskResumeRegistry.verify(${taskId}) 缺少检查点（需先 suspend）`);
    const sideEffectFree = computeSideEffectFree(task.checkpoint, ctx.log, ctx.nodes);
    const alive = ctx.nodes.filter((n) => n.alive);
    const consistent = sideEffectFree;
    return {
      taskId,
      consistent,
      detail: consistent
        ? `恢复后一致：sideEffectFree=true，存活节点 ${alive.length} 个状态哈希均与预期一致`
        : `恢复后不一致：sideEffectFree=${sideEffectFree}（doubleCommit=0 且状态哈希==预期才一致）`,
    };
  }

  /** L3 回滚：返回最近检查点并标记任务为 rolled-back（节点重建由编排器执行） */
  rollback(taskId: string): Checkpoint {
    const task = this.requireTask(taskId);
    if (!task.checkpoint) throw new Error(`TaskResumeRegistry.rollback(${taskId}) 缺少检查点（需先 suspend）`);
    task.status = "rolled-back";
    return task.checkpoint;
  }

  /** 涉及指定节点的任务 id 列表（tieredRecover 用于定位恢复目标） */
  tasksForNode(nodeId: string): string[] {
    if (typeof nodeId !== "string" || nodeId.length === 0) {
      throw new Error("TaskResumeRegistry.tasksForNode 需要 nodeId 形如非空字符串");
    }
    const out: string[] = [];
    for (const task of this.tasks.values()) {
      if (task.steps.some((s) => s.nodeId === nodeId)) out.push(task.taskId);
    }
    return out;
  }

  /** 全部已注册任务 id（tieredRecover 遍历恢复目标） */
  taskIds(): string[] {
    return [...this.tasks.keys()];
  }

  /** 读取任务最近检查点（无则 undefined） */
  checkpointOf(taskId: string): Checkpoint | undefined {
    return this.requireTask(taskId).checkpoint;
  }

  /** 当前步骤边界清单（供 suspend/verify 使用） */
  boundariesOf(taskId: string): StepBoundary[] {
    return [...this.requireTask(taskId).boundaries.values()];
  }

  private requireTask(taskId: string): TaskEntry {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`TaskResumeRegistry 未注册任务：${String(taskId)}（需先 registerTask）`);
    return task;
  }

  /** 把 classify 结果同步回 registry 边界清单 */
  private syncBoundary(task: TaskEntry, b: StepBoundary, next: StepState): void {
    const local = task.boundaries.get(b.stepId);
    if (!local) return;
    local.state = next;
    local.nodeId = b.nodeId;
    if (next === "done" && local.endStep === undefined) local.endStep = this.scheduler.now();
  }
}

/** 三类边界识别：done 不重放；running 按事务状态裁决；pending 保持 */
export function classifyStep(b: StepBoundary, tx: TxRecord | undefined, node: ClusterNode | undefined): StepState {
  if (!b) throw new Error("classifyStep 需要 b 形如 StepBoundary");
  if (b.state === "done") return "done";
  if (b.state === "pending") return "pending";
  // running
  if (b.txId) {
    if (!tx) return "pending"; // 无事务记录：试执行未落状态，无残留，可安全重做
    if (tx.status === "committed") return "done"; // 副作用已落地，不重放
    if (tx.status === "committing" || tx.status === "hanging") return "done"; // 提交决策已做出，恢复幂等完成
    return "pending"; // pending/aborted：重标 pending 正常执行
  }
  // 无事务步骤：按目标键是否已含该步骤写入值判定
  if (b.op && node) {
    if (b.op.mode === "del") return node.state[b.op.key] === undefined ? "done" : "pending";
    return canonicalJson(node.state[b.op.key]) === canonicalJson(b.op.value) ? "done" : "pending";
  }
  return "pending";
}

/** 预期状态哈希：检查点状态 + 水位后已提交事务重放（副作用比对基准）。
 * 不含无事务步骤写入——无事务步骤由 classifyStep 按目标键值判定，恢复后由执行器续跑，
 * 不参与「检查点 + 水位后已提交重放」期望（设计文档 §1.5/§6 side_effect_free 口径）。 */
function computeExpectedHashes(
  cp: Checkpoint,
  log: TxLog,
  states: Record<string, Record<string, unknown>>,
): Record<string, string> {
  const after = log.all().slice(cp.txLogPointer);
  for (const r of after) {
    if (r.status !== "committed") continue;
    for (const s of r.steps) {
      const st = states[s.nodeId];
      if (!st) continue;
      if (s.op.mode === "del") delete st[s.op.key];
      else st[s.op.key] = s.op.value;
    }
  }
  const roots: Record<string, string> = {};
  for (const [id, st] of Object.entries(states)) roots[id] = fnv1aHex(canonicalJson(st));
  return roots;
}

/** 非幂等无副作用：doubleCommit=0 且存活节点状态哈希与「检查点 + 水位后已提交重放」一致 */
function computeSideEffectFree(cp: Checkpoint, log: TxLog, nodes: ClusterNode[]): boolean {
  for (const r of log.all()) {
    if (r.status !== "committed") continue;
    const commitOk = r.log.filter((e) => e.phase === "commit" && e.ok === true).length;
    if (commitOk > 1) return false;
  }
  const states: Record<string, Record<string, unknown>> = {};
  for (const n of cp.nodes) states[n.nodeId] = { ...n.state };
  const expected = computeExpectedHashes(cp, log, states);
  for (const n of nodes) {
    if (!n.alive) continue;
    if (n.stateRoot() !== expected[n.id]) return false;
  }
  return true;
}
