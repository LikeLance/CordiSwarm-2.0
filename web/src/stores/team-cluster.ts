/**
 * Agent 团队集群 store：右栏「任务管理」的数据面。
 *
 * 成员树、成员状态与团队内消息全部来自运行时 swarm.team.* RPC（自研集群协议），
 * 团队按会话归属：一个会话与其子代理同属一个团队。
 */
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { rpc } from '../lib/rpc';

/** 成员状态。 */
export type MemberStatus = 'working' | 'idle' | 'blocked' | 'done';

/** 集群成员。 */
export interface ClusterMember {
  id: string;
  teamId: string;
  parentId: string | null;
  sessionId: string;
  name: string;
  description: string;
  kind: 'main' | 'subagent';
  resumable: boolean;
  status: MemberStatus;
  taskTitle?: string;
  summary?: string;
  createdAt: string;
  updatedAt: string;
  vv: Record<string, number>;
}

/** 一条团队内消息。 */
export interface ClusterMessage {
  id: string;
  teamId: string;
  sequence: number;
  from: string;
  to: string | null;
  kind: 'task' | 'result' | 'status' | 'note';
  body: string;
  createdAt: string;
}

/** 团队集群快照。 */
export interface TeamClusterSnapshot {
  teamId: string;
  goal: string;
  status: string;
  members: ClusterMember[];
  counts: { total: number; subagents: number; working: number; idle: number; blocked: number; done: number };
  messages: ClusterMessage[];
  updatedAt: string;
}

/** 团队成员树节点。 */
export interface MemberNode extends ClusterMember {
  depth: number;
  children: MemberNode[];
}

const STATUS_LABEL: Record<MemberStatus, string> = {
  working: '工作',
  idle: '空闲',
  blocked: '阻塞',
  done: '完成',
};

/** 把成员列表按 parentId 组装成树（父缺失时挂到根，保持真实成员不丢失）。 */
export function buildMemberTree(members: ClusterMember[]): MemberNode[] {
  const nodes = new Map<string, MemberNode>();
  for (const member of members) nodes.set(member.id, { ...member, depth: 0, children: [] });
  const roots: MemberNode[] = [];
  for (const node of nodes.values()) {
    const parent = node.parentId ? nodes.get(node.parentId) : null;
    if (parent && parent.id !== node.id) parent.children.push(node);
    else roots.push(node);
  }
  const walk = (list: MemberNode[], depth: number): void => {
    for (const node of list) {
      node.depth = depth;
      walk(node.children, depth + 1);
    }
  };
  walk(roots, 0);
  return roots;
}

/** A2A 画布拓扑（与 runtime swarm/a2a.ts 同源）。 */
export interface A2ATopologyNode {
  id: string;
  kind: 'main' | 'subagent';
  name: string;
  status: MemberStatus;
  parentId: string | null;
  sessionId: string;
  resumable: boolean;
  taskTitle?: string;
  summary?: string;
  updatedAt: string;
  x: number;
  y: number;
  card?: { name: string; description: string; skills?: Array<{ id: string; name: string }> };
}

export interface A2ATopologyEdge {
  id: string;
  source: string;
  target: string;
  kind: 'spawn' | 'task' | 'message';
  label: string;
}

export interface A2ATopology {
  teamId: string;
  goal: string;
  nodes: A2ATopologyNode[];
  edges: A2ATopologyEdge[];
  counts: TeamClusterSnapshot['counts'];
  extensionId: string;
  protocolVersion: string;
}

export const useTeamCluster = defineStore('teamCluster', () => {
  const snapshot = ref<TeamClusterSnapshot | null>(null);
  const topology = ref<A2ATopology | null>(null);
  const busy = ref(false);
  const error = ref('');
  const sessionId = ref<string | null>(null);

  /** 读取某个会话所属团队的成员树与消息，并拉取 A2A 画布拓扑。 */
  async function load(target: string | null): Promise<void> {
    sessionId.value = target;
    if (!target) {
      snapshot.value = null;
      topology.value = null;
      error.value = '';
      return;
    }
    busy.value = true;
    const [reply, topo] = await Promise.all([
      rpc.call('swarm.team.members', { sessionId: target }),
      rpc.call('a2a.topology', { sessionId: target }),
    ]);
    busy.value = false;
    if (!reply.ok) {
      error.value = reply.error ?? '团队集群不可用';
      snapshot.value = null;
      topology.value = null;
      return;
    }
    error.value = '';
    snapshot.value = reply.result as unknown as TeamClusterSnapshot;
    topology.value = topo.ok ? (topo.result as unknown as A2ATopology) : null;
  }

  /** 派生子代理：创建真实子会话并加入成员树。 */
  async function spawn(input: {
    parentId: string;
    name: string;
    description?: string;
    resumable?: boolean;
    taskTitle?: string;
  }): Promise<ClusterMember | null> {
    const reply = await rpc.call('swarm.team.spawn', { ...input });
    if (!reply.ok) {
      error.value = reply.error ?? '派生子代理失败';
      return null;
    }
    error.value = '';
    const member = (reply.result as { member?: ClusterMember } | undefined)?.member ?? null;
    await load(sessionId.value);
    return member;
  }

  /** 续接成员：可续接成员回到工作中。 */
  async function resume(memberId: string): Promise<void> {
    const reply = await rpc.call('swarm.team.resume', { memberId });
    if (!reply.ok) {
      error.value = reply.error ?? '续接失败';
      return;
    }
    error.value = '';
    await load(sessionId.value);
  }

  /** 更新成员状态。 */
  async function setStatus(memberId: string, status: MemberStatus, summary?: string): Promise<void> {
    const reply = await rpc.call('swarm.team.member_status', {
      memberId,
      status,
      ...(summary === undefined ? {} : { summary }),
    });
    if (!reply.ok) {
      error.value = reply.error ?? '成员状态更新失败';
      return;
    }
    error.value = '';
    await load(sessionId.value);
  }

  /** 成员状态徽标文案。 */
  const statusLabel = (status: MemberStatus): string => STATUS_LABEL[status] ?? status;

  /** 画布坐标写回（仅视觉元数据；血缘仍由 parentId 决定）。 */
  async function savePositions(positions: Record<string, { x: number; y: number }>): Promise<void> {
    if (!sessionId.value) return;
    await rpc.call('a2a.topology', { sessionId: sessionId.value, positions });
  }

  return {
    snapshot,
    topology,
    busy,
    error,
    sessionId,
    load,
    spawn,
    resume,
    setStatus,
    statusLabel,
    savePositions,
  };
});
