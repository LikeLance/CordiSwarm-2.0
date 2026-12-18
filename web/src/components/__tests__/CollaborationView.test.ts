import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import CollaborationView from '../cluster/CollaborationView.vue';

const TEAM = {
  teams: [
    {
      teamId: 'team1',
      name: '分割评测',
      captainSessionId: 'sess1',
      phase: 'running',
      halted: false,
      members: [
        { id: 'm1', name: '阿墨', role: '执行者', model: 'deepseek-flash', activity: 'working', done: 1, total: 2, currentTask: '实现脚本', unread: 1 },
      ],
      tasks: [
        { id: 't1', subject: '需求定义', state: 'completed', assignee: '阿墨', kind: 'requirements', verdict: 'pass', dependencySubjects: [] },
      ],
      links: [{ from: '队长', to: '阿墨', count: 2 }],
    },
  ],
};

const calls: Array<{ method: string; params: unknown }> = [];

function stubFetch(result: unknown = TEAM, ok = true): void {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: unknown };
    calls.push({ method: body.method, params: body.params });
    return {
      ok: true,
      status: 200,
      json: async () => (ok ? { ok: true, result } : { ok: false, error: '协作数据不可用' }),
      text: async () => '',
    } as unknown as Response;
  }));
}

beforeEach(() => {
  calls.length = 0;
  stubFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('协作网络视图', () => {
  it('按位置参数数组取快照并渲染协作网络', async () => {
    const wrapper = mount(CollaborationView, { props: { sessionId: 'sess1' } });
    await flushPromises();

    expect(calls[0]!.method).toBe('agent.teams.snapshot');
    expect(Array.isArray(calls[0]!.params)).toBe(true);
    expect(wrapper.find('.web').exists()).toBe(true);
    expect(wrapper.findAll('.web-node')).toHaveLength(3);
    expect(wrapper.text()).toContain('分割评测');
  });

  it('RPC 失败显示错误，空快照显示空态', async () => {
    stubFetch(null, false);
    const failed = mount(CollaborationView, { props: { sessionId: 'sess1' } });
    await flushPromises();
    expect(failed.find('.is-error').text()).toContain('协作数据不可用');

    stubFetch({ teams: [] });
    const empty = mount(CollaborationView, { props: { sessionId: 'sess1' } });
    await flushPromises();
    expect(empty.text()).toContain('当前没有团队');
  });
});
