/**
 * Agent 工作台 Pinia store。
 *
 * 展示数据只从 runtime.status、capability.list 和 swarm.archive 派生。
 * 前端不维护一份独立的任务、Agent、日志或会话副本，避免界面显示与真实存档脱节。
 */
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { rpc } from '../lib/rpc';
import { loadUI, saveUI, patchUI } from '../lib/persist';
import type { PersistedUI } from '../lib/persist';
import type { Role } from '../lib/types';
import type {
  ArchiveTask,
  ArchiveTaskStatus,
  SwarmArchive,
} from '../lib/archive-types';
import type { RuntimeStatus } from '../lib/runtime-types';

export type {
  ArchiveAttempt,
  ArchiveExperience,
  ArchiveFileCheck,
  ArchiveIntegrity,
  ArchiveOutcome,
  ArchiveTask,
  ArchiveTaskStatus,
  ArchiveTeam,
  Digest,
  ExperimentArtifact,
  ExperimentInput,
  ExperimentMetrics,
  GateResult,
  KnowledgeEntry,
  PredictionRow,
  SwarmArchive,
} from '../lib/archive-types';
export type { Role } from '../lib/types';
export type { RegisteredCapability, RuntimeStatus } from '../lib/runtime-types';

export type WorkbenchView = 'workbench' | 'canvas' | 'cluster';
export type PanelId = 'home' | 'agent' | 'task' | 'log' | 'kb' | 'settings';

/** 运行快照视图（swarm.run.get 的真实结果）。 */
export interface RunSnapshot {
  runId: string;
  status: string;
  stage: string;
  activeOperation: string;
  progress: { completed: number; total: number; unit: string } | null;
  error: string | null;
  version: number;
  jobRefs: string[];
  artifactRefs: string[];
  updatedAt: string;
}

/** 已登记产物行。 */
export interface ArtifactRow {
  id: string;
  kind: string;
  relativePath: string;
  summary: string;
  hash: string;
  content: string;
}

export interface SessionNode {
  id: string;
  teamId: string;
  taskId: string;
  title: string;
  role: Role;
  status: ArchiveTaskStatus;
  progress: number;
  steps: string[];
  stepIndex: number;
  sources: string[];
  x: number;
  y: number;
  result?: string;
  validationRounds: number;
  updatedAt: string;
}

/** canvas 插件快照（swarm.canvas.snapshot）：节点、运行、产物与行动都来自真实存档。 */
export interface CanvasSnapshot {
  teamId: string | null;
  goal: string | null;
  status: string | null;
  updatedAt: string | null;
  nodes: Array<{
    id: string;
    teamId: string;
    taskId: string;
    title: string;
    role: Role;
    status: ArchiveTaskStatus;
    score?: number;
    result?: string;
    validationRounds: number;
    createdAt: string;
    updatedAt: string;
    artifactRefs: string[];
  }>;
  runs: Array<{ runId: string; status: string; stage: string; planVersion: number; updatedAt: string }>;
  artifacts: Array<{ id: string; sessionId: string; kind: string; relativePath: string; bytes?: number; summary?: string }>;
  attempts: Array<{ id: string; taskId: string; role: Role; action: string; summary: string; createdAt: string }>;
  /** 科研流程阶段节点：状态与摘要由后端按真实记录判定。 */
  stageNodes: StageNode[];
  generatedAt: string;
}

/** 画布阶段节点（swarm.canvas.snapshot 的 stageNodes）。 */
export interface StageNode {
  id: string;
  stage: string;
  label: string;
  status: 'pending' | 'running' | 'done' | 'failed';
  detail: string;
  startedAt?: string;
  finishedAt?: string;
  runId?: string;
  teamId?: string;
  logCount: number;
  artifactIds: string[];
}

/** 阶段日志条目（swarm.canvas.stage_logs）：该阶段的真实运行事件。 */
export interface StageLogEntry {
  id: string;
  at: string;
  type: string;
  summary: string;
}

export interface AgentRow {
  id: string;
  teamId: string;
  taskId: string;
  role: Role;
  name: string;
  duty: string;
  status: ArchiveTaskStatus;
  runs: number;
  lastActivity: string;
}

export interface TaskRow {
  id: string;
  teamId: string;
  role: Role;
  title: string;
  status: ArchiveTaskStatus;
  validationRounds: number;
  score?: number;
  result?: string;
  createdAt: string;
  updatedAt: string;
}

export interface LogRow {
  id: string;
  time: string;
  level: 'info' | 'success' | 'warn' | 'error';
  agent: string;
  message: string;
  source: 'event' | 'attempt';
  eventType?: string;
}

const ROLE_ORDER: Role[] = ['explorer', 'worker', 'validator'];
const ROLE_STEPS: Record<Role, string[]> = {
  explorer: ['任务创建', '探索执行', '结果写入'],
  worker: ['任务创建', '实验执行', '等待审计'],
  validator: ['任务创建', '门禁评分', '团队收敛'],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function timeValue(value: unknown): string {
  return typeof value === 'string' && value.length > 0 ? value : '';
}

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function sortNewest<T extends { createdAt?: string; updatedAt?: string }>(rows: T[]): T[] {
  return [...rows].sort((a, b) =>
    timestamp(b.updatedAt ?? b.createdAt ?? '') - timestamp(a.updatedAt ?? a.createdAt ?? ''),
  );
}

function taskProgress(status: ArchiveTaskStatus): number {
  const progress: Record<ArchiveTaskStatus, number> = {
    idle: 0,
    assigned: 25,
    running: 55,
    awaiting_review: 78,
    needs_revision: 68,
    approved: 100,
    invalidated: 100,
  };
  return progress[status];
}

function taskStepIndex(status: ArchiveTaskStatus): number {
  if (status === 'idle') return 0;
  if (status === 'assigned' || status === 'running') return 1;
  return 2;
}

function statusIsActive(status: ArchiveTaskStatus): boolean {
  return status === 'assigned' || status === 'running' || status === 'awaiting_review' || status === 'needs_revision';
}

function roleLabel(role: Role): string {
  if (role === 'explorer') return '探索者';
  if (role === 'worker') return '执行者';
  if (role === 'validator') return '验证者';
  return '未知角色';
}

function metricText(value: number | undefined): string {
  return value === undefined ? '' : value.toFixed(4);
}

function resultText(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isRecord(parsed)) return value;
    const verdict = stringValue(parsed.verdict);
    const score = numberValue(parsed.score);
    const nested = typeof parsed.taskResult === 'string' ? (() => {
      try {
        const decoded: unknown = JSON.parse(parsed.taskResult);
        return isRecord(decoded) ? decoded : null;
      } catch {
        return null;
      }
    })() : isRecord(parsed.taskResult) ? parsed.taskResult : null;
    const metrics = nested && isRecord(nested.metrics) ? nested.metrics : isRecord(parsed.metrics) ? parsed.metrics : null;
    const auc = metrics ? numberValue(metrics.auc) : undefined;
    const gate = nested && isRecord(nested.gates) ? nested.gates : isRecord(parsed.gates) ? parsed.gates : null;
    const gatePass = gate ? gate.pass === true ? '质量门通过' : gate.pass === false ? '质量门未通过' : '' : '';
    const parts = [
      verdict ? `verdict=${verdict}` : '',
      score !== undefined ? `score=${metricText(score)}` : '',
      auc !== undefined ? `AUC=${metricText(auc)}` : '',
      gatePass,
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(' · ') : value;
  } catch {
    return value;
  }
}

function eventData(event: Record<string, unknown>): Record<string, unknown> {
  return isRecord(event.data) ? event.data : {};
}

function formatEvent(event: Record<string, unknown>): {
  level: LogRow['level'];
  agent: string;
  message: string;
} {
  const type = stringValue(event.type) ?? 'runtime:event';
  const data = eventData(event);
  const teamId = stringValue(data.teamId);
  const taskId = stringValue(data.taskId);
  const verdict = stringValue(data.verdict);
  const score = numberValue(data.score);
  const experiment = isRecord(data.experiment) ? data.experiment : null;
  const experimentId = experiment ? stringValue(experiment.id) : undefined;
  const metrics = experiment && isRecord(experiment.metrics) ? experiment.metrics : null;
  const auc = metrics ? numberValue(metrics.auc) : undefined;

  if (type === 'swarm:team_created') {
    const goal = stringValue(data.goal);
    return {
      level: 'info',
      agent: teamId ?? 'runtime',
      message: `创建团队${goal ? ` · ${goal}` : ''}`,
    };
  }
  if (type === 'swarm:task_transition') {
    const status = stringValue(data.status);
    return {
      level: 'info',
      agent: taskId ?? teamId ?? 'runtime',
      message: `任务状态更新${status ? ` · ${status}` : ''}`,
    };
  }
  if (type === 'swarm:experiment_done') {
    return {
      level: 'success',
      agent: teamId ?? 'runtime',
      message: `实验 ${experimentId ?? '未标识'} 完成${auc === undefined ? '' : ` · AUC ${metricText(auc)}`}`,
    };
  }
  if (type === 'swarm:gate_result') {
    const passed = verdict === 'approved';
    return {
      level: passed ? 'success' : 'warn',
      agent: teamId ?? 'runtime',
      message: `门禁 ${verdict ?? '未标识'}${score === undefined ? '' : ` · score ${metricText(score)}`}`,
    };
  }
  if (type === 'swarm:outcome_recorded') {
    return {
      level: verdict === 'approved' ? 'success' : 'warn',
      agent: teamId ?? 'runtime',
      message: `结果已记录 · ${verdict ?? '未标识'}`,
    };
  }
  return {
    level: type.includes('error') || type.includes('failed') ? 'error' : 'info',
    agent: teamId ?? taskId ?? 'runtime',
    message: Object.keys(data).length > 0 ? `${type} · ${JSON.stringify(data)}` : type,
  };
}

function isArchive(value: unknown): value is SwarmArchive {
  if (!isRecord(value)) return false;
  const integrity = value.integrity;
  const knowledge = value.knowledge;
  return Array.isArray(value.teams)
    && Array.isArray(value.tasks)
    && Array.isArray(value.attempts)
    && Array.isArray(value.events)
    && Array.isArray(value.outcomes)
    && Array.isArray(value.experiences)
    && Array.isArray(value.experiments)
    && Array.isArray(value.lessons)
    && isRecord(integrity)
    && typeof integrity.ok === 'boolean'
    && Array.isArray(integrity.issues)
    && Array.isArray(integrity.files)
    && isRecord(integrity.counts)
    && isRecord(knowledge)
    && typeof knowledge.entryCount === 'number'
    && typeof knowledge.principles === 'number'
    && typeof knowledge.recipes === 'number'
    && Array.isArray(knowledge.entries)
    && isRecord(value.latest);
}

/** 主题偏好：跟随系统，或固定亮/暗。 */
export type ThemePreference = 'light' | 'dark' | 'system';

/** web-ui 文档中本 store 维护的补充字段（persist 层未声明的主题偏好与外壳几何）。 */
export interface PersistedUiExtras {
  themePreference?: ThemePreference;
  sidebarWidth?: number;
  sidebarCollapsed?: boolean;
  dockWidth?: number;
  dockCollapsed?: boolean;
}

/** 侧栏宽度契约：默认 280，拖拽夹取 264–420。 */
export const SIDEBAR_WIDTH_DEFAULT = 280;
export const SIDEBAR_WIDTH_MIN = 264;
export const SIDEBAR_WIDTH_MAX = 420;

/** 右栏宽度契约：默认 320，拖拽夹取 260–640；折叠时用 rail 宽度。 */
export const DOCK_WIDTH_DEFAULT = 320;
export const DOCK_WIDTH_MIN = 260;
export const DOCK_WIDTH_MAX = 640;
export const DOCK_RAIL_WIDTH = 44;

const DARK_SCHEME_QUERY = '(prefers-color-scheme: dark)';

/** 系统外观是否为暗色（无 matchMedia 环境按亮色处理）。 */
function systemPrefersDark(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia(DARK_SCHEME_QUERY).matches;
}

function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system';
}

/** 侧栏宽度夹取到契约区间。 */
function clampSidebarWidth(px: number): number {
  if (!Number.isFinite(px)) return SIDEBAR_WIDTH_DEFAULT;
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(px)));
}

/** 右栏宽度夹取到契约区间。 */
function clampDockWidth(px: number): number {
  if (!Number.isFinite(px)) return DOCK_WIDTH_DEFAULT;
  return Math.min(DOCK_WIDTH_MAX, Math.max(DOCK_WIDTH_MIN, Math.round(px)));
}

export const useWorkbench = defineStore('workbench', () => {
  const view = ref<WorkbenchView>('workbench');
  const activePanel = ref<PanelId>('home');
  const initialized = ref(false);
  const loading = ref(true);
  const refreshing = ref(false);
  const actionRunning = ref(false);
  const online = ref(false);
  /** 主题偏好（light / dark / system）。 */
  const themePreference = ref<ThemePreference>('system');
  /** 生效主题：唯一写入 data-cs-theme / color-scheme 的值，外部读到的始终是 light | dark。 */
  const theme = ref<'light' | 'dark'>(document.documentElement.dataset.csTheme === 'dark' ? 'dark' : 'light');
  /** 侧栏几何：宽度与折叠态，随 web-ui 文档持久化。 */
  const sidebarWidth = ref<number>(SIDEBAR_WIDTH_DEFAULT);
  const sidebarCollapsed = ref(false);
  /** 右栏几何：宽度与折叠态，与侧栏同一份 web-ui 文档持久化。 */
  const dockWidth = ref<number>(DOCK_WIDTH_DEFAULT);
  const dockCollapsed = ref(true);
  const runtime = ref<RuntimeStatus | null>(null);
  const archive = ref<SwarmArchive | null>(null);
  const canvas = ref<CanvasSnapshot | null>(null);
  const selectedSessionId = ref<string | null>(null);
  const selectedTeamId = ref<string | null>(null);
  const error = ref<string | null>(null);
  const lastRefreshAt = ref<string | null>(null);
  const lastAction = ref<string | null>(null);
  /** 真实科研运行快照：阶段、操作、进度、异常与产物引用（来自共享 Runtime RPC） */
  const runSnapshot = ref<RunSnapshot | null>(null);
  const runArtifacts = ref<ArtifactRow[]>([]);
  const artifactContent = ref<{ id: string; text: string; hasMore: boolean; error?: string } | null>(null);
  const runEvents = ref<Array<{ sequence: number; type: string; payload: Record<string, unknown> }>>([]);
  /** 展开的画布阶段与其真实日志：日志只来自 swarm.canvas.stage_logs 回包。 */
  const selectedStage = ref<string | null>(null);
  const stageLogs = ref<StageLogEntry[]>([]);
  const stageLogsLoading = ref(false);
  const stageLogsError = ref<string | null>(null);

  const version = computed(() => runtime.value?.version ?? '');
  const port = computed(() => runtime.value?.port ?? null);
  const mountedCapabilities = computed(() => runtime.value?.mounted ?? []);
  const registeredCapabilities = computed(() => runtime.value?.registered ?? []);
  const teams = computed(() => archive.value?.teams ?? []);
  const currentTeam = computed(() => {
    if (selectedTeamId.value) {
      const selected = teams.value.find((team) => team.id === selectedTeamId.value);
      if (selected) return selected;
    }
    const latestId = archive.value?.latest.teamId;
    if (latestId) {
      const latest = teams.value.find((team) => team.id === latestId);
      if (latest) return latest;
    }
    return sortNewest(teams.value)[0] ?? null;
  });
  /** 「当前运行」只由真实活动态判定：历史已收敛团队沿用为存档数据源，不再冒充运行中。 */
  const currentTeamActive = computed(() => {
    const team = currentTeam.value;
    if (!team) return false;
    if (team.status !== 'created') return false;
    const status = runSnapshot.value?.status;
    if (status === null || status === undefined) return true;
    return ['queued', 'running', 'pausing', 'paused', 'recovering', 'blocked'].includes(status);
  });
  const currentTeamTasks = computed(() => {
    const teamId = currentTeam.value?.id;
    if (!teamId) return [];
    const tasks = archive.value?.tasks.filter((task) => task.teamId === teamId) ?? [];
    return ROLE_ORDER.map((role) => tasks.find((task) => task.role === role)).filter(
      (task): task is ArchiveTask => Boolean(task),
    );
  });
  const allTasks = computed(() => sortNewest(archive.value?.tasks ?? []));
  const attempts = computed(() => archive.value?.attempts ?? []);
  const outcomes = computed(() => sortNewest(archive.value?.outcomes ?? []));
  const latestOutcome = computed(() => {
    const teamId = currentTeam.value?.id;
    if (!teamId) return null;
    return outcomes.value.find((outcome) => outcome.teamId === teamId) ?? null;
  });
  const latestExperiment = computed(() => {
    const teamId = currentTeam.value?.id;
    if (!teamId) return null;
    const experience = archive.value?.experiences.find((item) => item.teamId === teamId && item.experimentId);
    if (experience?.experimentId) {
      return archive.value?.experiments.find((experiment) => experiment.id === experience.experimentId) ?? null;
    }
    return archive.value?.latest.teamId === teamId ? archive.value.latest.experiment : null;
  });
  const knowledge = computed(() => archive.value?.knowledge.entries ?? []);
  const kbStats = computed(() => ({
    entryCount: archive.value?.knowledge.entryCount ?? 0,
    principles: archive.value?.knowledge.principles ?? 0,
    recipes: archive.value?.knowledge.recipes ?? 0,
  }));
  const archiveCounts = computed(() => archive.value?.integrity.counts ?? {
    teams: 0,
    tasks: 0,
    attempts: 0,
    events: 0,
    outcomes: 0,
    experiences: 0,
    experiments: 0,
    knowledge: 0,
  });
  const integrity = computed(() => archive.value?.integrity ?? null);
  const requiredFiles = computed(() => integrity.value?.files.filter((file) => file.required) ?? []);
  const invalidFiles = computed(() => integrity.value?.files.filter((file) => !file.valid && file.required) ?? []);
  const selectedSession = computed(() => sessions.value.find((session) => session.id === selectedSessionId.value) ?? null);

  const tasks = computed<TaskRow[]>(() => allTasks.value.map((task) => ({ ...task })));

  const agents = computed<AgentRow[]>(() => {
    const teamId = currentTeam.value?.id;
    if (!teamId) return [];
    return currentTeamTasks.value.map((task) => {
      const taskAttempts = attempts.value.filter((attempt) => attempt.taskId === task.id);
      const lastActivity = sortNewest([
        { updatedAt: task.updatedAt },
        ...taskAttempts.map((attempt) => ({ updatedAt: attempt.createdAt })),
      ])[0]?.updatedAt ?? task.updatedAt;
      return {
        id: task.id,
        teamId,
        taskId: task.id,
        role: task.role,
        name: task.id,
        duty: task.title,
        status: task.status,
        runs: taskAttempts.length,
        lastActivity,
      };
    });
  });

  const logs = computed<LogRow[]>(() => {
    const eventRows = (archive.value?.events ?? []).map((event, index) => {
      const meta = formatEvent(event);
      return {
        id: `event:${index}:${timeValue(event.ts)}:${stringValue(event.type) ?? 'unknown'}`,
        time: timeValue(event.ts),
        level: meta.level,
        agent: meta.agent,
        message: meta.message,
        source: 'event' as const,
        eventType: stringValue(event.type),
      };
    });
    const attemptRows = attempts.value.map((attempt) => ({
      id: `attempt:${attempt.id}`,
      time: attempt.createdAt,
      level: 'info' as const,
      agent: `${roleLabel(attempt.role)} · ${attempt.taskId}`,
      message: `${attempt.action} · ${attempt.summary}`,
      source: 'attempt' as const,
    }));
    return [...eventRows, ...attemptRows]
      .filter((row) => row.time.length > 0)
      .sort((a, b) => timestamp(b.time) - timestamp(a.time));
  });

  /** 画布节点来自 canvas 插件快照（swarm.canvas.snapshot），前端只做布局。 */
  const sessions = computed<SessionNode[]>(() => {
    const taskRows = canvas.value?.nodes ?? [];
    return taskRows.map((task, index) => ({
      id: task.taskId,
      teamId: task.teamId,
      taskId: task.taskId,
      title: task.title,
      role: task.role,
      status: task.status,
      progress: taskProgress(task.status),
      steps: ROLE_STEPS[task.role] ?? [],
      stepIndex: taskStepIndex(task.status),
      sources: index === 0 ? ['root'] : [taskRows[index - 1]!.taskId],
      x: 70 + index * 350,
      y: index === 1 ? 100 : 250,
      result: resultText(task.result),
      validationRounds: task.validationRounds,
      updatedAt: task.updatedAt,
    }));
  });

  /** 科研流程阶段节点：状态、摘要与产物入口都由后端按真实记录给出。 */
  const stageNodes = computed<StageNode[]>(() => canvas.value?.stageNodes ?? []);

  /** 拉取画布插件快照；未连接或失败时保持空态。 */
  async function loadCanvas(teamId?: string | null): Promise<void> {
    const reply = await rpc.call('swarm.canvas.snapshot', teamId ? { teamId } : {});
    if (!reply.ok || !isRecord(reply.result)) {
      canvas.value = null;
      resetStageDetail();
      return;
    }
    canvas.value = reply.result as unknown as CanvasSnapshot;
    resetStageDetail();
  }

  /** 清空阶段展开态：切换团队后不复用上一个团队的日志。 */
  function resetStageDetail(): void {
    selectedStage.value = null;
    stageLogs.value = [];
    stageLogsError.value = null;
    stageLogsLoading.value = false;
  }

  /** 展开或收起一个画布阶段：读取该阶段的真实日志，失败时只显示真实错误。 */
  async function selectStage(stage: string | null): Promise<void> {
    if (!stage) {
      resetStageDetail();
      return;
    }
    const teamId = canvas.value?.teamId ?? null;
    selectedStage.value = stage;
    stageLogs.value = [];
    stageLogsError.value = null;
    stageLogsLoading.value = true;
    const reply = await rpc.call('swarm.canvas.stage_logs', { stage, ...(teamId ? { teamId } : {}) });
    if (!reply.ok) {
      stageLogsError.value = reply.error ?? 'swarm.canvas.stage_logs 未返回结果';
      stageLogsLoading.value = false;
      return;
    }
    const entries = (reply.result as { entries?: StageLogEntry[] } | undefined)?.entries;
    stageLogs.value = Array.isArray(entries) ? entries : [];
    stageLogsLoading.value = false;
  }

  const agentCounts = computed(() => ({
    explorer: agents.value.filter((agent) => agent.role === 'explorer').length,
    worker: agents.value.filter((agent) => agent.role === 'worker').length,
    validator: agents.value.filter((agent) => agent.role === 'validator').length,
  }));
  const runningAgents = computed(() => agents.value.filter((agent) => statusIsActive(agent.status)).length);
  const runningTasks = computed(() => allTasks.value.filter((task) => statusIsActive(task.status)).length);
  const queuedTasks = computed(() => allTasks.value.filter((task) => task.status === 'idle').length);

  async function refresh(): Promise<void> {
    refreshing.value = true;
    error.value = null;
    const [runtimeReply, archiveReply, capabilityReply, canvasReply] = await Promise.all([
      rpc.call('runtime.status'),
      rpc.call('swarm.archive'),
      rpc.call('capability.list'),
      rpc.call('swarm.canvas.snapshot', selectedTeamId.value ? { teamId: selectedTeamId.value } : {}),
    ]);
    const errors: string[] = [];

    if (runtimeReply.ok && isRecord(runtimeReply.result)) {
      runtime.value = runtimeReply.result as RuntimeStatus;
      online.value = true;
    } else {
      runtime.value = null;
      online.value = false;
      errors.push(`runtime.status：${runtimeReply.error ?? '运行时未返回有效状态'}`);
    }

    const archiveData = archiveReply.result;
    if (archiveReply.ok && isArchive(archiveData)) {
      archive.value = archiveData;
      if (!archiveData.teams.some((team) => team.id === selectedTeamId.value)) {
        selectedTeamId.value = archiveData.latest.teamId ?? null;
      }
      const firstSession = archiveData.latest.teamId
        ? archiveData.tasks.find((task) => task.teamId === archiveData.latest.teamId)?.id
        : undefined;
      if (!archiveData.tasks.some((task) => task.id === selectedSessionId.value)) {
        selectedSessionId.value = firstSession ?? null;
      }
    } else {
      archive.value = null;
      errors.push(`swarm.archive：${archiveReply.error ?? '返回内容无法解析'}`);
    }

    const canvasData = canvasReply.result;
    if (canvasReply.ok && isRecord(canvasData)) {
      canvas.value = canvasData as unknown as CanvasSnapshot;
    } else {
      canvas.value = null;
      errors.push(`swarm.canvas.snapshot：${canvasReply.error ?? '返回内容无法解析'}`);
    }

    if (capabilityReply.ok && Array.isArray(capabilityReply.result)) {
      runtime.value = {
        ...(runtime.value ?? {}),
        mounted: capabilityReply.result.filter((item): item is string => typeof item === 'string'),
      };
    } else {
      if (runtime.value) runtime.value = { ...runtime.value, mounted: [] };
      errors.push(`capability.list：${capabilityReply.error ?? '能力列表不可用'}`);
    }

    lastRefreshAt.value = new Date().toISOString();
    error.value = errors.length > 0 ? errors.join('；') : null;
    refreshing.value = false;
  }

  async function init(): Promise<void> {
    if (initialized.value) return;
    loading.value = true;
    try {
      const saved = (await loadUI()) as (PersistedUI & PersistedUiExtras) | null;
      // themePreference 是唯一权威，缺省即跟随系统；旧字段 theme 只记录已生效主题，不再回写偏好。
      if (saved?.themePreference !== undefined && isThemePreference(saved.themePreference)) {
        themePreference.value = saved.themePreference;
      }
      if (!saved) {
        themePreference.value = 'dark';
        dockCollapsed.value = window.innerWidth < 1100;
        dockWidth.value = 364;
        await patchUI({themePreference:'dark', dockWidth:364, dockCollapsed:dockCollapsed.value});
      }
      if (saved?.sidebarWidth !== undefined) sidebarWidth.value = clampSidebarWidth(saved.sidebarWidth);
      if (saved?.sidebarCollapsed !== undefined) sidebarCollapsed.value = saved.sidebarCollapsed;
      if (saved?.dockWidth !== undefined) dockWidth.value = clampDockWidth(saved.dockWidth);
      if (saved?.dockCollapsed !== undefined) dockCollapsed.value = saved.dockCollapsed;
      applyTheme();
      await refresh();
    } finally {
      initialized.value = true;
      loading.value = false;
    }
  }

  function setView(next: WorkbenchView): void {
    view.value = next;
  }

  function setPanel(panel: PanelId): void {
    activePanel.value = panel;
  }

  /**
   * 应用生效主题：data-cs-theme 是渲染唯一来源（style.css 只读它），color-scheme 驱动原生控件，
   * data-theme 保留为兼容镜像——其它写入方改它不会影响渲染。
   */
  function applyTheme(): void {
    theme.value = themePreference.value === 'system' ? (systemPrefersDark() ? 'dark' : 'light') : themePreference.value;
    const root = document.documentElement;
    root.setAttribute('data-cs-theme', theme.value);
    root.setAttribute('data-theme', theme.value);
    root.style.colorScheme = theme.value;
    root.classList.add('theme-transitioning');
    setTimeout(() => root.classList.remove('theme-transitioning'), 350);
  }

  function setTheme(next: ThemePreference): void {
    themePreference.value = next;
    applyTheme();
    const patch: Partial<PersistedUI> & PersistedUiExtras = { theme: theme.value };
    saveUI(patch);
    scheduleUiPatch({ theme: theme.value, themePreference: next });
  }

  /** 系统外观变化：仅跟随系统时重新应用。 */
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const media = window.matchMedia(DARK_SCHEME_QUERY);
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', () => {
        if (themePreference.value === 'system') applyTheme();
      });
    }
  }

  async function patchUiDocument(patch: Record<string, unknown>): Promise<void> {
    await patchUI(patch);
  }

  let uiPatchTimer: number | undefined;
  let pendingUiPatch: Record<string, unknown> = {};

  function scheduleUiPatch(patch: Record<string, unknown>): void {
    pendingUiPatch = { ...pendingUiPatch, ...patch };
    if (uiPatchTimer !== undefined) window.clearTimeout(uiPatchTimer);
    uiPatchTimer = window.setTimeout(() => {
      const next = pendingUiPatch;
      pendingUiPatch = {};
      if (Object.keys(next).length > 0) void patchUiDocument(next);
    }, 300);
  }

  function setSidebarWidth(px: number): void {
    const next = clampSidebarWidth(px);
    if (next === sidebarWidth.value) return;
    sidebarWidth.value = next;
    scheduleUiPatch({ sidebarWidth: next });
  }

  function setSidebarCollapsed(collapsed: boolean): void {
    if (collapsed === sidebarCollapsed.value) return;
    sidebarCollapsed.value = collapsed;
    scheduleUiPatch({ sidebarCollapsed: collapsed });
  }

  function setDockWidth(px: number): void {
    const next = clampDockWidth(px);
    if (next === dockWidth.value) return;
    dockWidth.value = next;
    scheduleUiPatch({ dockWidth: next });
  }

  function setDockCollapsed(collapsed: boolean): void {
    if (collapsed === dockCollapsed.value) return;
    dockCollapsed.value = collapsed;
    scheduleUiPatch({ dockCollapsed: collapsed });
  }

  function selectSession(id: string | null): void {
    selectedSessionId.value = id;
    const task = archive.value?.tasks.find((candidate) => candidate.id === id);
    if (task) selectedTeamId.value = task.teamId;
    if (id) void loadRun(id);
  }

  function selectTeam(id: string): void {
    if (!teams.value.some((team) => team.id === id)) return;
    selectedTeamId.value = id;
    selectedSessionId.value = null;
    void loadCanvas(id);
  }

  async function runGoal(goal: string): Promise<boolean> {
    const trimmedGoal = goal.trim();
    if (!trimmedGoal || actionRunning.value) return false;
    actionRunning.value = true;
    error.value = null;
    lastAction.value = null;
    try {
      const created = await rpc.call('swarm.create_team', { goal: trimmedGoal });
      if (!created.ok || !isRecord(created.result)) {
        throw new Error(created.error ?? 'swarm.create_team 未成功');
      }
      const team = isRecord(created.result.team) ? created.result.team : null;
      const teamId = team ? stringValue(team.id) : undefined;
      if (!teamId) throw new Error('swarm.create_team 未返回 team.id');

      const dispatched = await rpc.call('swarm.dispatch', { teamId });
      if (!dispatched.ok) throw new Error(dispatched.error ?? 'swarm.dispatch 未成功');
      const summary = (dispatched.result ?? {}) as { verdict?: unknown; score?: unknown };
      const verdictLabel = summary.verdict === 'approved' ? '通过' : summary.verdict === 'invalidated' ? '未通过' : String(summary.verdict ?? 'unknown');
      lastAction.value = `已完成真实闭环 · ${teamId} · ${verdictLabel}${typeof summary.score === 'number' ? ` · score=${summary.score.toFixed(2)}` : ''}`;
      await refresh();
      return true;
    } catch (cause) {
      error.value = `真实闭环执行失败：${cause instanceof Error ? cause.message : String(cause)}`;
      return false;
    } finally {
      actionRunning.value = false;
    }
  }

  async function resolveSessionIdForSelection(selectionId: string): Promise<string | null> {
    if (!/^task/.test(selectionId)) return selectionId;
    const task = archive.value?.tasks.find((candidate) => candidate.id === selectionId);
    if (!task) return null;
    const sessionsReply = await rpc.call('agent.session.list', { query: task.teamId, limit: 200 });
    if (!sessionsReply.ok || !isRecord(sessionsReply.result)) return null;
    const sessions = Array.isArray(sessionsReply.result.sessions) ? sessionsReply.result.sessions : [];
    const match = sessions.find((item) => isRecord(item) && item.teamId === task.teamId);
    return match && typeof match.id === 'string' ? match.id : null;
  }

  /** 读取某个会话的最新运行快照、事件与产物：只使用真实 RPC 结果。 */
  async function loadRun(selectionId: string): Promise<boolean> {
    const sessionId = await resolveSessionIdForSelection(selectionId);
    if (!sessionId) {
      runSnapshot.value = null;
      runArtifacts.value = [];
      runEvents.value = [];
      return false;
    }
    const session = await rpc.call('agent.session.get', { sessionId });
    if (!session.ok) {
      runSnapshot.value = null;
      runArtifacts.value = [];
      runEvents.value = [];
      return false;
    }
    const result = session.result as {
      run?: { runId: string } | null;
      artifactRefs?: string[];
    };
    const runId = result.run?.runId;
    if (!runId) {
      runSnapshot.value = null;
      runArtifacts.value = [];
      runEvents.value = [];
      return true;
    }
    const detail = await rpc.call('swarm.run.get', { runId });
    if (detail.ok && detail.result) {
      const view = detail.result as {
        runId: string; status: string; stage: string; activeOperation?: string | null;
        progress?: { completed: number; total: number; unit: string } | null; error?: string | null;
        version: number; jobRefs?: string[]; artifactRefs?: string[]; updatedAt?: string;
      };
      runSnapshot.value = {
        runId: view.runId,
        status: view.status,
        stage: view.stage,
        activeOperation: view.activeOperation ?? '',
        progress: view.progress ?? null,
        error: view.error ?? null,
        version: view.version,
        jobRefs: view.jobRefs ?? [],
        artifactRefs: view.artifactRefs ?? [],
        updatedAt: view.updatedAt ?? '',
      };
    }
    const events = await rpc.call('swarm.run.events', { runId, afterSequence: 0, limit: 200 });
    if (events.ok && events.result) {
      const list = (events.result as { events?: Array<{ sequence: number; type: string; payload: Record<string, unknown> }> }).events ?? [];
      runEvents.value = list.slice(-100);
    }
    const refs = result.artifactRefs ?? [];
    const rows: ArtifactRow[] = [];
    for (const artifactId of refs.slice(0, 20)) {
      const artifact = await rpc.call('swarm.artifact.read', { sessionId, artifactId, limit: 2048 });
      if (!artifact.ok || !artifact.result) continue;
      const payload = artifact.result as {
        artifact?: { id: string; kind: string; relativePath: string; summary?: string; hash: string };
        content?: string;
        encoding?: string;
      };
      if (!payload.artifact) continue;
      rows.push({
        id: payload.artifact.id,
        kind: payload.artifact.kind,
        relativePath: payload.artifact.relativePath,
        summary: payload.artifact.summary ?? '',
        hash: payload.artifact.hash,
        content: payload.encoding === 'text' ? payload.content ?? '' : '',
      });
    }
    runArtifacts.value = rows;
    return true;
  }

  /** 打开一个产物：文本返回有界内容，二进制返回下载引用。 */
  async function openArtifact(sessionId: string, artifactId: string): Promise<void> {
    const resolvedSessionId = await resolveSessionIdForSelection(sessionId);
    if (!resolvedSessionId) {
      artifactContent.value = { id: artifactId, text: '', hasMore: false, error: '当前任务没有可用会话归属' };
      return;
    }
    const reply = await rpc.call('swarm.artifact.read', { sessionId: resolvedSessionId, artifactId, limit: 65536 });
    if (!reply.ok || !reply.result) {
      artifactContent.value = { id: artifactId, text: '', hasMore: false, error: reply.error ?? '读取失败' };
      return;
    }
    const payload = reply.result as { content?: string; hasMore?: boolean; downloadPath?: string };
    artifactContent.value = {
      id: artifactId,
      text: payload.content ?? payload.downloadPath ?? '',
      hasMore: payload.hasMore === true,
    };
  }

  async function mountCapability(name: string): Promise<boolean> {
    if (!name || mountedCapabilities.value.includes(name)) return true;
    actionRunning.value = true;
    error.value = null;
    try {
      const reply = await rpc.call('capability.mount', { name });
      if (!reply.ok) throw new Error(reply.error ?? `无法挂载 ${name}`);
      await refresh();
      return true;
    } catch (cause) {
      error.value = `能力挂载失败：${cause instanceof Error ? cause.message : String(cause)}`;
      return false;
    } finally {
      actionRunning.value = false;
    }
  }

  async function unmountCapability(name: string): Promise<boolean> {
    if (!name || !mountedCapabilities.value.includes(name)) return true;
    actionRunning.value = true;
    error.value = null;
    try {
      const reply = await rpc.call('capability.unmount', { name });
      if (!reply.ok) throw new Error(reply.error ?? `无法卸载 ${name}`);
      await refresh();
      return true;
    } catch (cause) {
      error.value = `能力卸载失败：${cause instanceof Error ? cause.message : String(cause)}`;
      return false;
    } finally {
      actionRunning.value = false;
    }
  }

  return {
    runSnapshot, runArtifacts, artifactContent, runEvents, loadRun, openArtifact,
    stageNodes, selectedStage, stageLogs, stageLogsLoading, stageLogsError, selectStage,
    view,
    activePanel,
    initialized,
    loading,
    refreshing,
    actionRunning,
    online,
    theme,
    themePreference,
    applyTheme,
    sidebarWidth,
    sidebarCollapsed,
    setSidebarWidth,
    setSidebarCollapsed,
    dockWidth,
    dockCollapsed,
    setDockWidth,
    setDockCollapsed,
    runtime,
    archive,
    canvas,
    loadCanvas,
    error,
    lastRefreshAt,
    lastAction,
    version,
    port,
    mountedCapabilities,
    registeredCapabilities,
    teams,
    currentTeam,
    currentTeamActive,
    currentTeamTasks,
    tasks,
    agents,
    logs,
    knowledge,
    kbStats,
    archiveCounts,
    integrity,
    requiredFiles,
    invalidFiles,
    latestOutcome,
    latestExperiment,
    outcomes,
    sessions,
    selectedSession,
    selectedSessionId,
    selectedTeamId,
    agentCounts,
    runningAgents,
    runningTasks,
    queuedTasks,
    init,
    refresh,
    setView,
    setPanel,
    setTheme,
    selectSession,
    selectTeam,
    runGoal,
    mountCapability,
    unmountCapability,
  };
});