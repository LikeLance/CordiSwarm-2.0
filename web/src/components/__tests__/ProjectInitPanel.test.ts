import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import ProjectInitPanel from '../ProjectInitPanel.vue';

describe('项目初始化面板', () => {
  it('提问阶段展示问题，可要求提前生成纲领', async () => {
    const wrapper = mount(ProjectInitPanel, {
      props: {
        init: {
          phase: 'questioning',
          idea: '做一个科研蜂群',
          entries: [{ dimension: 'goal', question: '目标是什么', answer: '跑通闭环', sources: [], askedAt: 't', answeredAt: 't' }],
          pending: { dimension: 'scope', question: 'scope 边界在哪里？', sources: ['knowledge:kb-1'], askedAt: 't' },
          charter: null,
        },
      },
    });
    expect(wrapper.text()).toContain('提问中');
    expect(wrapper.text()).toContain('scope 边界在哪里？');
    await wrapper.find('.cs-init-draft').trigger('click');
    expect(wrapper.emitted('draft')).toHaveLength(1);
  });

  it('待确认阶段展示纲领并回传确认与修改意见', async () => {
    const wrapper = mount(ProjectInitPanel, {
      props: {
        init: {
          phase: 'awaiting_approval',
          idea: '做一个科研蜂群',
          entries: [],
          pending: null,
          charter: { version: 1, markdown: '# 蜂群 项目纲领\n\n## 目标与价值\n\n- 跑通闭环\n', json: { title: '蜂群' }, draftedAt: 't' },
        },
      },
    });
    expect(wrapper.text()).toContain('纲领已生成');
    expect(wrapper.text()).toContain('跑通闭环');
    await wrapper.find('.cs-init-confirm').trigger('click');
    expect(wrapper.emitted('confirm')).toHaveLength(1);
  });

  it('已创建阶段保留状态条与可展开纲领卡，不再显示确认按钮', async () => {
    const wrapper = mount(ProjectInitPanel, {
      props: {
        init: {
          phase: 'created',
          idea: '做一个科研蜂群',
          entries: [],
          pending: null,
          charter: { version: 1, markdown: '# 蜂群 项目纲领\n\n## 目标与价值\n\n- 跑通闭环\n', json: { title: '蜂群' }, draftedAt: 't' },
        },
      },
    });
    expect(wrapper.text()).toContain('项目已创建');
    expect(wrapper.find('.cs-init-confirm').exists()).toBe(false);
    expect(wrapper.find('.cs-init-charter-body').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('跑通闭环');

    await wrapper.find('.cs-init-charter-toggle').trigger('click');
    expect(wrapper.find('.cs-init-charter-body').text()).toContain('跑通闭环');
  });
});