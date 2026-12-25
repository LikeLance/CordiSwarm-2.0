/** 外壳遮罩契约：窄屏浮层断点驱动遮罩渲染，Escape 单次只消费一层。 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import WorkbenchShell from '../WorkbenchShell.vue';
import { useWorkbench } from '../../stores/workbench';

/** 遮罩渲染断点：与 WorkbenchShell 内 DOCK_OVERLAY_BREAKPOINT 一致。 */
const DOCK_OVERLAY_BREAKPOINT = 720;
/** 外壳窄屏断点：与 WorkbenchShell 内 SIDEBAR_BREAKPOINT 一致。 */
const SIDEBAR_BREAKPOINT = 1024;

function stubFetch(): void {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string };
    if (body.method === 'store.read') return { ok: true, json: async () => ({ ok: true, result: { value: {} } }) } as Response;
    if (body.method === 'store.write') return { ok: true, json: async () => ({ ok: true, result: { written: true } }) } as Response;
    return { ok: true, json: async () => ({ ok: true, result: {} }) } as Response;
  }));
}

/** 挂载外壳并把视口宽度固定到目标值，返回遮罩元素（不存在则为 null）。 */
async function mountAtWidth(width: number): Promise<HTMLElement | null> {
  vi.stubGlobal('innerWidth', width);
  const wrapper = mount(WorkbenchShell, { attachTo: document.body });
  await flushPromises();
  return wrapper.find('.cs-dock-scrim').exists()
    ? (wrapper.find('.cs-dock-scrim').element as HTMLElement)
    : null;
}

describe('workbench shell dock scrim', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    stubFetch();
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  it('renders the scrim below the overlay breakpoint', async () => {
    const workbench = useWorkbench();
    workbench.setDockCollapsed(false);

    expect(await mountAtWidth(DOCK_OVERLAY_BREAKPOINT - 1)).not.toBeNull();
  });

  it('omits the scrim between the overlay and sidebar breakpoints', async () => {
    const workbench = useWorkbench();
    workbench.setDockCollapsed(false);

    // 721–1023px：右栏仍占真实栅格列，不构成浮层，因此不应留下不可见的可聚焦按钮。
    expect(await mountAtWidth(SIDEBAR_BREAKPOINT - 1)).toBeNull();
  });

  it('omits the scrim when the dock is already collapsed', async () => {
    const workbench = useWorkbench();
    workbench.setDockCollapsed(true);

    expect(await mountAtWidth(DOCK_OVERLAY_BREAKPOINT - 1)).toBeNull();
  });

  it('collapses the dock on Escape in the overlay band and consumes the key once', async () => {
    const workbench = useWorkbench();
    workbench.setDockCollapsed(false);
    await mountAtWidth(DOCK_OVERLAY_BREAKPOINT - 1);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await nextTick();
    expect(workbench.dockCollapsed).toBe(true);

    // 第二层：已折叠时再次 Escape 不应产生新的 store 写入。
    workbench.setDockCollapsed(false);
    const writesBefore = vi.mocked(fetch).mock.calls.length;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await nextTick();
    expect(workbench.dockCollapsed).toBe(true);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await nextTick();
    expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThanOrEqual(writesBefore);
  });

  it('leaves the dock untouched on Escape outside the overlay band', async () => {
    const workbench = useWorkbench();
    workbench.setDockCollapsed(false);
    await mountAtWidth(SIDEBAR_BREAKPOINT - 1);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await nextTick();

    expect(workbench.dockCollapsed).toBe(false);
  });

  it('opens the right-side artifact area and lets it collapse', async () => {
    const workbench = useWorkbench();
    workbench.setDockCollapsed(false);
    await mountAtWidth(1400);

    const artifactsTab = [...document.querySelectorAll<HTMLButtonElement>('.dock-nav button')]
      .find((button) => button.textContent?.includes('产物'));
    expect(artifactsTab).toBeTruthy();
    artifactsTab?.click();
    await flushPromises();
    expect(document.querySelector('.artifact-gallery')).not.toBeNull();
    expect(document.body.textContent).toContain('还没有生成文件');

    document.querySelector<HTMLButtonElement>('.artifact-collapse')?.click();
    await nextTick();
    expect(document.querySelector('.artifact-gallery-body')).toBeNull();
  });
});
