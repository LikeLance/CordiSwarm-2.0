/**
 * 界面文案 / 状态元数据（统一汉化源）
 * 节点角色、会话状态、生命周期、端口类型的中文标签与配色。
 */
import type { Lifecycle, Role, SessionStatus } from './types';

/** 会话角色 */
export const ROLE_META: Record<Role, { label: string; color: string; bg: string; glow: string }> = {
  explorer: { label: '探索者', color: 'var(--color-accent)', bg: 'var(--color-accent)', glow: 'color-mix(in srgb, var(--color-accent) 35%, transparent)' },
  worker: { label: '执行者', color: 'var(--color-cool)', bg: 'var(--color-cool)', glow: 'color-mix(in srgb, var(--color-cool) 35%, transparent)' },
  validator: { label: '审核者', color: 'var(--color-warm)', bg: 'var(--color-warm)', glow: 'color-mix(in srgb, var(--color-warm) 35%, transparent)' },
};

/** 会话状态：中文 + 配色 */
export const STATUS_META: Record<SessionStatus, { label: string; color: string }> = {
  idle: { label: '空闲', color: 'var(--color-ink-4)' },
  assigned: { label: '已分配', color: 'var(--color-cool)' },
  running: { label: '执行中', color: 'var(--color-ok)' },
  awaiting_review: { label: '待审核', color: 'var(--color-warn)' },
  approved: { label: '已通过', color: 'var(--color-ok)' },
  needs_revision: { label: '需修改', color: 'var(--color-warn)' },
  invalidated: { label: '已失效', color: 'var(--color-danger)' },
};

/** 节点生命周期 */
export const LIFECYCLE_META: Record<Lifecycle, { label: string; color: string }> = {
  mounted: { label: '已挂载', color: 'var(--color-ok)' },
  loading: { label: '加载中', color: 'var(--color-warn)' },
  unmounted: { label: '未挂载', color: 'var(--color-ink-4)' },
  dirty: { label: '待重载', color: 'var(--color-warn)' },
  failed: { label: '失败', color: 'var(--color-danger)' },
};

/** 节点类型 */
export const NODE_KIND_LABEL: Record<string, string> = {
  session: '会话',
  component: '组件',
  data: '数据',
};

/** 端口数据类型 */
export const PORT_KIND_LABEL: Record<string, string> = {
  event: '事件',
  text: '文本',
  metrics: '指标',
  data: '数据',
};

/* ============================================================
 * 集群协同（T20/T21）：五子视图、角色、故障、策略、指标中文文案
 * ============================================================ */

/** 集群协同六子视图 */
export const SUB_VIEW_META: Record<string, { label: string; icon: string; desc: string }> = {
  collab: { label: '协作网络', icon: '❋', desc: '队长为中心、成员与任务的协作连线' },
  topology: { label: '拓扑', icon: '✧', desc: '节点-通道图、消息脉冲、本地快照' },
  consensus: { label: '共识', icon: '❖', desc: '轮次时间轴、收敛矩阵、拜占庭标记' },
  schedule: { label: '调度', icon: '▤', desc: '甘特图、负载条、冲突块' },
  compare: { label: '对比', icon: '≋', desc: '四策略 × 四指标 + 95% CI' },
  chaos: { label: '混沌', icon: '☇', desc: '参数化注入、回放、导出' },
  diagnostics: { label: '诊断', icon: '⚕', desc: 'span 瀑布、异常标记、根因结论、前后对比' },
  eval: { label: '评测', icon: '◎', desc: '五维评分卡、漂移诊断矩阵、优化前后对比' },
};

/** 集群节点角色（覆盖后端 aggregator 角色） */
export const CLUSTER_ROLE_META: Record<string, { label: string; short: string }> = {
  explorer: { label: '探索者', short: '探' },
  worker: { label: '执行者', short: '行' },
  validator: { label: '审核者', short: '审' },
  aggregator: { label: '聚合中心', short: '聚' },
};

/** 8 类故障中文名 */
export const FAULT_META: Record<string, { label: string; desc: string }> = {
  crash: { label: '节点崩溃', desc: '节点停止服务，恢复走日志重放' },
  restart: { label: '重启', desc: '崩溃后重启，状态补齐' },
  partition: { label: '网络分区', desc: '节点组间隔离，故障窗口后合并' },
  loss: { label: '丢包', desc: '按丢包率丢弃消息' },
  dup: { label: '重复', desc: '按重复率复制消息' },
  reorder: { label: '乱序', desc: '按乱序率重排消息' },
  delay: { label: '延迟', desc: '消息延迟若干逻辑步' },
  byzantine: { label: '拜占庭', desc: '伪造值 / 沉默 / 双重投票' },
};

/** 四策略中文名 */
export const STRATEGY_META: Record<string, string> = {
  centralized: '中心化',
  'round-robin': '简单轮询',
  gossip: 'gossip 共识',
  'bft-optimizer': 'BFT+优化器',
};

/** 对比指标中文名与单位 */
export const METRIC_META: Record<string, { label: string; unit: string; fmt: (v: number) => string }> = {
  makespan: { label: '完成时间', unit: '步', fmt: (v) => v.toFixed(0) },
  commRounds: { label: '通信轮次', unit: '轮', fmt: (v) => v.toFixed(0) },
  utilization: { label: '资源利用率', unit: '%', fmt: (v) => `${(v * 100).toFixed(0)}%` },
  throughput: { label: '吞吐量', unit: '任务/步', fmt: (v) => v.toFixed(2) },
  completionRate: { label: '完成率', unit: '%', fmt: (v) => `${(v * 100).toFixed(0)}%` },
};

/** 顶部指标条五项 */
export const TOP_METRIC_META: Array<{ key: keyof import('./cluster-types').ClusterMetrics; label: string; fmt: (v: number) => string; hint: string }> = [
  { key: 'share_latency_p95', label: '共享延迟 p95', fmt: (v) => Number.isFinite(v) ? `${v.toFixed(0)} 步` : '未运行', hint: '写入→全部节点可见（p95）' },
  { key: 'consistency_rate', label: '一致率', fmt: (v) => Number.isFinite(v) ? `${(v * 100).toFixed(0)}%` : '未运行', hint: '存活节点状态根哈希一致率' },
  { key: 'task_completion_rate', label: '完成率', fmt: (v) => Number.isFinite(v) ? `${(v * 100).toFixed(0)}%` : '未运行', hint: '任务完成率' },
  { key: 'comm_rounds', label: '通信轮次', fmt: (v) => Number.isFinite(v) ? `${v.toFixed(0)}` : '未运行', hint: '通信轮次' },
  { key: 'utilization', label: '资源利用率', fmt: (v) => Number.isFinite(v) ? `${(v * 100).toFixed(0)}%` : '未运行', hint: '资源利用率' },
];

/** 事件种类中文名（底部事件流） */
export const EVENT_KIND_LABEL: Record<string, string> = {
  send: '发送',
  deliver: '投递',
  drop: '丢弃',
  dup: '重复',
  delay: '延迟',
  reorder: '乱序',
};

/* ============================================================
 * u-e36 断点恢复与故障隔离（U17）：熔断三态 / 恢复动作中文文案
 * ============================================================ */

/** 熔断三态中文名与配色（前端徽标） */
export const CIRCUIT_STATE_META: Record<string, { label: string; color: string; desc: string }> = {
  closed: { label: 'CLOSED', color: 'var(--color-ok)', desc: '熔断关闭，流量正常放行' },
  open: { label: 'OPEN', color: 'var(--color-danger)', desc: '熔断打开，目标请求隔离排队' },
  'half-open': { label: 'HALF-OPEN', color: 'var(--color-warn)', desc: '半开放，探针放行自愈中' },
};

/** 分级恢复动作中文名（链路时间线） */
export const RECOVERY_ACTION_LABEL: Record<string, { label: string; icon: string }> = {
  detect: { label: '检测', icon: '◉' },
  isolate: { label: '隔离', icon: '⛔' },
  degrade: { label: '降级', icon: '⇩' },
  'restart-agent': { label: '重启重建', icon: '⟳' },
  rollback: { label: '回滚', icon: '↶' },
  reschedule: { label: '重调度', icon: '⇄' },
  resume: { label: '续传', icon: '▶' },
};

/** 恢复故障类别中文名（恢复矩阵） */
export const RECOVERY_FAULT_LABEL: Record<string, string> = {
  'comp-fail': '组件故障',
  'agent-fail': 'Agent 故障',
  'agent-cascade': '级联故障',
  'breaker-open': '熔断摘除',
};

/* ============================================================
 * u-e30 故障诊断（U12）：根因类型 / 异常模式 / 场景中文文案
 * ============================================================ */

/** 6 类诊断根因中文名与配色（u-e30） */
export const DIAG_ROOT_TYPE_META: Record<string, { label: string; color: string }> = {
  'skill-logic': { label: '技能逻辑', color: 'var(--color-warn)' },
  'prompt-defect': { label: '提示词缺陷', color: 'var(--color-warn)' },
  'context-loss': { label: '上下文丢失', color: 'var(--color-danger)' },
  'external-dep': { label: '外部依赖', color: 'var(--color-warn)' },
  'model-hallucination': { label: '模型幻觉', color: 'var(--color-danger)' },
  'tool-call': { label: '工具调用', color: 'var(--color-warn)' },
  unknown: { label: '未知', color: 'var(--color-ink-4)' },
};

/** 6 种异常模式中文名与配色（u-e30，后端 AnomalyPattern） */
export const DIAG_ANOMALY_META: Record<string, { label: string; color: string }> = {
  'node-failure': { label: '节点故障', color: 'var(--color-danger)' },
  'step-timeout': { label: '步骤超时', color: 'var(--color-warn)' },
  'output-drift': { label: '输出漂移', color: 'var(--color-danger)' },
  'context-loss': { label: '上下文丢失', color: 'var(--color-danger)' },
  'tool-error': { label: '工具错误', color: 'var(--color-danger)' },
  'dependency-chain': { label: '依赖链断裂', color: 'var(--color-warn)' },
};

/** 诊断场景中文名（u-e30，两差异化场景端到端） */
export const DIAG_SCENARIO_LABEL: Record<string, string> = {
  'swarm-closed-loop': 'Swarm 三角色闭环',
  'pipeline-inference': '推理流水线',
};

/** span 类型中文名（u-e30，编排层 + Skill 执行层双层面） */
export const DIAG_SPAN_KIND_LABEL: Record<string, string> = {
  'task-decompose': '任务分解',
  'skill-dispatch': '技能分发',
  'context-pass': '上下文传递',
  'skill-input': '技能输入',
  'skill-output': '技能输出',
  'tool-call': '工具调用',
  anomaly: '异常',
};

/* ============================================================
 * u-e31 Agent 评测与可控自进化（W19）：五维 / 漂移 / 分层 / 用例中文文案
 * ============================================================ */

/** 评测五维中文名与配色（u-e31，EVAL_DIMENSIONS） */
export const EVAL_DIMENSION_META: Record<string, { label: string; color: string; hint: string }> = {
  correctness: { label: '正确性', color: 'var(--color-ok)', hint: '输出摘要 == oracle 答案哈希 的 query 占比' },
  reliability: { label: '可靠性', color: 'var(--color-leaf)', hint: '无致命错误且步数 ≤ 预算的运行占比' },
  consistency: { label: '一致性', color: 'var(--color-accent)', hint: '1 − 扰动集上低于基准的达成率落差' },
  resource: { label: '资源开销', color: 'var(--color-warn)', hint: '1 − clamp(costUnits / costBudget)' },
  roi: { label: '业务 ROI', color: 'var(--color-cool-2)', hint: 'clamp((value − cost) / totalExpectedValue)' },
};

/** 漂移类型中文名与配色（u-e31，DriftKind） */
export const EVAL_DRIFT_META: Record<string, { label: string; color: string }> = {
  hallucination: { label: '幻觉', color: 'var(--color-danger)' },
  'param-missing': { label: '参数缺失', color: 'var(--color-warn)' },
  'tool-order-error': { label: '工具顺序错误', color: 'var(--color-warn)' },
  'orchestration-shift': { label: '编排偏移', color: 'var(--color-danger)' },
  none: { label: '无漂移', color: 'var(--color-ok)' },
};

/** 漂移检测按 2×2 档位组合展示顺序（model-tier × framework-tier） */
export const EVAL_TIER_COMBO_LABEL: Array<{ key: string; label: string }> = [
  { key: 'model-a×framework-x', label: 'model-a × framework-x（参考组）' },
  { key: 'model-a×framework-y', label: 'model-a × framework-y' },
  { key: 'model-b×framework-x', label: 'model-b × framework-x' },
  { key: 'model-b×framework-y', label: 'model-b × framework-y' },
];

/** 评测用例类型中文名（clean/defective/adversarial） */
export const EVAL_CASE_KIND_META: Record<string, { label: string; color: string }> = {
  clean: { label: '正常', color: 'var(--color-ok)' },
  defective: { label: '缺陷注入', color: 'var(--color-warn)' },
  adversarial: { label: '对抗边界', color: 'var(--color-danger)' },
};

/** 归因分层中文名（AgentLayerKind） */
export const EVAL_LAYER_LABEL: Record<string, string> = {
  orchestration: '编排',
  prompt: 'Prompt',
  context: '上下文',
  tools: '工具',
  skill: 'Skill',
};


/** 团队任务图：任务视觉状态 → 中文 */
export const TASK_STATE_LABEL: Record<string, string> = {
  blocked: '等依赖',
  open: '待领取',
  running: '在办',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

/** 团队任务图：任务种类 → 中文 */
export const TASK_KIND_LABEL: Record<string, string> = {
  requirements: '需求',
  implementation: '实现',
  verification: '验证',
  review: '审查',
  repair: '修复',
  integration: '集成',
  work: '工作',
};

/** 团队任务图：审查结论 → 中文 */
export const TASK_VERDICT_LABEL: Record<string, string> = {
  pass: '通过',
  needs_revision: '需修订',
  reject: '不通过',
};

/** 存档团队状态 → 中文 */
export const TEAM_STATUS_LABEL: Record<string, string> = {
  created: '已建队',
  running: '执行中',
  converged: '已收敛',
  failed: '失败',
};
