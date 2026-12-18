import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useWorkbench, type SwarmArchive } from '../workbench';

const experiment = {
  id: 'exp-real-1',
  directory: 'experiments/exp-real-1',
  inputPath: 'experiments/exp-real-1/input.json',
  metricsPath: 'experiments/exp-real-1/metrics.json',
  predictionsPath: 'experiments/exp-real-1/predictions.csv',
  input: { id: 'exp-real-1', seed: 20260904, samples: 3, iterations: 40, aucMin: 0.6, ciLowerMin: 0.5 },
  metrics: { auc: 0.82, ci95: [0.71, 0.9] as [number, number], accuracy: 0.8, f1: 0.78, n: 3 },
  gates: { pass: true, reasons: [] },
  predictionCount: 3,
  predictionSample: [
    { sampleId: '0', pred: 0.1, truth: 0 },
    { sampleId: '1', pred: 0.8, truth: 1 },
    { sampleId: '2', pred: 0.7, truth: 1 },
  ],
  valid: true,
  issues: [],
};

const archive: SwarmArchive = {
  generatedAt: '2026-09-04T00:00:00.000Z',
  storeDir: 'runtime/store',
  teams: [{
    id: 'team-real-1',
    goal: '真实存档合同校验',
    status: 'converged',
    roles: { explorer: 'task-real-1', worker: 'task-real-2', validator: 'task-real-3' },
    createdAt: '2026-09-04T00:00:00.000Z',
    updatedAt: '2026-09-04T00:00:02.000Z',
  }],
  tasks: [
    { id: 'task-real-1', teamId: 'team-real-1', role: 'explorer', title: '探索', status: 'approved', validationRounds: 0, createdAt: '2026-09-04T00:00:00.000Z', updatedAt: '2026-09-04T00:00:01.000Z' },
    { id: 'task-real-2', teamId: 'team-real-1', role: 'worker', title: '实验', status: 'approved', validationRounds: 0, createdAt: '2026-09-04T00:00:00.000Z', updatedAt: '2026-09-04T00:00:01.000Z' },
    { id: 'task-real-3', teamId: 'team-real-1', role: 'validator', title: '审计', status: 'approved', validationRounds: 0, createdAt: '2026-09-04T00:00:00.000Z', updatedAt: '2026-09-04T00:00:02.000Z' },
  ],
  attempts: [],
  events: [],
  outcomes: [{ id: 'out-real-1', teamId: 'team-real-1', goal: '真实存档合同校验', verdict: 'approved', score: 0.85, summary: '质量门通过', createdAt: '2026-09-04T00:00:02.000Z' }],
  experiences: [],
  digest: null,
  lessons: [],
  knowledge: { entryCount: 0, principles: 0, recipes: 0, entries: [] },
  experiments: [experiment],
  latest: { teamId: 'team-real-1', outcome: null, experiment },
  integrity: {
    ok: true,
    issues: [],
    files: [],
    counts: { teams: 1, tasks: 3, attempts: 0, events: 0, outcomes: 1, experiences: 0, experiments: 1, knowledge: 0 },
  },
};

describe('workbench archive RPC contract', () => {
  let archiveAvailable = true;

  beforeEach(() => {
    setActivePinia(createPinia());
    archiveAvailable = true;
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body ?? '{}')) as { method?: string };
      const result = request.method === 'runtime.status'
        ? { version: '0.1.0', port: 8123, mounted: [], registered: [], swarmReady: true }
        : request.method === 'capability.list'
          ? []
          : archiveAvailable ? archive : undefined;
      if (request.method === 'swarm.archive' && !archiveAvailable) {
        return { ok: true, json: async () => ({ ok: false, error: 'archive unavailable' }) } as Response;
      }
      return { ok: true, json: async () => ({ ok: true, result }) } as Response;
    }));
  });

  it('accepts a complete archive response and derives the latest team', async () => {
    const workbench = useWorkbench();

    await workbench.init();

    expect(workbench.online).toBe(true);
    expect(workbench.archive?.teams[0]?.goal).toBe('真实存档合同校验');
    expect(workbench.currentTeam?.id).toBe('team-real-1');
    expect(workbench.tasks).toHaveLength(3);
    expect(workbench.latestExperiment?.inputPath).toContain('input.json');
    expect(workbench.latestExperiment?.metrics?.n).toBe(workbench.latestExperiment?.predictionCount);
  });

  it('keeps team, outcome and experiment context aligned when selecting history', async () => {
    const workbench = useWorkbench();
    const historicalExperiment = { ...experiment, id: 'exp-history', directory: 'experiments/exp-history' };
    const historicalTeam = {
      ...archive.teams[0]!,
      id: 'team-history',
      goal: '历史团队',
      roles: { explorer: 'task-history', worker: 'task-history-worker', validator: 'task-history-validator' },
    };
    const historicalTask = { ...archive.tasks[0]!, id: 'task-history', teamId: historicalTeam.id };
    workbench.archive = {
      ...archive,
      teams: [historicalTeam, ...archive.teams],
      tasks: [historicalTask, ...archive.tasks],
      outcomes: [{ ...archive.outcomes[0]!, id: 'out-history', teamId: historicalTeam.id }, ...archive.outcomes],
      experiences: [{ id: 'memory-history', goal: historicalTeam.goal, teamId: historicalTeam.id, outcomeId: 'out-history', experimentId: historicalExperiment.id, verdict: 'approved', score: 0.85, reflection: '历史结果', tags: [], createdAt: historicalTeam.updatedAt }],
      experiments: [historicalExperiment, ...archive.experiments],
    };

    workbench.selectTeam(historicalTeam.id);

    expect(workbench.currentTeam?.id).toBe(historicalTeam.id);
    // 任务 id 不再冒充会话 id：归属会话由真实会话 RPC 解析后才回填。
    expect(workbench.selectedSessionId).toBeNull();
    expect(workbench.latestOutcome?.id).toBe('out-history');
    expect(workbench.latestExperiment?.id).toBe(historicalExperiment.id);
  });

  it('clears stale archive data when a later refresh cannot read the archive', async () => {
    const workbench = useWorkbench();
    await workbench.init();
    archiveAvailable = false;

    await workbench.refresh();

    expect(workbench.archive).toBeNull();
    expect(workbench.teams).toEqual([]);
    expect(workbench.error).toContain('archive unavailable');
  });
});
