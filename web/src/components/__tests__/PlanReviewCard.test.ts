/** 完整计划入口：折叠右栏时点击计划卡先展开 dock，再激活计划面板。 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import PlanReviewCard from '../ui/PlanReviewCard.vue';
import SessionPlanPanel from '../ui/SessionPlanPanel.vue';
import { usePlugins } from '../../stores/plugins';
import { useWorkbench } from '../../stores/workbench';
import { useWorkspace } from '../../stores/workspace';

const plan = {
  id: 'plan-1', teamId: 'team-1', sessionId: 'sess-1', version: 1, intentVersion: 1,
  objective: '预测 DSH 日志事件', hypotheses: [], experiments: [{ id: 'exp-1', title: 'macro-F1 实验', purpose: 'main', datasetRef: '/data/logs', modelRef: 'model', codePath: 'train.py', evaluationCommand: 'python train.py --macro-f1', args: ['--mode', 'main'], dependsOn: [], metrics: ['macro-F1'] }],
  resourceAssignments: [], evidenceCriteria: ['macro-F1 >= 0.8'], createdAt: '', updatedAt: '',
};

describe('PlanReviewCard', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.unstubAllGlobals();
  });

  it('完整计划面板展示实验数据、模型、代码、参数、指标与依赖', () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    usePlugins().paneRaw['session-plan'] = { plan };
    const wrapper = mount(SessionPlanPanel, { global: { plugins: [pinia] } });
    const text = wrapper.text();
    expect(text).toContain('/data/logs');
    expect(text).toContain('model');
    expect(text).toContain('train.py');
    expect(text).toContain('python train.py --macro-f1');
    expect(text).toContain('--mode');
    expect(text).toContain('macro-F1');
  });

  it('点击完整计划会展开右栏并打开 session-plan', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, result: { panes: [{ id: 'session-plan', title: '完整计划', kind: 'plan-full', source: 'agent.session.get', params: { sessionId: '$session' } }] } }) } as Response)));
    const pinia = createPinia();
    setActivePinia(pinia);
    const ws = useWorkspace();
    ws.sessionPlan = plan as never;
    ws.sessionApproval = { status: 'pending' } as never;
    const wb = useWorkbench();
    wb.setDockCollapsed(true);
    vi.spyOn(usePlugins(), 'openPane');
    const wrapper = mount(PlanReviewCard, { global: { plugins: [pinia] } });
    await usePlugins().restoreDockPanes();
    await wrapper.get('.plan-open-full').trigger('click');
    await flushPromises();
    expect(wb.dockCollapsed).toBe(false);
    expect(usePlugins().activePaneId).toBe('session-plan');
  });
});
