import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useWorkspace } from '../workspace';

function stubRpc(handler: (call: { method: string; params: Record<string, unknown> }) => { ok: boolean; result?: unknown }) {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    return { ok: true, json: async () => handler(body) } as unknown as Response;
  }));
}

describe('工作模式与隔离', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('侧栏始终列出全部会话，模式不隐藏历史', async () => {
    stubRpc(() => ({
      ok: true,
      result: {
        sessions: [
          { id: 'sess-daily', title: '日常闲聊', mode: 'general', updatedAt: '2026-09-18T00:00:00.000Z', createdAt: '2026-09-18T00:00:00.000Z' },
          { id: 'sess-project', title: '蜂群项目', mode: 'project_init', updatedAt: '2026-09-18T00:00:00.000Z', createdAt: '2026-09-18T00:00:00.000Z' },
        ],
      },
    }));
    const ws = useWorkspace();
    await ws.loadHistory('');
    expect(ws.workMode).toBe('daily');
    expect(ws.visibleSessions.map((item) => item.id)).toEqual(['sess-daily', 'sess-project']);

    ws.setWorkMode('research');
    expect(ws.visibleSessions.map((item) => item.id)).toEqual(['sess-daily', 'sess-project']);
  });

  it('对话中切换模式保留当前会话 id', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    stubRpc((call) => {
      calls.push(call);
      if (call.method === 'agent.session.create') {
        return { ok: true, result: { session: { id: 'sess-keep', mode: 'general' } } };
      }
      return { ok: true, result: {} };
    });
    const ws = useWorkspace();
    await ws.ensureSession();
    const before = ws.sessionId;
    ws.setWorkModeKeepConversation('research');
    expect(ws.workMode).toBe('research');
    expect(ws.sessionId).toBe(before);
  });

  it('打开科研会话时工作模式同步为 research', async () => {
    stubRpc((call) => {
      if (call.method === 'agent.session.get') {
        return {
          ok: true,
          result: {
            session: { id: 'sess-r', title: '项目', mode: 'project_init' },
            teamId: null,
            plan: null,
            run: null,
            approval: null,
            messages: [],
            artifactRefs: [],
            lastSequence: 0,
            nextMessageSequence: 0,
            hasMore: false,
            pendingClarification: [],
          },
        };
      }
      return { ok: true, result: {} };
    });
    const ws = useWorkspace();
    await ws.openSession('sess-r');
    expect(ws.workMode).toBe('research');
    expect(ws.sessionId).toBe('sess-r');
  });

  it('科研模式创建会话带 project_init 与 planner 预设', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    stubRpc((call) => {
      calls.push(call);
      if (call.method === 'agent.session.create') {
        return { ok: true, result: { session: { id: 'sess-1', mode: 'project_init', init: { phase: 'collecting' } } } };
      }
      return { ok: true, result: {} };
    });
    const ws = useWorkspace();
    ws.setWorkMode('research');
    await ws.ensureSession();
    const create = calls.find((call) => call.method === 'agent.session.create');
    expect(create?.params.mode).toBe('project_init');
    expect(create?.params.presetId).toBe('planner');
    expect(calls.some((call) => call.method === 'agent.session.list')).toBe(true);
  });

  it('新建会话清空提问状态，退出提问后不再渲染提问卡', async () => {
    stubRpc((call) => {
      if (call.method === 'agent.session.create') {
        return { ok: true, result: { session: { id: 'sess-init', mode: 'project_init' } } };
      }
      if (call.method === 'agent.session.get') {
        return {
          ok: true,
          result: {
            session: {
              id: 'sess-init',
              title: '蜂群项目',
              mode: 'project_init',
              init: { phase: 'questioning', pending: { question: '这个项目最核心的价值主张是哪一件？', options: [] } },
            },
            teamId: null,
            plan: null,
            run: null,
            approval: null,
            messages: [],
            artifactRefs: [],
            lastSequence: 0,
            nextMessageSequence: 0,
            hasMore: false,
            pendingClarification: [],
          },
        };
      }
      return { ok: true, result: {} };
    });
    const ws = useWorkspace();
    ws.setWorkMode('research');
    await ws.ensureSession();
    await ws.refreshSession();
    expect(ws.sessionInit).not.toBeNull();

    ws.startNewSession();
    expect(ws.sessionInit).toBeNull();
    expect(ws.sessionId).toBeNull();
  });

  it('确认项目后刷新会话列表与工作区', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    stubRpc((call) => {
      calls.push(call);
      if (call.method === 'agent.session.create') {
        return { ok: true, result: { session: { id: 'sess-2', mode: 'project_init' } } };
      }
      if (call.method === 'agent.session.get') {
        return {
          ok: true,
          result: {
            session: { id: 'sess-2', title: '蜂群项目', mode: 'project_init' },
            teamId: null,
            plan: null,
            run: null,
            approval: null,
            messages: [],
            artifactRefs: [],
            lastSequence: 0,
            nextMessageSequence: 0,
            hasMore: false,
            pendingClarification: [],
          },
        };
      }
      if (call.method === 'project.init.confirm') return { ok: true, result: {} };
      return { ok: true, result: {} };
    });
    const ws = useWorkspace();
    ws.setWorkMode('research');
    await ws.ensureSession();
    calls.length = 0;
    await ws.confirmCharter();
    expect(calls.some((call) => call.method === 'agent.session.list')).toBe(true);
    expect(calls.some((call) => call.method === 'workspace.list')).toBe(true);
  });
});