/**
 * A2A（Agent2Agent）协议在 CordiSwarm Agent Teams 上的绑定与扩展。
 *
 * 协议对齐 a2a-protocol.org v1.0 核心对象：AgentCard / Message / Task / Part。
 * 集群扩展 id：`https://cordiswarm.local/extensions/agent-teams.v1`
 * 扩展字段挂在 AgentCard.extensions 与 Message.metadata，不改 A2A 规范字段名。
 *
 * 事实源仍是 TeamClusterService / SwarmStore：本模块只做协议投影与画布拓扑，
 * 不另建第二套成员状态。
 */

import type {
  ClusterMember,
  ClusterMessage,
  TeamTask,
} from "./team-cluster.ts";

/** A2A Agent Card（规范子集 + CordiSwarm 扩展）。 */
export interface A2AAgentCard {
  name: string;
  description: string;
  url: string;
  version: string;
  protocolVersion: string;
  capabilities: {
    streaming: boolean;
    pushNotifications: boolean;
    stateTransitionHistory: boolean;
  };
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: Array<{
    id: string;
    name: string;
    description: string;
    tags: string[];
  }>;
  /** CordiSwarm 扩展：集群身份与血缘（幂等锚点，画布坐标不参与）。 */
  extensions: Record<string, unknown>;
}

/** A2A Message（规范子集）。 */
export interface A2AMessage {
  messageId: string;
  role: "user" | "agent";
  parts: Array<{ kind: "text"; text: string }>;
  metadata?: Record<string, unknown>;
}

/** A2A Task 状态映射后的规范枚举名。 */
export type A2ATaskState =
  | "submitted"
  | "working"
  | "input-required"
  | "completed"
  | "failed"
  | "canceled"
  | "rejected";

export interface A2ATask {
  id: string;
  contextId: string;
  status: { state: A2ATaskState; message?: A2AMessage };
  metadata?: Record<string, unknown>;
}

/** 画布拓扑：节点（成员）+ 边（spawn / 任务 / 消息），血缘用 parentId 锚定。 */
export interface A2ATopologyNode {
  id: string;
  kind: ClusterMember["kind"];
  name: string;
  status: ClusterMember["status"];
  parentId: string | null;
  sessionId: string;
  resumable: boolean;
  taskTitle?: string;
  summary?: string;
  updatedAt: string;
  /** 布局坐标：仅视觉元数据，可持久化覆盖；缺省按树层计算。 */
  x: number;
  y: number;
  card: A2AAgentCard;
}

export interface A2ATopologyEdge {
  id: string;
  source: string;
  target: string;
  kind: "spawn" | "task" | "message";
  label: string;
}

export interface A2ATopology {
  teamId: string;
  goal: string;
  nodes: A2ATopologyNode[];
  edges: A2ATopologyEdge[];
  counts: {
    total: number;
    subagents: number;
    working: number;
    idle: number;
    blocked: number;
    done: number;
  };
  messages: ClusterMessage[];
  tasks: TeamTask[];
  extensionId: string;
  protocolVersion: string;
}

export const A2A_EXTENSION_ID = "https://cordiswarm.local/extensions/agent-teams.v1";
export const A2A_PROTOCOL_VERSION = "1.0";

/** 成员状态 → A2A TaskState；团队任务状态同样映射。 */
export function memberTaskState(status: ClusterMember["status"]): A2ATaskState {
  if (status === "working") return "working";
  if (status === "done") return "completed";
  if (status === "blocked") return "input-required";
  return "submitted";
}

export function teamTaskState(status: TeamTask["status"]): A2ATaskState {
  if (status === "running") return "working";
  if (status === "ready" || status === "pending") return "submitted";
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  return "canceled";
}

/** 成员 → A2A Agent Card（含集群扩展字段）。 */
export function agentCardOf(member: ClusterMember): A2AAgentCard {
  return {
    name: member.name,
    description: member.description || member.name,
    url: `/rpc#member:${member.id}`,
    version: "1.0.0",
    protocolVersion: A2A_PROTOCOL_VERSION,
    capabilities: {
      streaming: true,
      pushNotifications: false,
      stateTransitionHistory: true,
    },
    defaultInputModes: ["text"],
    defaultOutputModes: ["text"],
    skills: [
      {
        id: "team-message",
        name: "团队消息",
        description: "接收 task/result/status/note 消息",
        tags: ["agent-teams", "message"],
      },
      ...(member.kind === "main"
        ? [
            {
              id: "team-spawn",
              name: "派生子代理",
              description: "在团队内 spawn 子代理成员",
              tags: ["agent-teams", "spawn"],
            },
          ]
        : []),
    ],
    extensions: {
      [A2A_EXTENSION_ID]: {
        teamId: member.teamId,
        memberId: member.id,
        parentId: member.parentId,
        kind: member.kind,
        sessionId: member.sessionId,
        resumable: member.resumable,
        status: member.status,
        taskTitle: member.taskTitle ?? null,
        vv: member.vv,
      },
    },
  };
}

/** 团队消息 → A2A Message。 */
export function messageToA2A(message: ClusterMessage): A2AMessage {
  return {
    messageId: message.id,
    role: message.kind === "result" || message.kind === "status" ? "agent" : "user",
    parts: [{ kind: "text", text: message.body }],
    metadata: {
      [A2A_EXTENSION_ID]: {
        teamId: message.teamId,
        sequence: message.sequence,
        from: message.from,
        to: message.to,
        kind: message.kind,
        createdAt: message.createdAt,
      },
    },
  };
}

/** 成员/任务 → A2A Task。 */
export function memberToTask(member: ClusterMember): A2ATask {
  return {
    id: `task:${member.id}`,
    contextId: `team:${member.teamId}`,
    status: {
      state: memberTaskState(member.status),
      ...(member.summary ? { message: { messageId: `sm:${member.id}`, role: "agent", parts: [{ kind: "text", text: member.summary }] } } : {}),
    },
    metadata: {
      [A2A_EXTENSION_ID]: {
        teamId: member.teamId,
        memberId: member.id,
        kind: member.kind,
        resumable: member.resumable,
        sessionId: member.sessionId,
        updatedAt: member.updatedAt,
      },
    },
  };
}

export function teamTaskToA2A(task: TeamTask): A2ATask {
  return {
    id: task.id,
    contextId: `team:${task.teamId}`,
    status: {
      state: teamTaskState(task.status),
      ...(task.result
        ? { message: { messageId: `tr:${task.id}`, role: "agent", parts: [{ kind: "text", text: task.result }] } }
        : task.description
          ? { message: { messageId: `td:${task.id}`, role: "user", parts: [{ kind: "text", text: task.description }] } }
          : {}),
    },
    metadata: {
      [A2A_EXTENSION_ID]: {
        teamId: task.teamId,
        assignee: task.assignee,
        dependencies: task.dependencies,
        attempt: task.attempt,
        subject: task.subject,
      },
    },
  };
}

/** 由集群快照投影画布拓扑：节点层布局 + spawn/任务/消息边。 */
export function buildA2ATopology(input: {
  teamId: string;
  goal: string;
  members: ClusterMember[];
  messages: ClusterMessage[];
  tasks: TeamTask[];
  counts: A2ATopology["counts"];
  positions?: Record<string, { x: number; y: number }>;
}): A2ATopology {
  const { members, messages, tasks } = input;
  const byId = new Map(members.map((member) => [member.id, member]));
  const children = new Map<string, ClusterMember[]>();
  for (const member of members) {
    const key = member.parentId ?? "";
    const bucket = children.get(key) ?? [];
    bucket.push(member);
    children.set(key, bucket);
  }
  const NODE_W = 280;
  const NODE_H = 120;
  const GAP_X = 40;
  const GAP_Y = 80;

  const place = new Map<string, { x: number; y: number }>();
  const layout = (parentId: string, startX: number, depth: number): number => {
    const kids = children.get(parentId) ?? [];
    let x = startX;
    if (kids.length === 0) return x;
    for (const kid of kids) {
      const pos = layout(kid.id, x, depth + 1);
      const width = Math.max(pos - x, NODE_W);
      const cx = x + width / 2 - NODE_W / 2;
      const stored = input.positions?.[kid.id];
      place.set(kid.id, stored ?? { x: cx, y: 40 + depth * (NODE_H + GAP_Y) });
      x += width + GAP_X;
    }
    return x;
  };
  layout("", 40, 0);
  for (const member of members) {
    if (!place.has(member.id)) {
      const stored = input.positions?.[member.id];
      place.set(member.id, stored ?? { x: 40, y: 40 });
    }
  }

  const nodes: A2ATopologyNode[] = members.map((member) => {
    const pos = place.get(member.id)!;
    return {
      id: member.id,
      kind: member.kind,
      name: member.name,
      status: member.status,
      parentId: member.parentId,
      sessionId: member.sessionId,
      resumable: member.resumable,
      ...(member.taskTitle === undefined ? {} : { taskTitle: member.taskTitle }),
      ...(member.summary === undefined ? {} : { summary: member.summary }),
      updatedAt: member.updatedAt,
      x: pos.x,
      y: pos.y,
      card: agentCardOf(member),
    };
  });

  const edges: A2ATopologyEdge[] = [];
  for (const member of members) {
    if (member.parentId && byId.has(member.parentId)) {
      edges.push({
        id: `spawn:${member.parentId}->${member.id}`,
        source: member.parentId,
        target: member.id,
        kind: "spawn",
        label: "spawn",
      });
    }
  }
  for (const task of tasks) {
    if (task.assignee && byId.has(task.assignee)) {
      edges.push({
        id: `task:${task.id}`,
        source: task.createdBy && byId.has(task.createdBy) ? task.createdBy : task.assignee,
        target: task.assignee,
        kind: "task",
        label: task.subject.slice(0, 24),
      });
    }
  }
  for (const message of messages.slice(-30)) {
    if (message.from && message.to && byId.has(message.from) && byId.has(message.to) && message.from !== message.to) {
      edges.push({
        id: `msg:${message.id}`,
        source: message.from,
        target: message.to,
        kind: "message",
        label: message.kind,
      });
    }
  }

  return {
    teamId: input.teamId,
    goal: input.goal,
    nodes,
    edges,
    counts: input.counts,
    messages,
    tasks,
    extensionId: A2A_EXTENSION_ID,
    protocolVersion: A2A_PROTOCOL_VERSION,
  };
}

/** A2A agent.returns / tasks 导出：给外部 Agent 发现与调度用。 */
export function teamToA2AExport(snapshot: {
  teamId: string;
  goal: string;
  members: ClusterMember[];
  messages: ClusterMessage[];
  tasks: TeamTask[];
}): {
  contextId: string;
  goal: string;
  agents: A2AAgentCard[];
  messages: A2AMessage[];
  tasks: A2ATask[];
  extensionId: string;
} {
  return {
    contextId: `team:${snapshot.teamId}`,
    goal: snapshot.goal,
    agents: snapshot.members.map(agentCardOf),
    messages: snapshot.messages.map(messageToA2A),
    tasks: [...snapshot.members.map(memberToTask), ...snapshot.tasks.map(teamTaskToA2A)],
    extensionId: A2A_EXTENSION_ID,
  };
}
