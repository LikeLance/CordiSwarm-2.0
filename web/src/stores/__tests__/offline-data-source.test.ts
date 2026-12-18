import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useCluster } from '../cluster';
import { useWorkbench } from '../workbench';

describe('offline data source contract', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline (test)')));
  });

  it('workbench keeps archive, runtime and capabilities empty when RPC is unavailable', async () => {
    const workbench = useWorkbench();

    await workbench.init();

    expect(workbench.online).toBe(false);
    expect(workbench.archive).toBeNull();
    expect(workbench.runtime).toBeNull();
    expect(workbench.mountedCapabilities).toEqual([]);
    expect(workbench.teams).toEqual([]);
    expect(workbench.tasks).toEqual([]);
  });

  it('cluster keeps result collections empty when RPC is unavailable', async () => {
    const cluster = useCluster();

    await cluster.init();

    expect(cluster.rpcOk).toBe(false);
    expect(cluster.status).toBeNull();
    expect(cluster.topology).toEqual([]);
    expect(cluster.nodeStates).toEqual([]);
    expect(cluster.events).toEqual([]);
    expect(cluster.consensus).toBeNull();
    expect(cluster.schedule).toBeNull();
    expect(cluster.benchmark).toBeNull();
    expect(cluster.chaos).toBeNull();
    expect(cluster.diagnostics).toBeNull();
    expect(cluster.evalReport).toBeNull();

    cluster.stopPolling();
  });
});
