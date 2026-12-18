import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useCluster } from '../cluster';

function reply(result: unknown): Response {
  return { ok: true, json: async () => ({ ok: true, result }) } as Response;
}

describe('cluster live report loading', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body ?? '{}')) as { method?: string };
      switch (request.method) {
        case 'store.read':
          return reply({ value: null });
        case 'runtime.status':
          return reply({ version: '0.1.0', swarmReady: true });
        case 'cluster.create':
          return reply({ seed: 20260901, nodeCount: 16 });
        case 'cluster.status':
          return reply({
            step: 0,
            seed: 20260901,
            nodeCount: 16,
            aliveCount: 16,
            txCount: 0,
            pendingClaims: 0,
            violations: 0,
            consistent: true,
            digest: '0xstatus',
          });
        case 'cluster.topology':
          return reply([{ id: 'n0', role: 'aggregator', neighbors: [] }]);
        case 'cluster.node_state':
        case 'cluster.events':
          return reply([]);
        case 'cluster.circuit_status':
        case 'cluster.recovery_report':
          return reply(null);
        case 'cluster.bench_report':
          return reply({ scenario: 'pipeline', seeds: [], strategies: [], relative: {}, generatedAt: '2026-09-05T00:00:00.000Z' });
        case 'cluster.chaos_report':
          return reply({
            generatedAt: '2026-09-05T00:00:00.000Z',
            total: 1,
            passed: 1,
            cases: [{
              id: 'crash-single',
              kind: 'crash',
              params: {},
              injectStep: 1,
              detectStep: 2,
              recoverStep: 3,
              consistencyRate: 1,
              hungTxs: 0,
              doubleCommit: 0,
              pass: true,
            }],
          });
        default:
          return reply(null);
      }
    }));
  });

  afterEach(() => {
    useCluster().stopPolling();
    vi.unstubAllGlobals();
  });

  it('loads persisted reports and derives available metrics on first entry', async () => {
    const cluster = useCluster();

    await cluster.init();

    expect(cluster.rpcOk).toBe(true);
    expect(cluster.benchmark?.scenario).toBe('pipeline');
    expect(cluster.chaos?.passed).toBe(1);
    expect(cluster.metrics.consistency_rate).toBe(1);
    expect(Number.isNaN(cluster.metrics.task_completion_rate)).toBe(true);
  });
});
