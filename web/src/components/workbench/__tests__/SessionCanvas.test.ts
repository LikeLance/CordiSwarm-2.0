import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import SessionCanvas from '../SessionCanvas.vue';
import { useWorkbench, type CanvasSnapshot, type StageNode, type SwarmArchive } from '../../../stores/workbench';

function makeArchive(): SwarmArchive {
  const experiment = {
    id: 'exp-canvas-1',
    directory: 'experiments/exp-canvas-1',
    inputPath: 'experiments/exp-canvas-1/input.json',
    metricsPath: 'experiments/exp-canvas-1/metrics.json',
    predictionsPath: 'experiments/exp-canvas-1/predictions.csv',
    input: { id: 'exp-canvas-1', seed: 20260904, samples: 24, iterations: 80, aucMin: 0.6, ciLowerMin: 0.5 },
    metrics: { auc: 0.81, ci95: [0.7, 0.9] as [number, number], accuracy: 0.75, f1: 0.74, n: 24 },
    gates: { pass: true, reasons: [] },
    predictionCount: 24,
    predictionSample: [],
    valid: true,
    issues: [],
  };
  return {
    generatedAt: '2026-09-04T00:00:00.000Z',
    storeDir: 'runtime/store',
    teams: [{
      id: 'team-canvas-1',
      goal: '画布存档校验',
      status: 'converged',
      roles: { explorer: 'task-canvas-1', worker: 'task-canvas-2', validator: 'task-canvas-3' },
      createdAt: '2026-09-04T00:00:00.000Z',
      updatedAt: '2026-09-04T00:00:02.000Z',
    }],
    tasks: [
      { id: 'task-canvas-1', teamId: 'team-canvas-1', role: 'explorer', title: '探索方向', status: 'approved', validationRounds: 0, result: JSON.stringify({ verdict: 'approved' }), createdAt: '2026-09-04T00:00:00.000Z', updatedAt: '2026-09-04T00:00:01.000Z' },
      { id: 'task-canvas-2', teamId: 'team-canvas-1', role: 'worker', title: '执行实验', status: 'approved', validationRounds: 1, result: JSON.stringify({ verdict: 'approved', taskResult: JSON.stringify({ metrics: experiment.metrics, gates: experiment.gates }) }), createdAt: '2026-09-04T00:00:00.000Z', updatedAt: '2026-09-04T00:00:01.000Z' },
      { id: 'task-canvas-3', teamId: 'team-canvas-1', role: 'validator', title: '质量门审计', status: 'approved', validationRounds: 1, result: JSON.stringify({ verdict: 'approved', score: 0.85 }), createdAt: '2026-09-04T00:00:00.000Z', updatedAt: '2026-09-04T00:00:02.000Z' },
    ],
    attempts: [],
    events: [],
    outcomes: [{ id: 'out-canvas-1', teamId: 'team-canvas-1', goal: '画布存档校验', verdict: 'approved', score: 0.85, summary: '质量门通过', createdAt: '2026-09-04T00:00:02.000Z' }],
    experiences: [],
    digest: null,
    lessons: [],
    knowledge: { entryCount: 0, principles: 0, recipes: 0, entries: [] },
    experiments: [experiment],
    latest: { teamId: 'team-canvas-1', outcome: null, experiment },
    integrity: { ok: true, issues: [], files: [], counts: { teams: 1, tasks: 3, attempts: 0, events: 0, outcomes: 1, experiences: 0, experiments: 1, knowledge: 0 } },
  };
}

/** 后端阶段节点：状态与摘要来自 swarm.canvas.snapshot，前端只做渲染。 */
function stageNodes(): StageNode[] {
  return [
    { id: 'stage:intent', stage: 'intent', label: '意图澄清', status: 'done', detail: '意图合同 v1 · 2 项验收标准', logCount: 1, artifactIds: [] },
    { id: 'stage:knowledge', stage: 'knowledge', label: '知识探索', status: 'pending', detail: '尚无来源记录', logCount: 0, artifactIds: [] },
    { id: 'stage:innovation', stage: 'innovation', label: '创新候选', status: 'running', detail: '1 个创新候选 · 1 个待验证', logCount: 0, artifactIds: [] },
    { id: 'stage:plan', stage: 'plan', label: '计划审批', status: 'running', detail: '计划 v2 待批准', logCount: 1, artifactIds: [] },
    { id: 'stage:resource', stage: 'resource', label: '资源准备', status: 'pending', detail: '尚无资源记录', logCount: 0, artifactIds: [] },
    { id: 'stage:experiment', stage: 'experiment', label: '实验执行', status: 'running', detail: '运行中 · 2 条指标', logCount: 2, artifactIds: ['art-metrics'] },
    { id: 'stage:gate', stage: 'gate', label: '质量门禁', status: 'pending', detail: '尚无门禁记录', logCount: 0, artifactIds: [] },
    { id: 'stage:figure', stage: 'figure', label: '图稿生成', status: 'pending', detail: '尚无图稿记录', logCount: 0, artifactIds: [] },
    { id: 'stage:paper', stage: 'paper', label: '论文稿件', status: 'pending', detail: '尚无稿件记录', logCount: 0, artifactIds: [] },
  ];
}

/** canvas 插件快照：与存档同源，画布节点与阶段节点由插件产出。 */
function makeCanvas(archive: SwarmArchive): CanvasSnapshot {
  return {
    teamId: archive.teams[0]?.id ?? null,
    goal: archive.teams[0]?.goal ?? null,
    status: archive.teams[0]?.status ?? null,
    updatedAt: archive.teams[0]?.updatedAt ?? null,
    nodes: archive.tasks.map((task) => ({
      id: task.id,
      teamId: task.teamId,
      taskId: task.id,
      title: task.title,
      role: task.role,
      status: task.status,
      result: task.result,
      validationRounds: task.validationRounds,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      artifactRefs: [],
    })),
    runs: [],
    artifacts: [
      { id: 'art-metrics', sessionId: 'sess-canvas-1', kind: 'metrics', relativePath: 'experiments/exp-1/metrics.json', summary: '评估指标' },
    ],
    attempts: [],
    stageNodes: archive.teams.length > 0 ? stageNodes() : [],
    generatedAt: '2026-09-04T00:00:03.000Z',
  };
}

describe('SessionCanvas archive rendering', () => {
  let pinia: ReturnType<typeof createPinia>;
  let stageLogsAvailable: boolean;

  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    stageLogsAvailable = true;
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body ?? '{}')) as { method?: string; params?: Record<string, unknown> };
      if (request.method === 'swarm.canvas.stage_logs') {
        if (!stageLogsAvailable) {
          return { ok: true, json: async () => ({ ok: false, error: 'swarm.canvas.stage_logs 不可用' }) } as Response;
        }
        return {
          ok: true,
          json: async () => ({
            ok: true,
            result: {
              entries: [
                { id: 'evt-canvas-1', at: '2026-09-04T00:00:05.000Z', type: 'run.stage', summary: '运行阶段 → experiment' },
                { id: 'evt-canvas-2', at: '2026-09-04T00:00:06.000Z', type: 'run.progress', summary: '操作：执行 baseline 实验' },
              ],
            },
          }),
        } as Response;
      }
      if (request.method === 'swarm.artifact.read') {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            result: {
              artifact: { id: 'art-metrics', kind: 'metrics', relativePath: 'experiments/exp-1/metrics.json', hash: 'h-metrics' },
              encoding: 'text',
              content: '{"miou":0.72}',
              hasMore: false,
            },
          }),
        } as Response;
      }
      return { ok: true, json: async () => ({ ok: true, result: {} }) } as Response;
    }));
  });

  it('renders parsed task output and experiment input artifacts', async () => {
    const workbench = useWorkbench();
    workbench.archive = makeArchive();
    workbench.canvas = makeCanvas(workbench.archive);
    workbench.selectedSessionId = 'task-canvas-2';

    const wrapper = mount(SessionCanvas, { global: { plugins: [pinia] } });
    await nextTick();

    expect(wrapper.text()).toContain('AUC=0.8100');
    expect(wrapper.text()).toContain('input.json');
    expect(wrapper.text()).toContain('20260904');
    expect(wrapper.text()).toContain('样本');
    expect(wrapper.text()).not.toContain('{"verdict"');
  });

  it('renders an explicit empty state when the archive has no role tasks', async () => {
    const workbench = useWorkbench();
    const archive = makeArchive();
    archive.teams = [];
    archive.tasks = [];
    archive.latest = { teamId: null, outcome: null, experiment: null };
    archive.experiments = [];
    archive.integrity.counts = { teams: 0, tasks: 0, attempts: 0, events: 0, outcomes: 0, experiences: 0, experiments: 0, knowledge: 0 };
    workbench.archive = archive;
    workbench.canvas = makeCanvas(archive);

    const wrapper = mount(SessionCanvas, { global: { plugins: [pinia] } });
    await nextTick();

    expect(wrapper.text()).toContain('当前存档没有可展示的角色任务');
    expect(wrapper.find('.sc-pipeline').exists()).toBe(false);
  });

  it('画布的进入 Code 与新建研究入口都会触发会话操作', async () => {
    const workbench = useWorkbench();
    const archive = makeArchive();
    archive.teams = [];
    archive.tasks = [];
    archive.latest = { teamId: null, outcome: null, experiment: null };
    archive.experiments = [];
    archive.integrity.counts = { teams: 0, tasks: 0, attempts: 0, events: 0, outcomes: 0, experiences: 0, experiments: 0, knowledge: 0 };
    workbench.archive = archive;
    workbench.canvas = makeCanvas(archive);

    const wrapper = mount(SessionCanvas, { global: { plugins: [pinia] } });
    await nextTick();

    await wrapper.get('button[title="进入 Code"]').trigger('click');
    await wrapper.get('.sc-new-session').trigger('click');

    expect(wrapper.emitted('openCode')).toEqual([[false], [true]]);
  });

  it('画布展示真实运行阶段、进度、异常与产物入口', async () => {
    const wb = useWorkbench();
    wb.archive = makeArchive();
    await nextTick();
    const wrapper = mount(SessionCanvas, { global: { plugins: [pinia] } });

    expect(wrapper.find('.sc-run').exists()).toBe(false);

    wb.runSnapshot = {
      runId: 'run-canvas-1',
      status: 'running',
      stage: 'experiment',
      activeOperation: '执行 baseline 实验',
      progress: { completed: 1, total: 3, unit: 'experiment' },
      error: null,
      version: 5,
      jobRefs: ['job-1'],
      artifactRefs: ['art-1'],
      updatedAt: '2026-09-04T00:00:03.000Z',
    };
    wb.runArtifacts = [{ id: 'art-1', kind: 'log', relativePath: 'jobs/job-1.log', summary: '实验日志', hash: 'h', content: '真实日志' }];
    await nextTick();

    const strip = wrapper.find('.sc-run');
    expect(strip.exists()).toBe(true);
    expect(strip.text()).toContain('experiment');
    expect(strip.text()).toContain('1/3 experiment');
    expect(strip.text()).toContain('执行 baseline 实验');
    expect(strip.find('.sc-run-artifacts button').text()).toContain('jobs/job-1.log');

    wb.runSnapshot = { ...wb.runSnapshot!, status: 'blocked', error: '资源不可用：/data/loveda' };
    await nextTick();
    expect(wrapper.find('.sc-run-error').text()).toContain('资源不可用');
  });

  it('运行状态块可关闭，新的运行状态更新后重新显示', async () => {
    const wb = useWorkbench();
    wb.archive = makeArchive();
    wb.runSnapshot = {
      runId: 'run-canvas-close',
      status: 'failed',
      stage: 'experiment',
      activeOperation: '执行 baseline 实验',
      progress: { completed: 0, total: 3, unit: 'experiment' },
      error: '训练代码生成失败：模型返回 403',
      version: 2,
      jobRefs: [],
      artifactRefs: [],
      updatedAt: '2026-09-04T00:00:03.000Z',
    };
    await nextTick();
    const wrapper = mount(SessionCanvas, { global: { plugins: [pinia] } });
    await nextTick();

    expect(wrapper.find('.sc-run-error').text()).toContain('训练代码生成失败');
    await wrapper.find('.sc-run-close').trigger('click');
    expect(wrapper.find('.sc-run').exists()).toBe(false);

    wb.runSnapshot = { ...wb.runSnapshot!, updatedAt: '2026-09-04T00:00:04.000Z' };
    await nextTick();
    expect(wrapper.find('.sc-run').exists()).toBe(true);
  });

  it('画布按后端阶段节点渲染状态与摘要，点击展开真实日志与产物入口', async () => {
    const wb = useWorkbench();
    wb.archive = makeArchive();
    wb.canvas = makeCanvas(wb.archive);
    await nextTick();
    const wrapper = mount(SessionCanvas, { global: { plugins: [pinia] } });
    await nextTick();

    const nodes = wrapper.findAll('.sc-pipeline-node');
    expect(nodes.map((node) => node.attributes('data-stage'))).toEqual([
      'intent', 'knowledge', 'innovation', 'plan', 'resource', 'experiment', 'gate', 'figure', 'paper',
    ]);
    const experimentNode = wrapper.find('[data-stage="experiment"]');
    expect(experimentNode.text()).toContain('实验执行');
    expect(experimentNode.text()).toContain('运行中 · 2 条指标');
    expect(experimentNode.text()).toContain('进行中 · 日志 2 · 产物 1');
    expect(experimentNode.classes()).toContain('is-running');
    expect(wrapper.find('[data-stage="plan"]').text()).toContain('计划 v2 待批准');
    expect(wrapper.find('[data-stage="knowledge"]').classes()).toContain('is-pending');
    expect(wrapper.find('.sc-stage-detail').exists()).toBe(false);

    await experimentNode.trigger('click');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(wb.selectedStage).toBe('experiment');
    const detail = wrapper.find('.sc-stage-detail');
    expect(detail.exists()).toBe(true);
    expect(detail.attributes('data-stage')).toBe('experiment');
    const rows = detail.findAll('.sc-stage-log-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.text()).toContain('运行阶段 → experiment');
    expect(rows[1]!.text()).toContain('执行 baseline 实验');

    const artifactButton = detail.find('.sc-stage-detail-artifacts button');
    expect(artifactButton.text()).toContain('metrics');
    expect(artifactButton.text()).toContain('metrics.json');
    await artifactButton.trigger('click');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(wb.artifactContent?.id).toBe('art-metrics');
    expect(wrapper.find('.sc-stage-detail-content').text()).toContain('{"miou":0.72}');

    await experimentNode.trigger('click');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(wrapper.find('.sc-stage-detail').exists()).toBe(false);
    expect(wb.stageLogs).toEqual([]);
  });

  it('阶段日志 RPC 失败时展示真实错误，不回填示例日志', async () => {
    const wb = useWorkbench();
    wb.archive = makeArchive();
    wb.canvas = makeCanvas(wb.archive);
    stageLogsAvailable = false;
    await nextTick();
    const wrapper = mount(SessionCanvas, { global: { plugins: [pinia] } });
    await nextTick();

    await wrapper.find('[data-stage="experiment"]').trigger('click');
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(wrapper.find('.sc-stage-detail-error').text()).toContain('swarm.canvas.stage_logs 不可用');
    expect(wrapper.findAll('.sc-stage-log-row')).toHaveLength(0);
    expect(wrapper.find('.sc-stage-detail-note').exists()).toBe(false);
  });
});
