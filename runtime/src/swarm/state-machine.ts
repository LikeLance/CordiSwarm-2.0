/** M3 Task 4：任务状态机 + 决策到状态机的映射。
 *
 * - `transition` 依据合法迁移表校验单步状态转移，非法组合抛 StateMachineError。
 * - `applyDecision` 将大脑决策(Decision)映射为状态机事件，返回深拷贝的新任务
 *   对象（不原地修改）；advance/refine/pivot 属协调层事件，不驱动状态机。
 * - `TRANSITION_MATRIX` 供 RPC `swarm.capabilities` 对外展示合法迁移。
 */

import { nowIso } from "../shared/ids.ts";
import type { Task, TaskStatus, Decision } from "./types.ts";

/** 终态：到达后不再发生状态迁移 */
export const TERMINAL_STATUSES: TaskStatus[] = ["approved", "invalidated"];

/** 任务状态机可接受的事件 */
export type TransitionEvent =
  | "assign"
  | "start"
  | "submit"
  | "approve"
  | "revise"
  | "reassign"
  | "invalidate";

/** applyDecision 返回的事件标识（含协调层事件） */
export type AppliedEvent =
  | "approve"
  | "revise"
  | "invalidate"
  | "advance"
  | "refine"
  | "pivot"
  | "submit"
  | "start"
  | "assign";

/** 状态机非法迁移错误 */
export class StateMachineError extends Error {
  readonly taskId: string;
  readonly status: string;
  readonly event: string;

  constructor(taskId: string, status: string, event: string) {
    super(
      `illegal state-machine transition: task=${taskId} status=${status} event=${event}`,
    );
    this.taskId = taskId;
    this.status = status;
    this.event = event;
    this.name = "StateMachineError";
  }
}

/** 验证轮次上限与评分阈值配置 */
export interface TransitionLimits {
  validationRoundMax: number;
  scoreThreshold: number;
}

export const DEFAULT_LIMITS: TransitionLimits = {
  validationRoundMax: 2,
  scoreThreshold: 0.6,
};

/** 合法迁移表：from --event--> to */
const LEGAL_TRANSITIONS: Array<{
  from: TaskStatus;
  event: TransitionEvent;
  to: TaskStatus;
}> = [
  { from: "idle", event: "assign", to: "assigned" },
  { from: "assigned", event: "start", to: "running" },
  { from: "assigned", event: "reassign", to: "assigned" },
  { from: "running", event: "submit", to: "awaiting_review" },
  { from: "awaiting_review", event: "approve", to: "approved" },
  { from: "awaiting_review", event: "invalidate", to: "invalidated" },
  { from: "awaiting_review", event: "revise", to: "needs_revision" },
  { from: "awaiting_review", event: "reassign", to: "assigned" },
  { from: "needs_revision", event: "reassign", to: "assigned" },
];

/** 单步状态转移；非法组合抛 StateMachineError */
export function transition(
  task: Task,
  event: TransitionEvent,
): TaskStatus {
  const rule = LEGAL_TRANSITIONS.find(
    (r) => r.from === task.status && r.event === event,
  );
  if (!rule) throw new StateMachineError(task.id, task.status, event);
  return rule.to;
}

/** 供 RPC 展示的合法迁移矩阵 */
export const TRANSITION_MATRIX: Array<{
  from: TaskStatus;
  event: string;
  to: TaskStatus;
}> = LEGAL_TRANSITIONS.map((r) => ({
  from: r.from,
  event: r.event,
  to: r.to,
}));

/**
 * 将一条大脑决策应用到任务上，返回深拷贝后的新任务与对应事件标识。
 *
 * - assign/start/submit/approve/revise：直接驱动状态机。
 * - submit 将 decision.summary 挂到 result。
 * - score：仅对 validator 在 awaiting_review 的任务生效，按阈值 approve/revision，
 *   轮次达上限时置为 invalidated；result 记录 {score, verdict}。
 * - advance/refine/pivot：协调层事件，不动状态机，仅刷新 updatedAt。
 * - 其余非法 action/状态组合抛 StateMachineError。
 */
export function applyDecision(
  task: Task,
  decision: Decision,
  limits: TransitionLimits = DEFAULT_LIMITS,
): { task: Task; event: AppliedEvent } {
  validateLimits(limits);
  // 深拷贝，绝不原地修改入参
  const next: Task = structuredClone(task);
  next.updatedAt = nowIso();

  switch (decision.action) {
    case "assign": {
      next.status = transition(task, "assign");
      return { task: next, event: "assign" };
    }
    case "start": {
      next.status = transition(task, "start");
      return { task: next, event: "start" };
    }
    case "submit": {
      next.status = transition(task, "submit");
      next.result = decision.summary;
      return { task: next, event: "submit" };
    }
    case "approve": {
      next.status = transition(task, "approve");
      return { task: next, event: "approve" };
    }
    case "revise": {
      next.status = transition(task, "revise");
      return { task: next, event: "revise" };
    }
    case "score": {
      if (decision.role !== "validator" || task.status !== "awaiting_review") {
        throw new StateMachineError(task.id, task.status, "score");
      }
      if (typeof decision.score !== "number" || !Number.isFinite(decision.score) || decision.score < 0 || decision.score > 1) {
        throw new Error(`score 必须是 [0,1] 范围内的有限数字（收到：${String(decision.score)}）`);
      }
      const score = decision.score;
      next.score = score;
      if (score >= limits.scoreThreshold) {
        next.status = transition(task, "approve");
        next.result = JSON.stringify({ score, verdict: "approved" });
        return { task: next, event: "approve" };
      }
      next.validationRounds = (next.validationRounds ?? 0) + 1;
      if (next.validationRounds >= limits.validationRoundMax) {
        next.status = transition(task, "invalidate");
        next.result = JSON.stringify({ score, verdict: "invalidated" });
        return { task: next, event: "invalidate" };
      } else {
        next.status = "needs_revision";
        next.result = JSON.stringify({ score, verdict: "revise" });
      }
      return { task: next, event: "revise" };
    }
    case "advance":
      return { task: next, event: "advance" };
    case "refine":
      return { task: next, event: "refine" };
    case "pivot":
      return { task: next, event: "pivot" };
    default:
      // 关键：所有 DecisionAction 已在分支覆盖，此处为防御性兜底（非法 action 一律视为非法迁移）
      throw new StateMachineError(task.id, task.status, String(decision.action ?? "unknown"));
  }
}

function validateLimits(limits: TransitionLimits): void {
  if (!Number.isInteger(limits.validationRoundMax) || limits.validationRoundMax < 1) {
    throw new Error(`validationRoundMax 必须是大于等于 1 的整数（收到：${String(limits.validationRoundMax)}）`);
  }
  if (!Number.isFinite(limits.scoreThreshold) || limits.scoreThreshold < 0 || limits.scoreThreshold > 1) {
    throw new Error(`scoreThreshold 必须是 [0,1] 范围内的有限数字（收到：${String(limits.scoreThreshold)}）`);
  }
}
