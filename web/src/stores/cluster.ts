/**
 * 集群协同 Pinia store（T20，R24）：轮询 + 逻辑步推进 + 子视图状态。
 *
 * - RPC 走既有 lib/rpc.ts，方法为 cluster.*（当前共 29 个）；
 * - RPC 不可达时保持空状态，在线时只展示真实运行时返回的数据；
 * - 后端不返回逐条明细的展示数据（共识矩阵 / 甘特三元组 / 节点快照详情）
 *   由 cluster-types 的 derive* 派生函数按 hash/seed 确定性生成；
 * - UI 状态（子视图 / seed / 节点数 / 引擎 / 混沌参数）经 store.read/write
 *   持久化到 key: `cluster-ui`。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random 进入任何结果字段；
 * 轮询节奏沿用 rpc.ts 既有封装，不引入 WS/SSE。
 */
import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import { rpc } from '../lib/rpc';
import { startVisibleInterval } from '../lib/visibility';
import {
  type BenchmarkComparison,
  type ChaosInjectParams,
  type ChaosReport,
  type CircuitStatusResult,
  type ClusterMetrics,
  type ClusterNodeStateRow,
  type ClusterPersistedUI,
  type ClusterStatus,
  type ClusterSubView,
  type ClusterTopologyNode,
  type ConsensusEngineName,
  type ConsensusRunResult,
  type DiagEvolutionOutcome,
  type DiagLibraryEntry,
  type DiagnosticsReportJson,
  type EvalReportJson,
  type RecoveryFaultKind,
  type RecoveryMatrixReport,
  type SchedulerEvent,
  type ScheduleRunResult,
  type TieredRecoveryReport,
} from '../lib/cluster-types';
/** 持久化键（store.read / store.write） */
const PERSIST_KEY = 'cluster-ui';

/** 轮询间隔（毫秒） */
const POLL_INTERVAL = 2000;

const EMPTY_CLUSTER_METRICS: ClusterMetrics = {
  share_latency_p95: Number.NaN,
  share_latency_p100: Number.NaN,
  msg_per_round: Number.NaN,
  txn_pass_rate: Number.NaN,
  task_completion_rate: Number.NaN,
  comm_rounds: Number.NaN,
  makespan: Number.NaN,
  utilization: Number.NaN,
  throughput: Number.NaN,
  consistency_rate: Number.NaN,
  hung_txs: Number.NaN,
  double_commit: Number.NaN,
};

const DEFAULT_CHAOS_PARAMS: ChaosInjectParams = {
  kind: 'crash',
  targets: ['n1'],
  injectStep: 4,
  durationSteps: 3,
  n: 7,
  f: 2,
};

/** RPC 可达时调用 cluster.*；不可达或结果为空时返回空值 */
async function callCluster<T>(method: string, params: unknown): Promise<T | null> {
  const r = await rpc.call(method, params);
  if (r.ok && r.result !== null && r.result !== undefined) return r.result as T;
  return null;
}

export const useCluster = defineStore('cluster', () => {
  // ── 基础状态 ──
  const rpcOk = ref(false);
  const initialized = ref(false);
  const seed = ref(20260901);
  const nodeCount = ref(16);
  const clusterId = ref('swarm-a');
  const running = ref(false);
  const subView = ref<ClusterSubView>('topology');
  const engine = ref<ConsensusEngineName>('gossip');

  // ── 数据面（与后端字段一一对应）──
  const status = ref<ClusterStatus | null>(null);
  const topology = ref<ClusterTopologyNode[]>([]);
  const nodeStates = ref<ClusterNodeStateRow[]>([]);
  const events = ref<SchedulerEvent[]>([]);
  const metrics = ref<ClusterMetrics>({ ...EMPTY_CLUSTER_METRICS });
  const consensus = ref<ConsensusRunResult | null>(null);
  const schedule = ref<ScheduleRunResult | null>(null);
  const benchmark = ref<BenchmarkComparison | null>(null);
  const chaos = ref<ChaosReport | null>(null);
  const chaosParams = ref<ChaosInjectParams>({ ...DEFAULT_CHAOS_PARAMS });
  // u-e36 U17：熔断三态与分级恢复（只读数据面，随轮询刷新）
  const circuitStatus = ref<CircuitStatusResult | null>(null);
  const recoveryReport = ref<RecoveryMatrixReport | null>(null);
  const lastRecovery = ref<TieredRecoveryReport | null>(null);
  // u-e30 U12：诊断报告 / 收敛曲线 / 故障库（只读数据面）
  const diagnostics = ref<DiagnosticsReportJson | null>(null);
  const diagEvolution = ref<DiagEvolutionOutcome | null>(null);
  const diagLibrary = ref<DiagLibraryEntry[]>([]);
  const diagnosticsLoading = ref(false);
  // u-e31 W19：评测报告（只读数据面，cluster.eval_report / eval_run，snake_case）
  const evalReport = ref<EvalReportJson | null>(null);
  const evalLoading = ref(false);

  /** 最近一次注入的代表用例（混沌控制台展示恢复步/一致率） */
  const lastInjected = ref<ChaosReport['cases'][number] | null>(null);

  // ── 派生 ──
  const aliveCount = computed(() => status.value?.aliveCount ?? 0);
  const consistent = computed(() => status.value?.consistent ?? false);
  const step = computed(() => status.value?.step ?? 0);

  // ── 持久化（key: cluster-ui）──
  let persistTimer: number | undefined;

  function persistNow() {
    clearTimeout(persistTimer);
    persistTimer = window.setTimeout(() => {
      const value: ClusterPersistedUI = {
        subView: subView.value,
        seed: seed.value,
        nodeCount: nodeCount.value,
        engine: engine.value,
        chaosParams: JSON.parse(JSON.stringify(chaosParams.value)),
      };
      void rpc.call('store.write', { key: PERSIST_KEY, value });
    }, 300);
  }

  async function loadPersisted(): Promise<ClusterPersistedUI | null> {
    const r = await rpc.call('store.read', { key: PERSIST_KEY });
    if (r.ok && r.result && typeof r.result === 'object' && 'value' in (r.result as object)) {
      const v = (r.result as { value: unknown }).value;
      if (v && typeof v === 'object') return v as ClusterPersistedUI;
    }
    return null;
  }

  // ── 数据刷新 ──
  /** 聚合顶部指标条：来自 schedule/chaos 报告字段，缺失项保留既有值 */
  function recomputeMetrics() {
    const m: ClusterMetrics = { ...EMPTY_CLUSTER_METRICS };
    if (schedule.value) {
      m.task_completion_rate = schedule.value.completionRate;
      m.comm_rounds = schedule.value.commRounds;
      m.makespan = schedule.value.makespan;
      m.utilization = schedule.value.utilization;
      m.throughput = schedule.value.taskCount / Math.max(1, schedule.value.makespan);
    }
    if (chaos.value && chaos.value.cases.length > 0) {
      const cs = chaos.value.cases;
      m.consistency_rate = cs.reduce((s, c) => s + c.consistencyRate, 0) / cs.length;
      m.hung_txs = cs.reduce((s, c) => s + c.hungTxs, 0);
      m.double_commit = cs.reduce((s, c) => s + c.doubleCommit, 0);
      m.txn_pass_rate = cs.reduce((s, c) => s + (c.pass ? 1 : 0), 0) / cs.length;
    }
    metrics.value = m;
  }

  /** 拉取 status / topology / node_state / events + 熔断/恢复数据面（U17）全量刷新 */
  async function refresh() {
    const [st, tp, ns, ev, cs, rr] = await Promise.all([
      callCluster<ClusterStatus>('cluster.status', {}),
      callCluster<ClusterTopologyNode[]>('cluster.topology', {}),
      callCluster<ClusterNodeStateRow[]>('cluster.node_state', {}),
      callCluster<SchedulerEvent[]>('cluster.events', { limit: 40 }),
      callCluster<CircuitStatusResult | null>('cluster.circuit_status', {}),
      callCluster<RecoveryMatrixReport | null>('cluster.recovery_report', {}),
    ]);
    rpcOk.value = st !== null || tp !== null || ns !== null || ev !== null;
    status.value = st;
    topology.value = tp ?? [];
    nodeStates.value = ns ?? [];
    events.value = ev ?? [];
    circuitStatus.value = cs;
    recoveryReport.value = rr;
    recomputeMetrics();
  }

  async function loadPersistedReports() {
    const [bench, chaosReport] = await Promise.all([
      callCluster<BenchmarkComparison | null>('cluster.bench_report', {}),
      callCluster<ChaosReport | null>('cluster.chaos_report', {}),
    ]);
    benchmark.value = bench;
    chaos.value = chaosReport;
    recomputeMetrics();
  }

  // ── 轮询 ──
  let stopTimer: (() => void) | undefined;

  function startPolling() {
    stopPolling();
    stopTimer = startVisibleInterval(() => void refresh(), POLL_INTERVAL);
  }

  function stopPolling() {
    stopTimer?.();
    stopTimer = undefined;
  }

  // ── 动作 ──
  /** 初始化：恢复持久化 UI → 探测 RPC → 建集群/刷新 → 开始轮询 */
  async function init() {
    if (initialized.value) {
      await refresh();
      startPolling();
      return;
    }
    const saved = await loadPersisted();
    if (saved) {
      subView.value = saved.subView ?? 'topology';
      seed.value = saved.seed ?? 20260901;
      nodeCount.value = saved.nodeCount ?? 16;
      engine.value = saved.engine ?? 'gossip';
      chaosParams.value = { ...DEFAULT_CHAOS_PARAMS, ...saved.chaosParams };
    }
    const ok = await rpc.ping();
    rpcOk.value = ok;
    if (ok) {
      const existing = await callCluster<ClusterStatus>('cluster.status', {});
      const created = await callCluster<{ seed?: number; nodeCount?: number }>(
        'cluster.create',
        {
          seed: existing?.seed ?? seed.value,
          nodeCount: existing?.nodeCount ?? nodeCount.value,
        },
      );
      if (existing) {
        if (typeof existing.seed === 'number') seed.value = existing.seed;
        if (typeof existing.nodeCount === 'number') nodeCount.value = existing.nodeCount;
      }
      if (created) {
        if (typeof created.seed === 'number') seed.value = created.seed;
        if (typeof created.nodeCount === 'number') nodeCount.value = created.nodeCount;
      }
    }
    await refresh();
    if (rpcOk.value) await loadPersistedReports();
    startPolling();
    initialized.value = true;
  }

  /** 逻辑步推进（cluster.run），随后刷新 */
  async function advance(steps: number) {
    if (steps < 1) return;
    running.value = true;
    try {
      await callCluster<{ step?: number }>('cluster.run', { steps });
      await refresh();
    } finally {
      running.value = false;
    }
  }

  /** 跑一轮共识（cluster.consensus_run） */
  async function runConsensus(opts: { engine?: ConsensusEngineName; f?: number; byzantine?: string[]; maxRounds?: number } = {}) {
    const eng = opts.engine ?? engine.value;
    running.value = true;
    try {
      const raw = await callCluster<ConsensusRunResult>(
        'cluster.consensus_run',
        { engine: eng, f: opts.f, byzantine: opts.byzantine, maxRounds: opts.maxRounds },
      );
      if (!raw) {
        consensus.value = null;
        return;
      }
      const nodeCountForMatrix = eng === 'pbft'
        ? (opts.byzantine?.length ?? opts.f ?? 2) * 3 + 1
        : nodeCount.value;
      const byz = eng === 'pbft'
        ? (opts.byzantine ?? deriveByzantine(nodeCountForMatrix, opts.f ?? Math.floor((nodeCountForMatrix - 1) / 3)))
        : undefined;
      const result: ConsensusRunResult = {
        ...raw,
        engine: eng,
        f: eng === 'pbft' ? opts.f ?? Math.floor((nodeCountForMatrix - 1) / 3) : undefined,
        byzantine: byz,
        maxRounds: opts.maxRounds ?? 8,
        matrix: raw.matrix ?? [],
      };
      consensus.value = result;
      engine.value = eng;
      persistNow();
    } finally {
      running.value = false;
    }
  }

  /** pbft 拜占庭节点集合（默认取尾部 F 个，与后端一致） */
  function deriveByzantine(n: number, f: number): string[] {
    const ids: string[] = [];
    for (let i = n - f; i < n; i++) ids.push(`n${i}`);
    return ids;
  }

  /** 演化调度（cluster.schedule_run），使用后端返回的真实分配 */
  async function runSchedule(opts: { seed?: number; generations?: number } = {}) {
    running.value = true;
    try {
      const raw = await callCluster<ScheduleRunResult>('cluster.schedule_run', opts);
      if (!raw) {
        schedule.value = null;
        recomputeMetrics();
        return;
      }
      schedule.value = raw;
      recomputeMetrics();
    } finally {
      running.value = false;
    }
  }

  /** 基准对比（cluster.bench_run，先落盘再读报告） */
  async function runBenchmark(opts: { seeds?: number[] } = {}) {
    running.value = true;
    try {
      const report = await callCluster<BenchmarkComparison>('cluster.bench_run', opts);
      benchmark.value = report;
    } finally {
      running.value = false;
    }
  }

  /** 读取最近一次基准报告（cluster.bench_report） */
  async function loadBenchmark() {
    const report = await callCluster<BenchmarkComparison | null>('cluster.bench_report', {});
    benchmark.value = report;
  }

  /** 混沌矩阵注入（cluster.chaos_inject），并按当前参数选取代表用例展示 */
  async function injectChaos() {
    if (!chaosParamsValid()) return;
    running.value = true;
    try {
      const report = await callCluster<ChaosReport>('cluster.chaos_inject', {});
      if (!report) {
        chaos.value = null;
        lastInjected.value = null;
        recomputeMetrics();
        return;
      }
      chaos.value = report;
      // 按故障类型选取代表用例（参数化注入的结果展示，R29）
      const match = report.cases.find((c) => c.kind === chaosParams.value.kind) ?? report.cases[0] ?? null;
      lastInjected.value = match;
      recomputeMetrics();
      persistNow();
    } finally {
      running.value = false;
    }
  }

  /** 混沌回放：以同 seed 重演（复用 events 定位到注入步） */
  async function replayChaos() {
    await refresh();
  }

  /** 读取混沌报告（cluster.chaos_report） */
  async function loadChaos() {
    const report = await callCluster<ChaosReport | null>('cluster.chaos_report', {});
    chaos.value = report;
    recomputeMetrics();
  }

  /** 分级恢复演练（cluster.recovery，u-e36 U08）：注入故障并按 L1→L2→L3 恢复，
   * 返回链路报告供只读时间线展示（不参与集群运行） */
  async function runRecovery(opts: { kind?: RecoveryFaultKind; targets?: string[]; step?: number } = {}) {
    running.value = true;
    try {
      const report = await callCluster<TieredRecoveryReport>(
        'cluster.recovery',
        { kind: opts.kind ?? 'agent-fail', targets: opts.targets ?? ['n2'], step: opts.step },
      );
      lastRecovery.value = report;
      await refresh();
    } finally {
      running.value = false;
    }
  }

  /** 混沌参数合法性（R29：注入步 ≥ 1、持续步 ≥ 1、byzantine 满足 2F+1 ≤ N） */
  function chaosParamsValid(): boolean {
    const p = chaosParams.value;
    if (p.injectStep < 1 || p.durationSteps < 1) return false;
    if (p.kind === 'byzantine') return p.f >= 0 && p.f * 2 + 1 <= p.n;
    return p.targets.length > 0;
  }

  /** 更新混沌参数 */
  function setChaosParams(p: Partial<ChaosInjectParams>) {
    chaosParams.value = { ...chaosParams.value, ...p };
    persistNow();
  }

  /** 导出混沌报告 JSON（R29：与后端故障注入测试报告字段一致） */
  function exportChaosJson(): string {
    return JSON.stringify(chaos.value, null, 2);
  }

  // ── u-e30 U12：故障诊断（只读数据面）──

  /** 读取最近一次诊断报告 / 收敛曲线 / 故障库（cluster.diag_report / diag_evolve / diag_library） */
  async function loadDiagnostics() {
    diagnosticsLoading.value = true;
    try {
      const [report, ev, lib] = await Promise.all([
        callCluster<DiagnosticsReportJson | null>('cluster.diag_report', {}),
        callCluster<DiagEvolutionOutcome | null>('cluster.diag_evolve', {}),
        callCluster<DiagLibraryEntry[] | null>('cluster.diag_library', {}),
      ]);
      diagnostics.value = report;
      diagEvolution.value = ev;
      diagLibrary.value = Array.isArray(lib) ? lib : [];
    } finally {
      diagnosticsLoading.value = false;
    }
  }

  /** 跑完整诊断矩阵 + 自进化闭环（cluster.diag_run），随后刷新诊断数据面 */
  async function runDiagMatrix(opts: { seed?: number; rounds?: number } = {}) {
    running.value = true;
    diagnosticsLoading.value = true;
    try {
      const report = await callCluster<DiagnosticsReportJson | null>(
        'cluster.diag_run',
        { seed: opts.seed ?? seed.value, rounds: opts.rounds },
      );
      diagnostics.value = report;
      if (report) {
        await loadDiagnostics();
      } else {
        diagEvolution.value = null;
        diagLibrary.value = [];
      }
    } finally {
      diagnosticsLoading.value = false;
      running.value = false;
    }
  }

  // ── u-e31 W19：Agent 评测与可控自进化（只读数据面）──

  /** 读取最近一次评测报告（cluster.eval_report；覆盖五维/归因/漂移/进化/降幅/用例） */
  async function loadEval() {
    evalLoading.value = true;
    try {
      const report = await callCluster<EvalReportJson | null>('cluster.eval_report', {});
      evalReport.value = report;
    } finally {
      evalLoading.value = false;
    }
  }

  /** 跑评测全链路（cluster.eval_run：冷启动矩阵 → 归因/漂移 → 优化闭环 → 落盘 eval-report.json） */
  async function runEval(opts: { seed?: number; rounds?: number } = {}) {
    running.value = true;
    evalLoading.value = true;
    try {
      const report = await callCluster<EvalReportJson | null>(
        'cluster.eval_run',
        { seed: opts.seed ?? seed.value, rounds: opts.rounds },
      );
      evalReport.value = report;
      if (report) await loadEval();
    } finally {
      evalLoading.value = false;
      running.value = false;
    }
  }

  /** 切换子视图 */
  function setSubView(v: ClusterSubView) {
    subView.value = v;
    if (v === 'diagnostics') void loadDiagnostics();
    if (v === 'eval') void loadEval();
    persistNow();
  }

  return {
    // state
    rpcOk, initialized, seed, nodeCount, clusterId, running, subView, engine,
    status, topology, nodeStates, events, metrics, consensus, schedule, benchmark, chaos,
    chaosParams, lastInjected,
    circuitStatus, recoveryReport, lastRecovery,
    diagnostics, diagEvolution, diagLibrary,
    diagnosticsLoading,
    evalReport,
    evalLoading,
    // computed
    aliveCount, consistent, step,
    // actions
    init, startPolling, stopPolling, refresh, advance,
    runConsensus, runSchedule, runBenchmark, loadBenchmark,
    injectChaos, replayChaos, loadChaos,
    runRecovery,
    loadDiagnostics, runDiagMatrix,
    loadEval, runEval,
    setSubView, setChaosParams, exportChaosJson, chaosParamsValid,
  };
});
