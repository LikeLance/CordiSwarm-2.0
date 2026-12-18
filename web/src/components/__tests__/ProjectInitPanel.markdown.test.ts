import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import ProjectInitPanel from '../ProjectInitPanel.vue'

/** 线上真实返回的提问原文（含 Markdown 加粗与分点）。 */
const QUESTION = [
  '这个项目的首要成功标志是哪一种（可勾选一个主项 + 一个次要项）？',
  '',
  '**A) 能力沉淀型（工程）**：在 CordiSwarm 里落一个可复用的「无视觉科研绘图」capability/plugin——输入数据 + 文字意图，输出可复现的绘图代码与图文件。',
  '',
  '**B) 研究评测型（科研）**：把它当作研究课题，建 benchmark 做受控比较（如 NP024 的跨模型配对 bootstrap、AUC 差 CI + 经验 p）。',
  '',
  '请回复形如「主：A。次：D。」，并补一句"具体到什么程度算成功"。',
].join('\n')

describe('项目初始化面板 Markdown 渲染', () => {
  it('提问正文按 Markdown 渲染为 <strong>，不残留 ** 标记', () => {
    const wrapper = mount(ProjectInitPanel, {
      props: {
        init: {
          phase: 'questioning',
          entries: [],
          pending: { dimension: 'goal', question: QUESTION, sources: ['knowledge:kb-1'], askedAt: 't' },
          charter: null,
        },
      },
    })

    const strongs = wrapper.findAll('.cs-init-question-text strong')
    expect(strongs.length).toBe(2)
    expect(strongs[0]!.text()).toBe('A) 能力沉淀型（工程）')
    expect(strongs[1]!.text()).toBe('B) 研究评测型（科研）')

    // 正文里不应再出现任何未解析的 ** 标记
    expect(wrapper.find('.cs-init-question-text').text()).not.toContain('**')

    // 每个空行切分的自然段各成一个 <p>
    expect(wrapper.findAll('.cs-init-question-text .cs-init-paragraph').length).toBe(4)
  })

  it('纲领正文按 Markdown 渲染为标题与列表', () => {
    const wrapper = mount(ProjectInitPanel, {
      props: {
        init: {
          phase: 'awaiting_approval',
          entries: [],
          pending: null,
          charter: {
            version: 1,
            markdown: '# 蜂群项目纲领\n\n## 目标与价值\n\n- 跑通闭环\n- **零人工返工**\n',
            json: { title: '蜂群' },
            draftedAt: 't',
          },
        },
      },
    })

    const body = wrapper.find('.cs-init-charter-body')
    expect(body.find('h1').text()).toBe('蜂群项目纲领')
    expect(body.find('h2').text()).toBe('目标与价值')
    expect(body.findAll('li').length).toBe(2)
    expect(body.find('li strong').text()).toBe('零人工返工')
    expect(body.text()).not.toContain('**')
  })
})
