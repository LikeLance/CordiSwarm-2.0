/** 右栏上下文面板：超预算时如实显示真实百分比，条形与 aria 仍按 0–100 钳位。 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import DockContextPanel from '../ui/DockContextPanel.vue';
import { usePlugins } from '../../stores/plugins';

interface Call { method: string; params: Record<string, unknown> }

/** 真实回包形状：budget.percent 由 runtime 按 usedTokens/windowTokens 计算，可超过 100。 */
function stubRpc(snapshot: Record<string, unknown>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Call;
    calls.push(body);
    if (body.method === 'capability.dock') {
      return { ok: true, json: async () => ({ ok: true, result: { panes: [{ id: 'context', title: '上下文', description: '上下文预算与注入', kind: 'context', source: 'context.budget.snapshot', params: { sessionId: '$session' }, order: 1, plugin: 'context' }] } }) } as Response;
    }
    if (body.method === 'context.budget.snapshot') {
      return { ok: true, json: async () => ({ ok: true, result: snapshot }) } as Response;
    }
    if (body.method === 'store.read') return { ok: true, json: async () => ({ ok: true, result: { value: {} } }) } as Response;
    return { ok: true, json: async () => ({ ok: true, result: {} }) } as Response;
  }));
  return calls;
}

async function mountPanel(snapshot: Record<string, unknown>) {
  const pinia = createPinia();
  setActivePinia(pinia);
  stubRpc(snapshot);
  const plugins = usePlugins();
  await plugins.restoreDockPanes();
  const wrapper = mount(DockContextPanel, { props: { paneId: 'context', sessionId: 'sess-1' }, global: { plugins: [pinia] } });
  await flushPromises();
  await flushPromises();
  return wrapper;
}

describe('DockContextPanel 窗口占用', () => {
  beforeEach(() => { vi.unstubAllGlobals(); });

  it('超预算时显示真实百分比，条形与 aria 保持 0–100', async () => {
    const wrapper = await mountPanel({ budget: { windowTokens: 8192, usedTokens: 8970, percent: 109.5, estimated: true }, sections: [], injections: [] });

    expect(wrapper.text()).toContain('109.5%');
    const track = wrapper.get('.dock-budget-track');
    expect(track.attributes('aria-valuenow')).toBe('100');
    expect(track.attributes('aria-valuetext')).toBe('109.5%');
    expect(wrapper.get('.dock-budget-fill').attributes('style')).toContain('width: 100%');
  });

  it('未超预算时按真实百分比渲染条形', async () => {
    const wrapper = await mountPanel({ budget: { windowTokens: 10000, usedTokens: 2500, percent: 25, estimated: false }, sections: [], injections: [] });

    expect(wrapper.text()).toContain('25.0%');
    expect(wrapper.get('.dock-budget-fill').attributes('style')).toContain('width: 25%');
  });
});
