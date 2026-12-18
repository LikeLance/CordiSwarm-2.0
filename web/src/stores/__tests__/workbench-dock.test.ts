/** 外壳几何（右栏）契约：宽度夹取、折叠态与 web-ui 文档持久化。 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { DOCK_WIDTH_DEFAULT, DOCK_WIDTH_MAX, DOCK_WIDTH_MIN, useWorkbench } from '../workbench';

describe('workbench dock geometry', () => {
  const calls: Array<{ method?: string; params?: { key?: string; value?: { dockWidth?: number; dockCollapsed?: boolean } } }> = [];

  beforeEach(() => {
    setActivePinia(createPinia());
    calls.length = 0;
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body ?? '{}')) as typeof calls[number];
      calls.push(request);
      if (request.method === 'store.read') {
        return { ok: true, json: async () => ({ ok: true, result: { value: { dockWidth: 900, dockCollapsed: true } } }) } as Response;
      }
      if (request.method === 'runtime.status') {
        return { ok: true, json: async () => ({ ok: true, result: { version: '0.1.0', mounted: [], registered: [], swarmReady: true } }) } as Response;
      }
      if (request.method === 'capability.list') {
        return { ok: true, json: async () => ({ ok: true, result: [] }) } as Response;
      }
      return { ok: true, json: async () => ({ ok: true, result: null }) } as Response;
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('restores the saved dock width and collapse state within the contract range', async () => {
    const workbench = useWorkbench();

    await workbench.init();

    expect(workbench.dockWidth).toBe(DOCK_WIDTH_MAX);
    expect(workbench.dockCollapsed).toBe(true);
  });

  it('clamps drag widths to the contract range and writes them back', async () => {
    const workbench = useWorkbench();
    await workbench.init();

    workbench.setDockWidth(10);
    expect(workbench.dockWidth).toBe(DOCK_WIDTH_MIN);

    workbench.setDockWidth(4000);
    expect(workbench.dockWidth).toBe(DOCK_WIDTH_MAX);

    await vi.advanceTimersByTimeAsync(300);

    const write = calls.find((call) => call.method === 'store.write');
    expect(write?.params?.key).toBe('web-ui');
    expect(write?.params?.value?.dockWidth).toBe(DOCK_WIDTH_MAX);
  });

  it('falls back to the default width for non-numeric input', async () => {
    const workbench = useWorkbench();
    await workbench.init();

    workbench.setDockWidth(Number.NaN);

    expect(workbench.dockWidth).toBe(DOCK_WIDTH_DEFAULT);
  });

  it('persists the collapse toggle together with a pending width', async () => {
    const workbench = useWorkbench();
    await workbench.init();

    workbench.setDockWidth(400);
    workbench.setDockCollapsed(false);
    await vi.advanceTimersByTimeAsync(300);

    const write = calls.filter((call) => call.method === 'store.write').pop();
    expect(write?.params?.value?.dockWidth).toBe(400);
    expect(write?.params?.value?.dockCollapsed).toBe(false);
  });
});
