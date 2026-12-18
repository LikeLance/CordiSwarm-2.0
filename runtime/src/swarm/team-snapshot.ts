/**
 * 团队活动快照投影。
 *
 * 以磁盘上的团队真值（看板）为准，叠加邮箱与成员状态，产出界面直接可用的视图数据，
 * 因此模型跳过任何工具调用也不会让面板失真。
 */
import {
  blockedCount,
  boardProgress,
  dependenciesSatisfied,
  isTerminal,
  memberProgress,
  taskDepth,
  taskKindOf,
  type BoardMember,
  type BoardTask,
  type BoardTaskKind,
  type TeamBoardState,
} from "./team-board.ts";
import { CAPTAIN_KEY, captainInbox, unreadCount, type BoardMessage } from "./team-mailbox.ts";

/** 任务在界面上的视觉状态。 */
export type VisualTaskState = "blocked" | "open" | "running" | "completed" | "failed" | "cancelled";

/** 快照中的成员行。 */
export interface SnapshotMember {
  id: string;
  name: string;
  role: string;
  provider: string;
  model: string;
  reasoningEffort: string;
  status: string;
  activity: "working" | "idle" | "unknown";
  progress: number;
  done: number;
  total: number;
  currentTask: string;
  unread: number;
}

/** 快照中的任务行：只保留界面要说的话，不外发内部状态与原文。 */
export interface SnapshotTask {
  id: string;
  subject: string;
  state: VisualTaskState;
  assignee: string;
  model: string;
  /** 依赖任务的标题，界面按标题而非内部 id 展示。 */
  dependencySubjects: string[];
  depth: number;
  kind: string;
  round: number;
  verdict: string;
}

/** 快照中的消息预览行。 */
export interface SnapshotMessage {
  from: string;
  content: string;
}

/** 一条协作连线：两名成员（或队长）之间的沟通条数。 */
export interface SnapshotLink {
  from: string;
  to: string;
  count: number;
}

/** 队长在协作网络里的显示名。 */
export const CAPTAIN_LABEL = "队长";

/** 整块面板数据。 */
export interface TeamSnapshot {
  workspace: string;
  teamId: string;
  name: string;
  description: string;
  captainSessionId: string;
  phase: string;
  halted: boolean;
  escalated: boolean;
  members: SnapshotMember[];
  tasks: SnapshotTask[];
  messageCount: number;
  captainInbox: SnapshotMessage[];
  /** 沟通连线：成员之间（含队长）的往来条数，供协作网络使用。 */
  links: SnapshotLink[];
  progress: { done: number; total: number; blocked: number; running: number };
}

/** 任务视觉状态：终态沿用自身，在办为 running，依赖未就绪为 blocked。 */
export function visualTaskState(task: BoardTask, byId: Map<string, BoardTask>): VisualTaskState {
  if (task.status === "completed") return "completed";
  if (task.status === "failed") return "failed";
  if (task.status === "cancelled") return "cancelled";
  if (task.status === "claimed" || task.status === "in_progress") return "running";
  return dependenciesSatisfied(task, byId) ? "open" : "blocked";
}

/** 成员当前是否在办任务。 */
function memberActivity(board: TeamBoardState, name: string): "working" | "idle" {
  const working = board.tasks.some(
    (task) => task.assignee === name && (task.status === "claimed" || task.status === "in_progress"),
  );
  return working ? "working" : "idle";
}

/**
 * 沟通连线：按收发双方聚合消息条数（丢弃的不计），只保留团队内可见的参与者。
 */
export function communicationLinks(
  members: readonly { name: string }[],
  messages: readonly BoardMessage[],
  limit = 8,
): SnapshotLink[] {
  const known = new Set(members.map((member) => member.name));
  const visible = (name: string): boolean => name === CAPTAIN_KEY || known.has(name);
  const counts = new Map<string, number>();
  for (const message of messages) {
    if (message.discardedAt !== undefined) continue;
    if (!visible(message.from) || !visible(message.to)) continue;
    const from = message.from === CAPTAIN_KEY ? CAPTAIN_LABEL : message.from;
    const to = message.to === CAPTAIN_KEY ? CAPTAIN_LABEL : message.to;
    const key = `${from}\u0000${to}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([key, count]) => {
      const [from, to] = key.split("\u0000");
      return { from: from ?? "", to: to ?? "", count };
    })
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
}


/** 科研阶段推进顺序：用于判断实验是否已经跑过。 */
const STAGE_ORDER = ["prepare", "experiment", "figures", "write", "validate", "deliver"] as const;

/** 科研流水线的角色分工：按阶段归属出协作成员，供协作网络使用。 */
const PIPELINE_ROLES: Array<{ role: string; stages: readonly string[] }> = [
  { role: "探索者", stages: ["prepare"] },
  { role: "执行者", stages: ["experiment"] },
  { role: "验证者", stages: ["validate"] },
  { role: "撰写者", stages: ["figures", "write", "deliver"] },
];

/** 任务种类 → 承接角色：实验交给执行者，核对与审查交给验证者，成稿交给撰写者。 */
const ROLE_BY_KIND: Record<BoardTaskKind, string> = {
  requirements: "探索者",
  implementation: "执行者",
  verification: "验证者",
  review: "验证者",
  repair: "执行者",
  integration: "撰写者",
  work: "执行者",
};

/** 按运行阶段生成成员环：当前阶段落在其职责内时标记为在办。 */
function pipelineMembers(stage: string, now: number): BoardMember[] {
  return PIPELINE_ROLES.map((entry) => ({
    id: entry.role,
    name: entry.role,
    role: entry.role,
    status: entry.stages.includes(stage) ? "working" : "idle",
    joinedAt: now,
  }));
}

/** 实验目的 → 团队任务种类：基线算实现、对比算验证、消融算审查。 */
const KIND_BY_PURPOSE: Record<string, BoardTaskKind> = {
  baseline: "implementation",
  comparison: "verification",
  ablation: "review",
  main: "work",
};

/** 真实运行数据（团队、计划与指标）输入。 */
export interface RunBoardInput {
  teamId: string;
  sessionId: string;
  title: string;
  stage: string;
  status: string;
  activeOperation?: string;
  members: Array<{ id: string; name: string; kind?: string; description?: string; status?: string }>;
  experiments: Array<{ id: string; title: string; purpose?: string; dependsOn?: string[] }>;
  finishedExperimentIds: readonly string[];
  updatedAt: number;
}

/**
 * 把一次真实科研运行投影成只读团队看板：成员来自运行时集群成员，
 * 任务来自计划实验（依赖取实验 dependsOn），完成度以真实指标是否落地为准。
 */
export function boardFromRun(input: RunBoardInput): TeamBoardState {
  const stageIndex = STAGE_ORDER.indexOf(input.stage as (typeof STAGE_ORDER)[number]);
  const pastExperiment = stageIndex > STAGE_ORDER.indexOf("experiment");
  const finished = new Set(input.finishedExperimentIds);
  const members: BoardMember[] = input.members.length > 0
    ? input.members.map((member) => ({
        id: member.id,
        name: member.name,
        role: member.kind === "main" ? "队长" : "成员",
        status: member.status === "working" ? "working" : "idle",
        joinedAt: input.updatedAt,
      }))
    : pipelineMembers(input.stage, input.updatedAt);
  const roleNames = new Set(members.map((member) => member.name));

  const tasks: BoardTask[] = input.experiments.map((experiment) => {
    const done = finished.has(experiment.id) || (pastExperiment && stageIndex >= 0);
    const running = !done && input.stage === "experiment";
    const status: BoardTask["status"] = done ? "completed" : running ? "in_progress" : "pending";
    const kind: BoardTaskKind = KIND_BY_PURPOSE[experiment.purpose ?? "main"] ?? "work";
    const subject = experiment.title.length > 48 ? `${experiment.title.slice(0, 48)}…` : experiment.title;
    const owner = roleNames.has(ROLE_BY_KIND[kind]) ? ROLE_BY_KIND[kind] : undefined;
    return {
      id: experiment.id,
      subject,
      status,
      dependencies: [...(experiment.dependsOn ?? [])],
      attempt: status === "pending" ? 0 : 1,
      kind,
      createdAt: input.updatedAt,
      updatedAt: input.updatedAt,
      ...(owner === undefined ? {} : { assignee: owner }),
    };
  });

  return {
    teamId: input.teamId,
    name: input.title,
    description: input.activeOperation ?? input.status,
    captainSessionId: input.sessionId,
    phase: "running",
    taskSeq: tasks.length,
    tasks,
    members,
    createdAt: input.updatedAt,
    updatedAt: input.updatedAt,
  };
}

/** 组装一个团队的面板快照。 */
export function buildTeamSnapshot(
  board: TeamBoardState,
  messages: readonly BoardMessage[],
  options: { workspace: string; inboxLimit?: number } = { workspace: "" },
): TeamSnapshot {
  const byId = new Map(board.tasks.map((task) => [task.id, task]));
  const members: SnapshotMember[] = board.members
    .filter((member) => member.status !== "removed")
    .map((member) => {
      const progress = memberProgress(board, member.name);
      return {
        id: member.id,
        name: member.name,
        role: member.role ?? "",
        provider: member.provider ?? "",
        model: member.model ?? "",
        reasoningEffort: member.reasoningEffort ?? "",
        status: member.status,
        activity: memberActivity(board, member.name),
        progress: progress.total === 0 ? 0 : Math.round((progress.done / progress.total) * 100),
        done: progress.done,
        total: progress.total,
        currentTask: progress.currentTask,
        unread: unreadCount(messages, member.name),
      };
    });

  const tasks: SnapshotTask[] = board.tasks.map((task) => ({
    id: task.id,
    subject: task.subject,
    state: visualTaskState(task, byId),
    assignee: task.assignee ?? "",
    model: board.members.find((member) => member.name === task.assignee)?.model ?? "",
    dependencySubjects: task.dependencies.map((id) => byId.get(id)?.subject ?? "已移除的任务"),
    depth: taskDepth(task, byId),
    kind: taskKindOf(task.kind),
    round: task.round ?? 0,
    verdict: task.verdict ?? "",
  }));

  const teamMessages = messages.filter((message) => message.teamId === board.teamId);
  const overall = boardProgress(board);
  return {
    workspace: options.workspace,
    teamId: board.teamId,
    name: board.name,
    description: board.description ?? "",
    captainSessionId: board.captainSessionId,
    phase: board.phase,
    halted: board.halted === true,
    escalated: board.escalated === true,
    members,
    tasks,
    messageCount: teamMessages.length,
    captainInbox: captainInbox(teamMessages, options.inboxLimit ?? 5)
      .map((message) => ({ from: message.from, content: message.content })),
    links: communicationLinks(board.members, teamMessages),
    progress: {
      done: overall.done,
      total: overall.total,
      blocked: blockedCount(board),
      running: tasks.filter((task) => task.state === "running").length,
    },
  };
}

/** 看板是否已收敛：所有任务终态且无 escalated。 */
export function boardSettled(board: TeamBoardState): boolean {
  return board.escalated !== true && board.tasks.every((task) => isTerminal(task.status));
}
