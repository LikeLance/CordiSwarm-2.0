import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useLlm } from '../../../stores/llm'
import type { ProviderPreset } from '../../../lib/llm-types'
import ProviderConfigPanel from '../ProviderConfigPanel.vue'

function provider(): ProviderPreset {
  return {
    id: 'demo',
    name: 'Demo',
    kind: 'remote',
    protocol: 'openai-chat',
    baseUrl: 'https://example.test/v1',
    defaultModel: 'demo-model',
    models: ['demo-model'],
    requiresKey: true,
  }
}

describe('ProviderConfigPanel', () => {
  it('连接测试调用真实探测并展示状态信息', async () => {
    setActivePinia(createPinia())
    const llm = useLlm()
    llm.loaded = true
    llm.providers = [provider()]
    llm.selected = 'demo'
    vi.spyOn(llm, 'refresh').mockResolvedValue()
    const probe = vi.spyOn(llm, 'testProvider').mockResolvedValue({ ok: true, status: 200, latencyMs: 42, modelCount: 3 })
    const wrapper = mount(ProviderConfigPanel)

    await wrapper.get('.pcp-card-head').trigger('click')
    const button = wrapper.findAll('button').find((item) => item.text() === '连接测试')
    expect(button).toBeDefined()
    await button!.trigger('click')

    await vi.waitFor(() => expect(probe).toHaveBeenCalledWith('demo'))
    expect(wrapper.text()).toContain('连接成功 · HTTP 200 · 42 ms · 3 个模型')
    wrapper.unmount()
  })

  it('新增供应商走预设安装：选择预设后调用安装接口', async () => {
    setActivePinia(createPinia())
    const llm = useLlm()
    llm.loaded = true
    llm.providers = []
    llm.availablePresets = [provider()]
    vi.spyOn(llm, 'refresh').mockResolvedValue()
    const load = vi.spyOn(llm, 'load').mockResolvedValue()
    const install = vi.spyOn(llm, 'installProvider').mockResolvedValue(true)
    const wrapper = mount(ProviderConfigPanel)

    // 新增供应商先打开预设选择器，再由预设卡片触发安装
    await wrapper.get('.pcp-btn.primary').trigger('click')
    await vi.waitFor(() => expect(load).toHaveBeenCalled())

    const card = wrapper.get('.pcp-preset-card')
    expect(card.text()).toContain('https://example.test/v1')
    await card.trigger('click')

    await vi.waitFor(() => expect(install).toHaveBeenCalledWith('demo'))
    wrapper.unmount()
  })
})
