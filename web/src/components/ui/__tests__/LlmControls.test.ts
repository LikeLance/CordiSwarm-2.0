import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useLlm } from '../../../stores/llm'
import LlmControls from '../LlmControls.vue'
import type { LlmStatus, ProviderPreset } from '../../../lib/llm-types'

function provider(id: string, name: string, model: string, reasoningEfforts?: Record<string, string | null>): ProviderPreset {
  return {
    id,
    name,
    kind: 'remote',
    protocol: 'openai-chat',
    baseUrl: 'https://example.test/v1',
    defaultModel: model,
    models: [model],
    requiresKey: false,
    modelDetails: [{ id: model, ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }) }],
  }
}

function status(providerId: string, providerName: string, model: string, thinkingEffort: LlmStatus['thinkingEffort'] = 'off'): LlmStatus {
  return {
    provider: providerId,
    providerName,
    kind: 'remote',
    protocol: 'openai-chat',
    model,
    baseUrl: 'https://example.test/v1',
    apiKeySet: false,
    thinkingEffort,
    ollama: { running: false, managed: false, baseUrl: 'http://127.0.0.1:11434/v1', models: [] },
  }
}

describe('LlmControls 三栏模型选择器', () => {
  it('切换供应商后，思考档位提交当前浏览供应商和模型', async () => {
    setActivePinia(createPinia())
    const llm = useLlm()
    llm.loaded = true
    llm.providers = [
      provider('alpha', 'Alpha', 'alpha-model', { off: null, high: 'high' }),
      provider('beta', 'Beta', 'beta-model', { off: null, low: 'low' }),
    ]
    llm.selected = 'alpha'
    llm.status = status('alpha', 'Alpha', 'alpha-model', 'high')
    const select = vi.spyOn(llm, 'select').mockResolvedValue(true)
    const wrapper = mount(LlmControls)

    await wrapper.get('button[aria-label="选择大语言模型"]').trigger('click')
    const providerButtons = [...document.body.querySelectorAll<HTMLButtonElement>('.llm-col:first-child .llm-item')]
    providerButtons.find((button) => button.textContent?.includes('Beta'))?.click()
    await wrapper.vm.$nextTick()

    const effortButtons = [...document.body.querySelectorAll<HTMLButtonElement>('.llm-col:last-child .llm-item')]
    expect(effortButtons.map((button) => button.textContent?.trim())).toEqual(['炼气（低）', '关闭'])
    effortButtons.find((button) => button.textContent?.trim() === '炼气（低）')?.click()
    await vi.waitFor(() => expect(select).toHaveBeenCalledWith('beta', 'beta-model', undefined, undefined, 'low'))
    wrapper.unmount()
  })

  it('未知模型能力只显示关闭，避免界面显示不可用档位', async () => {
    setActivePinia(createPinia())
    const llm = useLlm()
    llm.loaded = true
    llm.providers = [provider('unknown', 'Unknown', 'unknown-model')]
    llm.selected = 'unknown'
    llm.status = status('unknown', 'Unknown', 'unknown-model', 'off')
    const wrapper = mount(LlmControls)

    await wrapper.get('button[aria-label="选择大语言模型"]').trigger('click')
    const effortButtons = [...document.body.querySelectorAll<HTMLButtonElement>('.llm-col:last-child .llm-item')]
    expect(effortButtons.map((button) => button.textContent?.trim())).toEqual(['关闭'])
    wrapper.unmount()
  })

  it('按元婴到炼气的顺序显示档位，并合并底层等价选项', async () => {
    setActivePinia(createPinia())
    const llm = useLlm()
    llm.loaded = true
    llm.providers = [provider('all', 'All', 'all-model', {
      off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max',
    })]
    llm.selected = 'all'
    llm.status = status('all', 'All', 'all-model', 'high')
    const wrapper = mount(LlmControls)
    await wrapper.get('button[aria-label="选择大语言模型"]').trigger('click')
    const effortButtons = [...document.body.querySelectorAll<HTMLButtonElement>('.llm-col:last-child .llm-item')]
    expect(effortButtons.map((button) => button.textContent?.trim())).toEqual([
      '元婴（极高）', '金丹（高）', '筑基（中）', '炼气（低）', '关闭',
    ])
    wrapper.unmount()
  })

  it('选择请求失败时不抛出未处理异常，控件恢复可用', async () => {
    setActivePinia(createPinia())
    const llm = useLlm()
    llm.loaded = true
    llm.providers = [provider('alpha', 'Alpha', 'alpha-model', { off: null, high: 'high' })]
    llm.selected = 'alpha'
    llm.status = status('alpha', 'Alpha', 'alpha-model')
    const select = vi.spyOn(llm, 'select').mockRejectedValue(new Error('network'))
    const wrapper = mount(LlmControls)
    await wrapper.get('button[aria-label="选择大语言模型"]').trigger('click')
    const high = [...document.body.querySelectorAll<HTMLButtonElement>('.llm-col:last-child .llm-item')].find((button) => button.textContent?.trim() === '金丹（高）')
    high?.click()
    await vi.waitFor(() => expect(select).toHaveBeenCalled())
    await vi.waitFor(() => expect(high?.disabled).toBe(false))
    wrapper.unmount()
  })
})
