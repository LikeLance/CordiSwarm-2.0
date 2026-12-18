import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useWorkbench } from '../workbench';

describe('workbench capability lifecycle', () => {
  let mounted: string[];

  beforeEach(() => {
    setActivePinia(createPinia());
    mounted = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body ?? '{}')) as { method?: string; params?: { name?: string } };
      if (request.method === 'runtime.status') {
        return { ok: true, json: async () => ({ ok: true, result: { version: '0.1.0', mounted, registered: [], swarmReady: true } }) } as Response;
      }
      if (request.method === 'capability.list') {
        return { ok: true, json: async () => ({ ok: true, result: mounted }) } as Response;
      }
      if (request.method === 'capability.mount' && request.params?.name) {
        mounted = [...new Set([...mounted, request.params.name])];
        return { ok: true, json: async () => ({ ok: true, result: mounted }) } as Response;
      }
      if (request.method === 'capability.unmount' && request.params?.name) {
        mounted = mounted.filter((name) => name !== request.params?.name);
        return { ok: true, json: async () => ({ ok: true, result: mounted }) } as Response;
      }
      return { ok: true, json: async () => ({ ok: false, error: 'archive unavailable' }) } as Response;
    }));
  });

  it('mounts and unmounts a capability through the real RPC contract', async () => {
    const workbench = useWorkbench();

    await workbench.mountCapability('kb-engine');
    expect(workbench.mountedCapabilities).toEqual(['kb-engine']);

    await workbench.unmountCapability('kb-engine');
    expect(workbench.mountedCapabilities).toEqual([]);
  });
});
