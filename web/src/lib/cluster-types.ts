/**
 * 集群协同前端数据模型：与后端 `runtime/src/distributed/*` JSON 字段一一对应（T20）。
 *
 * 字段命名沿用后端 snake_case 报告约定（DESIGN-DISTRIBUTED-SWARM.md 第 7 节第 7 条）。
 * 生产视图只消费运行时实际返回的数据。
 */

/** 节点角色（后端 NodeRole） */
export type ClusterNodeRole = 'explorer' | 'worker' | 'validator' | 'aggregator';

/** 8 类故障（后端 FaultKind） */
export type FaultKind =
  | 'crash' | 'restart' | 'partition' | 'loss'
  | 'dup' | 'reorder' | 'delay' | 'byzantine';

/** 调度器事件种类（后端 SchedulerEvent.kind） */
export type SchedulerEventKind = 'send' | 'deliver' | 'drop' | 'dup' | 'delay' | 'reorder';

/** 共识引擎名（后端 ConsensusEngine.name） */
export type ConsensusEngineName = 'gossip' | 'pbft' | 'federated';

/** 集群协同七子视图 */
export type ClusterSubView = 'collab' | 'topology' | 'consensus' | 'schedule' | 'compare' | 'chaos' | 'diagnostics' | 'eval';

/** 拓扑节点（cluster.topology） */
export interface ClusterTopologyNode {
  id: string;
  role: ClusterNodeRole;
  /** gossip 邻居（星型聚合：n0 ↔ 其余节点） */
  neighbors: string[];
}

/** 运行时状态（cluster.status） */
export interface ClusterStatus {
  step: number;
  seed: number;
  nodeCount: number;
  aliveCount: number;
  txCount: number;
  pendingClaims: number;
  violations: number;
  consistent: boolean;
  /** 调度器事件序列摘要（M10 复现凭据） */
  digest: string;
}

/** 节点状态快照（cluster.node_state） */
export interface ClusterNodeStateRow {
  id: string;
  role: ClusterNodeRole;
  alive: boolean;
  stateRoot: string;
  vv: Record<string, number>;
}

/** 共识统计（cluster.consensus_run / ConsensusStats） */
export interface ConsensusStats {
  decided: string | null;
  rounds: number;
  messages: number;
  agreementRate: number;
  valid: boolean;
  /** 事件序列摘要（cluster 门面附加） */
  digest?: string;
}

/** 收敛热力矩阵行（前端扩展：逐轮逐节点取值） */
export interface ConsensusMatrixRow {
  nodeId: string;
  /** 拜占庭标记（pbft 引擎由后端 byzantine 列表给出） */
  byzantine: boolean;
  /** 第 i 轮取值（null 表示该轮无取值 / 沉默） */
  values: Array<string | null>;
}

/** 共识运行结果（含矩阵展示数据） */
export interface ConsensusRunResult extends ConsensusStats {
  engine: ConsensusEngineName;
  /** 容忍拜占庭节点数（仅 pbft） */
  f?: number;
  /** 拜占庭节点 id 列表（仅 pbft） */
  byzantine?: string[];
  maxRounds: number;
  matrix: ConsensusMatrixRow[];
}

/** 排程任务块（调度器 Schedule.assignments 三元组 + 展示扩展） */
export interface ScheduleAssignment {
  taskId: string;
  nodeId: string;
  startStep: number;
  endStep: number;
  /** 依赖前驱（展示扩展） */
  deps?: string[];
  /** 冲突块标记（展示扩展：点击可定位冲突消解记录） */
  conflict?: boolean;
}

/** 冲突消解记录（arbitrator，展示扩展） */
export interface ScheduleConflict {
  step: number;
  resource: string;
  claimants: string[];
  winner: string;
  rounds: number;
}

/** 调度运行结果（cluster.schedule_run） */
export interface ScheduleRunResult {
  taskCount: number;
  nodeCount: number;
  makespan: number;
  loadStdDev: number;
  utilization: number;
  commRounds: number;
  completionRate: number;
  fitness: number;
  generations: number;
  hash: string;
  assignments?: ScheduleAssignment[];
  /** 节点负载（工作步数，展示扩展） */
  load?: Record<string, number>;
  conflicts?: ScheduleConflict[];
}

/** 单指标格：点估计 + 95% CI（benchmark MetricCell） */
export interface MetricCell {
  mean: number;
  ci95: [number, number];
}

/** 四策略名（StrategyName） */
export type StrategyName = 'centralized' | 'round-robin' | 'gossip' | 'bft-optimizer';

/** 单策略指标行（StrategyRow） */
export interface StrategyRow {
  strategy: StrategyName;
  makespan: MetricCell;
  commRounds: MetricCell;
  utilization: MetricCell;
  throughput: MetricCell;
  completionRate: MetricCell;
}

/** 基准对比报告（BenchmarkComparison） */
export interface BenchmarkComparison {
  scenario: string;
  seeds: number[];
  strategies: StrategyRow[];
  /** 相对基线（配对差值 CI 上界 < 0 判显著）；pct 为百分比变化（负 = 改善） */
  relative: Record<string, { pct: number; significant: boolean }>;
  generatedAt: string;
}

/** 混沌单用例（ChaosCase，字段与后端一致） */
export interface ChaosCase {
  id: string;
  kind: FaultKind;
  params: Record<string, number | string[]>;
  injectStep: number;
  detectStep: number;
  recoverStep: number;
  consistencyRate: number;
  hungTxs: number;
  doubleCommit: number;
  pass: boolean;
}

/** 混沌报告（ChaosReport） */
export interface ChaosReport {
  generatedAt: string;
  total: number;
  passed: number;
  cases: ChaosCase[];
}

/* ============================================================
 * u-e36 断点恢复与故障隔离（U17：熔断三态 + 分级恢复链路）
 * 与后端 runtime/src/distributed/* 字段一一对应
 * ============================================================ */

/** 熔断三态（后端 CircuitState：closed / open / half-open） */
export type CircuitState = 'closed' | 'open' | 'half-open';

/** 熔断状态聚合（cluster.circuit_status，按目标 Agent 聚合 breaker:<target>） */
export interface CircuitStatusResult {
  targets: string[];
  /** target → 三态（前端熔断徽标数据源） */
  states: Record<string, CircuitState>;
}

/** 恢复故障类别（u-e36 RECOVERY_MATRIX 四类） */
export type RecoveryFaultKind = 'comp-fail' | 'agent-fail' | 'agent-cascade' | 'breaker-open';

/** 恢复动作种类（后端 RecoveryAction.kind） */
export type RecoveryActionKind =
  | 'detect' | 'isolate' | 'degrade' | 'restart-agent' | 'rollback' | 'reschedule' | 'resume';

/** 分级恢复动作（cluster.recovery actions 条目） */
export interface RecoveryAction {
  kind: RecoveryActionKind;
  step: number;
  faults?: string[];
  nodeId?: string;
  reason?: string;
  componentId?: string;
  from?: string;
  to?: string;
  checkpointId?: string;
  taskId?: string;
  sideEffectFree?: boolean;
}

/** 组件降级事件（fallbackSwitches 条目） */
export interface DegradeEvent {
  componentId: string;
  from: string;
  to: string;
  step: number;
}

/** 分级恢复报告（cluster.recovery / TieredRecoveryReport，snake_case 落盘） */
export interface TieredRecoveryReport {
  tier: 1 | 2 | 3;
  injectStep: number;
  detectStep: number;
  recoverStep: number;
  consistencyRate: number;
  hungTxs: number;
  checkpointId?: string;
  isolatedAgents: string[];
  fallbackSwitches: DegradeEvent[];
  rollbackTasks: string[];
  resumedTasks: string[];
  /** 指标 1：断点恢复成功率 */
  resumeSuccessRate: number;
  /** 指标 2：隔离时延（isolateStep − faultStep） */
  isolateLatencySteps: number;
  /** 指标 3：检查点性能影响（%） */
  perfImpactPct: number;
  /** 指标 4：恢复后无副作用 */
  sideEffectFree: boolean;
  actions: RecoveryAction[];
}

/** 恢复矩阵用例（recovery-report.json case） */
export interface RecoveryMatrixCase {
  id: string;
  kind: RecoveryFaultKind;
  params: Record<string, number | string[]>;
  tier: 1 | 2 | 3;
  pass: boolean;
  resumeSuccessRate: number;
  isolateLatencySteps: number;
  perfImpactPct: number;
  sideEffectFree: boolean;
}

/** 恢复矩阵报告（recovery-report.json） */
export interface RecoveryMatrixReport {
  generatedAt: string;
  total: number;
  passed: number;
  cases: RecoveryMatrixCase[];
}

/** 调度器事件（cluster.events / SchedulerEvent） */
export interface SchedulerEvent {
  step: number;
  kind: SchedulerEventKind;
  msgId: string;
  from: string;
  to: string;
  reason?: string;
}

/** 混沌注入表单参数（前端参数化注入） */
export interface ChaosInjectParams {
  kind: FaultKind;
  /** 目标节点（byzantine 用 n 生成；其余取 targets） */
  targets: string[];
  /** 注入步（>= 1） */
  injectStep: number;
  /** 持续步（>= 1） */
  durationSteps: number;
  /** byzantine 场景：节点数 n（2F+1 ≤ n） */
  n: number;
  /** byzantine 场景：容忍拜占庭数 f */
  f: number;
}

/** 顶部指标条聚合（字段与报告 snake_case 对齐） */
export interface ClusterMetrics {
  share_latency_p95: number;
  share_latency_p100: number;
  msg_per_round: number;
  txn_pass_rate: number;
  task_completion_rate: number;
  comm_rounds: number;
  makespan: number;
  utilization: number;
  throughput: number;
  consistency_rate: number;
  hung_txs: number;
  double_commit: number;
}

/** 持久化的集群 UI 状态（key: cluster-ui） */
export interface ClusterPersistedUI {
  subView: ClusterSubView;
  seed: number;
  nodeCount: number;
  engine: ConsensusEngineName;
  chaosParams: ChaosInjectParams;
}

/* ============================================================
 * u-e30 故障诊断（U12：诊断子页数据模型，与后端 diagnostics-report.json
 * snake_case 字段一一对应；span 瀑布为前端展示扩展）
 * ============================================================ */

/** 诊断根因类型（后端 RootCauseType；unknown 为兜底） */
export type DiagnosticRootCauseType =
  | 'skill-logic' | 'prompt-defect' | 'context-loss'
  | 'external-dep' | 'model-hallucination' | 'tool-call' | 'unknown';

/** 诊断异常模式（后端 AnomalyPattern） */
export type DiagnosticAnomalyPattern =
  | 'node-failure' | 'step-timeout' | 'output-drift'
  | 'context-loss' | 'tool-error' | 'dependency-chain';

/** 单用例诊断（diagnostics-report.json case，字段与后端 snake_case 一致） */
export interface DiagnosticCaseJson {
  report_id: string;
  trace_id: string;
  fault_id: string;
  scenario: string;
  ground_truth_type: string;
  root_cause_type: string;
  phenomenon: {
    failed_nodes: string[];
    failed_spans: string[];
    anomaly_patterns: string[];
    symptom: string;
  };
  impact_scope: {
    impacted_nodes: string[];
    impacted_spans: string[];
    impacted_tasks: string[];
  };
  confidence: number;
  accuracy: { detection_accuracy: number; attribution_accuracy: number };
  trace_digest: string;
  spans?: DiagSpanRow[];
}

/** 诊断报告（diagnostics-report.json，snake_case 落盘形态） */
export interface DiagnosticsReportJson {
  scenario: string;
  total: number;
  passed: number;
  covered_types: string[];
  cold_start: { detection_accuracy: number; attribution_accuracy: number };
  evolved: { detection_accuracy: number; attribution_accuracy: number };
  evolution: { rounds: number; improve_pct: number; cv: number; no_regression: boolean };
  manual_effort: { baseline_manual_steps: number; manual_steps: number; reduction_pct: number };
  cases: DiagnosticCaseJson[];
}

/** span 瀑布行（后端诊断报告的真实逐条轨迹投影） */
export interface DiagSpanRow {
  seq: number;
  span_id: string;
  layer: 'orchestration' | 'skill-execution';
  kind: string;
  node_id: string;
  agent_id: string;
  task_id: string;
  begin_step: number;
  end_step?: number;
  status: 'ok' | 'failed' | 'pending';
  anomaly?: string;
  anomaly_score?: number;
  error_code?: string;
  error_message?: string;
  ref: string;
}

/** 诊断故障库摘要（cluster.diag_library 数据源） */
export interface DiagLibraryEntry {
  id: string;
  rootType: DiagnosticRootCauseType;
  scenario: string;
  layer: string;
  params: Record<string, number | string[]>;
}

/** 自进化收敛曲线（cluster.diag_evolve 数据源，EvolutionOutcome） */
export interface DiagEvolutionOutcome {
  rounds: number;
  accuracySeries: number[];
  cv: number;
  improvePct: number;
  noRegression: boolean;
}

/* ============================================================
 * u-e31 Agent 评测与可控自进化（W19：评测子页数据模型，与后端
 * eval-report.json snake_case 字段一一对应；audit eval-metrics 数据源）
 * ============================================================ */

/** 漂移类型（后端 DriftKind；none = 反例/无漂移） */
export type EvalDriftKind =
  | 'hallucination' | 'param-missing' | 'tool-order-error' | 'orchestration-shift' | 'none';

/** 单用例结果（eval-report.json cases[]） */
export interface EvalCaseJson {
  case_id: string;
  scenario: string;
  /** clean | defective | adversarial */
  kind: string;
  passed: boolean;
  composite: number;
}

/** 整体→组件分层归因条目（eval-report.json attribution[]） */
export interface EvalAttributionRow {
  ref: string;
  layer: string;
  delta: number;
  share: number;
}

/** 评测报告（eval-report.json，snake_case 落盘形态；audit eval-metrics 复核的数据源） */
export interface EvalReportJson {
  scenario: string;
  generated_at: string;
  seed: number;
  dimension_count: number;
  dimensions: string[];
  suite: { total_cases: number; total_runs: number; composite: number };
  five_dim: Record<string, number>;
  spearman_oracle: { rho: number; n: number; oracle: string };
  attribution: EvalAttributionRow[];
  component_identification: { accuracy: number };
  root_attribution: { accuracy: number };
  drift: {
    total: number;
    accuracy: number;
    false_positive_rate: number;
    /** 混淆矩阵（groundTruth → predicted → 计数） */
    confusion: Record<string, Record<string, number>>;
  };
  evolution: {
    rounds: number;
    quality_series: number[];
    improve_pct: number;
    cv: number;
    no_regression: boolean;
  };
  repeats: { count: number; composite_cv: number };
  manual_effort: { baseline_manual_steps: number; manual_steps: number; reduction_pct: number };
  cases: EvalCaseJson[];
}
