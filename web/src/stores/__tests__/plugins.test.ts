/** 插件 store 契约：dock 面板清单来自 capability.dock，索引摘要来自面板自己的 source。 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { usePlugins } from '../plugins';
import type { DockPane } from '../plugins';

interface Call { method: string; params: Record<string, unknown> }

function stubRpc(handler: (call: Call) => { ok: boolean; result?: unknown; error?: string }) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Call;
    calls.push(body);
    return { ok: true, json: async () => handler(body) } as unknown as Response;
  }));
  return calls;
}

const DOCK: DockPane[] = [
  {
    id: 'tasks',
    title: '任务管理',
    description: '集群成员树',
    kind: 'team',
    source: 'swarm.team.members',
    params: { sessionId: '$session' },
    order: 1,
    defaultOpen: true,
    plugin: 'swarm',
  },
  {
    id: 'context',
    title: '上下文',
    description: '上下文预算与注入',
    kind: 'context',
    source: 'context.budget.snapshot',
    params: { sessionId: '$session' },
    order: 2,
    defaultOpen: true,
    plugin: 'context',
  },
  {
    id: 'jobs',
    title: '作业',
    description: '运行作业与终端',
    kind: 'list',
    source: 'job.list',
    order: 3,
    plugin: 'jobs',
  },
  {
    id: 'canvas',
    title: '科研画布',
    description: '角色任务、运行阶段与产物入口',
    kind: 'graph',
    source: 'swarm.canvas.snapshot',
    params: { sessionId: '$session' },
    order: 5,
    plugin: 'canvas',
  },
];

/** 按 id 取面板：找不到时直接失败，避免测试里散落非空断言。 */
function paneOf(plugins: ReturnType<typeof usePlugins>, id: string): DockPane {
  const pane = plugins.panes.find((item) => item.id === id);
  if (!pane) throw new Error(`dock 面板缺失：${id}`);
  return pane;
}

/** dock 清单 + 空文档的默认桩。 */
function stubDock(calls: Call[], extra?: (call: Call) => { ok: boolean; result?: unknown; error?: string } | null) {
  return stubRpc((call) => {
    const handled = extra?.(call);
    if (handled) return handled;
    if (call.method === 'capability.dock') return { ok: true, result: { panes: DOCK } };
    if (call.method === 'store.read') return { ok: true, result: { value: {} } };
    if (call.method === 'store.write') return { ok: true, result: { written: true } };
    return { ok: true, result: {} };
  });
}

describe('plugins store dock 数据面', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.unstubAllGlobals();
  });

  it('dock 清单按 order 排序，默认打开 defaultOpen 的面板并激活第一个', async () => {
    stubDock([]);
    const plugins = usePlugins();

    await plugins.restoreDockPanes();

    expect(plugins.panes.map((pane) => pane.id)).toEqual(['tasks', 'context', 'jobs', 'canvas']);
    expect(plugins.openPaneIds).toEqual(['tasks', 'context']);
    expect(plugins.activePaneId).toBe('tasks');
    expect(plugins.dockError).toBe('');
  });

  it('已打开集合从 web-ui 文档的 dockPanes 恢复，非法项丢弃', async () => {
    stubDock([], (call) => {
      if (call.method === 'store.read') {
        return { ok: true, result: { value: { dockPanes: ['jobs', 'canvas', 7, ''], sessionId: 's-1' } } };
      }
      return null;
    });
    const plugins = usePlugins();

    await plugins.restoreDockPanes();

    expect(plugins.openPaneIds).toEqual(['jobs', 'canvas']);
    expect(plugins.activePaneId).toBe('jobs');
  });

  it('加入与移除面板：加入按 order 插位，移除后切到剩余的第一个', async () => {
    stubDock([]);
    const plugins = usePlugins();
    await plugins.restoreDockPanes();

    plugins.openPane('canvas');
    expect(plugins.openPaneIds).toEqual(['tasks', 'context', 'canvas']);
    expect(plugins.activePaneId).toBe('canvas');

    plugins.closePane('canvas');
    expect(plugins.openPaneIds).toEqual(['tasks', 'context']);
    expect(plugins.activePaneId).toBe('tasks');
  });

  it('打开集合落盘到 web-ui 文档：只覆盖 dockPanes，其它字段原样保留', async () => {
    vi.useFakeTimers();
    const calls = stubDock([], (call) => {
      if (call.method === 'store.read') {
        return { ok: true, result: { value: { sessionId: 's-9', dockPanes: ['tasks'] } } };
      }
      return null;
    });
    const plugins = usePlugins();
    await plugins.restoreDockPanes();
    expect(plugins.openPaneIds).toEqual(['tasks']);

    plugins.openPane('jobs');
    await vi.advanceTimersByTimeAsync(500);
    vi.useRealTimers();

    const write = calls.filter((call) => call.method === 'store.write').pop();
    expect(write?.params).toMatchObject({ merge: true, value: { dockPanes: ['tasks', 'jobs'] } });
  });

  it('面板数据来自自己的 source，$session 替换成当前会话 id', async () => {
    const calls = stubDock([], (call) => {
      if (call.method === 'context.budget.snapshot') {
        return {
          ok: true,
          result: {
            budget: { windowTokens: 1000, usedTokens: 250, percent: 25, estimated: true },
            sections: [{ key: 'messages', label: '消息', tokens: 250, chars: 900, count: 4 }],
            injections: [],
          },
        };
      }
      return null;
    });
    const plugins = usePlugins();
    await plugins.restoreDockPanes();
    const pane = paneOf(plugins, 'context');

    await plugins.loadPane(pane, 'sess-42');

    const call = calls.find((item) => item.method === 'context.budget.snapshot');
    expect(call?.params).toEqual({ sessionId: 'sess-42' });
    expect(plugins.paneRaw['context']).toEqual({
      budget: { windowTokens: 1000, usedTokens: 250, percent: 25, estimated: true },
      sections: [{ key: 'messages', label: '消息', tokens: 250, chars: 900, count: 4 }],
      injections: [],
    });
    // 结构化面板由 DockContextPanel 按原始回包渲染，指标网格不带预算字段
    expect(plugins.paneData['context']?.metrics).toEqual([]);
  });

  it('$session 未解析的面板不发请求，也不留下上一次会话的数据', async () => {
    const calls = stubDock([]);
    const plugins = usePlugins();
    await plugins.restoreDockPanes();
    const pane = paneOf(plugins, 'context');

    await plugins.loadPane(pane, 'sess-42');
    await plugins.loadPane(pane, null);

    expect(calls.filter((item) => item.method === 'context.budget.snapshot')).toHaveLength(1);
    expect(plugins.paneRaw['context']).toBeNull();
    expect(plugins.paneData['context']?.metrics).toEqual([]);
  });

  it('list 面板保留真实条目与条数，graph 面板给出真实摘要指标', async () => {
    const jobs = [
      { id: 'job-1', name: '作业一', status: 'running' },
      { id: 'job-2', name: '作业二', status: 'done' },
    ];
    stubDock([], (call) => {
      if (call.method === 'job.list') return { ok: true, result: { jobs } };
      if (call.method === 'swarm.canvas.snapshot') {
        return { ok: true, result: { teamId: 'team-1', nodes: [{ id: 't1' }, { id: 't2' }], runs: [{ runId: 'run-1' }], artifacts: [] } };
      }
      return null;
    });
    const plugins = usePlugins();
    await plugins.restoreDockPanes();

    await plugins.loadPane(paneOf(plugins, 'jobs'), null);
    expect(plugins.paneData['jobs']?.metrics).toEqual([
      { label: 'jobs', value: '2' },
      { label: '最近', value: '作业一、作业二' },
    ]);
    expect(plugins.paneData['jobs']?.items?.items).toEqual([
      { title: '作业一', subtitle: 'running', raw: jobs[0] },
      { title: '作业二', subtitle: 'done', raw: jobs[1] },
    ]);

    await plugins.loadPane(paneOf(plugins, 'canvas'), 'sess-42');
    expect(plugins.paneData['canvas']?.metrics).toEqual([
      { label: '团队', value: 'team-1' },
      { label: '角色任务', value: '2' },
      { label: '运行', value: '1' },
      { label: '产物', value: '0' },
    ]);
  });

  it('空列表数据源显示真实条数 0，不落到指标网格', async () => {
    stubDock([], (call) => {
      if (call.method === 'job.list') return { ok: true, result: { jobs: [] } };
      return null;
    });
    const plugins = usePlugins();
    await plugins.restoreDockPanes();

    await plugins.loadPane(paneOf(plugins, 'jobs'), null);

    expect(plugins.paneData['jobs']?.metrics).toEqual([{ label: 'jobs', value: '0' }]);
    expect(plugins.paneData['jobs']?.items).toEqual({ label: 'jobs', value: '0', items: [] });
  });

  it('dock RPC 失败时保留真实错误并清空清单', async () => {
    stubRpc((call) => (call.method === 'capability.dock'
      ? { ok: false, error: 'dock 不可用' }
      : { ok: true, result: { value: {} } }));
    const plugins = usePlugins();

    await plugins.restoreDockPanes();

    expect(plugins.panes).toEqual([]);
    expect(plugins.openPaneIds).toEqual([]);
    expect(plugins.dockError).toBe('dock 不可用');
  });

  it('折叠历史调用 context.budget.compress 并回传真实降幅；失败时给出真实错误', async () => {
    const calls = stubDock([], (call) => {
      if (call.method === 'context.budget.compress') {
        return { ok: true, result: { foldedCount: 12, keptCount: 20, savedChars: 4096 } };
      }
      return null;
    });
    const plugins = usePlugins();

    const ok = await plugins.compressContext('context.budget.compress', 'sess-42', 20);
    expect(calls.find((item) => item.method === 'context.budget.compress')?.params).toEqual({ sessionId: 'sess-42', keepLast: 20 });
    expect(ok).toEqual({ ok: true, error: '', result: { foldedCount: 12, keptCount: 20, savedChars: 4096 } });

    stubRpc(() => ({ ok: false, error: '会话不存在' }));
    const failed = await plugins.compressContext('context.budget.compress', 'sess-42', 20);
    expect(failed.ok).toBe(false);
    expect(failed.error).toBe('会话不存在');
  });
});
