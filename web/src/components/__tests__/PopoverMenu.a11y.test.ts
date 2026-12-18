/** 下拉菜单的展开、收起与键盘焦点契约 */
import { afterEach, describe, expect, it } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import PopoverMenu from '../ui/PopoverMenu.vue'

const SLOT = `<div class="cs-menu-item">菜单项</div>`

let wrapper: VueWrapper | null = null

/** 挂载并触发一次触发按钮点击；detail 为 0 表示键盘激活。 */
async function open(init: { detail: number }): Promise<VueWrapper> {
  wrapper = mount(PopoverMenu, {
    props: { label: '打开菜单' },
    slots: { default: SLOT },
    attachTo: document.body,
  })
  await wrapper.find('.cs-menu-trigger').trigger('click', init)
  await flushPromises()
  return wrapper
}

function panelEl(): Element | null {
  return document.body.querySelector('.cs-menu-panel')
}

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('PopoverMenu', () => {
  it('点击触发按钮展开面板并同步 aria-expanded', async () => {
    const w = await open({ detail: 1 })

    expect(panelEl()).not.toBeNull()
    expect(w.find('.cs-menu-trigger').attributes('aria-expanded')).toBe('true')
    expect(w.find('.cs-menu-trigger').attributes('aria-haspopup')).toBe('menu')
  })

  it('Esc 收起面板并把焦点交还触发按钮', async () => {
    const w = await open({ detail: 0 })
    expect(panelEl()).not.toBeNull()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()

    expect(panelEl()).toBeNull()
    expect(document.activeElement).toBe(w.find('.cs-menu-trigger').element)
  })

  it('键盘激活时焦点进入面板，鼠标点击时不抢焦点', async () => {
    const byKeyboard = await open({ detail: 0 })
    expect(document.activeElement).toBe(panelEl())

    byKeyboard.unmount()
    document.body.innerHTML = ''

    await open({ detail: 1 })
    expect(document.activeElement).not.toBe(panelEl())
  })
})
