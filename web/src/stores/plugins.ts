/**
 * 插件 store：右栏 dock 的数据面 + 设置页的插件清单。
 *
 * dock 面板清单来自 runtime 的 capability.dock；每个面板的实时摘要来自该面板
 * 自己的 source 服务方法（如 context 面板 → context.budget.snapshot）。
 * 已打开的面板集合通过共享的增量保存入口写入 web-ui.dockPanes。
 */
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { rpc } from '../lib/rpc';
import { UI_STORE_KEY, patchUI } from '../lib/persist';

/** 插件面板描述（capability.panels 返回项，设置页插件分区数据源）。 */
export interface PluginPanel {
  name: string;
  title: string;
  description: string;
  kind: 'graph' | 'summary' | 'agent-teams' | 'workflow-run' | 'plan-full';
  service: string;
  source: string | null;
  methods: string[];
  mounted: boolean;
}

/** dock 面板类型：team 复用集群成员树，其余按 kind 渲染。 */
export type DockPaneKind = 'team' | 'context' | 'list' | 'metrics' | 'graph' | 'agent-teams' | 'workflow-run' | 'plan-full';

/** dock 面板（capability.dock 返回项）。 */
export interface DockPane {
  id: string;
  title: string;
  description?: string;
  kind: DockPaneKind;
  /** 该面板的 RPC 方法名；为 null 时面板没有数据源。 */
  source: string | null;
  /** RPC 入参；值为 "$session" 的项由前端替换成当前会话 id。 */
  params?: Record<string, unknown>;
  order?: number;
  defaultOpen?: boolean;
  plugin?: string;
}

/** 面板摘要中的一行。 */
export interface PanelMetric { label: string; value: string; }

/** 列表型摘要中的一条条目：标题与副标题来自插件返回值，raw 保留该条原始内容。 */
export interface PanelItem { title: string; subtitle?: string; raw: unknown; }

/** 列表型数据源的摘要：条数（value）与条目本身（items）。 */
export interface PanelItems { label: string; value: string; items?: PanelItem[]; }

/** 一个面板当前的真实数据：指标 + 可选的列表条目。 */
export interface PaneData { metrics: PanelMetric[]; items: PanelItems | null; }

/** 名称字段：条目的标题来源，与「最近」指标保持一致。 */
const TITLE_KEYS = ['name', 'title', 'id', 'path'];
/** 描述类字段：条目的副标题来源。 */
const SUBTITLE_KEYS = ['description', 'status', 'kind', 'version', 'service', 'role', 'updatedAt'];

/** 面板不存在时的空数据。 */
function emptyData(): PaneData { return { metrics: [], items: null }; }

/** 把 capability.dock 返回项收敛成已知形状；字段缺失或非法的项丢弃。 */
function readPane(value: unknown): DockPane | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== 'string' || !raw.id) return null;
  if (typeof raw.title !== 'string' || !raw.title) return null;
  const kind = raw.kind;
  if (kind !== 'team' && kind !== 'context' && kind !== 'list' && kind !== 'metrics' && kind !== 'graph' && kind !== 'agent-teams' && kind !== 'workflow-run' && kind !== 'plan-full') return null;
  const source = typeof raw.source === 'string' && raw.source ? raw.source : null;
  const params = raw.params && typeof raw.params === 'object' && !Array.isArray(raw.params)
    ? { ...(raw.params as Record<string, unknown>) }
    : {};
  return {
    id: raw.id,
    title: raw.title,
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    kind,
    source,
    params,
    ...(typeof raw.order === 'number' ? { order: raw.order } : {}),
    defaultOpen: raw.defaultOpen === true,
    ...(typeof raw.plugin === 'string' ? { plugin: raw.plugin } : {}),
  };
}

/** 已打开面板集合的排序：按面板 order，再按标题。 */
function sortIds(ids: string[], panes: DockPane[]): string[] {
  const orderOf = (id: string): number => panes.find((pane) => pane.id === id)?.order ?? 0;
  return [...ids].sort((a, b) => orderOf(a) - orderOf(b));
}

export const usePlugins = defineStore('plugins', () => {
  /** 设置页插件分区：能力注册表里的全部插件面板。 */
  const panels = ref<PluginPanel[]>([]);
  const busy = ref(false);
  const error = ref('');

  /** dock 数据面：清单、打开集合、当前激活面板、各面板真实数据。 */
  const panes = ref<DockPane[]>([]);
  const openPaneIds = ref<string[]>([]);
  const activePaneId = ref<string | null>(null);
  const paneData = ref<Record<string, PaneData>>({});
  /** 各面板最近一次 RPC 的原始回包：结构化面板（如上下文预算）按它渲染。 */
  const paneRaw = ref<Record<string, unknown>>({});
  const paneBusy = ref<Record<string, boolean>>({});
  const paneError = ref<Record<string, string>>({});
  const dockBusy = ref(false);
  const dockError = ref('');
  const dockLoaded = ref(false);
  /** 已打开集合恢复完成前的变更不落盘，避免用默认集合覆盖持久化值。 */
  let dockRestored = false;
  /** 文档里存在 dockPanes 字段：打开集合以它为准，不再并入 defaultOpen。 */
  let dockPanesRestored = false;
  /** 合并连续的面板操作。 */
  const DOCK_SAVE_MS = 400;
  let dockSaveTimer: number | undefined;

  /** 拉取插件面板清单（设置页插件分区）。 */
  async function refresh(): Promise<void> {
    busy.value = true;
    const reply = await rpc.call('capability.panels', {});
    busy.value = false;
    if (!reply.ok) {
      error.value = reply.error ?? '插件面板不可用';
      panels.value = [];
      return;
    }
    const result = reply.result as { panels?: PluginPanel[] } | undefined;
    error.value = '';
    panels.value = result?.panels ?? [];
  }
/** 拉取 dock 面板清单：打开集合取持久化值与 defaultOpen 的并集。 */
  async function refreshDock(): Promise<void> {
    dockBusy.value = true;
    const reply = await rpc.call('capability.dock', {});
    dockBusy.value = false;
    dockLoaded.value = true;
    if (!reply.ok) {
      dockError.value = reply.error ?? 'dock 面板不可用';
      panes.value = [];
      return;
    }
    const result = reply.result as { panes?: unknown[] } | undefined;
    const loaded = (result?.panes ?? []).flatMap((item): DockPane[] => {
      const pane = readPane(item);
      return pane ? [pane] : [];
    });
    dockError.value = '';
    panes.value = loaded;
    const known = new Set(loaded.map((pane) => pane.id));
    const kept = openPaneIds.value.filter((id) => known.has(id));
    const defaults = loaded.filter((pane) => pane.defaultOpen).map((pane) => pane.id);
    // 没有持久化集合时用 defaultOpen 建立首屏；有则以用户打开集合为准
    openPaneIds.value = sortIds([...new Set(dockPanesRestored ? kept : [...kept, ...defaults])], loaded);
    if (activePaneId.value && !openPaneIds.value.includes(activePaneId.value)) activePaneId.value = null;
    if (!activePaneId.value && openPaneIds.value.length > 0) activePaneId.value = openPaneIds.value[0]!;
  }

  /** 读取持久化的 dockPanes；文档不存在或字段非法时保持默认（defaultOpen）。 */
  async function restoreDockPanes(): Promise<void> {
    try {
      const reply = await rpc.call('store.read', { key: UI_STORE_KEY });
      const value = reply.ok && reply.result && typeof reply.result === 'object'
        ? (reply.result as { value?: unknown }).value
        : null;
      const doc = value && typeof value === 'object' ? (value as { dockPanes?: unknown }) : null;
      if (doc && Array.isArray(doc.dockPanes)) {
        const ids = doc.dockPanes.filter((id): id is string => typeof id === 'string');
        dockPanesRestored = true;
        openPaneIds.value = [...new Set(ids)];
      }
    } finally {
      dockRestored = true;
      await refreshDock();
    }
  }

  /** 只写入插件面板字段。 */
  async function flushDockPanes(): Promise<void> {
    const written = await patchUI({ dockPanes: [...openPaneIds.value] });
    dockError.value = written.ok ? '' : written.error ?? '面板保存失败';
  }

  function saveDockPanes(): void {
    if (!dockRestored) return;
    if (dockSaveTimer !== undefined) window.clearTimeout(dockSaveTimer);
    dockSaveTimer = window.setTimeout(() => { void flushDockPanes(); }, DOCK_SAVE_MS);
  }

  /** 加入面板：已打开时只激活。 */
  function openPane(id: string): void {
    if (!panes.value.some((pane) => pane.id === id)) return;
    if (!openPaneIds.value.includes(id)) {
      openPaneIds.value = sortIds([...openPaneIds.value, id], panes.value);
      saveDockPanes();
    }
    activePaneId.value = id;
  }

  /** 移除面板：关闭该标签；被移除的是激活标签时切到剩余的第一个。 */
  function closePane(id: string): void {
    openPaneIds.value = openPaneIds.value.filter((item) => item !== id);
    if (activePaneId.value === id) activePaneId.value = openPaneIds.value[0] ?? null;
    saveDockPanes();
  }

  function activatePane(id: string): void {
    if (openPaneIds.value.includes(id)) activePaneId.value = id;
  }

  /** 入参：值为 "$session" 的项替换成当前会话 id。 */
  function resolveParams(pane: DockPane, sessionId: string | null): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(pane.params ?? {})) {
      out[key] = value === '$session' ? sessionId : value;
    }
    return out;
  }
  /** 丢弃一个面板的缓存：会话切换后不留上一次会话的数据。 */
  function forgetPane(id: string): void {
    paneData.value = { ...paneData.value, [id]: emptyData() };
    paneRaw.value = { ...paneRaw.value, [id]: null };
    paneError.value = { ...paneError.value, [id]: '' };
  }

  /** 上下文折叠：折叠 keepLast 之前的消息，返回真实的折叠条数与节省字符数。 */
  async function compressContext(
    source: string,
    sessionId: string,
    keepLast: number,
  ): Promise<{ ok: boolean; error: string; result: { foldedCount: number; keptCount: number; savedChars: number } | null }> {
    const reply = await rpc.call(source, { sessionId, keepLast });
    if (!reply.ok) return { ok: false, error: reply.error ?? '折叠历史失败', result: null };
    const data = (reply.result ?? {}) as Record<string, unknown>;
    const number = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
    return {
      ok: true,
      error: '',
      result: {
        foldedCount: number(data.foldedCount),
        keptCount: number(data.keptCount),
        savedChars: number(data.savedChars),
      },
    };
  }

  /** 读取一个面板的真实数据：只调用它自己的 source。 */
  async function loadPane(pane: DockPane, sessionId: string | null): Promise<void> {
    const needsSession = Object.values(pane.params ?? {}).some((value) => value === '$session');
    if (!pane.source || (needsSession && !sessionId)) {
      paneData.value = { ...paneData.value, [pane.id]: emptyData() };
      paneRaw.value = { ...paneRaw.value, [pane.id]: null };
      paneError.value = { ...paneError.value, [pane.id]: '' };
      return;
    }
    paneBusy.value = { ...paneBusy.value, [pane.id]: true };
    const reply = await rpc.call(pane.source, resolveParams(pane, sessionId));
    paneBusy.value = { ...paneBusy.value, [pane.id]: false };
    if (!reply.ok) {
      paneError.value = { ...paneError.value, [pane.id]: reply.error ?? pane.title + ' 数据不可用' };
      paneData.value = { ...paneData.value, [pane.id]: emptyData() };
      paneRaw.value = { ...paneRaw.value, [pane.id]: null };
      return;
    }
    paneError.value = { ...paneError.value, [pane.id]: '' };
    paneRaw.value = { ...paneRaw.value, [pane.id]: reply.result ?? null };
    paneData.value = { ...paneData.value, [pane.id]: summarize(pane.kind, reply.result, pane.id) };
  }

  /** 把面板返回值折叠成面板上的若干行真实指标；列表型数据源同时保留条目本身。 */
  function summarize(kind: DockPaneKind, value: unknown, id = ''): PaneData {
    const data = (value ?? {}) as Record<string, unknown>;
    if (kind === 'graph') {
      const nodes = Array.isArray(data.nodes) ? data.nodes.length : 0;
      const runs = Array.isArray(data.runs) ? data.runs.length : 0;
      const artifacts = Array.isArray(data.artifacts) ? data.artifacts.length : 0;
      return {
        metrics: [
          { label: '团队', value: typeof data.teamId === 'string' ? data.teamId : '暂无' },
          { label: '角色任务', value: String(nodes) },
          { label: '运行', value: String(runs) },
          { label: '产物', value: String(artifacts) },
        ],
        items: null,
      };
    }
    if (kind === 'list' || kind === 'metrics') {
      const field = listField(data, id);
      if (field) {
        const item = data[field] as unknown[];
        const names = item.map(entryName).filter((entryName) => entryName !== '');
        return {
          metrics: [
            { label: field, value: String(item.length) },
            ...(names.length > 0 ? [{ label: '最近', value: names.slice(0, 3).join('、') }] : []),
          ],
          items: { label: field, value: String(item.length), items: item.map(listItem) },
        };
      }
    }
    const scalars = Object.entries(data)
      .filter(([, item]) => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean')
      .slice(0, 8)
      .map(([label, item]) => ({ label, value: String(item) }));
    return { metrics: scalars, items: null };
  }

  /** 列表字段：优先与面板 id 同名的数组字段，否则取第一个数组字段（含空数组）。 */
  function listField(data: Record<string, unknown>, id: string): string | null {
    const fields = Object.entries(data).filter(([, item]) => Array.isArray(item)).map(([label]) => label);
    if (fields.length === 0) return null;
    const named = fields.find((label) => label === id || label.startsWith(id));
    return named ?? fields[0]!;
  }

  /** 名称字段里的真实名称；没有名称字段时为空串。 */
  function entryName(entry: unknown): string {
    if (typeof entry === 'string') return entry;
    const record = (entry ?? {}) as Record<string, unknown>;
    for (const key of TITLE_KEYS) {
      if (typeof record[key] === 'string') return String(record[key]);
    }
    return '';
  }

  /** 把列表项折成标题 + 副标题，raw 保留该条原始返回值。 */
  function listItem(entry: unknown): PanelItem {
    if (typeof entry === 'string') return { title: entry, raw: entry };
    const record = (entry ?? {}) as Record<string, unknown>;
    const title = entryName(entry);
    let subtitle: string | undefined;
    for (const key of [...SUBTITLE_KEYS, ...Object.keys(record)]) {
      const text = record[key];
      if (typeof text === 'string' && text !== '' && text !== title) {
        subtitle = text;
        break;
      }
    }
    return { title: title || compact(entry), subtitle, raw: entry };
  }

  /** 没有名称字段的条目用原始内容做标题。 */
  function compact(entry: unknown): string {
    const text = typeof entry === 'string' ? entry : JSON.stringify(entry) ?? String(entry);
    return text.length > 60 ? text.slice(0, 60) + '…' : text;
  }

  return {
    panels, busy, error, panes, openPaneIds, activePaneId, paneData, paneRaw, paneBusy, paneError,
    dockBusy, dockError, dockLoaded,
    refresh, refreshDock, restoreDockPanes, openPane, closePane, activatePane, forgetPane,
    compressContext, loadPane, summarize,
  };
});