import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import AgentCollaborationWeb from '../cluster/AgentCollaborationWeb.vue';
import type { WebLink, WebMember, WebTask } from '../cluster/AgentCollaborationWeb.vue';

const MEMBERS: WebMember[] = [
  { id: 'm1', name: '阿墨', role: '执行者', model: 'deepseek-flash', activity: 'working', done: 1, total: 2, currentTask: '实现评测脚本', unread: 2 },
  { id: 'm2', name: '阿烛', role: '验证者', model: 'deepseek-v4-pro', activity: 'idle', done: 0, total: 1, currentTask: '', unread: 0 },
];

const TASKS: WebTask[] = [
  { id: 't1', subject: '锁定评测口径', state: 'completed', assignee: '阿墨', kind: 'requirements', verdict: 'pass', dependencySubjects: [] },
  { id: 't2', subject: '实现评测脚本', state: 'running', assignee: '阿墨', kind: 'implementation', verdict: '', dependencySubjects: ['锁定评测口径'] },
  { id: 't3', subject: '独立验证指标', state: 'blocked', assignee: '阿烛', kind: 'verification', verdict: '', dependencySubjects: ['实现评测脚本'] },
];

const LINKS: WebLink[] = [
  { from: '队长', to: '阿墨', count: 3 },
  { from: '阿烛', to: '队长', count: 1 },
];

function mountWeb(overrides: Partial<{ members: WebMember[]; tasks: WebTask[]; links: WebLink[] }> = {}) {
  return mount(AgentCollaborationWeb, {
    props: {
      name: '分割评测',
      phase: 'running',
      members: overrides.members ?? MEMBERS,
      tasks: overrides.tasks ?? TASKS,
      links: overrides.links ?? LINKS,
    },
  });
}

describe('协作网络', () => {
  it('以队长为中心展开成员与任务节点，并连出四类线', () => {
    const wrapper = mountWeb();
    const nodes = wrapper.findAll('.web-node');
    expect(nodes).toHaveLength(1 + MEMBERS.length + TASKS.length);
    expect(nodes[0]!.text()).toContain('队长');
    expect(nodes[0]!.text()).toContain('分割评测');
    expect(wrapper.findAll('.web-edge.is-delegate')).toHaveLength(2);
    expect(wrapper.findAll('.web-edge.is-own')).toHaveLength(3);
    expect(wrapper.findAll('.web-edge.is-depend')).toHaveLength(2);
    expect(wrapper.findAll('.web-edge.is-talk')).toHaveLength(2);
  });

  it('节点文案为中文种类与状态，不含内部标识', () => {
    const wrapper = mountWeb();
    const text = wrapper.text();
    expect(text).toContain('需求 · 已完成');
    expect(text).toContain('实现 · 在办');
    expect(text).toContain('验证 · 等依赖');
    expect(text).not.toContain('in_progress');
    expect(text).not.toContain('t1');
    expect(text).not.toContain('attemptId');
  });

  it('选中任务或成员给出可读详情，再点收起', async () => {
    const wrapper = mountWeb();
    const task = wrapper.findAll('.web-node.is-task').find((node) => node.text().includes('实现评测脚本'))!;
    await task.trigger('click');
    const detail = wrapper.find('.web-detail');
    expect(detail.text()).toContain('实现评测脚本');
    expect(detail.text()).toContain('阿墨');
    expect(detail.text()).toContain('锁定评测口径');
    expect(detail.text()).not.toContain('t1');

    await task.trigger('click');
    expect(wrapper.find('.web-detail').exists()).toBe(false);
  });

  it('键盘回车同样可以选中节点', async () => {
    const wrapper = mountWeb();
    await wrapper.findAll('.web-node')[1]!.trigger('keydown.enter');
    expect(wrapper.find('.web-detail').text()).toContain('阿墨');
  });

  it('悬停时其余连线被压低，命中连线保持高亮', async () => {
    const wrapper = mountWeb();
    await wrapper.findAll('.web-node')[1]!.trigger('mouseenter');
    expect(wrapper.findAll('.web-edge.is-active').length).toBeGreaterThan(0);
    expect(wrapper.find('g.is-dim').exists()).toBe(true);
  });

  it('无成员无任务时给出空态提示', () => {
    const wrapper = mountWeb({ members: [], tasks: [], links: [] });
    expect(wrapper.find('.web-empty').text()).toContain('当前没有协作成员');
  });

  it('只有任务没有成员时仍然展开网络，任务挂在队长下', () => {
    const wrapper = mountWeb({ members: [], links: [] });
    expect(wrapper.find('.web-empty').exists()).toBe(false);
    expect(wrapper.findAll('.web-node')).toHaveLength(1 + TASKS.length);
    expect(wrapper.findAll('.web-edge.is-own')).toHaveLength(TASKS.length);
    expect(wrapper.findAll('.web-edge.is-delegate')).toHaveLength(0);
  });
});
