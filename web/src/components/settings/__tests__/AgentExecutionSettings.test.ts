import { mount, flushPromises } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AgentExecutionSettings from '../AgentExecutionSettings.vue'
import { rpc } from '../../../lib/rpc'

vi.mock('../../../lib/rpc', () => ({ rpc: { call: vi.fn() } }))
beforeEach(() => { vi.mocked(rpc.call).mockReset() })
describe('Agent execution settings', () => {
  it('defaults to unlimited and saves a positive user limit', async () => {
    vi.mocked(rpc.call).mockResolvedValue({ ok: true, result: { value: null } })
    const wrapper = mount(AgentExecutionSettings)
    await flushPromises()
    expect(wrapper.find('select').element.value).toBe('unlimited')
    await wrapper.find('select').setValue('limited')
    await wrapper.find('input').setValue(12)
    await wrapper.find('button').trigger('click')
    await flushPromises()
    expect(rpc.call).toHaveBeenLastCalledWith('store.write', { key: 'agent-execution', value: { toolRoundLimit: 12 } })
    expect(wrapper.text()).toContain('已保存')
    await wrapper.find('select').setValue('unlimited')
    await wrapper.find('button').trigger('click')
    await flushPromises()
    expect(rpc.call).toHaveBeenLastCalledWith('store.write', { key: 'agent-execution', value: { toolRoundLimit: 0 } })
  })
  it('restores saved values and reports save failure', async () => {
    vi.mocked(rpc.call).mockResolvedValueOnce({ ok: true, result: { value: { toolRoundLimit: 9 } } })
      .mockResolvedValue({ ok: false, error: '连接已断开' })
    const wrapper = mount(AgentExecutionSettings)
    await flushPromises()
    expect(wrapper.find('input').element.value).toBe('9')
    await wrapper.find('input').setValue(0)
    expect(wrapper.find('button').attributes('disabled')).toBeDefined()
    await wrapper.find('input').setValue(7)
    await wrapper.find('button').trigger('click')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').text()).toContain('连接已断开')
    expect(wrapper.text()).not.toContain('已保存')
  })
})
