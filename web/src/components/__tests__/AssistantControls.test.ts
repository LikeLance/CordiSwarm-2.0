import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import SpeechInput from '../ui/SpeechInput.vue'
import { readableSpeechError } from '../../lib/speech'
import ArtifactGallery from '../ui/ArtifactGallery.vue'
import { useWorkspace } from '../../stores/workspace'
import { rpc } from '../../lib/rpc'

describe('对话输入与附件', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.spyOn(rpc, 'call').mockResolvedValue({ ok: true, result: { value: { mode: 'browser' } } })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('语音只写入原会话的草稿，忽略取消后的结果', async () => {
    let deliver: (text: string) => void = () => {}
    const abort = vi.fn()
    vi.stubGlobal('SpeechRecognition', class {
      onresult?: (event: unknown) => void
      abort = abort
      start() {
        deliver = text => this.onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: text } }] })
      }
    })
    const ws = useWorkspace()
    ws.sessionId = 'a'
    ws.draftText = '原文'
    const wrapper = mount(SpeechInput)
    await wrapper.get('button').trigger('click')
    await flushPromises()
    deliver('补充')
    expect(ws.draftText).toBe('原文 补充')
    ws.sessionId = 'b'
    await flushPromises()
    deliver('迟到的结果')
    expect(abort).toHaveBeenCalled()
    expect(ws.draftText).toBe('')
    expect(ws.messages).toHaveLength(0)
    wrapper.unmount()
  })

  it('浏览器识别不可用时提示更换服务并保留草稿', async () => {
    vi.stubGlobal('SpeechRecognition', undefined)
    vi.stubGlobal('webkitSpeechRecognition', undefined)
    const ws = useWorkspace()
    ws.draftText = '未发送'
    const wrapper = mount(SpeechInput)
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('不支持语音识别')
    expect(ws.draftText).toBe('未发送')
    wrapper.unmount()
  })

  it('同名文件使用最新记录，切换会话后关闭预览', async () => {
    const ws = useWorkspace()
    ws.sessionId = 'a'
    ws.sessionArtifacts = ['first', 'second'].map(id => ({ id, kind: 'file', relativePath: 'report.txt' }))
    vi.mocked(rpc.call).mockResolvedValue({ ok: true, result: { content: '已生成' } })
    const wrapper = mount(ArtifactGallery)
    expect(wrapper.findAll('.artifact-card')).toHaveLength(1)
    expect(wrapper.get('a').attributes('href')).toBe('/artifact/a/second')
    await wrapper.get('a').trigger('click')
    await flushPromises()
    expect(document.querySelector('.artifact-preview')?.textContent).toContain('已生成')
    ws.sessionId = 'b'
    await flushPromises()
    expect(document.querySelector('.artifact-preview')).toBeNull()
    wrapper.unmount()
  })

  it('右侧产物区在没有文件时显示说明并可收拢', async () => {
    const wrapper = mount(ArtifactGallery, { props: { embedded: true } })
    expect(wrapper.text()).toContain('还没有生成文件')
    expect(wrapper.get('.artifact-gallery').attributes('aria-label')).toBe('生成的文件')
    await wrapper.get('.artifact-collapse').trigger('click')
    expect(wrapper.get('.artifact-collapse').attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.artifact-gallery-body').exists()).toBe(false)
    wrapper.unmount()
  })

  it('语音服务 HTTP 550 显示可操作的错误说明', async () => {
    expect(readableSpeechError(new Error('Error: 语音转写失败（HTTP 550）。已检查接口路径'))).toContain('语音服务暂时不可用（HTTP 550）')
    expect(readableSpeechError('Error: HTTP 404')).toContain('/v1/audio/transcriptions')
  })
})
