/**
 * 团队任务图与执行代际。
 *
 * 复刻 dsh-agent-teams 的核心调度语义：
 * - 任务带依赖，依赖未全部 completed 不可领取；
 * - 每次领取生成新的尝试代际（attempt/attemptId），只有持有当前代际的回报才能落地，
 *   改派会撤销旧代际，迟到的结果与消息一律丢弃，不覆盖新状态；
 * - 成员空闲或任务图变更时，各触发一次原子领取（由上层调度器调用 nextReadyTask）。
 */
import { RuntimeError, shortId } from "./types.ts";

/** 任务生命周期：与阶段推进顺序一致。 */
export type BoardTaskStatus = "pending" | "claimed" | "in_progress" | "completed" | "failed" | "cancelled";

/** 终态任务不再被领取或改写。 */
export const TERMINAL_BOARD_STATUSES: readonly BoardTaskStatus[] = ["completed", "failed", "cancelled"];

/** 结构化任务种类：缺省按 work 处理（门禁规则见 team-gates.ts）。 */
export type BoardTaskKind =
  | "requirements"
  | "implementation"
  | "verification"
  | "review"
  | "repair"
  | "integration"
  | "work";

/** 审查结论：只有 pass 能完成需求与审查类任务。 */
export type BoardVerdict = "pass" | "needs_revision" | "reject";

/** 单条审查发现。 */
export interface BoardFinding {
  id: string;
  severity: "low" | "medium" | "high" | "blocker";
  file?: string;
  line?: number;
  problem: string;
  requiredFix: string;
  resolved?: boolean;
}

/** 完成时登记的验收结果。 */
export interface BoardAcceptanceResult {
  criterion: string;
  status: "passed" | "failed";
  evidence?: string;
}

/** 完成时登记的命令执行结果。 */
export interface BoardCommandResult {
  command: string;
  status: "passed" | "failed";
  exitCode?: number;
  evidence?: string;
}

/** 团队任务。 */
export interface BoardTask {
  id: string;
  subject: string;
  description?: string;
  status: BoardTaskStatus;
  /** 负责人（成员名）；缺省等待领取。 */
  assignee?: string;
  /** 必须先 completed 的依赖任务 id。 */
  dependencies: string[];
  /** 负责人写下的结果。 */
  output?: string;
  /** 执行代际计数：每次领取或改派递增。 */
  attempt: number;
  /** 当前代际凭据；回报必须携带它。 */
  attemptId?: string;
  /** 改派时生成的新代际凭据（旧代际据此被撤销）。 */
  handoffId?: string;
  /** 改派来源成员，便于界面标注接管。 */
  handoffFrom?: string;
  /** 改派进行中：调度器暂不派发。 */
  reassigning?: boolean;
  kind?: BoardTaskKind;
  /** 审查/需求/修复循环轮次，从 1 起。 */
  round?: number;
  verdict?: BoardVerdict;
  findings?: BoardFinding[];
  objective?: string;
  acceptance?: string[];
  verify?: string[];
  coverageOf?: string[];
  acceptanceResults?: BoardAcceptanceResult[];
  commandsRun?: BoardCommandResult[];
  sourceTaskId?: string;
  sourceFindingIds?: string[];
  createdAt: number;
  updatedAt: number;
}

/** 团队成员：一个真实 agent 会话在团队中的身份。 */
export interface BoardMember {
  id: string;
  name: string;
  role?: string;
  provider?: string;
  model?: string;
  reasoningEffort?: string;
  status: "idle" | "working" | "removed";
  joinedAt: number;
}

/** 团队看板持久状态。 */
export interface TeamBoardState {
  teamId: string;
  name: string;
  description?: string;
  captainSessionId: string;
  /** staged：计划待确认；running：已批准执行。 */
  phase: "staged" | "running";
  approvedAt?: number;
  /** 人工暂停：保留成员与任务，未完成工作停止领取。 */
  halted?: boolean;
  haltedAt?: number;
  /** 自动修复循环触顶。 */
  escalated?: boolean;
  /** 部署该看板的计划版本；用于按计划幂等重建。 */
  planVersion?: number;
  taskSeq: number;
  tasks: BoardTask[];
  members: BoardMember[];
  createdAt: number;
  updatedAt: number;
}

/** 一次原子领取的结果。 */
export interface ClaimResult {
  task: BoardTask;
  /** 本次领取的代际凭据，成员回报时必须携带。 */
  attemptId: string;
}

/** 依赖产物注入的预算（字符）。 */
export const DEPENDENCY_OUTPUT_PER_ITEM_CHARS = 2_000;
export const DEPENDENCY_OUTPUT_TOTAL_CHARS = 12_000;

/** 任务是否处于终态。 */
export function isTerminal(status: BoardTaskStatus): boolean {
  return TERMINAL_BOARD_STATUSES.includes(status);
}

/** 任务种类，缺省 work。 */
export function taskKindOf(kind: BoardTaskKind | undefined): BoardTaskKind {
  return kind ?? "work";
}

/** 建任务：写入任务图并推进序号。 */
export function addTask(
  board: TeamBoardState,
  input: {
    /** 显式任务 id（如实验任务）；缺省按序号生成。 */
    id?: string;
    subject: string;
    description?: string;
    dependencies?: string[];
    kind?: BoardTaskKind;
    assignee?: string;
    objective?: string;
    acceptance?: string[];
    verify?: string[];
    coverageOf?: string[];
    round?: number;
    sourceTaskId?: string;
  },
  now = Date.now(),
): BoardTask {
  const subject = input.subject.trim();
  if (subject === "") throw new RuntimeError("INVALID_INPUT", "任务需要非空 subject");
  const dependencies = [...new Set(input.dependencies ?? [])].filter((id) => id !== "");
  for (const dependency of dependencies) {
    if (!board.tasks.some((task) => task.id === dependency)) {
      throw new RuntimeError("INVALID_INPUT", `依赖任务不存在：${dependency}`);
    }
  }
  board.taskSeq += 1;
  const task: BoardTask = {
    id: input.id ?? `t${board.taskSeq}`,
    subject,
    status: "pending",
    dependencies,
    attempt: 0,
    kind: taskKindOf(input.kind),
    createdAt: now,
    updatedAt: now,
    ...(input.description === undefined ? {} : { description: input.description }),
    ...(input.assignee === undefined ? {} : { assignee: input.assignee }),
    ...(input.objective === undefined ? {} : { objective: input.objective }),
    ...(input.acceptance === undefined ? {} : { acceptance: input.acceptance }),
    ...(input.verify === undefined ? {} : { verify: input.verify }),
    ...(input.coverageOf === undefined ? {} : { coverageOf: input.coverageOf }),
    ...(input.round === undefined ? {} : { round: input.round }),
    ...(input.sourceTaskId === undefined ? {} : { sourceTaskId: input.sourceTaskId }),
  };
  board.tasks.push(task);
  board.updatedAt = now;
  return task;
}

/** 依赖是否全部完成。 */
export function dependenciesSatisfied(task: BoardTask, byId: Map<string, BoardTask>): boolean {
  return task.dependencies.every((id) => byId.get(id)?.status === "completed");
}

/**
 * 任务此刻能否被领取：
 * 未终态、非改派进行中、依赖已满足、且没有其他成员持有的未闭合代际。
 */
export function canClaim(board: TeamBoardState, task: BoardTask): boolean {
  if (board.halted === true) return false;
  if (isTerminal(task.status)) return false;
  if (task.reassigning === true) return false;
  const byId = new Map(board.tasks.map((item) => [item.id, item]));
  if (!dependenciesSatisfied(task, byId)) return false;
  // 已有人持有 opens attempt 时不重复派发。
  if (task.attemptId !== undefined && (task.status === "claimed" || task.status === "in_progress")) return false;
  return task.status === "pending";
}

/**
 * 原子领取：生成新代际并落到成员名下。
 * 调用方负责串行化（同一团队同一时刻只允许一次领取）。
 */
export function claimTask(board: TeamBoardState, taskId: string, member: BoardMember, now = Date.now()): ClaimResult {
  const task = requireTask(board, taskId);
  if (member.status === "removed") throw new RuntimeError("INVALID_INPUT", `成员已移除：${member.name}`);
  if (!canClaim(board, task)) {
    throw new RuntimeError("INVALID_INPUT", `任务 ${taskId} 当前不可领取（status=${task.status}）`);
  }
  const attemptId = shortId("att");
  task.status = "claimed";
  task.assignee = member.name;
  task.attempt += 1;
  task.attemptId = attemptId;
  task.output = undefined;
  task.updatedAt = now;
  member.status = "working";
  board.updatedAt = now;
  return { task, attemptId };
}

/**
 * 强制领取：研究阶段推进到该任务时使用，绕过依赖门控但记录违规，
 * 保证看板始终反映真实执行，而不是因为门控而漏记。
 */
export function forceClaimTask(board: TeamBoardState, taskId: string, member: BoardMember, now = Date.now()): ClaimResult {
  const task = requireTask(board, taskId);
  if (isTerminal(task.status)) throw new RuntimeError("INVALID_INPUT", `任务 ${taskId} 已终态，不能领取`);
  const attemptId = shortId("att");
  task.status = "claimed";
  task.assignee = member.name;
  task.attempt += 1;
  task.attemptId = attemptId;
  task.reassigning = false;
  task.handoffId = undefined;
  task.updatedAt = now;
  member.status = "working";
  board.updatedAt = now;
  return { task, attemptId };
}

/** 领取后开工：claimed → in_progress，需携带当前代际。 */
export function startTask(board: TeamBoardState, taskId: string, attemptId: string, now = Date.now()): BoardTask {
  const task = requireAttempt(board, taskId, attemptId);
  if (task.status !== "claimed") {
    throw new RuntimeError("INVALID_INPUT", `任务 ${taskId} 当前状态 ${task.status} 不能开工`);
  }
  task.status = "in_progress";
  task.updatedAt = now;
  board.updatedAt = now;
  return task;
}

/**
 * 结算任务（完成或失败）。携带的代际必须与当前一致，
 * 否则视为迟到回报：不修改任何状态，返回 stale 供调用方丢弃。
 */
export function settleTask(
  board: TeamBoardState,
  taskId: string,
  attemptId: string,
  outcome: {
    status: "completed" | "failed";
    output?: string;
    acceptanceResults?: BoardAcceptanceResult[];
    commandsRun?: BoardCommandResult[];
    findings?: BoardFinding[];
    verdict?: BoardVerdict;
  },
  now = Date.now(),
): { task: BoardTask; stale: boolean } {
  const task = requireTask(board, taskId);
  if (task.attemptId !== attemptId) return { task, stale: true };
  if (isTerminal(task.status)) return { task, stale: false };
  task.status = outcome.status;
  task.output = outcome.output;
  task.attemptId = undefined;
  task.updatedAt = now;
  if (outcome.acceptanceResults !== undefined) task.acceptanceResults = outcome.acceptanceResults;
  if (outcome.commandsRun !== undefined) task.commandsRun = outcome.commandsRun;
  if (outcome.findings !== undefined) task.findings = outcome.findings;
  if (outcome.verdict !== undefined) task.verdict = outcome.verdict;
  const member = board.members.find((item) => item.name === task.assignee);
  if (member && member.status === "working") member.status = "idle";
  board.updatedAt = now;
  return { task, stale: false };
}

/**
 * 改派：撤销当前代际并交给新成员。
 * 旧代际的迟到的结算会被 settleTask 判为 stale 丢弃。
 */
export function reassignTask(
  board: TeamBoardState,
  taskId: string,
  member: BoardMember,
  now = Date.now(),
): { task: BoardTask; revokedAttemptId?: string; handoffId: string } {
  const task = requireTask(board, taskId);
  if (isTerminal(task.status)) throw new RuntimeError("INVALID_INPUT", `任务 ${taskId} 已终态，不能改派`);
  const revokedAttemptId = task.attemptId;
  const previousOwner = task.assignee;
  const handoffId = shortId("hnd");
  task.attempt += 1;
  task.attemptId = undefined;
  task.handoffId = handoffId;
  task.status = "pending";
  task.reassigning = true;
  task.output = undefined;
  task.assignee = member.name;
  task.updatedAt = now;
  if (previousOwner !== undefined) task.handoffFrom = previousOwner;
  const previous = board.members.find((item) => item.name === previousOwner);
  if (previous && previous.status === "working") previous.status = "idle";
  member.status = "working";
  board.updatedAt = now;
  return { task, ...(revokedAttemptId === undefined ? {} : { revokedAttemptId }), handoffId };
}

/**
 * 重新开启：结算失败或门禁拒绝后把任务放回待领取，
 * 失败原因写成发现项留痕，供下一轮的修复范围与轮次判断使用。
 */
export function reopenTask(board: TeamBoardState, taskId: string, reason: string, now = Date.now()): BoardTask {
  const task = requireTask(board, taskId);
  task.status = "pending";
  task.attemptId = undefined;
  task.output = reason;
  task.findings = [
    ...(task.findings ?? []),
    {
      id: `F${(task.findings?.length ?? 0) + 1}`,
      severity: "high",
      problem: reason,
      requiredFix: reason,
    },
  ];
  task.updatedAt = now;
  board.updatedAt = now;
  return task;
}

/** 改派落定：清掉 handoff 标记，任务重新可领取。 */
export function settleHandoff(board: TeamBoardState, taskId: string, now = Date.now()): BoardTask {
  const task = requireTask(board, taskId);
  task.handoffId = undefined;
  task.reassigning = false;
  task.updatedAt = now;
  board.updatedAt = now;
  return task;
}

/**
 * 下一个就绪任务：优先该成员名下未开工的任务，其次未分配且可领取的任务。
 * 供调度器在成员空闲或任务图变更时调用。
 */
export function nextReadyTask(board: TeamBoardState, memberName?: string): BoardTask | null {
  const isReady = (task: BoardTask, owned: boolean): boolean => {
    if (!canClaim(board, task)) {
      if (!owned) return false;
      if (task.status !== "claimed" && task.status !== "in_progress") return false;
      if (task.attemptId === undefined) return false;
      return true;
    }
    return task.assignee === undefined || task.assignee === memberName;
  };
  if (memberName !== undefined) {
    const own = board.tasks.find((task) => task.assignee === memberName && isReady(task, true));
    if (own) return own;
  }
  return board.tasks.find((task) => task.assignee === undefined && isReady(task, false)) ?? null;
}

/** 依赖拓扑深度：无依赖为 0，供界面分层。 */
export function taskDepth(task: BoardTask, byId: Map<string, BoardTask>, seen = new Set<string>()): number {
  if (task.dependencies.length === 0 || seen.has(task.id)) return 0;
  seen.add(task.id);
  return (
    1 +
    Math.max(
      0,
      ...task.dependencies.map((id) => {
        const dependency = byId.get(id);
        return dependency ? taskDepth(dependency, byId, seen) : 0;
      }),
    )
  );
}

/** 递归收集已完成祖先的产物，按拓扑序（依赖在前）。 */
export function dependencyOutputs(
  taskId: string,
  tasks: readonly BoardTask[],
  budget: { perItem?: number; total?: number } = {},
): Array<{ id: string; subject: string; output: string; truncated: boolean }> {
  const perItem = budget.perItem ?? DEPENDENCY_OUTPUT_PER_ITEM_CHARS;
  const total = budget.total ?? DEPENDENCY_OUTPUT_TOTAL_CHARS;
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const ordered: BoardTask[] = [];
  const visited = new Set<string>();
  const visit = (id: string): void => {
    const task = byId.get(id);
    if (!task || visited.has(task.id)) return;
    visited.add(task.id);
    for (const dependency of task.dependencies) visit(dependency);
    if (task.status === "completed") ordered.push(task);
  };
  const root = byId.get(taskId);
  for (const dependency of root?.dependencies ?? []) visit(dependency);

  const result: Array<{ id: string; subject: string; output: string; truncated: boolean }> = [];
  let used = 0;
  for (const task of ordered) {
    if (used >= total) break;
    const raw = task.output ?? "";
    const clipped = raw.length > perItem ? `${raw.slice(0, perItem)}…` : raw;
    const remaining = total - used;
    const text = clipped.length > remaining ? `${clipped.slice(0, remaining)}…` : clipped;
    used += text.length;
    result.push({ id: task.id, subject: task.subject, output: text, truncated: text !== raw });
  }
  return result;
}

/** 任务进度：某成员名下已完成与总数，以及当前任务标题。 */
export function memberProgress(
  board: TeamBoardState,
  memberName: string,
): { done: number; total: number; currentTask: string } {
  const owned = board.tasks.filter((task) => task.assignee === memberName);
  const done = owned.filter((task) => task.status === "completed").length;
  const current = owned.find((task) => task.status === "claimed" || task.status === "in_progress");
  return { done, total: owned.length, currentTask: current?.subject ?? "" };
}

/** 团队整体进度：按任务换算，供分段进度条使用。 */
export function boardProgress(board: TeamBoardState): { done: number; total: number } {
  return {
    done: board.tasks.filter((task) => task.status === "completed").length,
    total: board.tasks.length,
  };
}

/** 依赖未就绪、且仍在等待的任务数量（界面标注 blocked 用）。 */
export function blockedCount(board: TeamBoardState): number {
  const byId = new Map(board.tasks.map((task) => [task.id, task]));
  return board.tasks.filter(
    (task) => task.status === "pending" && !dependenciesSatisfied(task, byId),
  ).length;
}

function requireTask(board: TeamBoardState, taskId: string): BoardTask {
  const task = board.tasks.find((item) => item.id === taskId);
  if (!task) throw new RuntimeError("NOT_FOUND", `任务不存在：${taskId}`);
  return task;
}

function requireAttempt(board: TeamBoardState, taskId: string, attemptId: string): BoardTask {
  const task = requireTask(board, taskId);
  if (task.attemptId !== attemptId) {
    throw new RuntimeError("INVALID_INPUT", `任务 ${taskId} 的代际已失效（当前 ${task.attemptId ?? "无"}）`);
  }
  return task;
}
