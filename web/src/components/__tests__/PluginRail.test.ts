/** 右栏标签条：标签只列已打开的面板，DSH 宿主面板按检出配置出现在新增菜单。 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import PluginRail from '../PluginRail.vue';
import type { DockPane } from '../../stores/plugins';
import { useWorkbench } from '../../stores/workbench';

interface Call { method: string; params: Record<string, unknown> }

const DOCK: DockPane[] = [
  { id: 'tasks', title: '任务管理', description: '集群成员树', kind: 'team', source: 'swarm.team.members', order: 1, defaultOpen: true, plugin: 'swarm' },
  { id: 'context', title: '上下文', description: '上下文预算与注入', kind: 'context', source: 'context.budget.snapshot', order: 2, defaultOpen: true, plugin: 'context' },
];

function stubDock(): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Call;
    calls.push(body);
    if (body.method === 'capability.dock') return { ok: true, json: async () => ({ ok: true, result: { panes: DOCK } }) } as Response;
    if (body.method === 'store.read') return { ok: true, json: async () => ({ ok: true, result: { value: {} } }) } as Response;
    if (body.method === 'store.write') return { ok: true, json: async () => ({ ok: true, result: { written: true } }) } as Response;
    return { ok: true, json: async () => ({ ok: true, result: {} }) } as Response;
  }));
  return calls;
}

function tabTitles(wrapper: ReturnType<typeof mount>): string[] {
  return wrapper.findAll('.plugin-rail-tab-title').map((node) => node.text());
}

async function openAddMenu(wrapper: ReturnType<typeof mount>): Promise<string[]> {
  await wrapper.get('.cs-menu-trigger').trigger('click');
  await nextTick();
  return [...document.body.querySelectorAll('.cs-menu-panel .plugin-row strong')].map((node) => node.textContent ?? '');
}

/** 检出配置走 window.__CS_DSH_HOME__（优先级高于构建期变量 VITE_DSH_HOME），用例之间必须清干净。 */
function setDshHome(home: string | null): void {
  const scope = window as unknown as { __CS_DSH_HOME__?: string };
  delete scope.__CS_DSH_HOME__;
  vi.stubEnv('VITE_DSH_HOME', '');
  if (home !== null) scope.__CS_DSH_HOME__ = home;
}

describe('plugin rail header', () => {
  let pinia: ReturnType<typeof createPinia>;

  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.unstubAllGlobals();
    setDshHome(null);
    // 右栏默认收起（产品默认）：展开态用例显式展开，收起态用例自行设置
    useWorkbench().setDockCollapsed(false);
  });

  it('lists only opened dock panes and hides the DSH host from the add menu when no checkout is configured', async () => {
    stubDock();
    const wrapper = mount(PluginRail, { global: { plugins: [pinia], stubs: { DshPluginHost: true } } });
    await flushPromises();

    expect(tabTitles(wrapper)).toEqual(['任务管理', '上下文']);
    expect(await openAddMenu(wrapper)).not.toContain('DSH 插件');

    wrapper.unmount();
  });

  it('keeps only the expand toggle in the header while the rail is collapsed', async () => {
    stubDock();
    const wrapper = mount(PluginRail, { global: { plugins: [pinia], stubs: { DshPluginHost: true } } });
    await flushPromises();

    useWorkbench().setDockCollapsed(true);
    await nextTick();

    expect(wrapper.findAll('.plugin-rail-head button').map((node) => node.attributes('aria-label'))).toEqual(['展开插件侧栏']);
    expect(wrapper.findAll('.plugin-rail-tab-slot')).toHaveLength(0);

    wrapper.unmount();
  });

  it('offers the DSH host panel in the add menu and opens it as a closable tab', async () => {
    stubDock();
    setDshHome('/opt/dsh-checkout');
    const wrapper = mount(PluginRail, { global: { plugins: [pinia], stubs: { DshPluginHost: true } } });
    await flushPromises();

    expect(await openAddMenu(wrapper)).toContain('DSH 插件');

    const row = [...document.body.querySelectorAll<HTMLElement>('.cs-menu-panel .plugin-row')]
      .find((node) => node.textContent?.includes('DSH 插件'));
    row?.click();
    await nextTick();

    expect(tabTitles(wrapper)).toEqual(['任务管理', '上下文', 'DSH 插件']);

    await wrapper.get('.plugin-rail-tab-slot:last-child .plugin-rail-tab-close').trigger('click');

    expect(tabTitles(wrapper)).toEqual(['任务管理', '上下文']);

    wrapper.unmount();
  });
});
