import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useWorkbench } from '../workbench';

describe('workbench theme persistence', () => {
  const calls: Array<{ method?: string; params?: { key?: string; value?: { theme?: string; themePreference?: string } } }> = [];
  let stored: Record<string, unknown> = {};

  beforeEach(() => {
    setActivePinia(createPinia());
    calls.length = 0;
    stored = {};
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body ?? '{}')) as typeof calls[number];
      calls.push(request);
      if (request.method === 'store.read') {
        return { ok: true, json: async () => ({ ok: true, result: { value: stored } }) } as Response;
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

  it('restores the saved themePreference during initialization', async () => {
    stored = { theme: 'light', themePreference: 'dark' };
    const workbench = useWorkbench();

    await workbench.init();

    expect(workbench.theme).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.dataset.csTheme).toBe('dark');
  });

  it('旧字段 theme 不再回写偏好，缺省即跟随系统', async () => {
    stored = { theme: 'dark' };
    const workbench = useWorkbench();

    await workbench.init();

    expect(workbench.themePreference).toBe('system');
    const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    expect(workbench.theme).toBe(dark ? 'dark' : 'light');
  });

  it('writes a changed theme through store.write', async () => {
    const workbench = useWorkbench();
    await workbench.init();

    workbench.setTheme('light');
    vi.advanceTimersByTime(300);
    await Promise.resolve();

    const write = calls.find((call) => call.method === 'store.write');
    expect(write?.params?.key).toBe('web-ui');
    expect(write?.params?.value?.theme).toBe('light');
  });
});
