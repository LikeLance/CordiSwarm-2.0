/**
 * Pinia store：RPC 实时数据 + 蓝图节点/标签页/工作区管理。
 *
 * 概念：蓝图画布上的每个节点 = 一个 Cordis 插件（会话/组件/数据），
 * 生命周期操作（mount/unmount/restart）即节点的可逆副作用管理；
 * 每个标签页（工作流）持有独立草稿，画布内编辑即时写回。
 */
import { defineStore } from 'pinia';
import { ref, computed, markRaw, watch } from 'vue';
import { rpc } from '../lib/rpc'
import { sanitizeAnyText, sanitizeInternalText } from '../lib/sanitize';
import { loadUI, saveUI, flushUI, patchUI, UI_STORE_KEY, type ComposerState, type PersistedUI } from '../lib/persist';
import type {
  FlowNodeData,
  FlowEdgeData,
  Lifecycle,
  RpcStatus,
  RuntimeSnapshot,
  Tab,
  Workspace,
  WorkspaceNode,
} from '../lib/types';

export type WFNode = Record<string, unknown>;
export type WFEdge = Record<string, unknown>;

/** 上下文注入的来源描述（agent.session.get 消息的 source 字段）。 */
export interface ChatMsgSource {
  kind: string;
  name: string;
  form?: string;
  summary?: string;
}

/** 会话消息类型（对话视图渲染） */
export interface ChatMsg {
  id: string;
  type: 'user' | 'agent' | 'tool' | 'status' | 'product' | 'context';
  text: string;
  reasoning?: string;
  time: string;
  /** 工具调用参数 */
  method?: string;
  params?: string;
  /** 产物文件名 */
  file?: string;
  /** 上下文注入来源；带来源的消息单独成行 */
  source?: ChatMsgSource;
  /** 服务端会话内序号：合并时用于保序；本地乐观消息没有序号 */
  sequence?: number;
}

/** 内部：构造 Vue Flow 节点（用 object 避免 deep type） */
function makeNode(n: {
  id: string;
  type: string;
  position: { x: number; y: number };
  data: FlowNodeData;
}) {
  return markRaw(n);
}
function makeEdge(e: {
  id: string;
  source: string;
  target: string;
  label?: string;
  animated?: boolean;
  data?: FlowEdgeData;
  style?: unknown;
  labelStyle?: unknown;
  labelBgStyle?: unknown;
  labelBgPadding?: [number, number];
  labelBgBorderRadius?: number;
}) {
  return markRaw(e);
}

/** 拆分思考段与正文；模型只输出 `</think>` 时，闭合标签之前同样归入思考段。 */
function splitThinkingEnvelope(raw: string): { reasoning: string; text: string } {
  const openMatch = raw.match(/<think(?:ing)?>/i);
  if (!openMatch || openMatch.index === undefined) {
    const closeMatch = raw.match(/<\/think(?:ing)?>/i);
    if (!closeMatch || closeMatch.index === undefined) return { reasoning: '', text: raw };
    return {
      reasoning: raw.slice(0, closeMatch.index).trim(),
      text: raw.slice(closeMatch.index + closeMatch[0].length),
    };
  }
  const open = openMatch.index;
  const start = open + openMatch[0].length;
  const closeMatch = raw.slice(start).match(/<\/think(?:ing)?>/i);
  if (!closeMatch || closeMatch.index === undefined) {
    return { reasoning: raw.slice(start).trim(), text: raw.slice(0, open) };
  }
  const close = start + closeMatch.index;
  return {
    reasoning: raw.slice(start, close).trim(),
    text: `${raw.slice(0, open)}${raw.slice(close + closeMatch[0].length)}`,
  };
}

/** 统一连线样式（UNIX 管道语义：label 即 `| cmd`） */
function styledEdge(source: string, target: string, label?: string) {
  return makeEdge({
    id: `e-${source}-${target}-${Date.now()}`,
    source,
    target,
    label,
    animated: true,
    data: { id: `e-${source}-${target}`, source, target, label },
    style: { stroke: 'var(--color-flow-edge)', strokeWidth: 1.6 },
    labelStyle: { fill: 'var(--color-ink-3)', fontFamily: 'var(--font-mono)', fontSize: '10px' },
    labelBgStyle: { fill: 'var(--color-surface-3)' },
    labelBgPadding: [6, 3] as [number, number],
    labelBgBorderRadius: 4,
  });
}

/** 新工作流的起始节点（一个探索者会话 = 管道起点） */
function starterNode(wfId: string) {
  return makeNode({
    id: `n-explorer-${wfId}`,
    type: 'session',
    position: { x: 40, y: 160 },
    data: {
      id: `n-explorer-${wfId}`,
      kind: 'session',
      title: '探索者',
      subtitle: '方向探索 · 管道起点',
      lifecycle: 'mounted',
      role: 'explorer',
      sessionStatus: 'idle',
      ports: [
        { id: `in-${wfId}`, direction: 'in', label: 'stdin', kind: 'event' },
        { id: `out-${wfId}`, direction: 'out', label: 'stdout', kind: 'event' },
      ],
      logs: ['[探索者] 新工作流已创建，拖入组件装配管道'],
    },
  });
}

/** 运行事件（swarm.run.events / stream 项）。 */
export interface RunEventView {
  id?: string;
  sessionId?: string;
  runId?: string;
  sequence: number;
  type: string;
  payload: Record<string, unknown>;
  createdAt?: string;
}

/** 服务端会话消息（agent.session.get 的 messages 项）。 */
export interface SessionServerMessage {
  id: string;
  sessionId: string;
  sequence: number;
  kind: 'user' | 'assistant' | 'reasoning' | 'tool' | 'status' | 'product';
  content: string;
  receivedAt: string;
  appliedIntentVersion?: number;
  /** 上下文注入来源 */
  source?: ChatMsgSource;
}

/** 版本化科研计划视图。 */
export interface SessionPlanView {
  id: string;
  version: number;
  intentVersion: number;
  objective: string;
  hypotheses: Array<{ id: string; statement: string; rationale: string; sourceRefs: string[]; status: string }>;
  experiments: Array<{ id: string; title: string; purpose: string; datasetRef: string; modelRef: string; codePath: string; evaluationCommand: string; args?: string[]; metrics: string[]; dependsOn?: string[] }>;
  resourceAssignments: Array<{ id: string; kind: string; locator: string }>;
  evidenceCriteria: string[];
}

/** 计划或高风险操作审批视图。 */
export interface SessionApprovalView {
  id: string;
  kind: string;
  status: string;
  subjectVersion: number;
  actionDigest: string;
  summary: string;
  feedback?: string;
}

/** 科研运行视图。 */
export interface SessionRunView {
  runId: string;
  status: string;
  stage: string;
  planVersion: number;
  intentVersion: number;
  version: number;
  error: string | null;
  progress: { completed: number; total: number; unit: string } | null;
  activeOperation?: string | null;
  jobRefs?: string[];
  artifactRefs?: string[];
  submissionReady?: boolean;
  updatedAt?: string;
  alignment?: {
    round: number;
    final: boolean;
    status: string;
    score: number;
    requiredAligned: boolean;
    openGaps: string[];
    nextActions: string[];
  } | null;
}

/** 历史会话摘要（agent.session.list 返回项）。 */
export interface HistorySession {
  id: string;
  title: string;
  mode: 'general' | 'research' | 'project_init';
  teamId?: string;
  workspaceId: string | null;
  workspacePath: string | null;
  createdAt: string;
  updatedAt: string;
  sizeBytes: number;
  lastMessage: { kind: string; preview: string; at: string } | null;
  /** 归档时间：存在即已归档（session.ops.archived 返回项同形） */
  archivedAt?: string;
  /** 运行中：运行时下发时按真实值渲染状态点，缺失时沿用 mode 映射 */
  running?: boolean;
  runningSubagentCount?: number;
  /** 待交互来源：审批 / 计划评审 / 待回答 */
  pendingInteraction?: 'approval' | 'plan-review' | 'question' | null;
  completed?: boolean;
}

/** 会话内容搜索命中（session.ops.search 返回项）：标题命中 snippet 为空串 */
export interface SessionSearchHit {
  sessionId: string;
  teamId?: string;
  title: string;
  snippet: string;
  updatedAt: string;
}

/** 侧栏视图状态：分组方式、排序方式与展开的工作区标识，落 web-ui 文档 */
export interface SidebarViewState {
  groupBy: 'workspace' | 'flat';
  orderBy: 'updated' | 'manual';
  groupExpansion: string[];
}

/** 会话用量累计：字段与 runtime 的 SessionStats 同形，后两项由 runtime 派生。 */
export interface SessionStatsView {
  sessionId: string;
  /** 已处理的用户轮次 */
  turns: number;
  /** 已执行的工具调用步数 */
  steps: number;
  /** 供应商返回的输入 token 累计 */
  promptTokens: number;
  /** 供应商返回的输出 token 累计 */
  completionTokens: number;
  /** 供应商返回的缓存命中输入 token 累计 */
  cachedTokens: number;
  /** 模型调用耗时累计（毫秒） */
  llmMs: number;
  /** completionTokens / (llmMs/1000)；无耗时记录时为 0 */
  tokensPerSecond: number;
  /** cachedTokens / promptTokens（0..1）；无输入时为 0 */
  cacheHitRate: number;
  updatedAt: string;
}

/** Agent 预设（agent.preset.list 返回项）：决定会话的系统提示词、工具集与能力。 */
export interface AgentPresetOption {
  id: string;
  name: string;
  description: string;
  order: number;
  tools: string[];
  capabilities: string[];
  accessMode: 'readonly' | 'workspace-write';
  research: boolean;
  isDefault: boolean;
}

/** 运行时注册的工作区（workspace.list 返回项）。 */
export interface HistoryWorkspace {
  id: string;
  name: string;
  path: string;
  sessions: number;
}

/** 沙箱模式（permission.get / permission.set 的 sandbox 取值）。 */
export type PermissionSandbox = 'read-only' | 'workspace-write' | 'danger-full-access';

/** 审批策略（permission.get / permission.set 的 approval 取值）。 */
export type PermissionApproval = 'ask' | 'never';

/** 沙箱模式预设（permission.get 的 presets 项）：文案由运行时给出。 */
export interface PermissionPreset {
  id: PermissionSandbox;
  label: string;
  description: string;
}

/** 会话权限（permission.get 返回、permission.set 回包）。 */
export interface SessionPermissionView {
  sandbox: PermissionSandbox;
  approval: PermissionApproval;
  presets: PermissionPreset[];
}

/** agent.session.get 返回。 */
export interface SessionViewReply {
  session: {
    id: string;
    title: string;
    mode: string;
    teamId?: string;
    presetId?: string;
    accessMode?: 'readonly' | 'workspace-write';
  };
  teamId: string | null;
  plan: SessionPlanView | null;
  run: SessionRunView | null;
  approval: SessionApprovalView | null;
  messages: SessionServerMessage[];
  artifactRefs: string[];
  artifacts?: Array<{ id: string; relativePath: string; kind: string; bytes?: number; summary?: string }>;
  lastSequence: number;
  nextMessageSequence: number;
  hasMore: boolean;
  /** 是否还有更早的一页（tail / beforeSequence 分页）。 */
  hasEarlier?: boolean;
  /** 更早一页的游标；没有更早消息时为 null。 */
  previousMessageSequence?: number | null;
  /** 真实会话用量累计；尚无供应商用量记录时为 null。 */
  stats?: SessionStatsView | null;
  pendingClarification: string[];
}

export const useWorkspace = defineStore('workspace', () => {
  const rpcStatus = ref<RpcStatus>('connecting');
  const snapshot = ref<RuntimeSnapshot | null>(null);
  const workspaces = ref<Workspace[]>([]);

  /** 视图模式：会话（对话）/ 画板（管道蓝图）/ 集群协同（分布式运行时） */
  const viewMode = ref<'chat' | 'canvas' | 'cluster'>('chat');

  /** 主题（持久化于项目内 store，非 localStorage） */
  const theme = ref<'light' | 'dark'>('light');

  /** 会话视图：对话消息 / 输入态 */
  const messages = ref<ChatMsg[]>([]);
  const typing = ref(false);
/** 停止生成进行中：避免重复点击触发多次取消。 */
const cancelBusy = ref(false);

  /** 历史会话列表：真实 agent.session.list 结果（按工作区分组） */
  const historySessions = ref<HistorySession[]>([]);

  /** 当前工作模式：决定新建会话的默认类型与侧栏行上的类型标记。 */
  const workMode = ref<'daily' | 'research'>('daily');
  /** 侧栏始终列出全部会话：模式只影响新建会话的类型，不从列表里隐藏历史。 */
  const visibleSessions = computed(() => historySessions.value);
  function setWorkMode(mode: 'daily' | 'research'): void {
    workMode.value = mode;
  }

  /**
   * 对话中切换模式：只改工作模式与列表过滤，不重置当前会话。
   * 若当前会话已是空新会话，下一次创建会话时会带上新模式。
   */
  function setWorkModeKeepConversation(mode: 'daily' | 'research'): void {
    workMode.value = mode;
  }

  const historyWorkspaces = ref<HistoryWorkspace[]>([]);
  const historyUnassigned = ref(0);
  const historyQuery = ref('');
  const historyBusy = ref(false);
  const historyError = ref('');

  /** 会话行/工作区行/目录操作的真实错误文案：失败必须可见，不静默。 */
  const opsError = ref('');

  /** 已归档会话（session.ops.archived 返回项）：归档视图的数据源。 */
  const archivedSessions = ref<HistorySession[]>([]);
  const archivedBusy = ref(false);

  /** 内容搜索命中（session.ops.search 返回项）：标题命中与消息命中同源。 */
  const searchResults = ref<SessionSearchHit[]>([]);
  const searchBusy = ref(false);

  /** 侧栏视图状态：展开态与分组/排序落在 web-ui 文档，刷新后恢复。 */
  const groupBy = ref<SidebarViewState['groupBy']>('workspace');
  const orderBy = ref<SidebarViewState['orderBy']>('updated');
  const groupExpansion = ref<string[]>([]);
  const sidebarViewLoaded = ref(false);
  const sidebarViewRestored = ref(false);
  /** init() 完成：此前恢复出来的会话不改写侧栏展开态，展开态以持久化值为准 */
  const initialized = ref(false);
  const sidebarViewError = ref('');
  /** 侧栏视图落盘延迟：晚于 persist.ts 的 saveUI(300ms)，保证读回的是它写后的文档 */
  const SIDEBAR_VIEW_SAVE_MS = 400;
  let sidebarViewTimer: number | undefined;

  /** 读取 web-ui 文档里的侧栏视图字段；文档不存在时保持默认，由界面按有会话默认展开。 */
  async function loadSidebarView(): Promise<void> {
    const reply = await rpc.call('store.read', { key: UI_STORE_KEY });
    const value = reply.ok && reply.result && typeof reply.result === 'object'
      ? (reply.result as { value?: unknown }).value
      : null;
    const doc = value && typeof value === 'object' ? (value as Partial<SidebarViewState>) : null;
    if (doc) {
      if (doc.groupBy === 'workspace' || doc.groupBy === 'flat') groupBy.value = doc.groupBy;
      if (doc.orderBy === 'updated' || doc.orderBy === 'manual') orderBy.value = doc.orderBy;
      if (Array.isArray(doc.groupExpansion)) {
        groupExpansion.value = doc.groupExpansion.filter((id): id is string => typeof id === 'string');
      }
    }
    sidebarViewRestored.value = doc !== null
      && (Array.isArray(doc.groupExpansion) || doc.groupBy !== undefined || doc.orderBy !== undefined);
    sidebarViewLoaded.value = true;
  }

  async function flushSidebarView(): Promise<void> {
    const result = await patchUI({ groupBy: groupBy.value, orderBy: orderBy.value, groupExpansion: groupExpansion.value });
    sidebarViewError.value = result.ok ? '' : result.error ?? '视图状态保存失败';
  }

  function saveSidebarView(): void {
    if (sidebarViewTimer !== undefined) window.clearTimeout(sidebarViewTimer);
    sidebarViewTimer = window.setTimeout(() => { void flushSidebarView(); }, SIDEBAR_VIEW_SAVE_MS);
  }

  // 展开态与分组/排序变化写回 web-ui 文档（恢复时写入同值，不影响其它字段）
  watch([groupBy, orderBy, groupExpansion], () => saveSidebarView(), { deep: true });

  /** Agent 预设：会话创建时按选中的预设组装提示词、工具与能力 */
  const agentPresets = ref<AgentPresetOption[]>([]);
  const executionMode = ref<"plan" | "goal">("goal");
  const sessionArtifacts = ref<Array<{ id: string; relativePath: string; kind: string; bytes?: number; summary?: string }>>([]);
  const selectedPresetId = ref('standard');
  const sessionPresetId = ref<string | null>(null);

  /** 访问模式：只读 / 工作区内修改（会话创建时确定，可随时切换） */
  const selectedAccessMode = ref<'readonly' | 'workspace-write'>('workspace-write');
  /** 新会话态的沙箱档位选择（三档）：创建会话时随 accessMode 一起下发。 */
  const selectedSandbox = ref<PermissionSandbox>('workspace-write');
  const sessionAccessMode = ref<'readonly' | 'workspace-write' | null>(null);

  /** 权限双旋钮：沙箱模式与审批策略；permission RPC 不可用时保持 null，由访问模式回退 */
  const permission = ref<SessionPermissionView | null>(null);
  /** 已读取权限的会话 id：会话切换时只读一次，同一会话的刷新不重复请求 */
  let permissionSessionId: string | null = null;

  /** 待发送的附件与上下文条目（工作区相对路径，运行时复制到会话工作区） */
  const composers = ref<Record<string, ComposerState>>({});
  const composeKey = () => sessionId.value ?? 'new';
  function composerOf(key: string) {
    return composers.value[key] ??= { text: '', attachments: [] };
  }
  const draftText = computed({
    get: () => composers.value[composeKey()]?.text ?? '',
    set: (text: string) => { composerOf(composeKey()).text = text; },
  });
  const pendingAttachments = computed({
    get: () => composers.value[composeKey()]?.attachments ?? [],
    set: (files: ComposerState['attachments']) => { composerOf(composeKey()).attachments = files; },
  });

  /** 视图选项：真实影响渲染的显示偏好，持久化在项目内 store */
  const viewOptions = ref({
    showReasoning: true,
    showFlow: true,
    showTime: true,
    compact: false,
    showPreview: true,
  });

  /** 会话日志：原始记录（消息、事件与标题变更） */


  /** 共享会话：跨入口同一 sessionId 的计划、审批与运行状态 */
  const sessionId = ref<string | null>(null);
  const sessionTeamId = ref<string | null>(null);
  const sessionPlan = ref<SessionPlanView | null>(null);
  const sessionApproval = ref<SessionApprovalView | null>(null);
  const sessionRun = ref<SessionRunView | null>(null);
  const sessionStats = ref<SessionStatsView | null>(null);
  const sessionInit = ref<Record<string, unknown> | null>(null);
  /** 项目初始化操作进行中／失败提示：供提问卡显示进度与错误。 */
  const initBusy = ref(false);
  const initError = ref('');
  const pendingClarification = ref<string[]>([]);
  const planFeedback = ref('');
  const reviewBusy = ref(false);
  const runEvents = ref<RunEventView[]>([]);
  const eventCursor = ref(0);
  const lastSyncedAt = ref<string | null>(null);
  const disconnectedAt = ref<string | null>(null);
  const controlBusy = ref(false);
  const artifactView = ref<{ id: string; text: string; hasMore: boolean; error?: string } | null>(null);
  const artifactRefs = ref<string[]>([]);
  const approvalBusy = ref(false);
  let runSubscription: AbortController | null = null;
  let subscribedRunId: string | null = null;
  let runSubscriptionGeneration = 0;
  let sendInFlight = 0;
  let navigation = 0;
  let creatingSession: Promise<string> | null = null;

  /** 任务摘要 / 待办 / 上下文（右栏） */
  const activeTaskTitle = ref('');
  const todos = ref<Array<{ id: string; text: string; done: boolean }>>([]);
  const contextUsage = ref(0);
  const contextItems = ref<Array<{ icon: string; label: string; hint: string }>>([]);

  const tabs = ref<Tab[]>([]);
  const activeTabId = ref<string | null>(null);
  const activeWfId = ref<string | null>(null);

  /** 各工作流的草稿（raw nodes/edges，切换标签页时整组恢复） */
  const workflows = ref<Record<string, { id: string; name: string; scope: string; nodes: unknown[]; edges: unknown[] }>>({});

  const nodes = ref<unknown[]>([]);
  const edges = ref<unknown[]>([]);
  const selectedNodeId = ref<string | null>(null);
  const selectedEdgeId = ref<string | null>(null);
  const workflowScope = ref<string | null>(null);

  const activeWorkspaceId = ref<string | null>(null);
  const activeWorkspace = computed(() =>
    workspaces.value.find((w) => w.id === activeWorkspaceId.value) ?? workspaces.value[0] ?? null,
  );

  /** 当前工作区路径：会话按工作区分组存放。 */
  const activeWorkspacePath = computed(() => activeWorkspace.value?.path?.trim() ?? '');

  const selectedNode = computed(() =>
    nodes.value.find((n) => (n as { id: string }).id === selectedNodeId.value) ?? null,
  );
  const selectedEdge = computed(() =>
    edges.value.find((e) => (e as { id: string }).id === selectedEdgeId.value) ?? null,
  );

  function setActiveWorkspace(id: string) {
    activeWorkspaceId.value = id;
  }

  /** 新增工作区 = 选择本地文件夹（File System Access API，递归读目录树） */
  async function addWorkspaceFromFolder(): Promise<boolean> {
    const w = window as unknown as {
      showDirectoryPicker?: () => Promise<{
        name: string;
        entries: () => AsyncIterableIterator<[string, { kind: 'directory' | 'file' }]>;
      }>;
    };
    if (!w.showDirectoryPicker) return false;
    try {
      const handle = await w.showDirectoryPicker();
      const tree = await readDirHandle(handle, 0);
      const wsNode: Workspace = {
        id: `ws-${Date.now()}`,
        name: handle.name,
        path: handle.name,
        kind: 'project',
        children: tree,
      };
      workspaces.value = [...workspaces.value, wsNode];
      activeWorkspaceId.value = wsNode.id;
      return true;
    } catch {
      return false; // 用户取消等
    }
  }

  /** 递归读取目录句柄为树节点 */
  async function readDirHandle(
    dir: { name: string; entries: () => AsyncIterableIterator<[string, { kind: 'directory' | 'file' }]> },
    depth: number,
  ): Promise<WorkspaceNode[]> {
    const out: WorkspaceNode[] = [];
    if (depth > 5) return out;
    for await (const [name, h] of dir.entries()) {
      if (out.length > 200) break;
      const id = `${dir.name}/${name}-${depth}`;
      if (h.kind === 'directory') {
        out.push({ id, name, kind: 'dir', children: await readDirHandle(h as never, depth + 1) });
      } else {
        out.push({ id, name, kind: 'file' });
      }
    }
    return out;
  }

  /** 确保工作流草稿存在（无则创建一个真实空白起始节点） */
  function ensureDraft(wfId: string, name: string) {
    if (workflows.value[wfId]) return workflows.value[wfId];
    const draft = { id: wfId, name, scope: `scope:${wfId}`, nodes: [starterNode(wfId)], edges: [] };
    workflows.value[wfId] = draft;
    return draft;
  }

  function applyWorkflow(wf: { id: string; name: string; scope: string; nodes: unknown[]; edges: unknown[] }) {
    nodes.value = wf.nodes;
    edges.value = wf.edges;
    workflowScope.value = wf.scope;
    selectedNodeId.value = null;
    selectedEdgeId.value = null;
  }

  /** 打开（或新建）工作流：切标签页并恢复该工作流草稿 */
  function openWorkflow(wfId: string, name: string) {
    const tab: Tab = { id: `tab-${wfId}`, title: name, kind: 'workflow', refId: wfId };
    if (!tabs.value.some((t) => t.id === tab.id)) tabs.value.push(tab);
    activeTabId.value = tab.id;
    activeWfId.value = wfId;
    const draft = ensureDraft(wfId, name);
    applyWorkflow(draft);
  }

  function closeTab(tabId: string) {
    const idx = tabs.value.findIndex((t) => t.id === tabId);
    if (idx < 0) return;
    tabs.value = tabs.value.filter((t) => t.id !== tabId);
    if (activeTabId.value === tabId) {
      const next = tabs.value.at(-1);
      if (next) {
        activeTabId.value = next.id;
        activeWfId.value = next.refId;
        applyWorkflow(ensureDraft(next.refId, next.title));
      } else {
        activeTabId.value = null;
        activeWfId.value = null;
        nodes.value = [];
        edges.value = [];
        workflowScope.value = null;
      }
    }
  }

  function selectNode(nodeId: string | null) {
    selectedNodeId.value = nodeId;
    if (nodeId) selectedEdgeId.value = null;
  }
  function selectEdge(edgeId: string | null) {
    selectedEdgeId.value = edgeId;
    if (edgeId) selectedNodeId.value = null;
  }
  function setViewMode(mode: 'chat' | 'canvas' | 'cluster') {
    viewMode.value = mode;
  }

  /** —— 会话（对话）数据：全部来自真实会话消息，不在前端合成 —— */

  function clearMessages() {
    messages.value = [];
    activeTaskTitle.value = '';
    typing.value = false;
  }

  /** 来源字段：kind 与 name 齐全才成立，缺字段按无来源处理。 */
  function projectSource(source: SessionServerMessage['source']): ChatMsgSource | null {
    if (!source || typeof source !== 'object') return null;
    const kind = typeof source.kind === 'string' ? source.kind : '';
    const name = typeof source.name === 'string' ? source.name : '';
    if (!kind || !name) return null;
    return {
      kind,
      name,
      ...(typeof source.form === 'string' && source.form ? { form: source.form } : {}),
      ...(typeof source.summary === 'string' && source.summary ? { summary: source.summary } : {}),
    };
  }

  /** 服务端会话消息 → 会话视图消息；工具、状态、产物与正文保持独立类型。 */
  function projectServerMessage(message: SessionServerMessage): ChatMsg {
    const time = new Date(message.receivedAt).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
    // 全类消息先过窄模式净化（只命中系统内部句式与 id 前缀）
    const content = sanitizeAnyText(message.content);
    const source = projectSource(message.source);
    const sequence = typeof message.sequence === 'number' ? message.sequence : undefined;
    if (source) return { id: message.id, type: 'context', text: content, time, source, ...(sequence === undefined ? {} : { sequence }) };
    if (message.kind === 'user') return { id: message.id, type: 'user', text: message.content, time, ...(sequence === undefined ? {} : { sequence }) };
    if (message.kind === 'tool') {
      const [method, ...rest] = content.split('：');
      return { id: message.id, type: 'tool', method, params: rest.join('：'), text: '', time, ...(sequence === undefined ? {} : { sequence }) };
    }
    if (message.kind === 'status' || message.kind === 'product') {
      return { id: message.id, type: message.kind, text: sanitizeInternalText(content), time, ...(sequence === undefined ? {} : { sequence }) };
    }
    if (message.kind === 'reasoning') return { id: message.id, type: 'agent', text: '', reasoning: content, time, ...(sequence === undefined ? {} : { sequence }) };
    // 思考标签进入可收缩区域，正文只保留标签之外的内容
    const parsed = splitThinkingEnvelope(content);
    return {
      id: message.id,
      type: 'agent',
      text: parsed.text,
      ...(parsed.reasoning ? { reasoning: parsed.reasoning } : {}),
      time,
      ...(sequence === undefined ? {} : { sequence }),
    };
  }

  /** 运行事件：按游标去重后追加，断连时保留已应用水位。 */
  function applyRunEvents(events: RunEventView[]): void {
    if (events.length === 0) return;
    const known = new Set(runEvents.value.map((event) => event.sequence));
    const appended = events.filter((event) => typeof event.sequence === 'number' && !known.has(event.sequence));
    if (appended.length > 0) runEvents.value = [...runEvents.value, ...appended].sort((a, b) => a.sequence - b.sequence).slice(-500);
    const highest = Math.max(eventCursor.value, ...events.map((event) => Number(event.sequence) || 0));
    eventCursor.value = highest;
    lastSyncedAt.value = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  }

  /** 重连补读：从最后已应用游标分页读取，直到没有更多。 */
  async function catchUpEvents(runId: string, generation = runSubscriptionGeneration): Promise<void> {
    for (let guard = 0; guard < 20; guard += 1) {
      if (generation !== runSubscriptionGeneration) return;
      const reply = await rpc.call('swarm.run.events', { runId, afterSequence: eventCursor.value, limit: 500 });
      if (generation !== runSubscriptionGeneration) return;
      if (!reply.ok) {
        rpcStatus.value = 'offline';
        disconnectedAt.value = new Date().toLocaleTimeString('zh-CN', { hour12: false });
        return;
      }
      const result = reply.result as { events?: RunEventView[]; nextSequence?: number; hasMore?: boolean };
      applyRunEvents(result.events ?? []);
      rpcStatus.value = 'online';
      if (!result.hasMore) return;
    }
  }

  /** 订阅运行事件：先补读缺失水位，再持续接收；断连后自动重连。 */
  async function subscribeRun(runId: string): Promise<void> {
    const generation = ++runSubscriptionGeneration;
    runSubscription?.abort();
    const controller = new AbortController();
    runSubscription = controller;
    const subscribedSessionId = sessionId.value;
    let ended = false;
    await catchUpEvents(runId, generation);
    if (generation !== runSubscriptionGeneration || sessionId.value !== subscribedSessionId) return;
    for (;;) {
      if (controller.signal.aborted || generation !== runSubscriptionGeneration || sessionId.value !== subscribedSessionId) return;
      try {
        await rpc.streamRaw(
          'swarm.run.stream',
          { runId, afterSequence: eventCursor.value },
          (event) => {
            if (generation !== runSubscriptionGeneration || sessionId.value !== subscribedSessionId) return;
            if (event.type === 'end') { ended = true; return; }
            if (event.type === 'reconnect_required') return;
            applyRunEvents([event as unknown as RunEventView]);
            if (event.type === 'run.status' || event.type === 'run.stage' || event.type === 'artifact') void refreshSession();
          },
          { signal: controller.signal },
        );
      } catch {
        // 断连后进入重连等待
      }
      if (controller.signal.aborted || generation !== runSubscriptionGeneration || sessionId.value !== subscribedSessionId) return;
      if (ended) { await refreshSession(); return; }
      rpcStatus.value = 'offline';
      disconnectedAt.value = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await catchUpEvents(runId, generation);
    }
  }

  /** 运行控制：暂停、继续、终止；失败时保留真实错误。 */
  async function controlRun(action: 'pause' | 'resume' | 'stop'): Promise<boolean> {
    const run = sessionRun.value;
    if (!run) return false;
    const origin = navigation;
    controlBusy.value = true;
    try {
      const reply = await rpc.call('swarm.run.control', {
        runId: run.runId,
        action,
        expectedVersion: run.version,
        clientRequestId: `ctl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      });
      if (origin !== navigation) return reply.ok;
      if (!reply.ok) throw new Error(reply.error ?? '控制失败');
      await refreshSession();
      return true;
    } catch (cause) {
      messages.value = [...messages.value, {
        id: `status-control-${Date.now()}`,
        type: 'status',
        text: `控制失败：${cause instanceof Error ? cause.message : String(cause)}`,
        time: new Date().toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' }),
      }];
      return false;
    } finally {
      controlBusy.value = false;
    }
  }

  /** 高风险操作确认：摘要必须匹配，拒绝结果如实保存。 */
  async function resolveApproval(decision: 'approve' | 'reject'): Promise<boolean> {
    const approval = sessionApproval.value;
    if (!approval || !sessionId.value) return false;
    const origin = navigation;
    approvalBusy.value = true;
    try {
      const reply = await rpc.call('agent.approval.resolve', {
        sessionId: sessionId.value,
        approvalId: approval.id,
        actionDigest: approval.actionDigest,
        decision,
        clientRequestId: `approval-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      });
      if (origin !== navigation) return reply.ok;
      if (!reply.ok) throw new Error(reply.error ?? '确认失败');
      await refreshSession();
      return true;
    } catch (cause) {
      messages.value = [...messages.value, {
        id: `status-approval-${Date.now()}`,
        type: 'status',
        text: `高风险确认失败：${cause instanceof Error ? cause.message : String(cause)}`,
        time: new Date().toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' }),
      }];
      return false;
    } finally {
      approvalBusy.value = false;
    }
  }

  /** 打开产物：文本返回有界内容，二进制返回后端下载引用；跨会话访问被拒绝。 */
  async function openArtifact(artifactId: string): Promise<boolean> {
    if (!sessionId.value) return false;
    const origin = navigation;
    const reply = await rpc.call('swarm.artifact.read', { sessionId: sessionId.value, artifactId, limit: 65536 });
    if (origin !== navigation) return false;
    if (!reply.ok || !reply.result) {
      artifactView.value = { id: artifactId, text: '', hasMore: false, error: reply.error ?? '读取失败' };
      return false;
    }
    const payload = reply.result as { content?: string; hasMore?: boolean; downloadPath?: string; encoding?: string };
    artifactView.value = {
      id: artifactId,
      text: payload.content ?? payload.downloadPath ?? '',
      hasMore: payload.hasMore === true,
    };
    return true;
  }

  function applySessionView(view: SessionViewReply): void {
    // 只应用当前会话的视图，切换会话时不覆盖其它会话的消息
    if (view.session.id !== sessionId.value) return;
    sessionTeamId.value = view.teamId;
    sessionPresetId.value = view.session.presetId ?? null;
    sessionAccessMode.value = view.session.accessMode ?? null;
    // 会话自带模式时同步工作模式（日常=general，科研=非 general），对话中切换不重置会话
    const sessionMode = (view.session as { mode?: unknown }).mode;
    if (typeof sessionMode === 'string' && sessionMode) {
      workMode.value = sessionMode === 'general' ? 'daily' : 'research';
    }
    // 会话切换时读取该会话的权限旋钮；permission RPC 不可用时保持 null
    if (view.session.id !== permissionSessionId) void loadPermission();
    sessionPlan.value = view.plan;
    sessionApproval.value = view.approval;
    sessionRun.value = view.run;
    sessionStats.value = view.stats ?? null;
    sessionInit.value = (view.session as { init?: Record<string, unknown> } | undefined)?.init ?? null;
    pendingClarification.value = view.pendingClarification ?? [];
    artifactRefs.value = view.artifactRefs ?? [];
    sessionArtifacts.value = view.artifacts ?? [];
    executionMode.value = (view.session as { executionMode?: string }).executionMode === "plan" ? "plan" : "goal";
    // 增量合并：按 id 就地更新，保留分页加载的更早消息与流式占位
    messages.value = mergeServerMessages(messages.value, (view.messages ?? []).map(projectServerMessage));
    const turn = (view as { turn?: { running?: boolean } }).turn;
    if (typeof turn?.running === 'boolean') typing.value = turn.running;
    ensureTurnSubscription(view.session.id);
    if (view.run?.runId && view.run.runId !== subscribedRunId) {
      runEvents.value = [];
      eventCursor.value = 0;
      lastSyncedAt.value = null;
      subscribedRunId = view.run.runId;
      void subscribeRun(view.run.runId);
    } else if (!view.run?.runId && subscribedRunId !== null) {
      resetRunProjection();
    }
    if (view.session?.title && view.session.title !== '新会话') activeTaskTitle.value = view.session.title;
  }

  async function setExecutionMode(mode: "plan" | "goal"): Promise<void> {
    if (typing.value) return;
    if (sessionId.value) {
      const origin = navigation;
      const reply = await rpc.call("agent.session.execution-mode", { sessionId: sessionId.value, executionMode: mode });
      if (origin !== navigation || !reply.ok) return;
    }
    executionMode.value = mode;
    void patchUI({ executionMode: mode });
  }

  /** 首次发送时创建共享空会话。 */
  async function ensureSession(): Promise<string> {
    if (sessionId.value) return sessionId.value;
    if (creatingSession) return creatingSession;
    const origin = navigation;
    const request = (async () => {
      const created = await rpc.call('agent.session.create', {
        title: activeTaskTitle.value.trim() || '新会话',
        ...(sessionWorkspaceId.value ? { workspaceId: sessionWorkspaceId.value } : {}),
        presetId: selectedPresetId.value,
        executionMode: executionMode.value,
        ...(workMode.value === 'research' ? { mode: 'project_init', presetId: 'planner' } : {}),
        accessMode: selectedAccessMode.value,
        sandbox: selectedSandbox.value,
      });
      if (!created.ok) throw new Error(created.error ?? '会话创建失败');
      const id = (created.result as { session?: { id?: string } } | undefined)?.session?.id;
      if (typeof id !== 'string' || !id) throw new Error('会话创建失败：返回缺少会话标识');
      if (origin !== navigation) {
        void loadHistory();
        return id;
      }
      if (composers.value.new) {
        composers.value[id] = composers.value.new;
        delete composers.value.new;
      }
      sessionId.value = id;
      ensureTurnSubscription(id);
      // 新会话已落档：刷新侧栏会话列表，让新会话立即出现
      void loadHistory(historyQuery.value);
      return id;
    })();
    try {
      creatingSession = request;
      return await request;
    } finally {
      if (creatingSession === request) creatingSession = null;
    }
  }

  /** 要求提前生成项目纲领：跳过剩余提问直接起草。 */
  async function requestCharterDraft(): Promise<void> {
    const origin = navigation;
    initBusy.value = true;
    try {
      const id = await ensureSession();
      const reply = await rpc.call('project.init.draft', { sessionId: id });
      if (navigation !== origin) return;
      await refreshSession();
      if (navigation === origin && !reply.ok) initError.value = reply.error ?? '生成纲领失败，请重试';
    } catch (cause) {
      if (navigation === origin) initError.value = cause instanceof Error ? cause.message : '生成纲领失败，请重试';
    } finally {
      if (navigation === origin) initBusy.value = false;
    }
  }

  /** 确认纲领并创建项目：成功后会话挂入新项目。 */
  async function confirmCharter(): Promise<void> {
    const origin = navigation;
    initBusy.value = true;
    try {
      const id = await ensureSession();
      const reply = await rpc.call('project.init.confirm', { sessionId: id });
      if (navigation !== origin) return;
      await refreshSession();
      if (navigation !== origin) return;
      if (!reply.ok) {
        initError.value = reply.error ?? '创建项目失败，请重试';
        return;
      }
      // 项目创建会新增注册工作区与会话归属：刷新侧栏会话列表与工作区列表
      const workspace = (reply.result as { workspace?: { id?: unknown } } | undefined)?.workspace;
      if (typeof workspace?.id === 'string' && workspace.id) {
        selectSessionWorkspace(workspace.id);
      }
      await loadHistory(historyQuery.value);
      await refreshWorkspaces();
    } catch (cause) {
      if (navigation === origin) initError.value = cause instanceof Error ? cause.message : '创建项目失败，请重试';
    } finally {
      if (navigation === origin) initBusy.value = false;
    }
  }

  /** 更早消息分页：hasEarlier 为真时可按 previousMessageSequence 继续前插。 */
  const hasEarlier = ref(false);
  const previousMessageSequence = ref<number | null>(null);
  const loadingEarlier = ref(false);

  /** —— 会话轮次事件流：服务端增量推送，替代轮询 —— */

  let turnSubscription: AbortController | null = null;
  let turnSubscriptionGeneration = 0;
  let subscribedTurnSessionId: string | null = null;
  let turnCursor = 0;
  let lastTurnEventAt = 0;
  /** 流式占位消息：messageId → 已拼接的增量（按轮次清理） */
  const streamingParts = new Map<string, { reasoning: string; text: string }>();

  function nowTime(): string {
    return new Date().toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
  }

  /** 轮次事件流是否健康：已订阅且近期有事件，否则调用方退回轮询。 */
  function turnStreamHealthy(): boolean {
    return subscribedTurnSessionId === sessionId.value && Date.now() - lastTurnEventAt < 5000;
  }

  /** 增量事件：把 delta 合并进本轮的流式占位消息。 */
  function applyStreamDelta(event: Record<string, unknown>): void {
    const id = typeof event.messageId === 'string' ? event.messageId : '';
    const delta = typeof event.delta === 'string' ? event.delta : '';
    if (!id || !delta) return;
    const parts = streamingParts.get(id) ?? { reasoning: '', text: '' };
    if (event.kind === 'reasoning') parts.reasoning += delta;
    else parts.text += delta;
    streamingParts.set(id, parts);
    const parsed = splitThinkingEnvelope(parts.text);
    const reasoning = [parts.reasoning, parsed.reasoning].filter(Boolean).join('\n');
    const row: ChatMsg = {
      id,
      type: 'agent',
      text: parsed.text,
      ...(reasoning ? { reasoning } : {}),
      time: nowTime(),
    };
    const index = messages.value.findIndex((message) => message.id === id);
    messages.value = index >= 0 ? messages.value.map((item, at) => (at === index ? row : item)) : [...messages.value, row];
  }

  /** 权威消息：按 id 就地更新或追加；正文落库后清掉本轮流式占位。 */
  function applyServerMessage(message: SessionServerMessage): void {
    if (!message || typeof message.id !== 'string') return;
    if (message.kind === 'assistant' || message.kind === 'reasoning') {
      if (streamingParts.size > 0) {
        messages.value = messages.value.filter((item) => !streamingParts.has(item.id));
        streamingParts.clear();
      }
    }
    const projected = projectServerMessage(message);
    const index = messages.value.findIndex((item) => item.id === projected.id);
    messages.value = index >= 0 ? messages.value.map((item, at) => (at === index ? projected : item)) : [...messages.value, projected];
  }

  /**
   * 服务端消息合并：按 id 就地替换，保留分页加载的更早消息；
   * 乐观插入的用户消息在服务端回显后按文本去重，并按服务端序号保序。
   */
  function mergeServerMessages(current: ChatMsg[], incoming: ChatMsg[]): ChatMsg[] {
    if (incoming.length === 0) return current;
    const byId = new Map(incoming.map((message) => [message.id, message]));
    const echoedUserTexts = new Set(incoming.filter((message) => message.type === 'user').map((message) => message.text));
    const seen = new Set<string>();
    const merged: ChatMsg[] = [];
    for (const message of current) {
      if (message.type === 'user' && message.id.startsWith('u-') && echoedUserTexts.has(message.text)) continue;
      const replacement = byId.get(message.id);
      if (replacement) {
        seen.add(message.id);
        merged.push(replacement);
        continue;
      }
      merged.push(message);
    }
    for (const message of incoming) if (!seen.has(message.id)) merged.push(message);
    // 有服务端序号的按序号排序；本地乐观/流式占位保持原有相对位置排在后面
    const withSequence = merged.filter((message) => typeof message.sequence === 'number');
    const withoutSequence = merged.filter((message) => typeof message.sequence !== 'number');
    if (withSequence.length === 0) return merged;
    withSequence.sort((a, b) => (a.sequence as number) - (b.sequence as number));
    return [...withSequence, ...withoutSequence];
  }

  /** 订阅会话轮次流：断连后自动重连并按游标续传。 */
  async function subscribeTurn(id: string): Promise<void> {
    const generation = ++turnSubscriptionGeneration;
    turnSubscription?.abort();
    const controller = new AbortController();
    turnSubscription = controller;
    subscribedTurnSessionId = id;
    turnCursor = 0;
    for (;;) {
      if (controller.signal.aborted || generation !== turnSubscriptionGeneration || sessionId.value !== id) return;
      try {
        await rpc.streamRaw(
          'agent.turn.stream',
          { sessionId: id, afterSequence: turnCursor },
          (event) => {
            if (generation !== turnSubscriptionGeneration || sessionId.value !== id) return;
            lastTurnEventAt = Date.now();
            if (typeof event.sequence === 'number') turnCursor = Math.max(turnCursor, event.sequence);
            const type = typeof event.type === 'string' ? event.type : '';
            if (type === 'message_delta') {
              applyStreamDelta(event);
              return;
            }
            if (type === 'message') {
              applyServerMessage(event.message as SessionServerMessage);
              return;
            }
            if (type === 'tool' && (event.state === 'approval' || (event.state === 'ok' && ['document', 'write', 'command'].includes(String(event.name))))) {
              void refreshSession();
              return;
            }
            if (type === 'turn_state') {
              const running = event.running === true;
              typing.value = running;
              if (!running) {
                messages.value = messages.value.filter((item) => !streamingParts.has(item.id));
                streamingParts.clear();
                void refreshSession();
              }
              return;
            }
            if (type === 'reconnect_required') {
              turnCursor = 0;
              void refreshSession();
            }
          },
          { signal: controller.signal },
        );
      } catch {
        // 断连后进入重连等待
      }
      if (controller.signal.aborted || generation !== turnSubscriptionGeneration || sessionId.value !== id) return;
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await refreshSession();
    }
  }

  /** 会话切换时建立轮次流订阅（同一会话只订阅一次）。 */
  function ensureTurnSubscription(id: string): void {
    if (subscribedTurnSessionId === id) return;
    void subscribeTurn(id);
  }

  let snapshotRequest = 0;
  /** 拉取共享会话快照：最新一页消息、计划版本、审批与运行状态。 */
  async function refreshSession(): Promise<void> {
    const origin = navigation;
    const requestedSessionId = sessionId.value;
    if (!requestedSessionId) return;
    const request = ++snapshotRequest;
    const reply = await rpc.call('agent.session.get', { sessionId: requestedSessionId, tail: true, limit: 200 });
    if (origin !== navigation || sessionId.value !== requestedSessionId || request !== snapshotRequest) return;
    if (!reply.ok) {
      rpcStatus.value = 'offline';
      disconnectedAt.value = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      return;
    }
    rpcStatus.value = 'online';
    lastSyncedAt.value = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const view = reply.result as unknown as SessionViewReply;
    applySessionView(view);
    if (view.session.id !== sessionId.value) return;
    hasEarlier.value = view.hasEarlier === true;
    previousMessageSequence.value = typeof view.previousMessageSequence === 'number' ? view.previousMessageSequence : null;
  }

  /** 加载更早一页：按游标前插并按 id 去重；失败保留既有消息并留下真实错误。 */
  async function loadEarlier(): Promise<boolean> {
    const cursor = previousMessageSequence.value;
    if (!sessionId.value || loadingEarlier.value || !hasEarlier.value || cursor === null) return false;
    const origin = navigation;
    loadingEarlier.value = true;
    try {
      const reply = await rpc.call('agent.session.get', { sessionId: sessionId.value, beforeSequence: cursor, limit: 200 });
      if (origin !== navigation) return false;
      if (!reply.ok) throw new Error(reply.error ?? '加载更早消息失败');
      const view = reply.result as unknown as SessionViewReply;
      if (view.session.id !== sessionId.value) return false;
      const known = new Set(messages.value.map((message) => message.id));
      const older = (view.messages ?? []).map(projectServerMessage).filter((message) => !known.has(message.id));
      if (older.length > 0) messages.value = [...older, ...messages.value];
      hasEarlier.value = view.hasEarlier === true;
      previousMessageSequence.value = typeof view.previousMessageSequence === 'number' ? view.previousMessageSequence : null;
      return older.length > 0;
    } catch (cause) {
      messages.value = [...messages.value, {
        id: `status-earlier-${Date.now()}`,
        type: 'status',
        text: `加载更早消息失败：${cause instanceof Error ? cause.message : String(cause)}`,
        time: new Date().toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' }),
      }];
      return false;
    } finally {
      loadingEarlier.value = false;
    }
  }

  /** 历史会话列表：会话按运行时注册的工作区分组，支持关键词搜索；失败时显示错误态。 */
  let historyRequest = 0;
  async function loadHistory(query = historyQuery.value): Promise<void> {
    const req = ++historyRequest;
    historyBusy.value = true;
    const reply = await rpc.call('agent.session.list', {
      ...(query.trim() ? { query: query.trim() } : {}),
      limit: 200,
    });
    if (req !== historyRequest) return;
    historyBusy.value = false;
    if (!reply.ok) {
      historyError.value = reply.error ?? '历史会话不可用';
      historySessions.value = [];
      historyWorkspaces.value = [];
      historyUnassigned.value = 0;
      return;
    }
    const result = reply.result as
      | { sessions?: HistorySession[]; workspaces?: HistoryWorkspace[]; unassigned?: number }
      | undefined;
    historyError.value = '';
    historySessions.value = result?.sessions ?? [];
    historyWorkspaces.value = result?.workspaces ?? [];
    historyUnassigned.value = result?.unassigned ?? 0;
  }

  /** 会话行操作：重命名（session.ops.rename）。 */
  async function renameSession(target: string, title: string): Promise<boolean> {
    const reply = await rpc.call('session.ops.rename', { sessionId: target, title: title.trim() });
    if (!reply.ok) {
      opsError.value = reply.error ?? '会话重命名失败';
      return false;
    }
    opsError.value = '';
    return true;
  }

  /** 会话行操作：分叉（session.ops.fork），成功返回新会话标识。 */
  async function forkSession(target: string, messageId?: string): Promise<string | null> {
    const reply = await rpc.call('session.ops.fork', {
      sessionId: target,
      ...(messageId ? { messageId } : {}),
    });
    if (!reply.ok) {
      opsError.value = reply.error ?? '会话分叉失败';
      return null;
    }
    const id = (reply.result as { session?: { id?: string } } | undefined)?.session?.id;
    if (!id) {
      opsError.value = '会话分叉失败：返回缺少会话标识';
      return null;
    }
    opsError.value = '';
    return id;
  }

  async function deleteSession(target: string): Promise<string> {
    const reply = await rpc.call('agent.session.delete', { sessionId: target });
    if (!reply.ok) return reply.error || '删除会话失败，请稍后再试';
    opsError.value = '';
    delete composers.value[target];
    if (sessionId.value === target) startNewSession();
    saveUI({ composers: composers.value, sessionId: sessionId.value ?? '' });
    await flushUI();
    historySessions.value = historySessions.value.filter(row => row.id !== target);
    archivedSessions.value = archivedSessions.value.filter(row => row.id !== target);
    searchResults.value = searchResults.value.filter(row => row.sessionId !== target);
    return '';
  }

  /** 会话行操作：归档（session.ops.archive）。 */
  async function archiveSession(target: string): Promise<boolean> {
    const reply = await rpc.call('session.ops.archive', { sessionId: target });
    if (!reply.ok) {
      opsError.value = reply.error ?? '会话归档失败';
      return false;
    }
    opsError.value = '';
    return true;
  }

  /** 归档视图行操作：恢复（session.ops.restore）。 */
  async function restoreSession(target: string): Promise<boolean> {
    const reply = await rpc.call('session.ops.restore', { sessionId: target });
    if (!reply.ok) {
      opsError.value = reply.error ?? '会话恢复失败';
      return false;
    }
    opsError.value = '';
    return true;
  }

  /** 已归档会话列表（session.ops.archived）：归档视图数据源。 */
  async function loadArchived(limit = 100): Promise<boolean> {
    archivedBusy.value = true;
    const reply = await rpc.call('session.ops.archived', { limit });
    archivedBusy.value = false;
    if (!reply.ok) {
      opsError.value = reply.error ?? '已归档会话不可用';
      archivedSessions.value = [];
      return false;
    }
    opsError.value = '';
    archivedSessions.value = (reply.result as { sessions?: HistorySession[] } | undefined)?.sessions ?? [];
    return true;
  }

  /** 内容搜索（session.ops.search）：标题命中 snippet 为空串，消息命中返回命中片段。 */
  async function searchSessions(query: string, limit = 50): Promise<boolean> {
    const trimmed = query.trim();
    if (!trimmed) return true;
    searchBusy.value = true;
    const reply = await rpc.call('session.ops.search', { query: trimmed, limit });
    searchBusy.value = false;
    if (!reply.ok) {
      opsError.value = reply.error ?? '会话搜索不可用';
      searchResults.value = [];
      return false;
    }
    opsError.value = '';
    searchResults.value = (reply.result as { items?: SessionSearchHit[] } | undefined)?.items ?? [];
    return true;
  }

  /** 运行时注册的工作区；会话创建时归属到选中的工作区。 */
  const runtimeWorkspaces = ref<HistoryWorkspace[]>([]);
  const sessionWorkspaceId = ref<string | null>(null);

  /** 切换 agent 预设：已有会话经 RPC 立即生效，新会话记在本地选择上。 */
  async function choosePreset(presetId: string): Promise<void> {
    selectedPresetId.value = presetId;
    if (!sessionId.value) return;
    const reply = await rpc.call('agent.session.preset', { sessionId: sessionId.value, presetId });
    if (reply.ok) {
      sessionPresetId.value = presetId;
      await refreshSession();
    } else {
      historyError.value = reply.error ?? '预设切换失败';
    }
  }

  /** 切换访问模式：已有会话经 RPC 立即生效，新会话记在本地选择上。 */
  async function chooseAccessMode(accessMode: 'readonly' | 'workspace-write'): Promise<void> {
    selectedAccessMode.value = accessMode;
    if (!sessionId.value) return;
    const reply = await rpc.call('agent.session.access', { sessionId: sessionId.value, accessMode });
    if (reply.ok) {
      sessionAccessMode.value = accessMode;
      await refreshSession();
    } else {
      historyError.value = reply.error ?? '访问模式切换失败';
    }
  }

  function isSandbox(value: unknown): value is PermissionSandbox {
    return value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access';
  }

  function isApproval(value: unknown): value is PermissionApproval {
    return value === 'ask' || value === 'never';
  }

  /** permission 回包解析：sandbox 与 approval 缺一不可，presets 只保留字段齐全的项。 */
  function parsePermission(value: unknown): SessionPermissionView | null {
    if (!value || typeof value !== 'object') return null;
    const raw = value as { sandbox?: unknown; approval?: unknown; presets?: unknown };
    if (!isSandbox(raw.sandbox) || !isApproval(raw.approval)) return null;
    const presets = Array.isArray(raw.presets)
      ? raw.presets.flatMap((item): PermissionPreset[] => {
        if (!item || typeof item !== 'object') return [];
        const preset = item as { id?: unknown; label?: unknown; description?: unknown };
        if (!isSandbox(preset.id) || typeof preset.label !== 'string' || !preset.label) return [];
        return [{ id: preset.id, label: preset.label, description: typeof preset.description === 'string' ? preset.description : '' }];
      })
      : [];
    return { sandbox: raw.sandbox, approval: raw.approval, presets };
  }

  /** 读取会话权限：RPC 失败或字段不全时保持 null，不合成权限状态。 */
  async function loadPermission(): Promise<void> {
    const id = sessionId.value;
    permissionSessionId = id;
    if (!id) {
      permission.value = null;
      return;
    }
    const reply = await rpc.call('permission.get', { sessionId: id });
    if (sessionId.value !== id) return;
    permission.value = reply.ok ? parsePermission(reply.result) : null;
  }

  /** permission.set 不可用时的回退档位：只读与工作区内修改经既有访问模式生效。 */
  function accessModeOf(sandbox: PermissionSandbox | undefined): 'readonly' | 'workspace-write' | null {
    if (sandbox === 'read-only') return 'readonly';
    if (sandbox === 'workspace-write') return 'workspace-write';
    return null;
  }

  /**
   * 切换会话权限：优先 permission.set；该 RPC 不可用时回退到 agent.session.access，
   * 保持只读与工作区内修改两档可用，其余选择保留原状并记录真实错误。
   */
  async function setPermission(input: { sandbox?: PermissionSandbox; approval?: PermissionApproval }): Promise<void> {
    const id = sessionId.value;
    const fallback = input.approval === undefined ? accessModeOf(input.sandbox) : null;
    if (!id) {
      // 新会话：三档沙箱都记录，首次创建会话时随访问模式生效
      if (input.sandbox) selectedSandbox.value = input.sandbox;
      if (fallback) selectedAccessMode.value = fallback;
      return;
    }
    const reply = await rpc.call('permission.set', { sessionId: id, ...input });
    if (sessionId.value !== id) return;
    if (reply.ok) {
      const applied = parsePermission((reply.result as { permission?: unknown } | undefined)?.permission);
      if (applied) {
        permission.value = { ...applied, presets: applied.presets.length ? applied.presets : permission.value?.presets ?? [] };
      } else {
        await loadPermission();
      }
      await refreshSession();
      return;
    }
    if (!fallback) {
      historyError.value = reply.error ?? '权限切换失败';
      return;
    }
    // 交回既有访问模式，界面按访问模式显示当前沙箱
    permission.value = null;
    await chooseAccessMode(fallback);
  }

  /** 暂存附件或上下文条目（发送时随消息提交）。 */
  function attachPath(path: string, kind: 'file' | 'dir' = 'file'): void {
    const trimmed = path.trim();
    if (!trimmed) return;
    if (pendingAttachments.value.some((item) => item.path === trimmed)) return;
    const name = trimmed.split(/[\\/]/).pop() ?? trimmed;
    pendingAttachments.value = [...pendingAttachments.value, { path: trimmed, name, kind }];
  }

  function removeAttachment(path: string): void {
    pendingAttachments.value = pendingAttachments.value.filter((item) => item.path !== path);
  }

  function clearAttachments(): void {
    pendingAttachments.value = [];
  }

  /** 列出主机目录一层子项（workspace.list_dir）。 */
  /** 在父目录下新建文件夹（workspace.mkdir）；成功返回新目录路径。 */
  async function createDirectory(parent: string, name: string): Promise<string | null> {
    const reply = await rpc.call('workspace.mkdir', { path: parent, name });
    if (!reply.ok) {
      opsError.value = reply.error ?? '新建文件夹失败';
      return null;
    }
    opsError.value = '';
    return (reply.result as { path?: string } | undefined)?.path ?? null;
  }

  async function listDirectory(path: string): Promise<Array<{ name: string; kind: 'dir' | 'file' }> | null> {
    const reply = await rpc.call('workspace.list_dir', { path });
    if (!reply.ok) return null;
    const entries = (reply.result as { entries?: Array<{ name: string; kind: 'dir' | 'file' }> } | undefined)?.entries;
    return entries ?? null;
  }

  /** 拉取可用 agent 预设（真实 RPC）。 */
  async function refreshPresets(): Promise<void> {
    const reply = await rpc.call('agent.preset.list', {});
    const result = reply.result as { presets?: AgentPresetOption[]; default?: string } | undefined;
    agentPresets.value = result?.presets ?? [];
    if (result?.default && !agentPresets.value.some((preset) => preset.id === selectedPresetId.value)) {
      selectedPresetId.value = result.default;
    }
  }

  /** 拉取运行时工作区注册表（工作区 = 主机上的真实目录）。 */
  async function refreshWorkspaces(): Promise<void> {
    const reply = await rpc.call('workspace.list', {});
    const items = (reply.result as { items?: Array<{ id: string; name: string; path: string }> } | undefined)?.items;
    runtimeWorkspaces.value = (items ?? []).map((item) => ({ id: item.id, name: item.name, path: item.path, sessions: 0 }));
    if (!sessionWorkspaceId.value && runtimeWorkspaces.value.length > 0) {
      sessionWorkspaceId.value = runtimeWorkspaces.value[0]!.id;
    }
  }

  /** 注册主机上已存在的工作区目录（真实 RPC，成功后刷新注册表）。 */
  async function addRuntimeWorkspace(folderPath: string): Promise<boolean> {
    const reply = await rpc.call('workspace.add', { path: folderPath.trim() });
    if (!reply.ok) {
      historyError.value = reply.error ?? '工作区注册失败';
      return false;
    }
    historyError.value = '';
    const added = reply.result as { id?: unknown } | undefined;
    if (typeof added?.id === 'string' && added.id) {
      selectSessionWorkspace(added.id);
    }
    await refreshWorkspaces();
    await loadHistory();
    return true;
  }

  /** 在指定主机目录创建并注册新工作区。路径由用户在目录浏览器中选择。 */
  async function createRuntimeWorkspace(name: string, folderPath: string): Promise<boolean> {
    const cleanName = name.trim();
    const basePath = folderPath.trim().replace(/[\\/]+$/, '');
    const separator = folderPath.includes('\\') ? '\\' : '/';
    const reply = await rpc.call('workspace.create', { name: cleanName, path: `${basePath}${separator}${cleanName}` });
    if (!reply.ok) {
      historyError.value = reply.error ?? '工作区创建失败';
      return false;
    }
    historyError.value = '';
    const created = reply.result as { id?: unknown } | undefined;
    if (typeof created?.id === 'string' && created.id) selectSessionWorkspace(created.id);
    await refreshWorkspaces();
    await loadHistory();
    return true;
  }

  /** 工作区行操作：重命名注册名（workspace.ops.rename），磁盘目录不动。 */
  async function renameRuntimeWorkspace(workspaceId: string, name: string): Promise<boolean> {
    const reply = await rpc.call('workspace.ops.rename', { workspaceId, name: name.trim() });
    if (!reply.ok) {
      opsError.value = reply.error ?? '工作区重命名失败';
      return false;
    }
    opsError.value = '';
    await refreshWorkspaces();
    return true;
  }

  /** 目录浏览（workspace.ops.browse）：只列一层子目录，供添加工作区选择。 */
  async function browseDirectories(target?: string): Promise<{
    path: string;
    parent: string | null;
    roots: Array<{ name: string; path: string }>;
    entries: Array<{ name: string; path: string; kind: 'directory' }>;
  } | null> {
    const reply = await rpc.call('workspace.ops.browse', target ? { path: target } : {});
    if (!reply.ok) {
      opsError.value = reply.error ?? '目录浏览失败';
      return null;
    }
    const payload = reply.result as
      | { path?: string; parent?: string | null; roots?: Array<{ name: string; path: string }>; entries?: Array<{ name: string; path: string; kind: 'directory' }> }
      | undefined;
    if (typeof payload?.path !== 'string') {
      opsError.value = '目录浏览失败：返回缺少路径';
      return null;
    }
    opsError.value = '';
    return {
      path: payload.path,
      parent: typeof payload.parent === 'string' ? payload.parent : null,
      roots: payload.roots ?? [],
      entries: payload.entries ?? [],
    };
  }

  /** 工作区行操作：只从注册表注销（workspace.ops.remove），磁盘目录与该目录下的会话保留。 */
  async function removeRuntimeWorkspace(workspaceId: string): Promise<boolean> {
    const reply = await rpc.call('workspace.ops.remove', { workspaceId });
    if (!reply.ok) {
      opsError.value = reply.error ?? '工作区移除失败';
      return false;
    }
    opsError.value = '';
    if (sessionWorkspaceId.value === workspaceId) sessionWorkspaceId.value = null;
    await refreshWorkspaces();
    return true;
  }

  function selectSessionWorkspace(id: string | null): void {
    sessionWorkspaceId.value = id;
  }

  function resetRunProjection(): void {
    runSubscriptionGeneration += 1;
    runSubscription?.abort();
    runSubscription = null;
    subscribedRunId = null;
    runEvents.value = [];
    eventCursor.value = 0;
    lastSyncedAt.value = null;
    sessionRun.value = null;
    artifactRefs.value = [];
    sessionArtifacts.value = [];
    // 会话切换：轮次流与运行投影一起重置，避免旧会话事件落到新会话
    turnSubscriptionGeneration += 1;
    turnSubscription?.abort();
    turnSubscription = null;
    subscribedTurnSessionId = null;
    turnCursor = 0;
    lastTurnEventAt = 0;
    streamingParts.clear();
    typing.value = false;
  }

  /** 打开历史会话：载入真实消息与运行状态，之后的补充信息继续写入同一会话。 */
  function leaveComposer() {
    navigation++;
    creatingSession = null;
    sendInFlight = 0;
    sessionAccessMode.value = null;
    initError.value = '';
    initBusy.value = false;
    cancelBusy.value = false;
    reviewBusy.value = false;
    sessionInit.value = null;
    planFeedback.value = '';
    activeTaskTitle.value = '';
    artifactView.value = null;
    hasEarlier.value = false;
    previousMessageSequence.value = null;
    permission.value = null;
    permissionSessionId = null;
  }

  async function openSession(id: string): Promise<boolean> {
    leaveComposer();
    resetRunProjection();
    sessionTeamId.value = null;
    sessionPlan.value = null;
    sessionApproval.value = null;
    sessionStats.value = null;
    pendingClarification.value = [];
    messages.value = [];
    const origin = navigation;
    sessionId.value = id;
    await refreshSession();
    if (origin !== navigation || sessionId.value !== id || rpcStatus.value === 'offline') return false;
    saveUI({ sessionId: id });
    return true;
  }

  /** 开始新会话：不写入服务端，首次发送时创建。 */
  function startNewSession(): void {
    leaveComposer();
    resetRunProjection();
    sessionId.value = null;
    sessionTeamId.value = null;
    sessionPresetId.value = null;
    permission.value = null;
    permissionSessionId = null;
    sessionPlan.value = null;
    sessionApproval.value = null;
    sessionRun.value = null;
    sessionStats.value = null;
    sessionInit.value = null;
    pendingClarification.value = [];
    artifactRefs.value = [];
    sessionArtifacts.value = [];
    messages.value = [];
    activeTaskTitle.value = '';
    saveUI({ sessionId: '' });
  }

  /**
   * 等待后台处理产出：优先由轮次事件流推送增量与轮次状态；
   * 事件流不可用（未订阅或长时间无事件）时退回轮询补读。
   */
  async function waitForSessionUpdate(previousCount: number, timeoutMs = 60_000): Promise<void> {
    const origin = navigation;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (origin !== navigation) return;
      const produced = messages.value.length > previousCount;
      // typing 可能来自发送时的乐观置位：只有收到过轮次事件才算"运行中"
      const turnRunning = typing.value && Date.now() - lastTurnEventAt < 5000;
      const settled = produced || turnRunning || sessionPlan.value !== null || pendingClarification.value.length > 0;
      if (settled) return;
      if (Date.now() > deadline) return;
      if (!turnStreamHealthy()) await refreshSession();
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  /** 计划审阅：批准或提交修订反馈，版本随计划变化。 */
  async function reviewPlan(decision: 'approve' | 'revise'): Promise<boolean> {
    if (!sessionPlan.value || !sessionApproval.value || !sessionTeamId.value) return false;
    const origin = navigation;
    reviewBusy.value = true;
    try {
      const reply = await rpc.call('swarm.plan.review', {
        teamId: sessionTeamId.value,
        planId: sessionPlan.value.id,
        version: sessionPlan.value.version,
        decision,
        feedback: planFeedback.value.trim(),
        clientRequestId: `review-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      });
      if (origin !== navigation) return reply.ok;
      if (!reply.ok) throw new Error(reply.error ?? '计划审阅失败');
      planFeedback.value = '';
      await refreshSession();
      return true;
    } catch (cause) {
      messages.value = [...messages.value, {
        id: `status-review-${Date.now()}`,
        type: 'status',
        text: `计划审阅失败：${cause instanceof Error ? cause.message : String(cause)}`,
        time: new Date().toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' }),
      }];
      return false;
    } finally {
      reviewBusy.value = false;
    }
  }

  async function sendMessage(text: string) {
    const t = text.trim();
    if (!t) return;
    const now = () => new Date().toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
    const origin = navigation;
    const source = composeKey();
    const files = pendingAttachments.value;
    const attachments = files.map(item => ({ path: item.path }));
    const wasRunning = typing.value;
    initError.value = '';
    let accepted = false;
    let target = sessionId.value;
    pendingAttachments.value = [];
    if (!target) activeTaskTitle.value = t;
    const optimisticId = `u-${Date.now()}-${sendInFlight}`;
    messages.value = [...messages.value, { id: optimisticId, type: 'user', text: t, time: now() }];
    sendInFlight += 1;
    typing.value = true;
    const previousCount = messages.value.length;
    try {
      const id = await ensureSession();
      target = id;
      const sent = await rpc.call('agent.message.send', {
        sessionId: id,
        text: t,
        clientRequestId: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        ...(attachments.length > 0 ? { attachments } : {}),
      });
      if (!sent.ok) throw new Error(sent.error ?? '消息发送失败');
      if ((sent.result as { kind?: string })?.kind === 'status') throw new Error('消息未被接受，请查看会话提示');
      accepted = true;
      void loadHistory();
      if (navigation !== origin) return;
      if (wasRunning) { await refreshSession(); return; }
      await waitForSessionUpdate(previousCount);
      if (navigation !== origin) return;
      if (messages.value.length <= previousCount && !typing.value && !sessionPlan.value && pendingClarification.value.length === 0) {
        messages.value = [...messages.value, {
          id: `status-wait-${Date.now()}`,
          type: 'status',
          text: '会话已接收消息，后台仍在处理；可继续追加补充信息。',
          time: now(),
        }];
      }
    } catch (cause) {
      if (accepted) return;
      const saved = composerOf(target ?? source);
      saved.text = [t, saved.text].filter(Boolean).join('\n');
      saved.attachments = [...files, ...saved.attachments];
      if (navigation !== origin) return;
      messages.value = [...messages.value.filter(message => message.id !== optimisticId), {
        id: `a-${Date.now()}`,
        type: 'status',
        text: `发送失败：${cause instanceof Error ? cause.message : String(cause)}`,
        time: now(),
      }];
    } finally {
      if (navigation === origin) {
        sendInFlight = Math.max(0, sendInFlight - 1);
        typing.value = sendInFlight > 0 || ((accepted || wasRunning) && typing.value && turnStreamHealthy());
      }
    }
  }

  /** 停止生成：中止本轮模型调用，运行时写入真实停止状态后刷新会话。 */
  async function cancelTurn(): Promise<void> {
    const id = sessionId.value;
    const origin = navigation;
    if (!id || cancelBusy.value) return;
    cancelBusy.value = true;
    try {
      const reply = await rpc.call('agent.session.cancel', { sessionId: id });
      if (navigation !== origin) return;
      if (!reply.ok) throw new Error(reply.error ?? '停止生成失败');
      await refreshSession();
    } catch (cause) {
      messages.value = [...messages.value, {
        id: `status-cancel-${Date.now()}`,
        type: 'status',
        text: `停止失败：${cause instanceof Error ? cause.message : String(cause)}`,
        time: new Date().toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' }),
      }];
    } finally {
      if (navigation === origin) cancelBusy.value = false;
    }
  }

  function openTask(title: string, wfId?: string) {
    activeTaskTitle.value = title;
    if (wfId) openWorkflow(wfId, title);
  }

  /** 新建一个空研究任务会话 */
  function newTask() {
    activeTaskTitle.value = '新研究任务';
    viewMode.value = 'chat';
    messages.value = [
      {
        id: `nu-${Date.now()}`,
        type: 'user',
        text: '新研究任务',
        time: new Date().toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' }),
      },
    ];
  }

  function toggleTodo(id: string) {
    todos.value = todos.value.map((t) => (t.id === id ? { ...t, done: !t.done } : t));
  }

  /** 画布编辑后写回当前工作流草稿 */
  function saveActive() {
    const id = activeWfId.value;
    if (!id || !workflows.value[id]) return;
    workflows.value[id].nodes = nodes.value;
    workflows.value[id].edges = edges.value;
  }

  /** 在画布新增节点（拖入 / 面板添加） */
  function addCanvasNode(payload: {
    kind: 'session' | 'component' | 'data';
    title?: string;
    role?: string;
    service?: string;
    position: { x: number; y: number };
  }) {
    const id = `n-${payload.kind}-${Date.now()}`;
    let data: FlowNodeData;
    if (payload.kind === 'session') {
      data = {
        id,
        kind: 'session',
        title: payload.title ?? '探索者',
        subtitle: '会话节点',
        lifecycle: 'mounted',
        role: (payload.role as FlowNodeData['role']) ?? 'explorer',
        sessionStatus: 'idle',
        ports: [
          { id: `${id}:in`, direction: 'in', label: 'stdin', kind: 'event' },
          { id: `${id}:out`, direction: 'out', label: 'stdout', kind: 'event' },
        ],
        logs: ['[会话] 等待输入'],
      };
    } else if (payload.kind === 'component') {
      data = {
        id,
        kind: 'component',
        title: payload.title ?? 'new-capability',
        subtitle: `服务 ${payload.service ?? '—'}`,
        lifecycle: 'unmounted',
        service: payload.service ?? 'kb.engine',
        methods: ['run'],
        ports: [
          { id: `${id}:in`, direction: 'in', label: 'stdin', kind: 'text' },
          { id: `${id}:out`, direction: 'out', label: 'stdout', kind: 'data' },
        ],
        logs: ['[组件] 已拖入画布，挂载后可用'],
      };
    } else {
      data = {
        id,
        kind: 'data',
        title: payload.title ?? '数据产物',
        subtitle: 'data',
        lifecycle: 'mounted',
        value: '',
        ports: [
          { id: `${id}:in`, direction: 'in', label: 'stdin', kind: 'data' },
          { id: `${id}:out`, direction: 'out', label: 'stdout', kind: 'data' },
        ],
      };
    }
    const node = makeNode({ id, type: payload.kind, position: payload.position, data });
    nodes.value = [...nodes.value, node];
    selectNode(id);
    saveActive();
    return id;
  }

  function removeNode(nodeId: string) {
    nodes.value = nodes.value.filter((n) => (n as { id: string }).id !== nodeId);
    edges.value = edges.value.filter((e) => {
      const ed = e as { source: string; target: string };
      return ed.source !== nodeId && ed.target !== nodeId;
    });
    if (selectedNodeId.value === nodeId) selectedNodeId.value = null;
    saveActive();
  }

  function addEdge(e: { source: string; target: string; label?: string }) {
    if (!e.source || !e.target) return;
    edges.value = [...edges.value, styledEdge(e.source, e.target, e.label)];
    saveActive();
  }

  function removeEdge(edgeId: string) {
    edges.value = edges.value.filter((e) => (e as { id: string }).id !== edgeId);
    if (selectedEdgeId.value === edgeId) selectedEdgeId.value = null;
    saveActive();
  }

  function setNodeLifecycle(nodeId: string, lifecycle: Lifecycle) {
    nodes.value = nodes.value.map((raw) => {
      const n = raw as { id: string; data: FlowNodeData };
      if (n.id !== nodeId) return raw;
      return { ...n, data: { ...n.data, lifecycle } };
    });
    saveActive();
  }

  function toggleNodeLifecycle(nodeId: string) {
    const target = nodes.value.find((raw) => (raw as { id: string }).id === nodeId) as { data: FlowNodeData } | undefined;
    if (!target) return;
    const next: Lifecycle = target.data.lifecycle === 'mounted' ? 'unmounted' : 'mounted';
    setNodeLifecycle(nodeId, next);
  }

  async function mountCapability(name: string) {
    const r = await rpc.call('capability.mount', { name });
    if (!r.ok) return;
    if (snapshot.value) {
      snapshot.value = { ...snapshot.value, mounted: [...snapshot.value.mounted, name] };
    }
    nodes.value = nodes.value.map((raw) => {
      const n = raw as { id: string; data: FlowNodeData };
      if (n.data.kind === 'component' && n.data.title === name) {
        return { ...n, data: { ...n.data, lifecycle: 'mounted' as const } };
      }
      return raw;
    });
    saveActive();
  }

  async function unmountCapability(name: string) {
    const r = await rpc.call('capability.unmount', { name });
    if (!r.ok) return;
    if (snapshot.value) {
      snapshot.value = { ...snapshot.value, mounted: snapshot.value.mounted.filter((m) => m !== name) };
    }
    nodes.value = nodes.value.map((raw) => {
      const n = raw as { id: string; data: FlowNodeData };
      if (n.data.kind === 'component' && n.data.title === name) {
        return { ...n, data: { ...n.data, lifecycle: 'unmounted' as const } };
      }
      return raw;
    });
    saveActive();
  }

  async function createTeam(goal: string) {
    const r = await rpc.call('swarm.create_team', { goal });
    const team = (r.result as { team?: { id?: string } } | undefined)?.team;
    return team?.id ?? null;
  }

  /** 触发蜂群闭环并返回真实结论与评分（swarm.dispatch 的 TeamRunSummary）。 */
  async function dispatch(teamId: string): Promise<{ verdict: string; score: number | null }> {
    const reply = await rpc.call('swarm.dispatch', { teamId });
    const summary = (reply.result ?? {}) as { verdict?: unknown; score?: unknown };
    return {
      verdict: typeof summary.verdict === 'string' ? summary.verdict : 'unknown',
      score: typeof summary.score === 'number' ? summary.score : null,
    };
  }

  async function ping() {
    const ok = await rpc.ping();
    rpcStatus.value = ok ? 'online' : 'offline';
    return ok;
  }

  function buildWorkspacesFromRuntime(s: RuntimeSnapshot): Workspace[] {
    const sessionNodes: Workspace['children'] = s.teams.map((t) => ({
      id: t.id,
      name: t.goal,
      kind: 'group' as const,
      status: t.status as never,
      children: s.tasks
        .filter((task) => task.teamId === t.id)
        .map((task) => ({
          id: task.id,
          name: `${task.role[0].toUpperCase()}${task.role.slice(1)} 会话`,
          kind: 'session' as const,
          status: task.status as never,
          workflowId: `wf-${t.id}`,
        })),
    }));
    return [
      { id: 'ws-projects', name: '项目工作区', kind: 'project', children: sessionNodes },
      {
        id: 'ws-runtime',
        name: '运行时',
        kind: 'runtime',
        children: s.registered.map((c) => ({
          id: `rt-${c.name}`,
          name: c.name,
          kind: 'component' as const,
          status: s.mounted.includes(c.name) ? 'mounted' : 'unmounted',
          service: c.def.service,
        })),
      },
    ];
  }

  /** 应用持久化状态（主题/任务/待办/上下文/对话/工作流/标签/工作区），返回是否存在已保存数据 */
  function applyPersisted(saved: PersistedUI): boolean {
    if (saved.composers) composers.value = { ...saved.composers, ...composers.value };
    if (saved.theme) {
      theme.value = saved.theme;
      document.documentElement.setAttribute('data-theme', saved.theme);
    }
    if (!navigation && !sendInFlight && saved.activeTaskTitle) activeTaskTitle.value = saved.activeTaskTitle;
    if (saved.todos) todos.value = saved.todos;
    if (saved.contextUsage !== undefined) contextUsage.value = saved.contextUsage;
    if (saved.contextItems) contextItems.value = saved.contextItems;
    if (saved.viewMode) viewMode.value = saved.viewMode;
    if (!navigation && !sendInFlight && !sessionId.value && saved.sessionId) sessionId.value = saved.sessionId;
    if (saved.executionMode) executionMode.value = saved.executionMode;
    if (saved.presetId) selectedPresetId.value = saved.presetId;
    if (saved.viewOptions) viewOptions.value = { ...viewOptions.value, ...saved.viewOptions };
    if (saved.workflows && Object.keys(saved.workflows).length > 0) {
      // 从 JSON 恢复的节点/连线重新 markRaw，避免 Vue Flow 对普通对象做深响应式
      const restored: typeof workflows.value = {};
      for (const [id, wf] of Object.entries(saved.workflows)) {
        restored[id] = {
          ...wf,
          nodes: (wf.nodes ?? []).map((n) => markRaw(n as object)),
          edges: (wf.edges ?? []).map((e) => markRaw(e as object)),
        };
      }
      workflows.value = restored;
    }
    if (saved.tabs && saved.tabs.length > 0) {
      tabs.value = saved.tabs;
      const last = saved.tabs[saved.tabs.length - 1];
      if (last && last.kind === 'workflow' && workflows.value[last.refId]) {
        activeTabId.value = last.id;
        activeWfId.value = last.refId;
        applyWorkflow(workflows.value[last.refId]);
      }
    }
    return Object.keys(saved.workflows).length > 0;
  }

  /** 持久化：主题切换（同步 DOM + 写项目 store） */
  function setTheme(t: 'light' | 'dark') {
    theme.value = t;
    document.documentElement.setAttribute('data-theme', t);
    saveUI({ theme: t });
  }

  async function init() {
    // 1) 先恢复项目内已保存的 UI 状态：侧栏视图字段先读，
    //    使随后的 loadUI 把整份 web-ui 文档并入内存镜像，后续写入不丢展开态。
    await loadSidebarView();
    const saved = await loadUI();
    const restored = saved ? applyPersisted(saved) : false;

    // 2) 探测 runtime；在线时拉真数据，离线时保持空状态
    const ok = await rpc.ping();
    // 侧栏会话列表最先发起：与运行时快照、工作区、预设并行拉取，
    // 避免首屏串行等待期间列表停留在空态。
    const historyTask = ok ? loadHistory() : null;
    if (ok) {
      const [rt, sw] = await Promise.all([rpc.call('runtime.status'), rpc.call('swarm.status')]);
      const r = rt.result as { version?: string; port?: number; mounted?: string[]; registered?: RuntimeSnapshot['registered'] };
      const s = sw.result as { teams?: RuntimeSnapshot['teams']; tasks?: RuntimeSnapshot['tasks']; attempts?: RuntimeSnapshot['attempts'] };
      rpcStatus.value = 'online';
      snapshot.value = {
        version: r.version,
        port: r.port,
        mounted: r.mounted ?? [],
        registered: r.registered ?? [],
        teams: s.teams ?? [],
        tasks: s.tasks ?? [],
        attempts: s.attempts ?? [],
        blackboard: null,
      };
      if (!restored) {
        workspaces.value = buildWorkspacesFromRuntime(snapshot.value);
      }
    } else {
      rpcStatus.value = 'offline';
      snapshot.value = null;
      resetRunProjection();
      sessionId.value = null;
      sessionTeamId.value = null;
      messages.value = [];
      workspaces.value = [];
    }
    // 3) 恢复上次会话的真实内容，并拉取工作区注册表与历史会话
    if (sessionId.value) await refreshSession();
    await refreshWorkspaces();
    await refreshPresets();
    initialized.value = true;
    if (historyTask) await historyTask;
  }

  // 3) 状态变更 → 防抖持久化到项目内 store
  watch(
    [theme, activeTaskTitle, todos, contextUsage, contextItems, viewMode],
    () => saveUI({
      theme: theme.value,
      activeTaskTitle: activeTaskTitle.value,
      todos: todos.value,
      contextUsage: contextUsage.value,
      contextItems: contextItems.value,
      viewMode: viewMode.value,
    }),
    { deep: true },
  );
  watch(
    [composers, workflows, tabs, workspaces, sessionId, selectedPresetId, viewOptions],
    () => {
      saveUI({
        composers: composers.value,
        workflows: workflows.value,
        tabs: tabs.value,
        workspaces: workspaces.value,
        sessionId: sessionId.value ?? '',
        presetId: selectedPresetId.value,
        viewOptions: viewOptions.value,
      });

    },
    { deep: true },
  );

  return {
    // state
    rpcStatus, snapshot, workspaces, viewMode, theme,
    messages, typing, cancelBusy, cancelTurn, activeTaskTitle, todos, contextUsage, contextItems,
    historySessions, historyWorkspaces, historyUnassigned, historyQuery, historyBusy, historyError,
    workMode, visibleSessions, setWorkMode, setWorkModeKeepConversation,
    opsError, archivedSessions, archivedBusy, searchResults, searchBusy,
    groupBy, orderBy, groupExpansion, sidebarViewLoaded, sidebarViewRestored, sidebarViewError, initialized,
    loadSidebarView, saveSidebarView, renameSession, forkSession, archiveSession, restoreSession, deleteSession,
    loadArchived, searchSessions, browseDirectories, renameRuntimeWorkspace, removeRuntimeWorkspace,
    runtimeWorkspaces, sessionWorkspaceId, refreshWorkspaces, addRuntimeWorkspace, createRuntimeWorkspace, selectSessionWorkspace,
    executionMode, setExecutionMode, sessionArtifacts,
    agentPresets, selectedPresetId, sessionPresetId, refreshPresets, choosePreset,
    selectedAccessMode, sessionAccessMode, chooseAccessMode, permission, setPermission,
    draftText, pendingAttachments, attachPath, removeAttachment, clearAttachments,
    viewOptions, selectedSandbox, listDirectory, createDirectory,
    loadHistory, openSession, startNewSession, activeWorkspacePath,
    sessionId, sessionTeamId, sessionPlan, sessionApproval, sessionRun, sessionStats,
    sessionInit, initBusy, initError, requestCharterDraft, confirmCharter,
    hasEarlier, previousMessageSequence, loadingEarlier, loadEarlier,
    pendingClarification, planFeedback, reviewBusy,
    runEvents, eventCursor, lastSyncedAt, disconnectedAt, controlBusy, approvalBusy, artifactView, artifactRefs,
    tabs, activeTabId,
    nodes, edges, selectedNodeId, selectedEdgeId, workflowScope,
    activeWorkspaceId, activeWorkspace,
    // computed
    selectedNode, selectedEdge,
    // actions
    openWorkflow, closeTab, selectNode, selectEdge, setViewMode,
    setTheme,
    openTask, newTask, clearMessages, sendMessage, toggleTodo,
    ensureSession, refreshSession, reviewPlan, subscribeRun, catchUpEvents, controlRun, resolveApproval, openArtifact,
    addCanvasNode, removeNode, addEdge, removeEdge,
    toggleNodeLifecycle, setNodeLifecycle,
    mountCapability, unmountCapability, createTeam, dispatch, ping,
    init, setActiveWorkspace, addWorkspaceFromFolder,
  };
});
