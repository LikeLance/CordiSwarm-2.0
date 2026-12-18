import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import TeamTaskGraph from '../cluster/TeamTaskGraph.vue';
import type { TaskGraphNode } from '../cluster/TeamTaskGraph.vue';

const TASKS: TaskGraphNode[] = [
  {
    id: 't1',
    subject: '锁定评测口径与验收阈值',
    state: 'completed',
    assignee: '阿墨',
    model: 'deepseek-flash',
    dependencySubjects: [],
    depth: 0,
    kind: 'requirements',
    round: 1,
    verdict: 'pass',
  },
  {
    id: 't2',
    subject: '实现评测脚本与患者级划分',
    state: 'running',
    assignee: '阿墨',
    model: 'deepseek-flash',
    dependencySubjects: ['锁定评测口径与验收阈值'],
    depth: 1,
    kind: 'implementation',
    round: 0,
    verdict: '',
  },
  {
    id: 't3',
    subject: '独立验证指标与划分一致性',
    state: 'blocked',
    assignee: '阿烛',
    model: 'deepseek-v4-pro',
    dependencySubjects: ['实现评测脚本与患者级划分'],
    depth: 2,
    kind: 'verification',
    round: 0,
    verdict: '',
  },
];

describe('团队任务图', () => {
  it('节点给出中文种类与状态，并按标题连出依赖', () => {
    const wrapper = mount(TeamTaskGraph, { props: { tasks: TASKS } });
    const nodes = wrapper.findAll('.ttg-node');
    expect(nodes).toHaveLength(3);
    expect(nodes[0]!.text()).toContain('需求');
    expect(nodes[0]!.text()).toContain('已完成');
    expect(nodes[2]!.text()).toContain('等依赖');
    expect(wrapper.findAll('path[marker-end]')).toHaveLength(2);
  });

  it('选中任务显示负责人与依赖标题，不显示内部标识', async () => {
    const wrapper = mount(TeamTaskGraph, { props: { tasks: TASKS, selectedId: 't2' } });
    const detail = wrapper.find('.ttg-detail');
    expect(detail.text()).toContain('实现评测脚本与患者级划分');
    expect(detail.text()).toContain('在办');
    expect(detail.text()).toContain('阿墨');
    expect(detail.text()).toContain('锁定评测口径与验收阈值');
    expect(detail.text()).not.toContain('t1');
    expect(detail.text()).not.toContain('t2');
  });

  it('选中与取消选中都通过事件上报（选中态由父级持有）', async () => {
    const fresh = mount(TeamTaskGraph, { props: { tasks: TASKS } });
    await fresh.findAll('.ttg-node')[1]!.trigger('click');
    expect(fresh.emitted('select')?.[0]).toEqual(['t2']);

    const selected = mount(TeamTaskGraph, { props: { tasks: TASKS, selectedId: 't2' } });
    await selected.findAll('.ttg-node')[1]!.trigger('click');
    expect(selected.emitted('select')?.[0]).toEqual(['']);
  });

  it('无任务时不渲染图', () => {
    const wrapper = mount(TeamTaskGraph, { props: { tasks: [] } });
    expect(wrapper.findAll('.ttg-node')).toHaveLength(0);
  });
});
