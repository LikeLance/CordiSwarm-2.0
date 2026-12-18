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
      { key: 'A', label: '能力沉淀型（工程）', detail: '落一个可复用的 capability/plugin。' },
      { key: 'B', label: '研究评测型（科研）', detail: '把它当作研究课题。' },
      { key: 'C', label: '一次性交付型（自用）' },
    ],
    multi: false,
    askedAt: 't',
  },
  charter: null,
}

const MULTI_INIT = { ...INIT, pending: { ...INIT.pending, dimension: 'acceptance', multi: true } }

describe('项目初始化面板候选选项', () => {
  it('渲染全部选项与其说明', () => {
    const wrapper = mount(ProjectInitPanel, { props: { init: INIT } })
    const rows = wrapper.findAll('.cs-init-option')
    expect(rows).toHaveLength(4)
    expect(rows[0]!.text()).toContain('能力沉淀型（工程）')
    expect(rows[0]!.text()).toContain('落一个可复用的 capability/plugin。')
    expect(rows[2]!.find('.cs-init-option-detail').exists()).toBe(false)
  })

  it('末项固定为「其他看法」，可填写自由文本并作为答复提交', async () => {
    const wrapper = mount(ProjectInitPanel, { props: { init: INIT } })
    const rows = wrapper.findAll('.cs-init-option')
    const other = rows[rows.length - 1]!
    expect(other.text()).toContain('其他看法')

    const input = other.find('.cs-init-other-input')
    expect(input.attributes('disabled')).toBeDefined()

    await other.find('.cs-init-pick').setValue(true)
    expect(other.classes()).toContain('is-on')
    expect(input.attributes('disabled')).toBeUndefined()

    await input.setValue('先做人群分层再比较')
    expect(wrapper.find('.cs-init-answer-text').text()).toBe('先做人群分层再比较')
    await wrapper.find('.cs-init-submit').trigger('click')
    expect(wrapper.emitted('answer')).toEqual([['先做人群分层再比较']])
  })

  it('自由文本与选项并存时，按选项在前、自填在后拼接', async () => {
    const wrapper = mount(ProjectInitPanel, { props: { init: MULTI_INIT } })
    const rows = wrapper.findAll('.cs-init-option')
    await rows[0]!.find('.cs-init-pick').setValue(true)
    await rows[2]!.find('.cs-init-pick').setValue(true)
    const other = rows[rows.length - 1]!
    await other.find('.cs-init-pick').setValue(true)
    await other.find('.cs-init-other-input').setValue('另加一项消融实验')

    expect(wrapper.find('.cs-init-answer-text').text()).toBe('A、C、另加一项消融实验')
    await wrapper.find('.cs-init-submit').trigger('click')
    expect(wrapper.emitted('answer')).toEqual([['A、C、另加一项消融实验']])
  })

  it('勾选「其他」但未填内容时不能提交', async () => {
    const wrapper = mount(ProjectInitPanel, { props: { init: INIT } })
    const rows = wrapper.findAll('.cs-init-option')
    await rows[rows.length - 1]!.find('.cs-init-pick').setValue(true)
    expect(wrapper.find('.cs-init-submit').attributes('disabled')).toBeDefined()
  })

  it('单选题逐项换选，拼成所选键', async () => {
    const wrapper = mount(ProjectInitPanel, { props: { init: INIT } })
    const rows = wrapper.findAll('.cs-init-option')
    const pick = (i: number) => rows[i]!.find('.cs-init-pick')

    await pick(0)!.setValue(true)
    expect(wrapper.find('.cs-init-answer-text').text()).toBe('A')

    await pick(2)!.setValue(true)
    expect(wrapper.find('.cs-init-answer-text').text()).toBe('C')

    await wrapper.find('.cs-init-submit').trigger('click')
    expect(wrapper.emitted('answer')).toEqual([['C']])
  })

  it('多选题勾选多项，拼成顿号分隔的答复', async () => {
    const wrapper = mount(ProjectInitPanel, { props: { init: MULTI_INIT } })
    const rows = wrapper.findAll('.cs-init-option')
    const pick = (i: number) => rows[i]!.find('.cs-init-pick')

    await pick(0)!.setValue(true)
    await pick(2)!.setValue(true)
    expect(wrapper.find('.cs-init-answer-text').text()).toBe('A、C')

    await wrapper.find('.cs-init-submit').trigger('click')
    expect(wrapper.emitted('answer')).toEqual([['A、C']])
  })

  it('未选项时提交按钮禁用，选后启用', async () => {
    const wrapper = mount(ProjectInitPanel, { props: { init: INIT } })
    expect(wrapper.find('.cs-init-submit').attributes('disabled')).toBeDefined()
    await wrapper.findAll('.cs-init-option')[1]!.find('.cs-init-pick').setValue(true)
    expect(wrapper.find('.cs-init-submit').attributes('disabled')).toBeUndefined()
  })

  it('无选项时不渲染选项区', () => {
    const wrapper = mount(ProjectInitPanel, {
      props: { init: { ...INIT, pending: { ...INIT.pending, options: [] } } },
    })
    expect(wrapper.find('.cs-init-options').exists()).toBe(false)
    expect(wrapper.text()).toContain('这个项目的最首要成功标志是哪一种？')
  })

  it('不再向界面输出检索来源行', () => {
    const wrapper = mount(ProjectInitPanel, {
      props: { init: { ...INIT, pending: { ...INIT.pending, sources: ['knowledge:kb-1', 'workspace:AGENTS.md'] } } },
    })
    expect(wrapper.find('.cs-init-sources').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('knowledge:kb-1')
  })
})
