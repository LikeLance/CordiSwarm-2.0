/** Agent 团队集群：主代理 + N 个子代理的成员树、成员状态与团队内通信。
 *
 * 复用既有自研协议层：
 * - 成员状态携带版本向量（distributed/version-vector.ts），远端状态按 vvMerge + vvCompare 合并；
 * - 成员状态可发布到自研集群运行时（distributed/cluster.ts）的节点状态，经状态共享层 gossip 收敛。
 */

import { nowIso, shortId } from "../shared/ids.ts";
import { RuntimeError } from "./types.ts";
import type { SwarmStore } from "./store.ts";
import type { Team, TeamStatus } from "./types.ts";
import { vvCompare, vvMerge, type VersionVector } from "../distributed/version-vector.ts";

/** 成员状态：工作 / 空闲 / 阻塞 / 完成 */
export type MemberStatus = "working" | "idle" | "blocked" | "done";

/** 成员类型：主代理（会话根）或子代理 */
export type MemberKind = "main" | "subagent";

/** 团队成员间消息类型 */
export type ClusterMessageKind = "task" | "result" | "status" | "note";

/** 团队成员：一个真实 agent 会话在集群中的身份与状态 */
export interface ClusterMember {
  id: string;
  teamId: string;
  /** 上级成员 id；主代理为 null */
  parentId: string | null;
  /** 成员对应的真实 agent 会话 id */
  sessionId: string;
  name: string;
  description: string;
  kind: MemberKind;
  /** 可续接：保留会话与上下文，可再次派发；一次性：完成后不再续接 */
  resumable: boolean;
  status: MemberStatus;
  taskTitle?: string;
  summary?: string;
  createdAt: string;
  updatedAt: string;
  /** 成员状态版本向量：分量 = 该成员状态被写入的节点计数 */
  vv: VersionVector;
}

/** 一条团队内消息 */
export interface ClusterMessage {
  id: string;
  teamId: string;
  /** 团队内单调递增序号：成员消息的稳定排序依据 */
  sequence: number;
  /** 发送成员 id */
  from: string;
  /** 接收成员 id；null 表示广播到团队黑板 */
  to: string | null;
  kind: ClusterMessageKind;
  body: string;
  createdAt: string;
}

/** 团队任务状态：依赖未满足为 pending，依赖满足后 ready，指派执行中为 running。 */
export type TeamTaskStatus = "pending" | "ready" | "running" | "completed" | "failed" | "cancelled";

/** 一条团队任务：成员之间的工作单元与依赖关系。 */
export interface TeamTask {
  id: string;
  teamId: string;
  subject: string;
  description?: string;
  /** 前置任务 id：全部 completed 后本任务进入 ready */
  dependencies: string[];
  /** 负责成员 id；未指派为 null */
  assignee: string | null;
  status: TeamTaskStatus;
  /** 已开始的尝试次数 */
  attempt: number;
  result?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** 一次任务尝试：每次开始执行落一条，结束时就地收口。 */
export interface TeamTaskAttempt {
  id: string;
  teamId: string;
  taskId: string;
  memberId: string;
  attempt: number;
  status: "running" | "completed" | "failed";
  summary: string;
  createdAt: string;
  updatedAt: string;
}

/** 成员状态计数 */
export interface ClusterMemberCounts {
  total: number;
  /** 子代理数量（不含主代理），右栏「N 个子代理」的数据来源 */
  subagents: number;
  working: number;
  idle: number;
  blocked: number;
  done: number;
}

/** 团队集群快照：供界面团队树取数 */
export interface TeamClusterSnapshot {
  teamId: string;
  goal: string;
  status: TeamStatus | "closed";
  members: ClusterMember[];
  counts: ClusterMemberCounts;
  messages: ClusterMessage[];
  /** 团队任务：依赖、指派、尝试次数与结果 */
  tasks: TeamTask[];
  updatedAt: string;
}

/** 可复制的成员状态文档：key = 成员 id */
export type MemberStateDoc = Record<
  string,
  { status: MemberStatus; summary: string; updatedAt: string; vv: VersionVector }
>;

const MEMBER_STATUSES: MemberStatus[] = ["working", "idle", "blocked", "done"];
const MESSAGE_KINDS: ClusterMessageKind[] = ["task", "result", "status", "note"];

/** 会话对应的团队 id：一个会话与其子代理属于同一个团队。 */
export function teamIdOf(sessionId: string): string {
  return `team-${sessionId}`;
}

/** 计数成员状态。 */
export function countMembers(members: ClusterMember[]): ClusterMemberCounts {
  const counts: ClusterMemberCounts = {
    total: members.length,
    subagents: members.filter((member) => member.kind === "subagent").length,
    working: 0,
    idle: 0,
    blocked: 0,
    done: 0,
  };
  for (const member of members) counts[member.status] += 1;
  return counts;
}

/** 成员状态文档：发布到集群状态层的可复制视图。 */
export function memberStateDoc(members: ClusterMember[]): MemberStateDoc {
  const doc: MemberStateDoc = {};
  for (const member of members) {
    doc[member.id] = {
      status: member.status,
      summary: member.summary ?? "",
      updatedAt: member.updatedAt,
      vv: { ...member.vv },
    };
  }
  return doc;
}

/** 合并远端成员状态文档：版本向量可比较时取新者，并发时按 updatedAt 破平。 */
export function mergeMemberStateDoc(
  local: MemberStateDoc,
  remote: MemberStateDoc,
  writerId: string,
): MemberStateDoc {
  const merged: MemberStateDoc = { ...local };
  for (const [memberId, incoming] of Object.entries(remote)) {
    // 远端写入计入该写入节点的分量：同一份文档被多个节点写入时版本向量逐分量递增。
    const incomingVv = { ...incoming.vv, [writerId]: (incoming.vv[writerId] ?? 0) + 1 };
    const current = merged[memberId];
    if (!current) {
      merged[memberId] = { ...incoming, vv: incomingVv };
      continue;
    }
    const order = vvCompare(current.vv, incomingVv);
    const takeIncoming =
      order === "before" ||
      ((order === "concurrent" || order === "equal") && incoming.updatedAt > current.updatedAt);
    const vv = vvMerge(current.vv, incomingVv);
    merged[memberId] = takeIncoming ? { ...incoming, vv } : { ...current, vv };
  }
  return merged;
}

/** Agent 团队集群服务：成员生命周期、状态与团队内通信。 */
export class TeamClusterService {
  private readonly store: SwarmStore;

  constructor(opts: { store: SwarmStore }) {
    this.store = opts.store;
  }

  /** 建团：为一个真实会话建立主代理成员（同一团队重复建团返回既有主代理）。 */
  open(input: {
    teamId: string;
    sessionId: string;
    name?: string;
    description?: string;
    goal?: string;
  }): ClusterMember {
    const existing = this.store.readMembers(input.teamId).find((member) => member.kind === "main");
    if (existing) return existing;
    const ts = nowIso();
    const member: ClusterMember = {
      id: shortId("member"),
      teamId: input.teamId,
      parentId: null,
      sessionId: input.sessionId,
      name: input.name?.trim() || "主代理",
      description: input.description?.trim() || input.goal?.trim() || "会话主代理",
      kind: "main",
      resumable: true,
      status: "idle",
      createdAt: ts,
      updatedAt: ts,
      vv: { [input.teamId]: 1 },
    };
    this.store.upsertMember(member);
    this.store.appendEvent({ type: "cluster:member_opened", data: { teamId: member.teamId, memberId: member.id }, ts });
    return member;
  }

  /** 派生子代理成员：上级成员必须存在，子代默认空闲并等待任务消息。 */
  spawn(input: {
    teamId: string;
    parentId: string;
    sessionId: string;
    name: string;
    description?: string;
    resumable?: boolean;
    taskTitle?: string;
    status?: MemberStatus;
  }): ClusterMember {
    const parent = this.store.readMembers(input.teamId).find((member) => member.id === input.parentId);
    if (!parent) throw new RuntimeError("NOT_FOUND", `上级成员不存在：${input.parentId}`);
    const name = input.name?.trim();
    if (!name) throw new RuntimeError("INVALID_INPUT", "子代理名称不能为空");
    const status = input.status ?? "idle";
    if (!MEMBER_STATUSES.includes(status)) {
      throw new RuntimeError("INVALID_INPUT", `未知的成员状态：${String(status)}`);
    }
    const ts = nowIso();
    const member: ClusterMember = {
      id: shortId("member"),
      teamId: input.teamId,
      parentId: parent.id,
      sessionId: input.sessionId,
      name,
      description: input.description?.trim() || name,
      kind: "subagent",
      resumable: input.resumable ?? false,
      status,
      ...(input.taskTitle ? { taskTitle: input.taskTitle } : {}),
      createdAt: ts,
      updatedAt: ts,
      vv: { [input.teamId]: 1 },
    };
    this.store.upsertMember(member);
    this.store.appendEvent({
      type: "cluster:member_spawned",
      data: { teamId: member.teamId, memberId: member.id, parentId: member.parentId, name: member.name },
      ts,
    });
    return member;
  }

  /** 更新成员状态：写回成员并广播一条状态消息。 */
  setStatus(input: { memberId: string; status: MemberStatus; summary?: string }): ClusterMember {
    const member = this.requireMember(input.memberId);
    if (!MEMBER_STATUSES.includes(input.status)) {
      throw new RuntimeError("INVALID_INPUT", `未知的成员状态：${String(input.status)}`);
    }
    const ts = nowIso();
    const updated: ClusterMember = {
      ...member,
      status: input.status,
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      updatedAt: ts,
      vv: { ...member.vv, [member.id]: (member.vv[member.id] ?? 0) + 1 },
    };
    this.store.upsertMember(updated);
    return updated;
  }

  /** 团队成员间消息：task 把接收方置为工作中，result 把接收方置为空闲。 */
  post(input: {
    teamId: string;
    from: string;
    to?: string | null;
    kind: ClusterMessageKind;
    body: string;
  }): ClusterMessage {
    const from = this.requireMember(input.from);
    if (from.teamId !== input.teamId) {
      throw new RuntimeError("INVALID_INPUT", `成员不属于该团队：${from.id}`);
    }
    if (!MESSAGE_KINDS.includes(input.kind)) {
      throw new RuntimeError("INVALID_INPUT", `未知的消息类型：${String(input.kind)}`);
    }
    const body = input.body?.trim();
    if (!body) throw new RuntimeError("INVALID_INPUT", "消息内容不能为空");
    const to = input.to ?? null;
    if (to) {
      const target = this.requireMember(to);
      if (target.teamId !== input.teamId) {
        throw new RuntimeError("INVALID_INPUT", `成员不属于该团队：${target.id}`);
      }
      if (input.kind === "task") this.setStatus({ memberId: to, status: "working", summary: body });
      // result 结束子代理的工作态；主代理状态由自身轮次决定，回报不改写。
      if (input.kind === "result" && target.kind === "subagent") this.setStatus({ memberId: to, status: "idle" });
    }
    const ts = nowIso();
    const sequence = this.store.readClusterMessages(input.teamId).length + 1;
    const message: ClusterMessage = {
      id: shortId("msg"),
      teamId: input.teamId,
      sequence,
      from: from.id,
      to,
      kind: input.kind,
      body,
      createdAt: ts,
    };
    this.store.appendClusterMessage(message);
    return message;
  }

  /** 续接子代理：可续接成员回到工作中；一次性成员拒绝续接。 */
  resume(input: { memberId: string }): ClusterMember {
    const member = this.requireMember(input.memberId);
    if (!member.resumable) {
      throw new RuntimeError("INVALID_INPUT", `成员不可续接：${member.name}`);
    }
    return this.setStatus({ memberId: member.id, status: "working" });
  }

  /** 团队集群快照：成员树、状态计数与最近消息。 */
  snapshot(input: { teamId: string; messageLimit?: number }): TeamClusterSnapshot {
    const members = this.store.readMembers(input.teamId);
    const team: Team | null = this.store.readTeams().find((item) => item.id === input.teamId) ?? null;
    const messages = this.store.readClusterMessages(input.teamId, input.messageLimit ?? 50);
    const updatedAt = members.reduce((latest, member) => (member.updatedAt > latest ? member.updatedAt : latest), "");
    return {
      teamId: input.teamId,
      goal: team?.goal ?? "",
      status: team?.status ?? (members.length > 0 ? "closed" : "created"),
      members,
      counts: countMembers(members),
      messages,
      tasks: this.tasks(input.teamId),
      updatedAt: updatedAt || nowIso(),
    };
  }

  /** 团队集群列表：按成员更新时间倒序，供界面列出全部团队。 */
  list(): Array<{ teamId: string; goal: string; counts: ClusterMemberCounts; updatedAt: string }> {
    const byTeam = new Map<string, ClusterMember[]>();
    for (const member of this.store.readMembers()) {
      const bucket = byTeam.get(member.teamId) ?? [];
      bucket.push(member);
      byTeam.set(member.teamId, bucket);
    }
    const teams = this.store.readTeams();
    return [...byTeam.entries()]
      .map(([teamId, members]) => ({
        teamId,
        goal: teams.find((team) => team.id === teamId)?.goal ?? "",
        counts: countMembers(members),
        updatedAt: members.reduce((latest, m) => (m.updatedAt > latest ? m.updatedAt : latest), ""),
      }))
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  }

  /** 成员所属团队 id。 */
  teamOf(memberId: string): string {
    return this.requireMember(memberId).teamId;
  }

  /** 按会话反查成员；会话不是任何团队成员时返回 null。 */
  memberOfSession(sessionId: string): ClusterMember | null {
    return this.store.readMembers().find((member) => member.sessionId === sessionId) ?? null;
  }

  /** 会话所属团队与成员身份：成员会话归属其所在团队，非成员会话按会话 id 生成团队。 */
  scopeOf(sessionId: string): { teamId: string; memberId: string | null } {
    const member = this.memberOfSession(sessionId);
    return member ? { teamId: member.teamId, memberId: member.id } : { teamId: teamIdOf(sessionId), memberId: null };
  }

  /** 直属下级成员。 */
  childrenOf(teamId: string, parentId: string): ClusterMember[] {
    return this.store.readMembers(teamId).filter((member) => member.parentId === parentId);
  }

  /** 团队内未完成子代理数量：一次性成员完成后为 done，不占额度。 */
  activeSubagentCount(teamId: string): number {
    return this.store
      .readMembers(teamId)
      .filter((member) => member.kind === "subagent" && member.status !== "done").length;
  }

  /** 成员收件箱：发给该成员或广播到团队黑板的消息，按序号升序返回 afterSequence 之后的部分。 */
  inbox(input: { teamId: string; memberId: string; afterSequence?: number; limit?: number }): ClusterMessage[] {
    const after = input.afterSequence ?? 0;
    const scoped = this.store
      .readClusterMessages(input.teamId)
      .filter((message) => message.to === null || message.to === input.memberId)
      .filter((message) => message.sequence > after);
    return typeof input.limit === "number" ? scoped.slice(-input.limit) : scoped;
  }

  /** 建团队任务：依赖必须属于同一团队；依赖全部完成时直接 ready。 */
  createTask(input: {
    teamId: string;
    createdBy: string;
    subject: string;
    description?: string;
    dependencies?: string[];
    assignee?: string | null;
  }): TeamTask {
    const subject = input.subject?.trim();
    if (!subject) throw new RuntimeError("INVALID_INPUT", "任务标题不能为空");
    const members = this.store.readMembers(input.teamId);
    if (!members.some((member) => member.id === input.createdBy)) {
      throw new RuntimeError("INVALID_INPUT", `创建者不属于该团队：${input.createdBy}`);
    }
    const all = this.store.readTeamTasks(input.teamId);
    const dependencies = [...new Set(input.dependencies ?? [])];
    for (const dependency of dependencies) {
      if (!all.some((task) => task.id === dependency)) {
        throw new RuntimeError("INVALID_INPUT", `依赖任务不存在：${dependency}`);
      }
    }
    const assignee = input.assignee ?? null;
    if (assignee !== null && !members.some((member) => member.id === assignee)) {
      throw new RuntimeError("INVALID_INPUT", `负责成员不属于该团队：${assignee}`);
    }
    const ts = nowIso();
    const ready = dependencies.every((dependency) => all.find((task) => task.id === dependency)?.status === "completed");
    const task: TeamTask = {
      id: shortId("task"),
      teamId: input.teamId,
      subject,
      ...(input.description?.trim() ? { description: input.description.trim() } : {}),
      dependencies,
      assignee,
      status: ready ? "ready" : "pending",
      attempt: 0,
      createdBy: input.createdBy,
      createdAt: ts,
      updatedAt: ts,
    };
    this.store.upsertTeamTask(task);
    this.store.appendEvent({
      type: "cluster:task_created",
      data: { teamId: task.teamId, taskId: task.id, assignee: task.assignee, status: task.status },
      ts,
    });
    return task;
  }

  /** 团队任务列表；按创建时间升序。 */
  tasks(teamId: string, opts: { assignee?: string } = {}): TeamTask[] {
    const tasks = this.store.readTeamTasks(teamId);
    const scoped = opts.assignee ? tasks.filter((task) => task.assignee === opts.assignee) : tasks;
    return [...scoped].sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
  }

  /** 可派发任务：依赖满足且已有负责成员。 */
  readyTasks(teamId: string): TeamTask[] {
    return this.tasks(teamId).filter((task) => task.status === "ready" && task.assignee !== null);
  }

  /** 成员正在运行的任务。 */
  runningTaskOf(teamId: string, memberId: string): TeamTask | undefined {
    return this.tasks(teamId).find((task) => task.status === "running" && task.assignee === memberId);
  }

  /** 开始一次尝试：尝试次数 +1，写入进行中的尝试记录。 */
  startTask(taskId: string): { task: TeamTask; attempt: TeamTaskAttempt } {
    const task = this.requireTask(taskId);
    if (task.assignee === null) throw new RuntimeError("INVALID_INPUT", `任务未指派成员：${taskId}`);
    const ts = nowIso();
    const attempt = task.attempt + 1;
    const updated: TeamTask = {
      ...task,
      status: "running",
      attempt,
      updatedAt: ts,
      result: undefined,
    };
    delete (updated as { result?: string }).result;
    const record: TeamTaskAttempt = {
      id: shortId("tatt"),
      teamId: task.teamId,
      taskId: task.id,
      memberId: task.assignee,
      attempt,
      status: "running",
      summary: `第 ${attempt} 次尝试`,
      createdAt: ts,
      updatedAt: ts,
    };
    this.store.upsertTeamTask(updated);
    this.store.appendTeamTaskAttempt(record);
    return { task: updated, attempt: record };
  }

  /** 收口一次尝试：完成时把依赖它的 pending 任务刷新为 ready。 */
  settleTask(input: { taskId: string; status: "completed" | "failed" | "cancelled"; result?: string }): TeamTask {
    const task = this.requireTask(input.taskId);
    const ts = nowIso();
    const result = input.result?.trim();
    const updated: TeamTask = {
      ...task,
      status: input.status,
      updatedAt: ts,
      ...(result ? { result } : {}),
    };
    this.store.upsertTeamTask(updated);
    const open = this.store
      .readTeamTaskAttempts(undefined, task.id)
      .filter((attempt) => attempt.status === "running")
      .at(-1);
    if (open) {
      this.store.appendTeamTaskAttempt({
        ...open,
        status: input.status === "completed" ? "completed" : "failed",
        summary: result ? result.slice(0, 200) : open.summary,
        updatedAt: ts,
      });
    }
    this.store.appendEvent({
      type: "cluster:task_settled",
      data: { teamId: task.teamId, taskId: task.id, status: updated.status, attempt: task.attempt },
      ts,
    });
    if (input.status === "completed") this.refreshReady(task.teamId);
    return updated;
  }

  /** 重新指派并重试：可选换人，尝试次数在下次开始时继续累加。 */
  retryTask(input: { taskId: string; memberId?: string }): TeamTask {
    const task = this.requireTask(input.taskId);
    const memberId = input.memberId?.trim();
    if (memberId) {
      const member = this.store.readMembers(task.teamId).find((item) => item.id === memberId);
      if (!member) throw new RuntimeError("INVALID_INPUT", `负责成员不属于该团队：${memberId}`);
    }
    const ts = nowIso();
    const updated: TeamTask = {
      ...task,
      status: "ready",
      updatedAt: ts,
      ...(memberId ? { assignee: memberId } : {}),
    };
    delete (updated as { result?: string }).result;
    this.store.upsertTeamTask(updated);
    this.ensureAssignees(task.teamId);
    this.store.appendEvent({
      type: "cluster:task_retried",
      data: { teamId: task.teamId, taskId: task.id, assignee: updated.assignee, attempt: task.attempt },
      ts,
    });
    return this.requireTask(task.id);
  }

  /** 依赖已完成的 pending 任务刷新为 ready，未指派的 ready 任务落到空闲成员。 */
  refreshReady(teamId: string): TeamTask[] {
    const tasks = this.store.readTeamTasks(teamId);
    const completed = new Set(tasks.filter((task) => task.status === "completed").map((task) => task.id));
    const promoted: TeamTask[] = [];
    for (const task of tasks) {
      if (task.status === "pending" && task.dependencies.every((dependency) => completed.has(dependency))) {
        const updated: TeamTask = { ...task, status: "ready", updatedAt: nowIso() };
        this.store.upsertTeamTask(updated);
        promoted.push(updated);
      }
    }
    this.ensureAssignees(teamId);
    return promoted;
  }

  /** 未指派的任务落到负载最轻的成员（不含主代理与已完成成员）。 */
  private ensureAssignees(teamId: string): void {
    const members = this.store
      .readMembers(teamId)
      .filter((member) => member.kind === "subagent" && member.status !== "done");
    if (members.length === 0) return;
    const tasks = this.store.readTeamTasks(teamId);
    const load = new Map<string, number>(members.map((member) => [member.id, 0]));
    for (const task of tasks) {
      if (task.assignee && load.has(task.assignee)) load.set(task.assignee, (load.get(task.assignee) ?? 0) + 1);
    }
    for (const task of tasks) {
      if (task.status !== "ready" || task.assignee !== null) continue;
      const pick = [...load.entries()].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))[0];
      if (!pick) return;
      load.set(pick[0], pick[1] + 1);
      this.store.upsertTeamTask({ ...task, assignee: pick[0], updatedAt: nowIso() });
    }
  }

  private requireTask(taskId: string): TeamTask {
    const task = this.store.readTeamTasks().find((item) => item.id === taskId);
    if (!task) throw new RuntimeError("NOT_FOUND", `任务不存在：${taskId}`);
    return task;
  }

  /** 任务尝试记录：缺省返回全部，可按任务过滤。 */
  taskAttempts(taskId?: string): TeamTaskAttempt[] {
    return this.store.readTeamTaskAttempts(undefined, taskId);
  }

  /** 重启对账：仍在工作中但已无在途投递的成员如实标记为阻塞。 */
  reconcileWorking(input: { liveSessionIds: Iterable<string>; reason: string }): ClusterMember[] {
    const live = new Set(input.liveSessionIds);
    const stale = this.store
      .readMembers()
      .filter((member) => member.status === "working" && !live.has(member.sessionId));
    const ts = nowIso();
    return stale.map((member) => {
      const updated: ClusterMember = {
        ...member,
        status: "blocked",
        summary: input.reason,
        updatedAt: ts,
        vv: { ...member.vv, [member.id]: (member.vv[member.id] ?? 0) + 1 },
      };
      this.store.upsertMember(updated);
      this.store.appendEvent({
        type: "cluster:member_reconciled",
        data: { teamId: member.teamId, memberId: member.id, reason: input.reason },
        ts,
      });
      return updated;
    });
  }

  private requireMember(memberId: string): ClusterMember {
    const member = this.store.readMembers().find((item) => item.id === memberId);
    if (!member) throw new RuntimeError("NOT_FOUND", `成员不存在：${memberId}`);
    return member;
  }
}
