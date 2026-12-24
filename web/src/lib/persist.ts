/**
 * 前端状态持久化层：经 runtime `store.read / store.write` RPC 读写项目内 JSON
 * （runtime/store/web-ui.json），与项目打包复制迁移。
 *
 * 降级策略：
 * - 在线：读写 runtime/store/ 下的 web-ui.json（真正的落盘）。
 * - 离线：写入内存镜像，下次在线后合并（会话内不丢）；不依赖 localStorage。
 */
import { rpc } from './rpc';
import type { Tab, Workspace } from './types';

/** 需要持久化的 UI 状态子集（rest 均为派生/临时态） */
export interface PersistedUI {
  executionMode?: "plan" | "goal";
  updates?: { automatic: boolean; skipped: string; remindVersion: string; remindAt: number };
  composers?: Record<string, ComposerState>;
  /** 主题：light / dark */
  theme: 'light' | 'dark';
  /** 当前任务标题 */
  activeTaskTitle: string;
  /** 待办清单 */
  todos: Array<{ id: string; text: string; done: boolean }>;
  /** 上下文用量 % */
  contextUsage: number;
  /** 上下文挂载项 */
  contextItems: Array<{ icon: string; label: string; hint: string }>;
  /** 对话消息 */
  messages: Array<Record<string, unknown>>;
  /** 工作流草稿（画布编辑内容） */
  workflows: Record<string, { id: string; name: string; scope: string; nodes: unknown[]; edges: unknown[] }>;
  /** 打开的标签页 */
  tabs: Tab[];
  /** 工作区（本地文件夹选择树） */
  workspaces: Workspace[];
  /** 上一次打开的视图模式 */
  viewMode: 'chat' | 'canvas' | 'cluster';
  /** 上一次打开的会话标识：刷新后回到同一会话 */
  sessionId?: string;
  /** 上一次选择的 agent 预设 */
  presetId?: string;
  /** 视图选项：思考区域、工具与状态行、时间戳、紧凑模式与会话摘要 */
  viewOptions?: { showReasoning: boolean; showFlow: boolean; showTime: boolean; compact: boolean; showPreview: boolean };
}

export interface ComposerState {
  text: string;
  attachments: Array<{ path: string; name: string; kind: 'file' | 'dir' }>;
}
export const UI_STORE_KEY = 'web-ui';

const DEFAULT_UI: PersistedUI = {
  theme: 'light',
  activeTaskTitle: '',
  todos: [],
  contextUsage: 0,
  contextItems: [],
  messages: [],
  workflows: {},
  tabs: [],
  workspaces: [],
  viewMode: 'chat',
};

/** 内存镜像：离线时兜底，在线后合并（纯 JSON，避免响应式代理） */
const memoryMirror: PersistedUI = { ...DEFAULT_UI, messages: [], workflows: {}, tabs: [], workspaces: [] };

/** 深拷贝为纯 JSON（Vue 响应式代理/标记对象经 JSON 序列化转普通对象） */
function toPlain<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

let saveTimer: number | undefined;

/** 从 runtime 读取持久化（在线）或内存镜像（离线）。返回 null 表示从未保存过。 */
export async function loadUI(): Promise<PersistedUI | null> {
  try {
    const r = await rpc.call('store.read', { key: UI_STORE_KEY });
    if (r.ok && r.result && typeof r.result === 'object' && 'value' in (r.result as object)) {
      const v = (r.result as { value: unknown }).value;
      if (v && typeof v === 'object') {
        const merged = { ...toPlain(DEFAULT_UI), ...toPlain(v as Partial<PersistedUI>) };
        Object.assign(memoryMirror, merged); // 同步内存镜像
        return merged;
      }
    }
  } catch { /* rpc 自身容错 */ }
  const hasSaved = memoryMirror.messages.length > 0 || Object.keys(memoryMirror.workflows).length > 0
    || memoryMirror.tabs.length > 0 || memoryMirror.workspaces.length > 0;
  return hasSaved ? toPlain(memoryMirror) : null;
}

/** 服务端在一次同步读写中合并变动字段，各面板共享同一入口。 */
let unsaved: Record<string, unknown> = {};
let writes = Promise.resolve();
export function patchUI(value: object) {
  const next = toPlain(value);
  const operation = writes.then(async () => {
    const patch = { ...unsaved, ...next };
    unsaved = {};
    const reply = await rpc.call('store.write', { key: UI_STORE_KEY, merge: true, value: patch });
    if (!reply.ok) unsaved = patch;
    return reply;
  });
  writes = operation.then(() => {});
  return operation;
}
export function retryUI() {
  if (Object.keys(unsaved).length) void patchUI({});
}
let pending: Partial<PersistedUI> = {};
export function flushUI(): Promise<unknown> {
  clearTimeout(saveTimer);
  if (!Object.keys(pending).length) return writes;
  const patch = pending;
  pending = {};
  return patchUI(patch);
}

export function saveUI(next: Partial<PersistedUI>): void {
  const plain = toPlain(next);
  const switched = plain.sessionId !== undefined && plain.sessionId !== (memoryMirror.sessionId ?? '');
  Object.assign(memoryMirror, plain);
  Object.assign(pending, plain);
  clearTimeout(saveTimer);
  if (switched) void flushUI();
  else saveTimer = window.setTimeout(flushUI, 300);
}
