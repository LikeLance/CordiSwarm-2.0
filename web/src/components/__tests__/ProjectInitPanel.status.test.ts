import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import ProjectInitPanel from '../ProjectInitPanel.vue'

const INIT = {
  phase: 'questioning',
  entries: [],
  pending: {
    dimension: 'goal',
    question: '这个项目的最首要成功标志是哪一种？',
    options: [
      { key: 'A', label: '能力沉淀型（工程）' },
      { key: 'B', label: '论文产出型' },
      { key: 'C', label: '竞赛交付型' },
    ],
    multi: false,
    sources: [],
    askedAt: 't',
  },
  charter: null,
}

const MULTI_INIT = {
  ...INIT,
  pending: { ...INIT.pending, dimension: 'acceptance', multi: true },
}

describe('项目初始化面板进度与错误反馈', () => {
  it('忙碌时显示处理中，并禁用操作按钮', () => {
    const wrapper = mount(ProjectInitPanel, { props: { init: INIT, busy: true } })
    expect(wrapper.find('.cs-init-status').text()).toContain('正在处理')
    expect(wrapper.find('.cs-init-draft').attributes('disabled')).toBeDefined()
    expect(wrapper.find('.cs-init-draft').text()).toContain('正在生成')
    expect(wrapper.find('.cs-init-submit').attributes('disabled')).toBeDefined()
  })

  it('失败时以警示样式显示错误原文', () => {
    const wrapper = mount(ProjectInitPanel, {
      props: { init: INIT, error: '创建项目失败，请重试' },
    })
    const status = wrapper.find('.cs-init-status')
    expect(status.classes()).toContain('is-error')
    expect(status.text()).toContain('创建项目失败，请重试')
    expect(status.attributes('role')).toBe('alert')
  })

  it('无忙碌无错误时不占用版面', () => {
    const wrapper = mount(ProjectInitPanel, { props: { init: INIT } })
    expect(wrapper.find('.cs-init-status').exists()).toBe(false)
    expect(wrapper.find('.cs-init-draft').attributes('disabled')).toBeUndefined()
  })

  it('提问中提供退出入口，点击抛出 exit', async () => {
    const wrapper = mount(ProjectInitPanel, { props: { init: INIT } })
    const exit = wrapper.find('.cs-init-exit')
    expect(exit.exists()).toBe(true)
    await exit.trigger('click')
    expect(wrapper.emitted('exit')).toHaveLength(1)
  })

  it('忙碌时退出入口禁用', () => {
    const wrapper = mount(ProjectInitPanel, { props: { init: INIT, busy: true } })
    expect(wrapper.find('.cs-init-exit').attributes('disabled')).toBeDefined()
  })

  it('单选题渲染单选控件，再次点击同一项保持选中而不清空', async () => {
    const wrapper = mount(ProjectInitPanel, { props: { init: INIT } })
    const pickAt = (i: number) => wrapper.findAll('.cs-init-pick')[i]!
    expect(wrapper.findAll('.cs-init-pick')).toHaveLength(4)
    expect(pickAt(0).attributes('type')).toBe('radio')
    expect(wrapper.find('.cs-init-options-hint').text()).toContain('单选题')

    await pickAt(0).setValue(true)
    expect(pickAt(0).classes()).toContain('is-on')
    expect((pickAt(0).element as HTMLInputElement).checked).toBe(true)
    expect(wrapper.find('.cs-init-option').classes()).toContain('is-on')
    expect(wrapper.find('.cs-init-answer-text').text()).toBe('A')

    await pickAt(0).setValue(true)
    expect(pickAt(0).classes()).toContain('is-on')
    expect(wrapper.find('.cs-init-answer-text').text()).toBe('A')
  })

  it('单选题同名分组互斥，换选时前一项自动落选', async () => {
    const wrapper = mount(ProjectInitPanel, { props: { init: INIT } })
    const pickAt = (i: number) => wrapper.findAll('.cs-init-pick')[i]!
    expect(pickAt(0).attributes('name')).toBe(pickAt(1).attributes('name'))
    expect(pickAt(2).attributes('name')).toBe(pickAt(0).attributes('name'))

    await pickAt(0).setValue(true)
    await pickAt(1).setValue(true)
    expect(pickAt(1).classes()).toContain('is-on')
    expect(pickAt(0).classes()).not.toContain('is-on')
    expect(wrapper.find('.cs-init-answer-text').text()).toBe('B')
  })

  it('多选题渲染复选控件，可勾选任意多项并拼接答复', async () => {
    const wrapper = mount(ProjectInitPanel, { props: { init: MULTI_INIT } })
    const pickAt = (i: number) => wrapper.findAll('.cs-init-pick')[i]!
    expect(pickAt(0).attributes('type')).toBe('checkbox')
    expect(wrapper.find('.cs-init-options-hint').text()).toContain('多选题')

    await pickAt(0).setValue(true)
    await pickAt(1).setValue(true)
    await pickAt(2).setValue(true)
    expect(wrapper.findAll('.cs-init-option.is-on')).toHaveLength(3)
    expect(wrapper.find('.cs-init-answer-text').text()).toBe('A、B、C')
  })

  it('多选题可取消已勾选项，取消后答复同步收缩', async () => {
    const wrapper = mount(ProjectInitPanel, { props: { init: MULTI_INIT } })
    const pickAt = (i: number) => wrapper.findAll('.cs-init-pick')[i]!

    await pickAt(0).setValue(true)
    await pickAt(1).setValue(true)
    expect(wrapper.find('.cs-init-answer-text').text()).toBe('A、B')

    await pickAt(0).setValue(false)
    expect(pickAt(0).classes()).not.toContain('is-on')
    expect(wrapper.find('.cs-init-answer-text').text()).toBe('B')
  })

  it('提交答复抛出所选项文本并清空勾选', async () => {
    const wrapper = mount(ProjectInitPanel, { props: { init: MULTI_INIT } })
    const pickAt = (i: number) => wrapper.findAll('.cs-init-pick')[i]!

    await pickAt(0).setValue(true)
    await pickAt(2).setValue(true)
    await wrapper.find('.cs-init-submit').trigger('click')
    expect(wrapper.emitted('answer')?.[0]).toEqual(['A、C'])
  })

  it('收集阶段显示进行中反馈，不渲染提问区', () => {
    const wrapper = mount(ProjectInitPanel, {
      props: { init: { phase: 'collecting', entries: [], pending: null, charter: null } },
    })
    const waiting = wrapper.find('.cs-init-waiting')
    expect(waiting.exists()).toBe(true)
    expect(waiting.text()).toContain('正在检索')
    expect(wrapper.find('.cs-init-question').exists()).toBe(false)
  })

  it('起草纲领阶段显示纲领生成中反馈', () => {
    const wrapper = mount(ProjectInitPanel, {
      props: { init: { phase: 'drafting_charter', entries: [], pending: null, charter: null } },
    })
    expect(wrapper.find('.cs-init-waiting').text()).toContain('正在起草项目纲领')
  })

  it('提问与已创建阶段不渲染进行中反馈', () => {
    const questioning = mount(ProjectInitPanel, { props: { init: INIT } })
    expect(questioning.find('.cs-init-waiting').exists()).toBe(false)

    const created = mount(ProjectInitPanel, {
      props: { init: { phase: 'created', entries: [], pending: null, charter: { markdown: '# 纲领' } } },
    })
    expect(created.find('.cs-init-waiting').exists()).toBe(false)
  })

  it('后端起草失败时显示原因并给出重试入口', async () => {
    const wrapper = mount(ProjectInitPanel, {
      props: {
        init: { phase: 'drafting_charter', entries: [], pending: null, charter: null, failure: 'terminated' },
      },
    })
    const status = wrapper.find('.cs-init-status')
    expect(status.classes()).toContain('is-error')
    expect(status.text()).toContain('terminated')

    const waiting = wrapper.find('.cs-init-waiting')
    expect(waiting.attributes('role')).toBe('alert')

    const retry = wrapper.findAll('.cs-init-draft')
    expect(retry).toHaveLength(1)
    await retry[0]!.trigger('click')
    expect(wrapper.emitted('draft')).toHaveLength(1)
  })

  it('无失败时不显示错误条与重试入口', () => {
    const wrapper = mount(ProjectInitPanel, {
      props: { init: { phase: 'collecting', entries: [], pending: null, charter: null } },
    })
    expect(wrapper.find('.cs-init-status').exists()).toBe(false)
    expect(wrapper.find('.cs-init-draft').exists()).toBe(false)
  })
})
