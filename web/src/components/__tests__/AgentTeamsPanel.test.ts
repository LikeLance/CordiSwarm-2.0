import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import AgentTeamsPanel from '../ui/AgentTeamsPanel.vue';

const SNAPSHOT = {
  teams: [
    {
      teamId: 'team1',
      name: '分割评测',
      description: 'nnU-Net 与 MedSAM 对比',
      captainSessionId: 'sess1',
      phase: 'running',
      halted: false,
      escalated: false,
      members: [
        {
          id: 'm1', name: '阿一', role: '执行者', provider: 'deepseek', model: 'deepseek-flash',
          reasoningEffort: 'medium', status: 'working', activity: 'working', progress: 50,
          done: 1, total: 2, currentTask: '实现评测脚本', unread: 2,
        },
        {
          id: 'm2', name: '阿二', role: '验证者', provider: 'deepseek', model: 'deepseek-v4-pro',
          reasoningEffort: 'high', status: 'idle', activity: 'idle', progress: 0,
          done: 0, total: 1, currentTask: '', unread: 0,
        },
      ],
      tasks: [
        { id: 't1', subject: '需求定义', state: 'completed', assignee: '阿一', model: 'deepseek-flash', dependencySubjects: [], depth: 0, kind: 'requirements', round: 1, verdict: 'pass' },
        { id: 't2', subject: '实现脚本', state: 'running', assignee: '阿一', model: 'deepseek-flash', dependencySubjects: ['需求定义'], depth: 1, kind: 'implementation', round: 0, verdict: '' },
        { id: 't3', subject: '独立验证', state: 'open', assignee: '阿二', model: 'deepseek-v4-pro', dependencySubjects: ['实现脚本'], depth: 2, kind: 'verification', round: 0, verdict: '' },
      ],
      messageCount: 3,
      captainInbox: [{ from: '阿一', content: '需求已定稿' }],
      progress: { done: 1, total: 3, blocked: 0, running: 1 },
    },
  ],
};

const MULTI_SNAPSHOT = {
  teams: [
    SNAPSHOT.teams[0],
    { ...SNAPSHOT.teams[0], teamId: 'team2', name: '另一团队', captainSessionId: 'sess2' },
  ],
};

const calls: Array<{ method: string; params: unknown }> = [];

function stubFetch(result: unknown = SNAPSHOT, ok = true): void {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: unknown };
    calls.push({ method: body.method, params: body.params ?? {} });
    return {
      ok: true,
      status: 200,
      json: async () => (ok ? { ok: true, result } : { ok: false, error: '快照不可用' }),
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

describe('Agent Teams 面板', () => {
  it('按当前会话选团队并渲染阶段进度、成员与任务图', async () => {
    const wrapper = mount(AgentTeamsPanel, { props: { sessionId: 'sess1' } });
    await flushPromises();

    expect(calls[0]!.method).toBe('agent.teams.snapshot');
    expect(wrapper.text()).toContain('分割评测');
    expect(wrapper.text()).toContain('执行中');

    const stages = wrapper.findAll('.at-stage');
    expect(stages).toHaveLength(5);
    expect(stages[0]!.text()).toContain('需求');
    expect(stages[0]!.text()).toContain('1/1');
    expect(stages[2]!.text()).toContain('0/1');

    const members = wrapper.findAll('.at-member');
    expect(members).toHaveLength(2);
    expect(members[0]!.text()).toContain('阿一');
    expect(members[0]!.text()).toContain('deepseek-flash');
    expect(members[0]!.text()).toContain('实现评测脚本');
    expect(members[0]!.find('.at-unread').exists()).toBe(true);

    expect(wrapper.findAll('.ttg-node')).toHaveLength(3);
    expect(wrapper.findAll('.ttg-node.is-completed')).toHaveLength(1);
    expect(wrapper.findAll('.ttg-node.is-running')).toHaveLength(1);
    expect(wrapper.text()).toContain('任务 1/3 完成');
    expect(wrapper.text()).toContain('需求已定稿');
  });

  it('没有当前会话团队时不回退到其他会话', async () => {
    stubFetch(MULTI_SNAPSHOT);
    const wrapper = mount(AgentTeamsPanel, { props: { sessionId: 'sess-missing' } });
    await flushPromises();

    expect(calls[0]!.params).toEqual([{ captainSessionId: 'sess-missing' }]);
    expect(wrapper.text()).toContain('当前没有团队');
    expect(wrapper.text()).not.toContain('另一团队');
  });

  it('点击任务节点展示真实契约详情，再次点击收起', async () => {
    const wrapper = mount(AgentTeamsPanel, { props: { sessionId: 'sess1' } });
    await flushPromises();

    await wrapper.findAll('.ttg-node')[1]!.trigger('click');
    const detail = wrapper.find('.ttg-detail');
    expect(detail.text()).toContain('实现脚本');
    expect(detail.text()).toContain('在办');
    expect(detail.text()).toContain('需求定义');
    expect(detail.text()).not.toContain('t1');
    expect(detail.text()).not.toContain('t2');
    expect(detail.text()).not.toContain('in_progress');

    await wrapper.findAll('.ttg-node')[1]!.trigger('click');
    expect(wrapper.find('.ttg-detail').exists()).toBe(false);
  });

  it('面板不展示内部标识与原始状态字段', async () => {
    const wrapper = mount(AgentTeamsPanel, { props: { sessionId: 'sess1' } });
    await flushPromises();
    const text = wrapper.text();
    expect(text).not.toContain('in_progress');
    expect(text).not.toContain('attemptId');
    expect(text).not.toContain('handoffId');
    expect(text).not.toContain('team1');
  });

  it('暂停按钮调用真实 RPC 并刷新快照', async () => {
    const wrapper = mount(AgentTeamsPanel, { props: { sessionId: 'sess1' } });
    await flushPromises();
    calls.length = 0;

    await wrapper.findAll('.at-head-side button')[0]!.trigger('click');
    await flushPromises();
    expect(calls.map((call) => call.method)).toEqual(['agent.teams.halt', 'agent.teams.snapshot']);
    expect((calls[0]!.params as Array<Record<string, unknown>>)[0]!.teamId).toBe('team1');
  });

  it('RPC 失败显示错误，空快照显示空态', async () => {
    stubFetch(null, false);
    const failed = mount(AgentTeamsPanel, { props: { sessionId: 'sess1' } });
    await flushPromises();
    expect(failed.find('.at-error').text()).toContain('快照不可用');

    stubFetch({ teams: [] });
    const empty = mount(AgentTeamsPanel, { props: { sessionId: 'sess1' } });
    await flushPromises();
    expect(empty.text()).toContain('当前没有团队');
  });

  it('成员按角色分组且可折叠', async () => {
    const wrapper = mount(AgentTeamsPanel, { props: { sessionId: 'sess1' } });
    await flushPromises();
    const heads = wrapper.findAll('.at-group-head');
    expect(heads.map((head) => head.text())).toEqual(['执行者1', '验证者1']);

    await heads[0]!.trigger('click');
    expect(wrapper.findAll('.at-member')).toHaveLength(1);
  });
});
