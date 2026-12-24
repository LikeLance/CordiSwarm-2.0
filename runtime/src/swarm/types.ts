import type { HumanIntent, IntentAlignment } from "./intent-fit.ts";
export { nowIso, shortId } from "../shared/ids.ts";

/**
 * M3 Task 1 需要的基础类型契约与工具函数。
 *
 * - 各种 Role / 状态枚举用于描述蜂群中探索者(explorer)、工作者(worker)、
 *   验证者(validator)三类代理及其任务生命周期。
 * - 迁移、深思熟虑记录、团队、最终结果(Outcome)、决策(Decision)、大脑输入
 *   (BrainInput)、黑板快照、实验指标、门控结果、摘要(Digest)、团队运行总结
 *   等类型供 swarm 内核各模块共享。
 * - `nowIso` / `shortId` 从 shared/ids.ts 统一导出，保持旧调用方兼容。
 */

/** 蜂群代理角色 */
export type Role = "explorer" | "worker" | "validator";

/** 任务生命周期状态 */
export type TaskStatus =
  | "idle"
  | "assigned"
  | "running"
  | "awaiting_review"
  | "approved"
  | "needs_revision"
  | "invalidated";

/** 一个任务：由某团队某角色承担，经历若干轮验证直至通过或被废弃 */
export interface Task {
  id: string;
  teamId: string;
  role: Role;
  title: string;
  status: TaskStatus;
  validationRounds: number;
  score?: number;
  result?: string;
  createdAt: string;
  updatedAt: string;
}

/** 一次行动（attempt）：工作者执行、验证者评审等都会留下一条深思熟虑记录 */
export interface Attempt {
  id: string;
  teamId: string;
  taskId: string;
  role: Role;
  parentHash?: string;
  action: string;
  summary: string;
  createdAt: string;
}

/** 团队生命周期状态 */
export type TeamStatus = "created" | "running" | "converged" | "failed";

/** 一个团队：围绕目标聚合多个角色代理 */
export interface Team {
  id: string;
  goal: string;
  /** 人类目标合同；旧存档缺失时运行时按 goal 生成默认合同。 */
  intent?: HumanIntent;
  projectId?: string;
  status: TeamStatus;
  roles: Record<Role, string>;
  createdAt: string;
  updatedAt: string;
}

/** 团队最终结果：给出整体判定与评分 */
export interface Outcome {
  id: string;
  teamId: string;
  goal: string;
  verdict: "approved" | "invalidated" | "partial";
  score: number;
  summary: string;
  /** 结论形成时的人类意图拟合快照。 */
  alignment?: IntentAlignment;
  createdAt: string;
}

/** 决策动作字典 */
export type DecisionAction =
  | "assign"
  | "start"
  | "advance"
  | "refine"
  | "pivot"
  | "submit"
  | "score"
  | "approve"
  | "revise";

/** 一次大脑决策：由某角色基于黑板快照给出 */
/** 决策来源：真实 LLM 调用，或本地确定性策略。 */
export type DecisionSource = "llm" | "deterministic";

export interface Decision {
  role: Role;
  action: DecisionAction;
  target?: string;
  summary: string;
  score?: number;
  /** 产出该决策的大脑来源。 */
  source?: DecisionSource;
  /** LLM 调用失败并降级到确定性策略时的原因。 */
  fallbackReason?: string;
}

/** 运行时反馈来源（被动反馈来源） */
export type FeedbackSource = "gate" | "checker" | "experiment" | "reviewer" | "intent";

/** 运行时反馈等级 */
export type FeedbackKind = "error" | "warning" | "info";

/** 一条运行时被动反馈：门禁/校验器产出，排序去重限流后注入后续执行 */
export interface FeedbackItem {
  id?: string;
  source: FeedbackSource;
  kind: FeedbackKind;
  message: string;
  /** 越大越优先；缺省由 kind 推导（error=3 warning=2 info=1） */
  priority?: number;
  /** 去重键（缺省用 message），用于 RankDedupLimit 的组内去重 */
  groupKey?: string;
}

/** 跨任务经验条目（跨任务经验来源） */
export interface Experience {
  id: string;
  goal: string;
  teamId?: string;
  /** 真实 outcome 的 ID；旧存档中该字段可能保存的是实验 ID，读取时兼容。 */
  outcomeId?: string;
  /** 产生该经验的实验 ID。 */
  experimentId?: string;
  verdict: Outcome["verdict"];
  score: number;
  reflection: string;
  tags: string[];
  createdAt: string;
  /** 该经验关联的真实产物。 */
  artifactRefs?: string[];
  intentVersion?: number;
  planVersion?: number;
}

/** 一行预测文件中的真实观测。 */
export interface PredictionRow {
  sampleId: string;
  pred: number;
  truth: number;
}

/** 存档文件的可读性与内容校验结果。 */
export interface ArchiveFileCheck {
  path: string;
  required: boolean;
  exists: boolean;
  readable: boolean;
  valid: boolean;
  bytes: number;
  issue?: string;
}

/** 一个实验目录及其真实中间产物。 */
export interface ExperimentArtifact {
  id: string;
  directory: string;
  inputPath: string;
  metricsPath: string;
  predictionsPath: string;
  input: ExperimentInput | null;
  metrics: ExperimentMetrics | null;
  gates: GateResult | null;
  predictionCount: number;
  predictionSample: PredictionRow[];
  valid: boolean;
  issues: string[];
}

/** 一次实验的真实输入参数，随实验产物一起落盘。 */
export interface ExperimentInput {
  id: string;
  seed: number;
  samples: number;
  iterations: number;
  aucMin: number;
  ciLowerMin: number;
}

/** 知识目录中的真实条目索引。 */
export interface KnowledgeEntry {
  id: string;
  title: string;
  type: "条目" | "原则" | "配方" | "操作记录" | "文档" | "草稿" | "参考";
  source: string;
  status: string;
  path: string;
  summary?: string;
}

/** 存档整体完整性结果。 */
export interface ArchiveIntegrity {
  ok: boolean;
  issues: string[];
  files: ArchiveFileCheck[];
  counts: {
    teams: number;
    tasks: number;
    attempts: number;
    events: number;
    outcomes: number;
    experiences: number;
    experiments: number;
    knowledge: number;
  };
}

/** 运行时真实存档快照，供 RPC 与前端详情面板共同使用。 */
export interface SwarmArchive {
  generatedAt: string;
  storeDir: string;
  teams: Team[];
  tasks: Task[];
  attempts: Attempt[];
  events: Array<Record<string, unknown>>;
  outcomes: Outcome[];
  experiences: Experience[];
  digest: Digest | null;
  lessons: string[];
  knowledge: {
    entryCount: number;
    principles: number;
    recipes: number;
    entries: KnowledgeEntry[];
  };
  experiments: ExperimentArtifact[];
  latest: {
    teamId: string | null;
    outcome: Outcome | null;
    experiment: ExperimentArtifact | null;
  };
  integrity: ArchiveIntegrity;
}

/** 大脑输入：供大模型上下文构建的输入 */
export interface BrainInput {
  role: Role;
  goal: string;
  stageContext: string;
  context: BlackboardSnapshot;
  /** 运行时被动反馈（门禁/校验器输出，注入下一轮执行） */
  feedback?: FeedbackItem[];
  /** 跨任务经验检索结果（自省沉淀后供后续任务复用） */
  experiences?: Experience[];
  /** 人类目标合同与当前拟合状态，驱动角色持续贴近用户意图。 */
  intent?: HumanIntent;
  alignment?: IntentAlignment;
}

/** 黑板快照：供大脑决策的当前群体知识摘要 */
export interface BlackboardSnapshot {
  knowledge: { entryCount: number; principles: number; recipes: number };
  tasks: Task[];
  attempts: Attempt[];
  recentEvents: string[];
}

/** 实验指标（用于事后统计评估） */
export interface ExperimentMetrics {
  auc: number;
  ci95: [number, number];
  accuracy: number;
  f1: number;
  n: number;
}

/** 门控结果：判定是否通过并可继续 */
export interface GateResult {
  pass: boolean;
  reasons: string[];
}

/** 目标模式判定：
 * 区分「语义完成（质量门通过）」与「资源硬限（轮次耗尽/无效化）」两种停止原因。 */
export interface GoalModeDecision {
  kind: "continue" | "complete" | "blocked";
  reason: string;
  semanticCompletion: boolean;
  hardLimitReached: boolean;
  hardLimitKind?: "rounds" | "invalidated";
}

/** 团队摘要：按目标聚合的结果统计，供报告使用 */
export interface Digest {
  generatedAt: string;
  goals: Array<{
    goal: string;
    outcomes: number;
    approved: number;
    invalidated: number;
    recent: number;
    avgScore: number;
  }>;
}

/** 团队运行总结：融合团队、任务、行动、实验与摘要的完整快照 */
export interface TeamRunSummary {
  team: Team;
  verdict: "approved" | "invalidated";
  /** Validator 最终门禁评分（0–1） */
  score?: number;
  tasks: Task[];
  attempts: Attempt[];
  experiment?: {
    id: string;
    metrics: ExperimentMetrics;
    gates: GateResult;
    predictions: string;
  };
  digest: Digest;
  lessons: string[];
  /** 目标模式：区分语义完成与资源硬限停止 */
  goalMode?: GoalModeDecision;
  /** 本闭环累计注入的被动反馈条数 */
  feedbackCount?: number;
  /** 本次运行最终的人类意图拟合快照。 */
  alignment?: IntentAlignment;
}
/**
 * 科研 Agent 共享契约（data-model.md）：会话、消息、版本化计划、审批、运行、
 * 进程作业与通用证据类型。旧存档的 Team/Task/Outcome/Experience 读取路径保持不变，
 * 这里的类型只服务新增的会话与科研运行数据面。
 */

/** 会话类型：通用对话或科研任务。 */
export type SessionMode = "general" | "research" | "project_init";

/** 项目初始化的六维信息缺口。 */
export type ProjectInitDimension = "goal" | "scope" | "acceptance" | "budget" | "risk" | "milestone";

/** 项目初始化状态机的阶段。 */
export type ProjectInitPhase = "collecting" | "questioning" | "drafting_charter" | "awaiting_approval" | "created";

export interface ProjectInitEntry {
  dimension: ProjectInitDimension;
  question: string;
  answer: string;
  sources: string[];
  askedAt: string;
  answeredAt: string;
}

export interface ProjectCharter {
  version: number;
  markdown: string;
  json: Record<string, unknown>;
  draftedAt: string;
  confirmedAt?: string;
}

export interface ProjectInitOption {
  key: string;
  label: string;
  detail?: string;
}

export interface ProjectInitState {
  phase: ProjectInitPhase;
  idea: string;
  entries: ProjectInitEntry[];
  pending: {
    dimension: ProjectInitDimension;
    question: string;
    options: ProjectInitOption[];
    /** 该维度是否允许勾选多项；缺省按单选处理。 */
    multi: boolean;
    sources: string[];
    askedAt: string;
  } | null;
  charter: ProjectCharter | null;
  /** 最近一次提问或起草的失败原因；成功推进时清除，供界面显示与重试。 */
  failure?: string;
}

/** 会话访问模式：只读，或允许在会话工作区内写入与执行命令。 */
export type SessionAccessMode = "readonly" | "workspace-write";

/** 会话沙箱模式：只读、会话工作区内可写，或允许工作区外路径。 */
export type SessionSandbox = "read-only" | "workspace-write" | "danger-full-access";

/** 审批策略：高风险操作请求审批，或一律不发起审批请求。 */
export type SessionApproval = "ask" | "never";

/** 会话权限：沙箱模式与审批策略两个旋钮。 */
export interface SessionPermission {
  sandbox: SessionSandbox;
  approval: SessionApproval;
}

/** 沙箱模式取值校验。 */
export function isSessionSandbox(value: string): value is SessionSandbox {
  return value === "read-only" || value === "workspace-write" || value === "danger-full-access";
}

/** 审批策略取值校验。 */
export function isSessionApproval(value: string): value is SessionApproval {
  return value === "ask" || value === "never";
}

/** 既有 accessMode 对应的沙箱模式。 */
export function sandboxOfAccessMode(accessMode: SessionAccessMode | undefined): SessionSandbox {
  return accessMode === "readonly" ? "read-only" : "workspace-write";
}

/** 沙箱模式同步回的既有 accessMode：read-only 映射 readonly，其余映射 workspace-write。 */
export function accessModeOfSandbox(sandbox: SessionSandbox): SessionAccessMode {
  return sandbox === "read-only" ? "readonly" : "workspace-write";
}

/** 会话权限缺省推导：显式字段优先，缺失时由既有 accessMode 推导，审批策略缺省 ask。 */
export function resolveSessionPermission(
  session: Pick<Session, "accessMode" | "sandbox" | "approval"> | null | undefined,
): SessionPermission {
  return {
    sandbox: session?.sandbox ?? sandboxOfAccessMode(session?.accessMode),
    approval: session?.approval ?? "ask",
  };
}

/** 一条消息附件：位于会话工作区内的相对路径。 */
export interface MessageAttachment {
  path: string;
  kind: "file" | "image" | "dir";
  bytes?: number;
}

/** 一个跨入口共享的会话。 */
export interface Session {
  id: string;
  mode: SessionMode;
  executionMode?: "plan" | "goal";
  teamId?: string;
  /** Agent 预设：决定系统提示词、工具集与可挂载能力。 */
  presetId?: string;
  /** 访问模式：只读会话不暴露写入与命令工具。 */
  accessMode?: SessionAccessMode;
  /** 沙箱模式：控制可写范围；缺省由 accessMode 推导。 */
  sandbox?: SessionSandbox;
  /** 审批策略：控制高风险操作是否请求审批；缺省 ask。 */
  approval?: SessionApproval;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** 会话所属工作区：注册表标识与目录路径，会话按工作区分组存放。 */
  workspaceId?: string;
  workspacePath?: string;
  /** 后台处理已消费到的消息序号：重启后不重复处理。 */
  processedMessageSequence?: number;
  /** 归档时间：已归档会话不出现在默认会话列表中。 */
  archivedAt?: string;
  /** 科研目标仍缺少的信息；用户补充后在后续执行前应用。 */
  pendingClarification?: string[];
  /** 项目初始化状态机（mode = "project_init"）。 */
  init?: ProjectInitState;
}

/** 会话用量累计：轮次、工具步数、真实 token 与模型耗时。 */
export interface SessionStats {
  sessionId: string;
  /** 已处理的用户轮次 */
  turns: number;
  /** 已执行的工具调用步数 */
  steps: number;
  /** 供应商返回的输入 token 累计 */
  promptTokens: number;
  /** 供应商返回的输出 token 累计 */
  completionTokens: number;
  /** 供应商返回的缓存命中输入 token 累计 */
  cachedTokens: number;
  /** 模型调用耗时累计（毫秒） */
  llmMs: number;
  updatedAt: string;
}

/** 注入来源：标出这条消息由哪个插件或系统注入，界面上单独成行。 */
export interface MessageSource {
  kind: "plugin" | "system";
  /** 注入方名称 */
  name: string;
  /** 注入形式：instructions | catalog | snapshot | notice | relay | recall */
  form?: string;
  summary?: string;
}

/** 会话消息类型：工具调用、状态、产物、思考与上下文注入各自独立呈现。 */
export type SessionMessageKind = "user" | "assistant" | "reasoning" | "tool" | "status" | "product" | "context";

/** 一条持久化会话消息；sequence 在会话内单调递增。 */
export interface SessionMessage {
  id: string;
  sessionId: string;
  sequence: number;
  kind: SessionMessageKind;
  content: string;
  receivedAt: string;
  /** 随消息一起提交的附件（会话工作区内相对路径）。 */
  attachments?: MessageAttachment[];
  /** 该消息进入目标后生效的意图版本。 */
  /** 上下文注入来源：有该字段的消息按「上下文注入 · <name>」单独成行。 */
  source?: MessageSource;
  appliedIntentVersion?: number;
  clientRequestId?: string;
}

/** 会话日志首行：格式版本、会话归属与创建信息。 */
export interface SessionLogHeader {
  record: "header";
  version: number;
  sessionId: string;
  title: string;
  mode: SessionMode;
  workspaceId?: string;
  workspacePath?: string;
  createdAt: string;
}

/** 会话日志中的一条对话消息。 */
export type SessionLogMessage = SessionMessage & { record: "message" };

/** 会话日志中的一条运行事件。 */
export type SessionLogEvent = RunEvent & { record: "event" };

/** 会话日志中的一次标题变更。 */
export interface SessionLogTitle {
  record: "title";
  sessionId: string;
  title: string;
  updatedAt: string;
}

/** 会话日志记录：头部、消息、运行事件与标题变更。 */
export type SessionLogRecord = SessionLogHeader | SessionLogMessage | SessionLogEvent | SessionLogTitle;

/** 历史会话列表项：由日志头部与尾部派生。 */
export interface SessionSummary {
  id: string;
  title: string;
  mode: SessionMode;
  teamId?: string;
  /** 会话所属工作区；未指定工作区的会话为 null。 */
  workspaceId: string | null;
  workspacePath: string | null;
  createdAt: string;
  updatedAt: string;
  sizeBytes: number;
  /** 最后一条对话消息的摘要。 */
  lastMessage: { kind: SessionMessageKind; preview: string; at: string } | null;
  running?: boolean;
  completed?: boolean;
  runStatus?: ResearchRunStatus;
  runningSubagentCount?: number;
  subagent?: boolean;
  pendingInteraction?: "approval" | "plan-review" | "question" | null;
  queuePosition?: number | null;
}

/** 一个创新候选：绑定真实来源，供用户审阅。 */
export interface PlanHypothesis {
  id: string;
  statement: string;
  rationale: string;
  /** SourceReference id 列表。 */
  sourceRefs: string[];
  status: "proposed" | "supported" | "refuted" | "inconclusive";
}

/** 计划中的一个实验：数据、模型、代码、评价与对比/消融目的。 */
export interface PlanExperiment {
  id: string;
  title: string;
  purpose: "baseline" | "comparison" | "ablation" | "main";
  datasetRef: string;
  modelRef: string;
  codePath: string;
  evaluationCommand: string;
  /** 执行训练代码时传入的参数，用于区分基线/对比/消融。 */
  args?: string[];
  metrics: string[];
  hostId?: string;
  dependsOn?: string[];
}

/** 计划中占用的已有资源。 */
export interface ResourceAssignment {
  id: string;
  kind: "dataset" | "weights" | "model" | "template" | "compiler" | "service";
  locator: string;
  hostId?: string;
  sourceRef?: string;
}

/** 版本化科研计划；版本变化时重新提交用户确认。 */
export interface ResearchPlan {
  id: string;
  teamId: string;
  sessionId: string;
  version: number;
  intentVersion: number;
  objective: string;
  hypotheses: PlanHypothesis[];
  experiments: PlanExperiment[];
  resourceAssignments: ResourceAssignment[];
  templateRef?: string;
  /** 用户确认的配图标准（含允许的降级说明）。 */
  figureStandard?: string;
  evidenceCriteria: string[];
  createdAt: string;
  updatedAt: string;
}

/** 审批类型：科研计划或高风险操作。 */
export type ApprovalKind = "plan" | "destructive";

/** 审批状态。 */
export type ApprovalStatus = "pending" | "approved" | "rejected" | "superseded";

/** 一条审批：绑定主体版本与动作摘要，参数变化须重新确认。 */
export interface Approval {
  tool?: { name: string; arguments: string };
  executedAt?: string;
  id: string;
  sessionId: string;
  teamId?: string;
  kind: ApprovalKind;
  subjectVersion: number;
  actionDigest: string;
  status: ApprovalStatus;
  summary: string;
  requestedAt: string;
  decidedAt?: string;
  feedback?: string;
  clientRequestId?: string;
}

/** 运行状态：活动态之外包含暂停/停止过渡与恢复、阻塞、失败。 */
export type ResearchRunStatus =
  | "draft"
  | "awaiting_approval"
  | "queued"
  | "running"
  | "pausing"
  | "paused"
  | "stopping"
  | "stopped"
  | "recovering"
  | "blocked"
  | "failed"
  | "completed";

/** 科研阶段：澄清、探索、计划、准备、实验、评估、学习、绘图、写作、验证、交付。 */
export type ResearchStage =
  | "clarify"
  | "explore"
  | "plan"
  | "prepare"
  | "experiment"
  | "evaluate"
  | "learn"
  | "figures"
  | "write"
  | "validate"
  | "deliver";

/** 阶段推进顺序；evaluate 可回到 experiment。 */
export const RESEARCH_STAGES: ResearchStage[] = [
  "clarify",
  "explore",
  "plan",
  "prepare",
  "experiment",
  "evaluate",
  "learn",
  "figures",
  "write",
  "validate",
  "deliver",
];

/** 运行的真实进度：来自实际完成量或阶段状态。 */
export interface RunProgress {
  completed: number;
  total: number;
  unit: string;
}

/** 运行时给出的具体课题输入：研究问题、数据、模型、指标、目标期刊与验收标准。 */
export interface ResearchTaskSpec {
  question: string;
  datasetRef: string;
  modelRef: string;
  metrics: string[];
  acceptance: string[];
  journal?: string;
  constraints: string[];
}

/** 一次科研运行；version 是控制并发版本，每次状态/控制变更递增。 */
export interface ResearchRun {
  id: string;
  teamId: string;
  sessionId: string;
  planId: string;
  planVersion: number;
  intentVersion: number;
  version: number;
  status: ResearchRunStatus;
  stage: ResearchStage;
  activeOperation?: string;
  progress?: RunProgress;
  error?: string;
  jobRefs: string[];
  artifactRefs: string[];
  lastAppliedMessageSequence: number;
  checkpointRef?: string;
  /** 稿件验证结果；通过时 run.status 为 completed、stage 为 deliver。 */
  submissionReady?: boolean;
  /** 运行预算：模型调用步数与 token 上限，超限暂停并把决定权交回队长。 */
  budget?: RunBudget;
  createdAt: string;
  updatedAt: string;
}

import type { RunBudget } from "./run-budget.ts";

export type { RunBudget };

/** 进程作业状态：控制请求确认与实际进程停止分别记录。 */
export type ProcessJobStatus =
  | "queued"
  | "running"
  | "checkpointing"
  | "paused"
  | "stopping"
  | "stopped"
  | "succeeded"
  | "failed"
  | "unknown";

/** 一个真实子进程作业：身份包含启动标记以应对 PID 复用。 */
export interface ProcessJob {
  id: string;
  runId: string;
  experimentId?: string;
  hostId: string;
  workspacePath: string;
  executable: string;
  args: string[];
  processIdentity: string;
  status: ProcessJobStatus;
  /** 启动幂等键：一个键对应一个实际作业。 */
  startKey: string;
  checkpointRef?: string;
  logRefs: string[];
  startedAt: string;
  heartbeatAt: string;
  updatedAt: string;
  exitCode?: number | null;
  error?: string;
}

/** 产物种类。 */
export type ResearchArtifactKind =
  | "file"
  | "log"
  | "metrics"
  | "figure"
  | "drawio"
  | "latex"
  | "pdf"
  | "bibliography"
  | "checkpoint"
  | "dataset"
  | "weights"
  | "code"
  | "other";

/** 一个已登记产物；通用产物归属 session，科研产物附加 team/run/版本。 */
export interface ResearchArtifact {
  previewText?: string;
  id: string;
  sessionId: string;
  hostId: string;
  workspacePath: string;
  teamId?: string;
  runId?: string;
  experimentId?: string;
  kind: ResearchArtifactKind;
  relativePath: string;
  hash: string;
  sourceRef?: string;
  intentVersion?: number;
  planVersion?: number;
  createdAt: string;
  bytes?: number;
  summary?: string;
}

/** 一条指标证据：值来自实际评估文件。 */
export interface MetricEvidence {
  id: string;
  runId: string;
  experimentId?: string;
  artifactId: string;
  metricName: string;
  value: number;
  unit?: string;
  split: string;
  datasetRef: string;
  evaluationCommand: string;
  seed?: number;
  sampleCount?: number;
  recordedAt: string;
}

/** 可追溯来源：知识、文献、数据、权重、模板。 */
export interface SourceReference {
  id: string;
  type: "knowledge" | "literature" | "dataset" | "weights" | "template";
  title: string;
  locator: string;
  version?: string;
  hash?: string;
  retrievedAt: string;
  accessStatus: "available" | "unavailable" | "denied";
}

/** 会话事件类型；sequence 在 session 内单调递增，独立于消息序号。 */
export type RunEventType =
  | "run.status"
  | "run.stage"
  | "run.progress"
  | "run.error"
  | "run.control"
  | "budget.exceeded"
  | "job.status"
  | "artifact"
  | "team.research_validation"
  | "reconnect_required";

/** 一条持久化运行事件。 */
export interface RunEvent {
  id: string;
  sessionId: string;
  teamId?: string;
  runId?: string;
  sequence: number;
  type: RunEventType;
  payload: Record<string, unknown>;
  createdAt: string;
}

/** 变更请求幂等记录：同 ID 同参数返回原结果。 */
export interface RequestReceipt {
  key: string;
  sessionId: string;
  method: string;
  clientRequestId: string;
  paramsHash: string;
  result: unknown;
  createdAt: string;
}

/** RPC 失败错误码；error 字符串保持兼容。 */
export type RuntimeErrorCode =
  | "INVALID_INPUT"
  | "VERSION_CONFLICT"
  | "APPROVAL_REQUIRED"
  | "RESOURCE_UNAVAILABLE"
  | "NOT_FOUND"
  | "ACCESS_DENIED";

/** 带错误码的运行时错误；server 在 {ok:false} 中附加 code。 */
export class RuntimeError extends Error {
  readonly code: RuntimeErrorCode;

  readonly approvalId?: string;

  constructor(code: RuntimeErrorCode, message: string, approvalId?: string) {
    super(message);
    this.approvalId = approvalId;
    this.name = "RuntimeError";
    this.code = code;
  }
}

/** 终态运行不再自动推进。 */
export function isTerminalRunStatus(status: ResearchRunStatus): boolean {
  return status === "completed" || status === "failed";
}

/** 活动运行在重启后需要恢复核对。 */
export function isActiveRunStatus(status: ResearchRunStatus): boolean {
  return status === "queued" || status === "running" || status === "pausing" || status === "stopping" || status === "recovering";
}
