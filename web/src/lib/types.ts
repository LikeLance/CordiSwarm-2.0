/**
 * 工作台数据模型（继承 React 版语义，重写为 Vue TS）。
 *
 * 设计理念：界面默认以「工作流蓝图」呈现，类比虚幻引擎 Blueprint；
 * 数据在节点之间流动遵循 **UNIX 管道模式**（每个节点 = 一个管道单元，
 * 有 stdin 输入端口与 stdout 输出端口，连线即 `|`）。
 *
 * 每个节点（会话节点 / 组件节点 / 数据节点）都是一个 **Cordis 插件**：
 * - 可挂载 / 卸载 / 热替换（mount / unmount / restart）——可逆副作用
 * - 事件驱动：节点状态变化沿连线向下游传播
 * - 动态组合：拖入画布 = 挂载能力，连线 = 装配，断开 = 回滚
 * - scope 隔离：每个工作流是独立作用域
 */

export type RpcStatus = 'connecting' | 'online' | 'offline';

export type Lifecycle = 'mounted' | 'loading' | 'unmounted' | 'dirty' | 'failed';

export type Role = 'explorer' | 'worker' | 'validator';

export type SessionStatus =
  | 'idle' | 'assigned' | 'running' | 'awaiting_review'
  | 'approved' | 'needs_revision' | 'invalidated';

export type NodeKind = 'session' | 'component' | 'data';

export type PortDirection = 'in' | 'out';

export interface Port {
  id: string;
  direction: PortDirection;
  label: string;
  kind?: 'text' | 'metrics' | 'event' | 'data';
}

export interface FlowNodeData {
  id: string;
  kind: NodeKind;
  title: string;
  subtitle?: string;
  lifecycle: Lifecycle;
  role?: Role;
  sessionStatus?: SessionStatus;
  service?: string;
  methods?: string[];
  value?: string;
  ports: Port[];
  logs?: string[];
  [key: string]: unknown;
}

export interface FlowEdgeData {
  id: string;
  source: string;
  target: string;
  label?: string;
  dataKind?: 'text' | 'event' | 'metrics';
  [key: string]: unknown;
}

export interface Workspace {
  id: string;
  name: string;
  path?: string; // 本地文件夹路径（对齐 "工作区 = 本地文件夹"）
  kind: 'project' | 'knowledge' | 'runtime';
  children: WorkspaceNode[];
}

export interface WorkspaceNode {
  id: string;
  name: string;
  kind: 'session' | 'workflow' | 'component' | 'group' | 'dir' | 'file';
  status?: Lifecycle | SessionStatus;
  service?: string;
  children?: WorkspaceNode[];
  workflowId?: string;
  /** 关联的蓝图画布节点 id（树↔画布选中联动） */
  nodeId?: string;
}

export interface Tab {
  id: string;
  title: string;
  kind: 'workflow' | 'session';
  refId: string;
}

export interface Workflow {
  id: string;
  name: string;
  nodes: FlowNodeData[];
  edges: Array<{ source: string; target: string } & FlowEdgeData>;
  scope: string;
}

export interface RuntimeSnapshot {
  version?: string;
  port?: number;
  mounted: string[];
  registered: Array<{ name: string; def: { service: string; methods: string[] } }>;
  teams: Array<{ id: string; goal: string; status: string; roles: Record<string, string> }>;
  tasks: Array<{
    id: string;
    teamId: string;
    role: string;
    title: string;
    status: string;
    validationRounds?: number;
  }>;
  attempts: Array<{
    id: string;
    teamId: string;
    role: string;
    action: string;
    summary: string;
  }>;
  blackboard: {
    knowledge: { entryCount: number; principles: number; recipes: number };
    recentEvents: string[];
  } | null;
}

export interface RpcReply {
  ok: boolean;
  result?: unknown;
  error?: string;
}
