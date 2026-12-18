import type { Workflow, Workspace, RuntimeSnapshot } from './lib/types';
import {
  type BenchmarkComparison,
  type ChaosInjectParams,
  type ChaosReport,
  type CircuitStatusResult,
  type ClusterMetrics,
  type ClusterNodeStateRow,
  type ClusterStatus,
  type ClusterTopologyNode,
  type ConsensusRunResult,
  type ConsensusMatrixRow,
  type DiagnosticCaseJson,
  type DiagSpanRow,
  type DiagnosticsReportJson,
  type EvalReportJson,
  type RecoveryMatrixReport,
  type SchedulerEvent,
  type ScheduleRunResult,
  type ScheduleAssignment,
  type TieredRecoveryReport,
} from './lib/cluster-types';

function fnv1a32(input: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function deriveConsensusMatrix(opts: { nodeCount: number; rounds: number; maxRounds: number; decided: string | null; byzantine?: string[]; seed: number; engine: string }): ConsensusMatrixRow[] {
  const byzantine = new Set(opts.byzantine ?? []);
  const rng = mulberry32(opts.seed);
  return Array.from({ length: opts.nodeCount }, (_, index) => {
    const nodeId = `n${index}`;
    const isByzantine = opts.engine === 'pbft' && byzantine.has(nodeId);
    return {
      nodeId,
      byzantine: isByzantine,
      values: Array.from({ length: opts.maxRounds }, (_, round) => isByzantine ? 'v9' : round >= opts.rounds - 1 ? opts.decided : `v${1 + Math.floor(rng() * 3)}`),
    };
  });
}

function deriveScheduleAssignments(opts: { taskCount: number; nodeCount: number; makespan: number; seed: number }): { assignments: ScheduleAssignment[]; load: Record<string, number> } {
  const rng = mulberry32(opts.seed);
  const load: Record<string, number> = {};
  const assignments: ScheduleAssignment[] = Array.from({ length: opts.taskCount }, (_, index) => {
    const nodeId = `n${index % opts.nodeCount}`;
    const startStep = Math.floor((index / Math.max(1, opts.taskCount)) * opts.makespan);
    const endStep = Math.min(opts.makespan, startStep + 1 + Math.floor(rng() * 3));
    load[nodeId] = (load[nodeId] ?? 0) + endStep - startStep;
    return { taskId: `t${index + 1}`, nodeId, startStep, endStep };
  });
  const conflictCount = Math.min(2, assignments.length);
  const conflictStep = Math.max(1, Math.floor(assignments.length / (conflictCount + 1)));
  for (let index = 1; index <= conflictCount; index += 1) {
    const assignmentIndex = index * conflictStep;
    if (assignmentIndex < assignments.length) assignments[assignmentIndex] = { ...assignments[assignmentIndex], conflict: true };
  }
  return { assignments, load };
}

export const mockWorkflow: Workflow = {
  id: 'wf-medical-cnn',
  name: '医学影像二分类统计报告验证',
  scope: 'scope:wf-medical-cnn',
  nodes: [
    {
      id: 'n-session-explorer',
      kind: 'session',
      title: 'Explorer',
      subtitle: '方向探索 · 知识图谱检索',
      lifecycle: 'mounted',
      role: 'explorer',
      sessionStatus: 'running',
      ports: [
        { id: 'n-session-explorer:stdin', direction: 'in', label: 'stdin', kind: 'event' },
        { id: 'n-session-explorer:stdout', direction: 'out', label: 'stdout', kind: 'event' },
      ],
      logs: [
        '[explorer] 检索知识图谱：命中 NP001 多比较膨胀、NP004 不可复现数字',
        '[explorer] 收敛候选方向：病例级五折 + bootstrap CI + 冻结外部集',
      ],
    },
    {
      id: 'n-component-kb',
      kind: 'component',
      title: 'kb-engine',
      subtitle: '服务 kb.engine',
      lifecycle: 'mounted',
      service: 'kb.engine',
      methods: ['match', 'validate'],
      ports: [
        { id: 'n-component-kb:stdin', direction: 'in', label: 'stdin', kind: 'text' },
        { id: 'n-component-kb:stdout', direction: 'out', label: 'stdout', kind: 'data' },
      ],
      logs: ['[kb-engine] match("多个假设未校正") → NP001 hit'],
    },
    {
      id: 'n-session-worker',
      kind: 'session',
      title: 'Worker',
      subtitle: '实验执行 · 指标产出',
      lifecycle: 'mounted',
      role: 'worker',
      sessionStatus: 'awaiting_review',
      ports: [
        { id: 'n-session-worker:stdin', direction: 'in', label: 'stdin', kind: 'event' },
        { id: 'n-session-worker:stdout', direction: 'out', label: 'stdout', kind: 'data' },
      ],
      logs: [
        '[worker] 合成实验 exp-a1：AUC=0.8814 ci=[0.8198,0.9340]',
        '[worker] predictions.csv 已落盘 · metrics.json 已写入',
      ],
    },
    {
      id: 'n-component-exp',
      kind: 'component',
      title: 'experiment-runner',
      subtitle: '服务 experiment.runner',
      lifecycle: 'mounted',
      service: 'experiment.runner',
      methods: ['run'],
      ports: [
        { id: 'n-component-exp:stdin', direction: 'in', label: 'stdin', kind: 'event' },
        { id: 'n-component-exp:stdout', direction: 'out', label: 'stdout', kind: 'metrics' },
      ],
      logs: ['[experiment-runner] run(exp-a1) → AUC 0.8814'],
    },
    {
      id: 'n-data-metrics',
      kind: 'data',
      title: 'metrics.json',
      subtitle: 'AUC 0.8814 · CI 0.82–0.93',
      lifecycle: 'mounted',
      value: '{"auc":0.8814,"ci95":[0.8198,0.9340],"accuracy":0.7417,"f1":0.7304}',
      ports: [
        { id: 'n-data-metrics:stdin', direction: 'in', label: 'stdin', kind: 'metrics' },
        { id: 'n-data-metrics:stdout', direction: 'out', label: 'stdout', kind: 'data' },
      ],
    },
    {
      id: 'n-session-validator',
      kind: 'session',
      title: '审核者',
      subtitle: '门禁审计 · 质量门',
      lifecycle: 'mounted',
      role: 'validator',
      sessionStatus: 'approved',
      ports: [
        { id: 'n-session-validator:stdin', direction: 'in', label: 'stdin', kind: 'event' },
        { id: 'n-session-validator:stdout', direction: 'out', label: 'stdout', kind: 'event' },
      ],
      logs: ['[validator] 门禁评分 0.85（通过）· verdict=approved'],
    },
    {
      id: 'n-component-checkers',
      kind: 'component',
      title: 'checkers',
      subtitle: '服务 check.gates',
      lifecycle: 'mounted',
      service: 'check.gates',
      methods: ['checkState', 'checkDiscipline'],
      ports: [
        { id: 'n-component-checkers:stdin', direction: 'in', label: 'stdin', kind: 'event' },
        { id: 'n-component-checkers:stdout', direction: 'out', label: 'stdout', kind: 'event' },
      ],
      logs: ['[checkers] 门禁审计通过（W0-W5）'],
    },
    {
      id: 'n-data-digest',
      kind: 'data',
      title: 'digest + lessons',
      subtitle: 'outcome → digest → lessons',
      lifecycle: 'mounted',
      value: 'verdict=approved · 1 goal · 0 lessons',
      ports: [
        { id: 'n-data-digest:stdin', direction: 'in', label: 'stdin', kind: 'event' },
        { id: 'n-data-digest:stdout', direction: 'out', label: 'stdout', kind: 'data' },
      ],
    },
  ],
  edges: [
    { id: 'e-explorer-kb', source: 'n-session-explorer', target: 'n-component-kb', label: '| kb.engine.match' },
    { id: 'e-kb-worker', source: 'n-component-kb', target: 'n-session-worker', label: '假设证据' },
    { id: 'e-worker-exp', source: 'n-session-worker', target: 'n-component-exp', label: '| experiment.runner.run' },
    { id: 'e-exp-metrics', source: 'n-component-exp', target: 'n-data-metrics', label: 'metrics' },
    { id: 'e-worker-validator', source: 'n-session-worker', target: 'n-session-validator', label: '结果提交' },
    { id: 'e-validator-checkers', source: 'n-session-validator', target: 'n-component-checkers', label: '| check.gates' },
    { id: 'e-checkers-digest', source: 'n-component-checkers', target: 'n-data-digest', label: 'verdict' },
    { id: 'e-metrics-validator', source: 'n-data-metrics', target: 'n-session-validator', label: '证据' },
  ],
};

export const mockWorkspaces: Workspace[] = [
  {
    id: 'ws-cordiswarm',
    name: 'CordiSwarm',
    path: 'C:/Users/me/projects/CordiSwarm',
    kind: 'project',
    children: [
      {
        id: 'dir-sessions',
        name: '会话',
        kind: 'dir',
        children: [
          { id: 'ses-explorer', name: '探索者会话', kind: 'session', status: 'running', workflowId: 'wf-medical-cnn', nodeId: 'n-session-explorer' },
          { id: 'ses-worker', name: '执行者会话', kind: 'session', status: 'awaiting_review', workflowId: 'wf-medical-cnn', nodeId: 'n-session-worker' },
          { id: 'ses-validator', name: '审核者会话', kind: 'session', status: 'approved', workflowId: 'wf-medical-cnn', nodeId: 'n-session-validator' },
        ],
      },
      {
        id: 'dir-runtime',
        name: 'runtime',
        kind: 'dir',
        children: [
          {
            id: 'dir-src',
            name: 'src',
            kind: 'dir',
            children: [
              { id: 'dir-swarm', name: 'swarm', kind: 'dir', children: [
                { id: 'f-team', name: 'team.ts', kind: 'file' },
                { id: 'f-brain', name: 'brain.ts', kind: 'file' },
                { id: 'f-scheduler', name: 'scheduler.ts', kind: 'file' },
              ]},
              { id: 'f-kernel', name: 'kernel.ts', kind: 'file' },
              { id: 'f-server', name: 'server.ts', kind: 'file' },
            ],
          },
          { id: 'f-tsconfig', name: 'tsconfig.json', kind: 'file' },
          { id: 'f-package', name: 'package.json', kind: 'file' },
        ],
      },
      { id: 'wf-default', name: '默认工作流', kind: 'workflow', status: 'mounted', workflowId: 'wf-medical-cnn' },
    ],
  },
  {
    id: 'ws-neural-paper',
    name: 'ResearchLab',
    path: 'C:/Users/me/projects/ResearchLab',
    kind: 'project',
    children: [
      { id: 'ns-ses-1', name: '会话 2026-08-28', kind: 'session', status: 'approved', workflowId: 'wf-medical-cnn' },
      { id: 'ns-ses-2', name: '会话 2026-08-27', kind: 'session', status: 'needs_revision', workflowId: 'wf-medical-cnn' },
      {
        id: 'ns-dir-docs',
        name: 'docs',
        kind: 'dir',
        children: [
          { id: 'ns-f-arch', name: 'ARCHITECTURE.md', kind: 'file' },
          { id: 'ns-f-spec', name: 'spec.md', kind: 'file' },
        ],
      },
    ],
  },
];

/* ============================================================
 * 集群协同离线降级数据（T20）：结构与 cluster-types 一一对应，
 * RPC 不可达时由 stores/cluster.ts 切换到本组数据（不白屏）。
 * ============================================================ */

export const MOCK_CLUSTER_SEED = 20260901;
export const MOCK_CLUSTER_NODE_COUNT = 16;

/** cluster.status 降级 */
export const mockClusterStatus: ClusterStatus = {
  step: 128,
  seed: MOCK_CLUSTER_SEED,
  nodeCount: MOCK_CLUSTER_NODE_COUNT,
  aliveCount: 16,
  txCount: 24,
  pendingClaims: 0,
  violations: 0,
  consistent: true,
  digest: fnv1a32('mock-cluster-event-log'),
};

/** cluster.topology 降级：星型聚合（n0 聚合中心，R04） */
export const mockClusterTopology: ClusterTopologyNode[] = (() => {
  const others = Array.from({ length: MOCK_CLUSTER_NODE_COUNT - 1 }, (_, i) => `n${i + 1}`);
  return Array.from({ length: MOCK_CLUSTER_NODE_COUNT }, (_, i) => ({
    id: `n${i}`,
    role: (i === 0 ? 'aggregator' : i === MOCK_CLUSTER_NODE_COUNT - 1 ? 'validator' : 'worker') as ClusterTopologyNode['role'],
    neighbors: i === 0 ? others : ['n0'],
  }));
})();

/** cluster.node_state 降级：16 节点本地快照 */
export const mockClusterNodeState: ClusterNodeStateRow[] = mockClusterTopology.map((t, i) => ({
  id: t.id,
  role: t.role,
  alive: true,
  stateRoot: fnv1a32(`mock-state-${t.id}`),
  vv: { n0: 128, ...Object.fromEntries(mockClusterTopology.map((x) => [x.id, 128])) },
  tasks: 2 + (i % 3),
  queue: i % 2,
  lag: i % 2,
  state: { role: t.role, round: 6, lastTx: `tx-${24 - i}`, pending: i % 4 === 0 ? 1 : 0 },
}));

/** cluster.events 降级：确定性事件序列（步 112–128） */
export const mockClusterEvents: SchedulerEvent[] = (() => {
  const out: SchedulerEvent[] = [];
  for (let step = 112; step <= 128; step++) {
    const from = `n${step % 16}`;
    const to = 'n0';
    out.push({ step, kind: 'deliver', msgId: `m-${step}-a`, from, to, reason: undefined });
    out.push({ step, kind: 'send', msgId: `m-${step}-b`, from: 'n0', to, reason: undefined });
    if (step % 5 === 0) out.push({ step, kind: 'delay', msgId: `m-${step}-c`, from, to: 'n0', reason: 'delay:2' });
  }
  out.push({ step: 125, kind: 'deliver', msgId: 'm-txn-07', from: 'n3', to: 'n0', reason: 'txn-07 commit' });
  out.push({ step: 126, kind: 'send', msgId: 'm-txn-07-c', from: 'n0', to: 'n3', reason: 'txn-07 commit' });
  return out;
})();

/** cluster.consensus_run 降级（gossip：N=16 无拜占庭，≤8 轮收敛） */
export const mockConsensusGossip: ConsensusRunResult = {
  engine: 'gossip',
  decided: 'v1',
  rounds: 6,
  messages: 84,
  agreementRate: 1,
  valid: true,
  maxRounds: 8,
  digest: fnv1a32('mock-gossip-20260901'),
  matrix: deriveConsensusMatrix({
    nodeCount: MOCK_CLUSTER_NODE_COUNT,
    rounds: 6,
    maxRounds: 8,
    decided: 'v1',
    seed: MOCK_CLUSTER_SEED,
    engine: 'gossip',
  }),
};

/** cluster.consensus_run 降级（pbft：N=7 F=2，末两节点拜占庭） */
export const mockConsensusPbft: ConsensusRunResult = {
  engine: 'pbft',
  decided: 'v1',
  rounds: 4,
  messages: 132,
  agreementRate: 1,
  valid: true,
  f: 2,
  byzantine: ['n5', 'n6'],
  maxRounds: 8,
  digest: fnv1a32('mock-pbft-20260901'),
  matrix: deriveConsensusMatrix({
    nodeCount: 7,
    rounds: 4,
    maxRounds: 8,
    decided: 'v1',
    byzantine: ['n5', 'n6'],
    seed: MOCK_CLUSTER_SEED,
    engine: 'pbft',
  }),
};

/** cluster.schedule_run 降级：40 任务 / 8 节点 */
export const mockScheduleRun: ScheduleRunResult = {
  taskCount: 40,
  nodeCount: 8,
  makespan: 96,
  loadStdDev: 0.07,
  utilization: 0.86,
  commRounds: 36,
  completionRate: 0.97,
  fitness: 0.41,
  generations: 60,
  hash: fnv1a32('mock-schedule-20260901'),
  ...deriveScheduleAssignments({ taskCount: 40, nodeCount: 8, makespan: 96, seed: MOCK_CLUSTER_SEED }),
};

/** cluster.bench_report 降级：四策略 × 四指标 + 95% CI */
export const mockBenchmark: BenchmarkComparison = {
  scenario: 'pipeline',
  seeds: [20260901, 20260902, 20260903, 20260904, 20260905, 20260906, 20260907, 20260908, 20260909, 20260910],
  strategies: [
    { strategy: 'centralized', makespan: { mean: 120, ci95: [114, 126] }, commRounds: { mean: 64, ci95: [61, 67] }, utilization: { mean: 0.61, ci95: [0.58, 0.64] }, throughput: { mean: 0.82, ci95: [0.78, 0.86] }, completionRate: { mean: 0.97, ci95: [0.95, 0.99] } },
    { strategy: 'round-robin', makespan: { mean: 148, ci95: [141, 155] }, commRounds: { mean: 88, ci95: [84, 92] }, utilization: { mean: 0.54, ci95: [0.51, 0.57] }, throughput: { mean: 0.67, ci95: [0.63, 0.71] }, completionRate: { mean: 0.96, ci95: [0.94, 0.98] } },
    { strategy: 'gossip', makespan: { mean: 112, ci95: [107, 117] }, commRounds: { mean: 40, ci95: [37, 43] }, utilization: { mean: 0.73, ci95: [0.70, 0.76] }, throughput: { mean: 0.89, ci95: [0.85, 0.93] }, completionRate: { mean: 0.97, ci95: [0.95, 0.99] } },
    { strategy: 'bft-optimizer', makespan: { mean: 96, ci95: [92, 100] }, commRounds: { mean: 36, ci95: [34, 38] }, utilization: { mean: 0.86, ci95: [0.83, 0.89] }, throughput: { mean: 1.21, ci95: [1.15, 1.27] }, completionRate: { mean: 0.97, ci95: [0.95, 0.99] } },
  ],
  relative: {
    makespan_vs_round_robin: { pct: -35.1, significant: true },
    comm_rounds_vs_round_robin: { pct: -59.1, significant: true },
    comm_rounds_vs_centralized: { pct: -43.8, significant: true },
  },
  generatedAt: '2026-09-01T00:00:00.000Z',
};

/** cluster.chaos_report 降级：24 用例全部通过 */
export const mockChaosReport: ChaosReport = (() => {
  const kinds: ChaosCaseKindRow[] = [
    { kind: 'crash', names: ['crash-single-early', 'crash-single-late', 'crash-multi'] },
    { kind: 'restart', names: ['restart-early', 'restart-mid', 'restart-late'] },
    { kind: 'partition', names: ['partition-pair', 'partition-minority', 'partition-long'] },
    { kind: 'loss', names: ['loss-light', 'loss-mid', 'loss-heavy'] },
    { kind: 'dup', names: ['dup-light', 'dup-mid', 'dup-heavy'] },
    { kind: 'reorder', names: ['reorder-light', 'reorder-mid', 'reorder-heavy'] },
    { kind: 'delay', names: ['delay-short', 'delay-mid', 'delay-long'] },
    { kind: 'byzantine', names: ['byzantine-f1', 'byzantine-f2', 'byzantine-f3'] },
  ] as const;
  const cases = kinds.flatMap((row) =>
    row.names.map((id, idx) => ({
      id,
      kind: row.kind,
      params: (row.kind === 'byzantine'
        ? { f: idx + 1, n: idx === 0 ? 4 : idx === 1 ? 7 : 10 }
        : { rate: [0.05, 0.1, 0.2][idx], dur: 10 }) as Record<string, number | string[]>,
      injectStep: row.kind === 'byzantine' ? 0 : 0,
      detectStep: row.kind === 'byzantine' ? idx + 2 : 2,
      recoverStep: row.kind === 'byzantine' ? idx + 2 : 12 + idx,
      consistencyRate: 1,
      hungTxs: 0,
      doubleCommit: 0,
      pass: true,
    })),
  );
  return { generatedAt: '2026-09-01T00:00:00.000Z', total: 24, passed: 24, cases };
})();

type ChaosCaseKindRow = { kind: ChaosReport['cases'][number]['kind']; names: string[] };

/** 顶部指标条聚合降级（字段与报告 snake_case 对齐） */
export const mockClusterMetrics: ClusterMetrics = {
  share_latency_p95: 2,
  share_latency_p100: 4,
  msg_per_round: 30,
  txn_pass_rate: 1,
  task_completion_rate: 0.97,
  comm_rounds: 36,
  makespan: 96,
  utilization: 0.86,
  throughput: 1.21,
  consistency_rate: 1,
  hung_txs: 0,
  double_commit: 0,
};

/** 混沌注入默认参数（前端表单初始值） */
export const mockChaosInjectParams: ChaosInjectParams = {
  kind: 'crash',
  targets: ['n2', 'n5'],
  injectStep: 40,
  durationSteps: 10,
  n: 7,
  f: 2,
};

/** cluster.circuit_status 降级（u-e36 U17）：worker 熔断 open，聚合中心 closed */
export const mockCircuitStatus: CircuitStatusResult = {
  targets: ['breaker:n2', 'breaker:n5', 'breaker:n0'],
  states: {
    'breaker:n2': 'open',
    'breaker:n5': 'half-open',
    'breaker:n0': 'closed',
  },
};

/** cluster.recovery_report 降级（u-e36 U09）：4 类故障 × 参数组，全部 pass */
export const mockRecoveryMatrixReport: RecoveryMatrixReport = {
  generatedAt: '2026-09-01T00:00:00.000Z',
  total: 6,
  passed: 6,
  cases: [
    { id: 'comp-fail-tool', kind: 'comp-fail', params: { components: ['tool-search'], step: 1 }, tier: 1, pass: true, resumeSuccessRate: 1, isolateLatencySteps: 0, perfImpactPct: 0.8, sideEffectFree: true },
    { id: 'comp-fail-memory', kind: 'comp-fail', params: { components: ['mem-index'], step: 2 }, tier: 1, pass: true, resumeSuccessRate: 1, isolateLatencySteps: 0, perfImpactPct: 0.8, sideEffectFree: true },
    { id: 'agent-fail-single', kind: 'agent-fail', params: { targets: ['n2'], step: 3 }, tier: 2, pass: true, resumeSuccessRate: 1, isolateLatencySteps: 0, perfImpactPct: 0.8, sideEffectFree: true },
    { id: 'agent-fail-validator', kind: 'agent-fail', params: { targets: ['n3'], step: 2 }, tier: 2, pass: true, resumeSuccessRate: 1, isolateLatencySteps: 0, perfImpactPct: 0.8, sideEffectFree: true },
    { id: 'agent-cascade-pair', kind: 'agent-cascade', params: { targets: ['n2', 'n3'], step: 2 }, tier: 2, pass: true, resumeSuccessRate: 1, isolateLatencySteps: 0, perfImpactPct: 0.8, sideEffectFree: true },
    { id: 'breaker-open-worker', kind: 'breaker-open', params: { targets: ['breaker:n2'], step: 4 }, tier: 1, pass: true, resumeSuccessRate: 1, isolateLatencySteps: 0, perfImpactPct: 0.8, sideEffectFree: true },
  ],
};

/** cluster.recovery 降级（u-e36 U08）：L2 agent-fail 分级恢复链路（时间线数据源） */
export const mockTieredRecovery: TieredRecoveryReport = {
  tier: 2,
  injectStep: 40,
  detectStep: 40,
  recoverStep: 42,
  consistencyRate: 1,
  hungTxs: 0,
  checkpointId: 'cp-task-1-40',
  isolatedAgents: ['n2'],
  fallbackSwitches: [],
  rollbackTasks: [],
  resumedTasks: ['task-1'],
  resumeSuccessRate: 1,
  isolateLatencySteps: 0,
  perfImpactPct: 0.8,
  sideEffectFree: true,
  actions: [
    { kind: 'detect', step: 40, faults: ['n2'] },
    { kind: 'isolate', step: 40, nodeId: 'n2', reason: 'agent-fail:40' },
    { kind: 'restart-agent', step: 41, nodeId: 'n2', checkpointId: 'cp-task-1-40' },
    { kind: 'resume', step: 42, taskId: 'task-1', sideEffectFree: true },
  ],
};

/** cluster.diag_report 降级（u-e30 U12）：12 用例 × 5 variant 真实口径的 snake_case 快照 */
export const mockDiagnosticsReport: DiagnosticsReportJson = {
  scenario: 'swarm-closed-loop+pipeline-inference',
  total: 60,
  passed: 60,
  covered_types: ['skill-logic', 'prompt-defect', 'context-loss', 'external-dep', 'model-hallucination', 'tool-call'],
  cold_start: { detection_accuracy: 1, attribution_accuracy: 8 / 12 },
  evolved: { detection_accuracy: 1, attribution_accuracy: 1 },
  evolution: { rounds: 6, improve_pct: 50, cv: 0, no_regression: true },
  manual_effort: { baseline_manual_steps: 2580, manual_steps: 100, reduction_pct: 0.961 },
  cases: [
    diagCase('swarm-closed-loop', 'skill-logic-calc-a', 'skill-logic', 'skill-logic', [5], ['step-timeout'], 'failed=1 模式=step-timeout 结论=skill-logic'),
    diagCase('swarm-closed-loop', 'prompt-defect-vague-a', 'prompt-defect', 'prompt-defect', [5], ['step-timeout'], 'failed=1 模式=step-timeout 结论=prompt-defect'),
    diagCase('swarm-closed-loop', 'context-loss-split-a', 'context-loss', 'context-loss', [3], ['context-loss'], 'failed=0 模式=context-loss 结论=context-loss'),
    diagCase('swarm-closed-loop', 'external-dep-api-a', 'external-dep', 'external-dep', [4], ['tool-error'], 'failed=1 模式=tool-error 结论=external-dep'),
    diagCase('swarm-closed-loop', 'model-hallucination-drift-a', 'model-hallucination', 'model-hallucination', [5], ['output-drift'], 'failed=1 模式=output-drift 结论=model-hallucination'),
    diagCase('swarm-closed-loop', 'tool-call-badarg-a', 'tool-call', 'tool-call', [4], ['tool-error'], 'failed=1 模式=tool-error 结论=tool-call'),
    diagCase('pipeline-inference', 'skill-logic-loop-b', 'skill-logic', 'skill-logic', [5], ['step-timeout'], 'failed=1 模式=step-timeout 结论=skill-logic'),
    diagCase('pipeline-inference', 'prompt-defect-vague-b', 'prompt-defect', 'prompt-defect', [9], ['step-timeout'], 'failed=1 模式=step-timeout 结论=prompt-defect'),
    diagCase('pipeline-inference', 'context-loss-bridge-b', 'context-loss', 'context-loss', [3], ['context-loss'], 'failed=0 模式=context-loss 结论=context-loss'),
    diagCase('pipeline-inference', 'external-dep-partition-b', 'external-dep', 'external-dep', [7, 11, 15], ['dependency-chain'], 'failed=3 模式=dependency-chain 结论=external-dep'),
    diagCase('pipeline-inference', 'model-hallucination-confab-b', 'model-hallucination', 'model-hallucination', [13], ['output-drift'], 'failed=1 模式=output-drift 结论=model-hallucination'),
    diagCase('pipeline-inference', 'tool-call-crash-b', 'tool-call', 'tool-call', [7, 11, 15], ['node-failure'], 'failed=3 模式=node-failure 结论=tool-call'),
  ],
};

/** 构造单条 mock 诊断用例（trace_id 按 fault 确定性派生，failed_spans 与 span 瀑布派生一致） */
function diagCase(
  scenario: string,
  faultId: string,
  gt: string,
  rootCause: string,
  failedSeq: number[],
  anomalies: string[],
  symptom: string,
): DiagnosticCaseJson {
  const vs = fnv1a32(`${scenario}:${faultId}`).slice(0, 8);
  const traceId = `trace:${scenario}:${faultId}:${vs}`;
  const spans = makeDiagnosticSpans(traceId, scenario, failedSeq, anomalies);
  return {
    report_id: `diag:${traceId}`,
    trace_id: traceId,
    fault_id: faultId,
    scenario,
    ground_truth_type: gt,
    root_cause_type: rootCause,
    phenomenon: {
      failed_nodes: ['n1'],
      failed_spans: failedSeq.map((s) => `${traceId}:${s}`),
      anomaly_patterns: anomalies,
      symptom,
    },
    impact_scope: {
      impacted_nodes: ['n1'],
      impacted_spans: failedSeq.map((s) => `${traceId}:${s}`),
      impacted_tasks: ['task-1'],
    },
    confidence: 0.92,
    accuracy: { detection_accuracy: 1, attribution_accuracy: 1 },
    trace_digest: `0x${fnv1a32(traceId)}`,
    spans,
  };
}

function makeDiagnosticSpans(traceId: string, scenario: string, failedSeq: number[], anomalies: string[]): DiagSpanRow[] {
  const kinds = scenario === 'pipeline-inference'
    ? ['task-decompose', 'context-pass', 'skill-dispatch', 'skill-input', 'tool-call', 'skill-output']
    : ['task-decompose', 'context-pass', 'skill-dispatch', 'skill-input', 'tool-call', 'skill-output', 'skill-input', 'skill-output'];
  const count = Math.max(9, ...failedSeq.map((seq) => seq + 1));
  const failed = new Set(failedSeq);
  const rng = mulberry32(parseInt(fnv1a32(traceId), 16) || 1);
  return Array.from({ length: count }, (_, seq) => {
    const kind = kinds[seq % kinds.length] ?? 'skill-output';
    const isFailed = failed.has(seq);
    return {
      seq,
      span_id: `${traceId}:${seq}`,
      layer: kind === 'task-decompose' || kind === 'context-pass' || kind === 'skill-dispatch' ? 'orchestration' : 'skill-execution',
      kind,
      node_id: `n${seq % 4}`,
      agent_id: `agent-${seq % 4}`,
      task_id: `task-${seq + 1}`,
      begin_step: seq,
      end_step: seq + 1,
      status: isFailed ? 'failed' : 'ok',
      ...(isFailed ? {
        anomaly: anomalies[seq % Math.max(1, anomalies.length)] ?? 'unknown',
        anomaly_score: 0.8 + rng() * 0.2,
        error_code: `err-${seq}`,
        error_message: `fixture failure ${seq}`,
      } : {}),
      ref: `0x${fnv1a32(`${traceId}:${seq}`)}`,
    };
  });
}

/** cluster.eval_report 降级（u-e31 W19）：与后端 eval-report.json snake_case 同口径的确定性快照 */
export const mockEvalReport: EvalReportJson = {
  scenario: 'swarm-closed-loop+pipeline-inference',
  generated_at: 'eval:0xdc8d8dd8',
  seed: 20261007,
  dimension_count: 5,
  dimensions: ['correctness', 'reliability', 'consistency', 'resource', 'roi'],
  suite: { total_cases: 12, total_runs: 12, composite: 0.796151 },
  // consistency = 0.756944：真实扰动口径（base + 4 变体，只罚退化），非硬编码满分（QA P2）
  five_dim: { correctness: 1, reliability: 1, consistency: 0.756944, resource: 0.666667, roi: 0.413047 },
  spearman_oracle: { rho: 0.828571, n: 6, oracle: 'gold-oracle-rubric' },
  attribution: [
    { ref: 'tools:param-order', layer: 'tools', delta: 1.589831, share: 0.395981 },
    { ref: 'context:window', layer: 'context', delta: 1.051455, share: 0.261887 },
    { ref: 'skill:recipe-weights', layer: 'skill', delta: 0.538333, share: 0.134083 },
    { ref: 'orchestration:plan-order', layer: 'orchestration', delta: 0.530714, share: 0.132186 },
    { ref: 'prompt:constraint-clarity', layer: 'prompt', delta: 0.304583, share: 0.075863 },
  ],
  component_identification: { accuracy: 1 },
  root_attribution: { accuracy: 1 },
  drift: {
    total: 28,
    accuracy: 1,
    false_positive_rate: 0,
    confusion: {
      hallucination: { hallucination: 6 },
      'orchestration-shift': { 'orchestration-shift': 6 },
      'param-missing': { 'param-missing': 4 },
      'tool-order-error': { 'tool-order-error': 4 },
      none: { none: 8 },
    },
  },
  evolution: {
    rounds: 4,
    quality_series: [0.471991, 0.599269, 0.694182, 0.796151],
    improve_pct: 68.679168,
    cv: 0,
    no_regression: true,
  },
  repeats: { count: 5, composite_cv: 0 },
  manual_effort: { baseline_manual_steps: 36, manual_steps: 0, reduction_pct: 1 },
  cases: [
    { case_id: 'evalcase:swarm-closed-loop:0', scenario: 'swarm-closed-loop', kind: 'clean', passed: true, composite: 0.828571 },
    { case_id: 'evalcase:swarm-closed-loop:1', scenario: 'swarm-closed-loop', kind: 'clean', passed: true, composite: 0.786786 },
    { case_id: 'evalcase:swarm-closed-loop:2', scenario: 'swarm-closed-loop', kind: 'defective', passed: true, composite: 0.780833 },
    { case_id: 'evalcase:swarm-closed-loop:3', scenario: 'swarm-closed-loop', kind: 'defective', passed: true, composite: 0.8175 },
    { case_id: 'evalcase:swarm-closed-loop:4', scenario: 'swarm-closed-loop', kind: 'adversarial', passed: true, composite: 0.811667 },
    { case_id: 'evalcase:swarm-closed-loop:5', scenario: 'swarm-closed-loop', kind: 'defective', passed: true, composite: 0.773214 },
    { case_id: 'evalcase:pipeline-inference:0', scenario: 'pipeline-inference', kind: 'clean', passed: true, composite: 0.7925 },
    { case_id: 'evalcase:pipeline-inference:1', scenario: 'pipeline-inference', kind: 'clean', passed: true, composite: 0.813971 },
    { case_id: 'evalcase:pipeline-inference:2', scenario: 'pipeline-inference', kind: 'defective', passed: true, composite: 0.807759 },
    { case_id: 'evalcase:pipeline-inference:3', scenario: 'pipeline-inference', kind: 'defective', passed: true, composite: 0.780833 },
    { case_id: 'evalcase:pipeline-inference:4', scenario: 'pipeline-inference', kind: 'adversarial', passed: true, composite: 0.789919 },
    { case_id: 'evalcase:pipeline-inference:5', scenario: 'pipeline-inference', kind: 'adversarial', passed: true, composite: 0.770259 },
  ],
};

export const mockSnapshot: RuntimeSnapshot = {
  version: '0.1.0 (mock)',
  port: 8123,
  mounted: ['kb-engine', 'kb-principles', 'kb-prescan', 'kb-recipes', 'checkers', 'experiment-runner'],
  registered: [
    { name: 'kb-engine', def: { service: 'kb.engine', methods: ['match', 'validate'] } },
    { name: 'kb-principles', def: { service: 'kb.principles', methods: ['list', 'phaseDFilter'] } },
    { name: 'kb-prescan', def: { service: 'kb.prescan', methods: ['scan'] } },
    { name: 'kb-recipes', def: { service: 'kb.recipes', methods: ['search'] } },
    { name: 'checkers', def: { service: 'check.gates', methods: ['checkState', 'checkDiscipline'] } },
    { name: 'experiment-runner', def: { service: 'experiment.runner', methods: ['run'] } },
  ],
  teams: [
    { id: 'team-mock-1', goal: '医学影像二分类统计报告验证', status: 'converged', roles: { explorer: 'ses-explorer', worker: 'ses-worker', validator: 'ses-validator' } },
  ],
  tasks: [
    { id: 'ses-explorer', teamId: 'team-mock-1', role: 'explorer', title: '方向探索', status: 'running' },
    { id: 'ses-worker', teamId: 'team-mock-1', role: 'worker', title: '实验执行', status: 'awaiting_review', validationRounds: 1 },
    { id: 'ses-validator', teamId: 'team-mock-1', role: 'validator', title: '门禁审计', status: 'approved' },
  ],
  attempts: [
    { id: 'att-1', teamId: 'team-mock-1', role: 'explorer', action: 'advance', summary: '收敛候选方向' },
    { id: 'att-2', teamId: 'team-mock-1', role: 'worker', action: 'submit', summary: 'AUC=0.8814' },
    { id: 'att-3', teamId: 'team-mock-1', role: 'validator', action: 'score', summary: '评分 0.85 通过' },
  ],
  blackboard: {
    knowledge: { entryCount: 31, principles: 10, recipes: 16 },
    recentEvents: ['swarm:team_created', 'swarm:experiment_done', 'swarm:gate_result', 'swarm:outcome_recorded'],
  },
};
