import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import WorkflowRunPanel from '../ui/WorkflowRunPanel.vue';

const SUMMARY = {
  summary: {
    teamId: 'team1',
    sessionId: 'sess1',
    runId: 'run1',
    version: 3,
    title: '小样本分割评测',
    status: 'running',
    stage: 'experiment',
    activeOperation: '执行 baseline 实验',
    submissionReady: false,
    progress: { completed: 1, total: 3, unit: 'experiment' },
    usage: { steps: 12, promptTokens: 900, completionTokens: 100, cachedTokens: 20, totalTokens: 1000, metered: true },
    artifacts: 2,
    subagents: { working: 1, total: 2 },
    budget: { maxSteps: 240, maxTokens: 4000000, spentSteps: 12, spentTokens: 1000, exceeded: false, label: '12/240 步 · 1000/4000000 tokens' },
    stages: [
      { id: 'requirements', label: '需求确认', state: 'done', done: 1, total: 1, tasks: [
        { id: 'stage:requirements', subject: '确认数据与算力资源', kind: 'requirements', state: 'completed', assignee: '探索者', dependencies: 0, attempt: 1, note: '' },
      ] },
      { id: 'experiment', label: '实验', state: 'active', done: 0, total: 2, tasks: [
        { id: 'exp:e1', subject: '基线评测', kind: 'implementation', state: 'running', assignee: '执行者', dependencies: 1, attempt: 2, note: '' },
        { id: 'exp:e2', subject: '对比评测', kind: 'verification', state: 'open', assignee: '验证者', dependencies: 1, attempt: 0, note: '依赖未完成即推进' },
      ] },
    ],
    updatedAt: '2026-09-22T18:00:00.000Z',
  },
};

const calls: Array<{ method: string; params: Record<string, unknown> }> = [];

function stubFetch(result: unknown = SUMMARY, ok = true): void {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: Record<string, unknown> };
    calls.push({ method: body.method, params: body.params ?? {} });
    return {
      ok: true,
      status: 200,
      json: async () => (ok ? { ok: true, result } : { ok: false, error: '运行摘要不可用' }),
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

describe('工作流运行面板', () => {
  it('渲染真实阶段、任务与计量', async () => {
    const wrapper = mount(WorkflowRunPanel, { props: { sessionId: 'sess1', variant: 'wide' } });
    await flushPromises();

    expect(calls[0]!.method).toBe('swarm.run.summary');
    expect(calls[0]!.params.sessionId).toBe('sess1');
    const text = wrapper.text();
    expect(text).toContain('小样本分割评测');
    expect(text).toContain('运行中');
    expect(text).toContain('1/3 experiment');
    expect(text).toContain('12 次模型调用');
    expect(text).toContain('1,000 tokens');
    expect(text).toContain('子代理 1/2 工作中');
    expect(text).toContain('2 个产物');
    expect(text).toContain('预算 12/240 步 · 1000/4000000 tokens');
    expect(text).toContain('需求确认');
    expect(text).toContain('基线评测');
    expect(text).toContain('实现 · 在办');
    expect(text).toContain('第 2 次');
    expect(text).toContain('依赖未完成即推进');
    expect(text).not.toContain('attemptId');
  });

  it('阶段步进器在宽版展示，窄版按当前阶段展开', async () => {
    const wide = mount(WorkflowRunPanel, { props: { sessionId: 'sess1', variant: 'wide' } });
    await flushPromises();
    expect(wide.findAll('.wfr-step')).toHaveLength(2);
    expect(wide.findAll('.wfr-task')).toHaveLength(3);

    const narrow = mount(WorkflowRunPanel, { props: { sessionId: 'sess1', variant: 'narrow' } });
    await flushPromises();
    expect(narrow.findAll('.wfr-step')).toHaveLength(0);
    // 窄版只展开当前阶段，其余折叠
    expect(narrow.findAll('.wfr-task')).toHaveLength(2);
    await narrow.findAll('.wfr-stage-head')[0]!.trigger('click');
    expect(narrow.findAll('.wfr-task')).toHaveLength(3);
  });

  it('停止运行需二次确认并携带运行版本', async () => {
    const wrapper = mount(WorkflowRunPanel, { props: { sessionId: 'sess1' } });
    await flushPromises();
    calls.length = 0;

    const stop = wrapper.findAll('.wfr-head-actions button')[1]!;
    expect(stop.text()).toBe('停止运行');
    await stop.trigger('click');
    expect(stop.text()).toBe('确认停止');
    expect(calls).toHaveLength(0);

    await stop.trigger('click');
    await flushPromises();
    const control = calls.find((call) => call.method === 'swarm.run.control');
    expect(control?.params).toMatchObject({ runId: 'run1', action: 'stop', expectedVersion: 3 });
    expect(calls.some((call) => call.method === 'swarm.run.summary')).toBe(true);
  });

  it('未计量时显示未计量，无运行显示空态，失败显示错误', async () => {
    stubFetch({ summary: { ...SUMMARY.summary, usage: { ...SUMMARY.summary.usage, metered: false, totalTokens: 0 } } });
    const unmetered = mount(WorkflowRunPanel, { props: { sessionId: 'sess1' } });
    await flushPromises();
    expect(unmetered.text()).toContain('未计量');

    stubFetch({ summary: null });
    const empty = mount(WorkflowRunPanel, { props: { sessionId: 'sess1' } });
    await flushPromises();
    expect(empty.text()).toContain('当前会话还没有科研运行');

    stubFetch(null, false);
    const failed = mount(WorkflowRunPanel, { props: { sessionId: 'sess1' } });
    await flushPromises();
    expect(failed.find('.is-error').text()).toContain('运行摘要不可用');
  });
});
