import { SwarmStore } from "../swarm/store.ts";
import { RESEARCH_STAGES, RuntimeError } from "../swarm/types.ts";
import type { RuntimeConfig } from "../config.ts";
import type { CapabilityPlugin } from "../capabilities/types.ts";
import type {
  Approval,
  ResearchArtifact,
  ResearchArtifactKind,
  ResearchPlan,
  ResearchRun,
  ResearchRunStatus,
  ResearchStage,
  RunEvent,
  Team,
} from "../swarm/types.ts";

/** 画布节点：一个角色任务及其真实结果与产物引用。 */
export interface CanvasNode {
  id: string;
  teamId: string;
  taskId: string;
  title: string;
  role: string;
  status: string;
  score?: number;
  result?: string;
  validationRounds: number;
  createdAt: string;
  updatedAt: string;
  artifactRefs: string[];
}

/** 画布阶段键：科研流水线的九个可查看阶段。 */
export type CanvasStageKey =
  | "intent"
  | "knowledge"
  | "innovation"
  | "plan"
  | "resource"
  | "experiment"
  | "gate"
  | "figure"
  | "paper";

/** 画布阶段节点：状态与摘要只来自真实记录，日志与产物给出查看入口。 */
export interface StageNode {
  id: string;
  stage: CanvasStageKey;
  label: string;
  status: "pending" | "running" | "done" | "failed";
  detail: string;
  startedAt?: string;
  finishedAt?: string;
  runId?: string;
  teamId?: string;
  logCount: number;
  artifactIds: string[];
}

/** 阶段日志条目：该阶段真实运行事件的投影。 */
export interface StageLogEntry {
  id: string;
  at: string;
  type: string;
  summary: string;
}

/** 画布快照：团队、角色任务节点、阶段节点、运行、产物与行动记录都来自真实存档。 */
export interface CanvasSnapshot {
  teamId: string | null;
  goal: string | null;
  status: string | null;
  updatedAt: string | null;
  nodes: CanvasNode[];
  runs: Array<{ runId: string; status: string; stage: string; planVersion: number; updatedAt: string }>;
  artifacts: Array<{ id: string; sessionId: string; kind: string; relativePath: string; bytes?: number; summary?: string }>;
  attempts: Array<{ id: string; taskId: string; role: string; action: string; summary: string; createdAt: string }>;
  stageNodes: StageNode[];
  generatedAt: string;
}

/** 阶段规格：画布阶段对应的运行阶段、产物种类与空态摘要。 */
interface CanvasStageSpec {
  key: CanvasStageKey;
  label: string;
  researchStages: ResearchStage[];
  artifactKinds: ResearchArtifactKind[];
  emptyDetail: string;
}

/** 九个画布阶段：意图 → 知识 → 创新 → 计划 → 资源 → 实验 → 门禁 → 图稿 → 论文。 */
const CANVAS_STAGES: CanvasStageSpec[] = [
  { key: "intent", label: "意图澄清", researchStages: ["clarify"], artifactKinds: [], emptyDetail: "尚无意图记录" },
  { key: "knowledge", label: "知识探索", researchStages: ["explore"], artifactKinds: [], emptyDetail: "尚无来源记录" },
  { key: "innovation", label: "创新候选", researchStages: [], artifactKinds: [], emptyDetail: "尚无创新候选" },
  { key: "plan", label: "计划审批", researchStages: ["plan"], artifactKinds: [], emptyDetail: "尚无计划记录" },
  {
    key: "resource",
    label: "资源准备",
    researchStages: ["prepare"],
    artifactKinds: ["dataset", "weights", "checkpoint", "file"],
    emptyDetail: "尚无资源记录",
  },
  {
    key: "experiment",
    label: "实验执行",
    researchStages: ["experiment"],
    artifactKinds: ["metrics", "log", "code"],
    emptyDetail: "尚无实验记录",
  },
  { key: "gate", label: "质量门禁", researchStages: ["evaluate"], artifactKinds: [], emptyDetail: "尚无门禁记录" },
  { key: "figure", label: "图稿生成", researchStages: ["figures"], artifactKinds: ["figure", "drawio"], emptyDetail: "尚无图稿记录" },
  {
    key: "paper",
    label: "论文稿件",
    researchStages: ["write", "validate", "deliver"],
    artifactKinds: ["latex", "pdf", "bibliography"],
    emptyDetail: "尚无稿件记录",
  },
];

/** 运行阶段 → 画布阶段。 */
const STAGE_KEY_BY_RESEARCH = new Map<ResearchStage, CanvasStageKey>(
  CANVAS_STAGES.flatMap((spec) => spec.researchStages.map((stage) => [stage, spec.key] as const)),
);

/** 活动态运行：处于这些状态的运行仍在推进当前阶段。 */
const ACTIVE_RUN_STATUS: ResearchRunStatus[] = ["queued", "running", "recovering", "pausing", "stopping"];

/** 阶段推进顺序中的位置。 */
function stageIndex(stage: ResearchStage): number {
  return RESEARCH_STAGES.indexOf(stage);
}

/** 取值校验：字符串是科研阶段时返回该阶段。 */
function researchStage(value: unknown): ResearchStage | null {
  return typeof value === "string" && (RESEARCH_STAGES as string[]).includes(value) ? (value as ResearchStage) : null;
}

/** 阶段日志摘要：由事件类型与该事件的真实负载生成。 */
function summarizeEvent(event: RunEvent): string {
  const payload = event.payload ?? {};
  const text = (key: string): string => (typeof payload[key] === "string" ? payload[key] : "");
  const number = (key: string): number | null => (typeof payload[key] === "number" ? payload[key] : null);
  switch (event.type) {
    case "run.stage":
      return `运行阶段 → ${text("stage")}`;
    case "run.status": {
      const parts = [`运行状态 → ${text("status")}`];
      const planVersion = number("planVersion");
      if (planVersion !== null) parts.push(`计划 v${planVersion}`);
      if (payload.submissionReady === true) {
        const checks = number("checks");
        parts.push(checks === null ? "投稿准备完成" : `投稿准备完成 · ${checks} 项检查`);
      }
      const artifacts = number("artifacts");
      if (artifacts !== null) parts.push(`${artifacts} 个产物`);
      return parts.join(" · ");
    }
    case "run.progress": {
      const operation = text("operation");
      const parts = [operation === "" ? "进度更新" : `操作：${operation}`];
      const completed = number("completed");
      const total = number("total");
      if (completed !== null && total !== null) parts.push(`${completed}/${total}${text("unit") === "" ? "" : ` ${text("unit")}`}`);
      const appliedMessages = number("appliedMessages");
      if (appliedMessages !== null) parts.push(`已应用 ${appliedMessages} 条补充消息`);
      return parts.join(" · ");
    }
    case "run.error": {
      const message = text("message") === "" ? text("experimentId") : text("message");
      const parts = [message === "" ? "运行错误" : `错误：${message}`];
      const consecutive = number("consecutive");
      if (consecutive !== null) parts.push(`连续 ${consecutive} 次`);
      if (text("action") !== "") parts.push(`处理：${text("action")}`);
      return parts.join(" · ");
    }
    case "run.control":
      return `控制：${text("action")} → ${text("status")}`;
    case "job.status":
      return `作业 ${text("jobId")} → ${text("status")}`;
    case "artifact":
      return `产物：${text("kind")} ${text("relativePath")}`;
    case "reconnect_required":
      return "需要重新连接运行时";
    default:
      return event.type;
  }
}

/** 一次运行的阶段时间线：初始阶段与逐次推进记录。 */
interface RunTimeline {
  run: ResearchRun;
  initial: ResearchStage;
  transitions: Array<{ sequence: number; at: string; stage: ResearchStage }>;
}

/** 由运行推进事件还原每次运行的时间线；初始阶段取首次推进的前一阶段。 */
function buildRunTimelines(runs: ResearchRun[], events: RunEvent[]): Map<string, RunTimeline> {
  const timelines = new Map<string, RunTimeline>();
  for (const run of runs) {
    const transitions = events
      .filter((event) => event.runId === run.id && event.type === "run.stage")
      .map((event) => ({ sequence: event.sequence, at: event.createdAt, stage: researchStage(event.payload.stage) }))
      .filter((item): item is { sequence: number; at: string; stage: ResearchStage } => item.stage !== null)
      .sort((a, b) => a.sequence - b.sequence);
    const first = transitions[0];
    const previous = first ? RESEARCH_STAGES[Math.max(0, stageIndex(first.stage) - 1)] : undefined;
    timelines.set(run.id, { run, initial: first && previous ? previous : run.stage, transitions });
  }
  return timelines;
}

/** 事件发生时的运行阶段：该事件之前的最近一次阶段推进记录。 */
function stageAt(timeline: RunTimeline, event: RunEvent): ResearchStage {
  let stage = timeline.initial;
  for (const transition of timeline.transitions) {
    if (transition.sequence > event.sequence) break;
    stage = transition.stage;
  }
  return stage;
}

/** 未绑定运行的团队事件按时间落回同一会话的所属运行。 */
function stageAtTime(timeline: RunTimeline, at: string): ResearchStage {
  let stage = timeline.initial;
  for (const transition of timeline.transitions) {
    if (transition.at > at) break;
    stage = transition.stage;
  }
  return stage;
}

/** 团队级事件所属的运行：同一会话中创建时间不晚于该事件的最近一次运行。 */
function runForEvent(event: RunEvent, runs: ResearchRun[]): ResearchRun | null {
  const scoped = runs.filter((run) => run.sessionId === event.sessionId);
  if (scoped.length === 0) return null;
  const before = scoped.filter((run) => run.createdAt <= event.createdAt);
  const pool = before.length > 0 ? before : scoped;
  return pool.reduce((latest, run) => (run.createdAt > latest.createdAt ? run : latest));
}

/** 事件归属的画布阶段；没有对应画布阶段时返回 null。 */
function stageKeyOfEvent(
  event: RunEvent,
  timelines: Map<string, RunTimeline>,
  runs: ResearchRun[],
): CanvasStageKey | null {
  if (event.type === "run.stage") {
    const stage = researchStage(event.payload.stage);
    return stage ? STAGE_KEY_BY_RESEARCH.get(stage) ?? null : null;
  }
  const run = event.runId ? timelines.get(event.runId)?.run : runForEvent(event, runs);
  const timeline = run ? timelines.get(run.id) : undefined;
  if (!timeline) return null;
  const stage = event.runId ? stageAt(timeline, event) : stageAtTime(timeline, event.createdAt);
  return STAGE_KEY_BY_RESEARCH.get(stage) ?? null;
}

/** 门禁判定：来自真实事件日志中的 swarm:gate_result。 */
interface GateVerdict {
  at: string;
  score: number | null;
  verdict: string;
  reason: string;
}

/** 读取一个团队的门禁判定记录，按写入顺序返回。 */
function readGateVerdicts(store: SwarmStore, teamId: string): GateVerdict[] {
  return store
    .readEvents(2000)
    .map((event) => {
      if (event.type !== "swarm:gate_result") return null;
      const data = (event.data ?? {}) as Record<string, unknown>;
      if (data.teamId !== teamId) return null;
      const goalMode = (data.goalMode ?? {}) as Record<string, unknown>;
      return {
        at: typeof event.ts === "string" ? event.ts : "",
        score: typeof data.score === "number" ? data.score : null,
        verdict: typeof data.verdict === "string" ? data.verdict : "unknown",
        reason: typeof goalMode.reason === "string" ? goalMode.reason : "",
      };
    })
    .filter((item): item is GateVerdict => item !== null);
}

/** 计划引用到的真实来源记录。 */
function planSources(store: SwarmStore, plans: ResearchPlan[]): Array<{ id: string; title: string }> {
  const ids = new Set(plans.flatMap((plan) => plan.hypotheses.flatMap((item) => item.sourceRefs)));
  return store.readSources().filter((source) => ids.has(source.id));
}

/** 当前运行：优先活动态运行，其次最近更新的运行。 */
function currentRunOf(runs: ResearchRun[]): ResearchRun | null {
  if (runs.length === 0) return null;
  const active = runs.filter((run) => ACTIVE_RUN_STATUS.includes(run.status));
  const pool = active.length > 0 ? active : runs;
  return pool.reduce((latest, run) => (run.updatedAt > latest.updatedAt ? run : latest));
}

/** 单行摘要：折叠空白并截断。 */
function oneLine(value: string, max = 90): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 团队阶段视图：九个阶段节点的真实状态与各自的真实日志。 */
function collectTeamStageView(
  store: SwarmStore,
  team: Team,
): { nodes: StageNode[]; logs: Map<CanvasStageKey, StageLogEntry[]> } {
  const runs = store.readRuns({ teamId: team.id }).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const runIds = new Set(runs.map((run) => run.id));
  const events: RunEvent[] = [];
  for (const sessionId of new Set(runs.map((run) => run.sessionId))) {
    for (const event of store.readRunEvents(sessionId, { limit: 5000 }).events) {
      if (event.teamId === team.id || (event.teamId === undefined && event.runId !== undefined && runIds.has(event.runId))) {
        events.push(event);
      }
    }
  }
  events.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.sequence - b.sequence);
  const timelines = buildRunTimelines(runs, events);

  const eventsByStage = new Map<CanvasStageKey, RunEvent[]>(CANVAS_STAGES.map((spec) => [spec.key, []]));
  for (const event of events) {
    const key = stageKeyOfEvent(event, timelines, runs);
    if (key) eventsByStage.get(key)?.push(event);
  }
  const logs = new Map<CanvasStageKey, StageLogEntry[]>(
    [...eventsByStage].map(([key, list]) => [
      key,
      list.map((event) => ({ id: event.id, at: event.createdAt, type: event.type, summary: summarizeEvent(event) })),
    ]),
  );

  const artifacts = store.readArtifacts({ teamId: team.id });
  const artifactsByStage = new Map<CanvasStageKey, ResearchArtifact[]>(CANVAS_STAGES.map((spec) => [spec.key, []]));
  for (const artifact of artifacts) {
    const spec = CANVAS_STAGES.find((item) => item.artifactKinds.includes(artifact.kind));
    if (spec) artifactsByStage.get(spec.key)?.push(artifact);
  }

  const currentRun = currentRunOf(runs);
  const currentIndex = currentRun ? stageIndex(currentRun.stage) : -1;
  const runningNow = currentRun !== null && ACTIVE_RUN_STATUS.includes(currentRun.status);
  const plans = store.readPlans({ teamId: team.id }).sort((a, b) => a.version - b.version);
  const latestPlan = plans.length > 0 ? plans[plans.length - 1] : null;
  const approvals = store.readApprovals({ teamId: team.id });
  const planApproval: Approval | null = latestPlan
    ? approvals
        .filter((item) => item.kind === "plan" && item.subjectVersion === latestPlan.version)
        .reduce<Approval | null>((latest, item) => (latest === null || item.requestedAt > latest.requestedAt ? item : latest), null)
    : null;
  const hypotheses = plans.flatMap((plan) => plan.hypotheses);
  const resources = plans.flatMap((plan) => plan.resourceAssignments);
  const sources = planSources(store, plans);
  const metrics = runs.flatMap((run) => store.readMetrics({ runId: run.id }));
  const verdicts = readGateVerdicts(store, team.id);
  const verdict = verdicts.length > 0 ? verdicts[verdicts.length - 1] : null;
  const operation = currentRun?.activeOperation ? oneLine(currentRun.activeOperation, 40) : "";
  const operationSuffix = operation === "" ? "" : ` · ${operation}`;

  const nodeFor = (spec: CanvasStageSpec): StageNode => {
    const entries = logs.get(spec.key) ?? [];
    const stageEvents = eventsByStage.get(spec.key) ?? [];
    const stageArtifacts = artifactsByStage.get(spec.key) ?? [];
    const indexes = spec.researchStages.map(stageIndex).filter((index) => index >= 0);
    const maxIndex = indexes.length > 0 ? Math.max(...indexes) : -1;
    const here = indexes.includes(currentIndex);
    const completed = currentRun !== null && currentRun.status === "completed";
    const advanced = maxIndex >= 0 && (currentIndex > maxIndex || (here && completed));
    const proposals = hypotheses.filter((item) => item.status === "proposed").length;
    const supported = hypotheses.filter((item) => item.status === "supported").length;
    const refuted = hypotheses.filter((item) => item.status === "refuted").length;

    const failedByRun = here && currentRun !== null && ["blocked", "failed"].includes(currentRun.status);
    const failedByEvent =
      currentRun !== null &&
      stageEvents.some((event) => event.type === "run.error" && event.runId === currentRun.id && event.payload.action === "block");
    const failure =
      spec.key === "innovation"
        ? hypotheses.length > 0 && proposals === 0 && supported === 0 && refuted > 0
        : spec.key === "plan"
          ? planApproval?.status === "rejected"
          : spec.key === "gate"
            ? verdict !== null && verdict.verdict !== "approved"
            : failedByRun || failedByEvent;
    const done =
      spec.key === "intent"
        ? team.intent !== undefined
        : spec.key === "knowledge"
          ? sources.length > 0
          : spec.key === "innovation"
            ? hypotheses.length > 0 && proposals === 0 && supported > 0
            : spec.key === "plan"
              ? planApproval?.status === "approved"
              : spec.key === "gate"
                ? verdict !== null && verdict.verdict === "approved"
                : spec.key === "paper"
                  ? stageArtifacts.length > 0 || currentRun?.submissionReady === true
                  : stageArtifacts.length > 0 || (spec.key === "experiment" && metrics.length > 0);
    const records =
      spec.key === "intent"
        ? team.intent !== undefined
        : spec.key === "knowledge"
          ? sources.length > 0
          : spec.key === "innovation"
            ? hypotheses.length > 0
            : spec.key === "plan"
              ? plans.length > 0
              : spec.key === "resource"
                ? resources.length > 0
                : spec.key === "experiment"
                  ? metrics.length > 0
                  : spec.key === "gate"
                    ? verdicts.length > 0
                    : false;
    const hasRecords = entries.length > 0 || stageArtifacts.length > 0 || records;
    const status: StageNode["status"] = here && runningNow ? "running" : failure ? "failed" : done || advanced ? "done" : hasRecords ? "running" : "pending";

    const detail = ((): string => {
      switch (spec.key) {
        case "intent":
          return status === "done"
            ? `意图合同 v${team.intent?.version ?? 1} · ${team.intent?.criteria.length ?? 0} 项验收标准`
            : status === "pending"
              ? spec.emptyDetail
              : `意图澄清中${operationSuffix}`;
        case "knowledge":
          return status === "done"
            ? sources.length > 0
              ? `已登记 ${sources.length} 条来源`
              : "探索阶段已完成"
            : status === "pending"
              ? spec.emptyDetail
              : `探索中 · ${sources.length} 条来源${operationSuffix}`;
        case "innovation":
          return status === "pending"
            ? spec.emptyDetail
            : status === "failed"
              ? `${hypotheses.length} 个创新候选 · ${refuted} 个被证伪`
              : status === "done"
                ? `${hypotheses.length} 个创新候选 · ${supported} 个获支持`
                : `${hypotheses.length} 个创新候选 · ${proposals} 个待验证`;
        case "plan":
          return status === "pending" || latestPlan === null
            ? spec.emptyDetail
            : status === "failed"
              ? `计划 v${latestPlan.version} 已驳回`
              : status === "done"
                ? `计划 v${latestPlan.version} 已批准 · ${latestPlan.experiments.length} 个实验`
                : planApproval?.status === "pending"
                  ? `计划 v${latestPlan.version} 待批准`
                  : `计划 v${latestPlan.version} 已登记 · ${latestPlan.experiments.length} 个实验`;
        case "resource":
          return status === "pending"
            ? spec.emptyDetail
            : status === "done"
              ? `${stageArtifacts.length} 个资源产物 · ${resources.length} 项资源分配`
              : `${resources.length} 项资源分配 · ${stageArtifacts.length} 个资源产物${operationSuffix}`;
        case "experiment":
          return status === "pending"
            ? spec.emptyDetail
            : status === "failed"
              ? `实验失败 · ${oneLine(currentRun?.error ?? "运行记录已标记失败")}`
              : status === "done"
                ? `${stageArtifacts.length} 个产物 · ${metrics.length} 条指标`
                : `运行中${operationSuffix} · ${metrics.length} 条指标`;
        case "gate":
          return status === "pending"
            ? spec.emptyDetail
            : status === "done"
              ? verdict === null
                ? "评估阶段已完成"
                : `门禁通过 · score=${verdict.score ?? "未提供"}`
              : status === "failed"
                ? verdict === null
                  ? `门禁未过 · ${oneLine(currentRun?.error ?? "评估阶段失败")}`
                  : `门禁未过 · ${oneLine(verdict.reason === "" ? `判定 ${verdict.verdict}` : verdict.reason)}`
                : `评估中${operationSuffix} · ${entries.length} 条评估记录`;
        case "figure":
          return status === "pending"
            ? spec.emptyDetail
            : status === "done"
              ? `${stageArtifacts.length} 个图稿产物`
              : `图稿生成中${operationSuffix}`;
        case "paper": {
          if (status === "pending") return spec.emptyDetail;
          if (status !== "done") return `写作中${operationSuffix}`;
          const hasPdf = stageArtifacts.some((artifact) => artifact.kind === "pdf");
          return hasPdf ? `稿件 PDF 已生成 · ${stageArtifacts.length} 个稿件产物` : `${stageArtifacts.length} 个稿件产物`;
        }
      }
    })();

    const stamps = [...entries.map((entry) => entry.at), ...stageArtifacts.map((artifact) => artifact.createdAt)]
      .filter((stamp) => stamp !== "")
      .sort();
    return {
      id: `stage:${spec.key}`,
      stage: spec.key,
      label: spec.label,
      status,
      detail,
      ...(stamps.length > 0 ? { startedAt: stamps[0] } : {}),
      ...(stamps.length > 0 && (status === "done" || status === "failed") ? { finishedAt: stamps[stamps.length - 1] } : {}),
      ...(currentRun ? { runId: currentRun.id } : {}),
      teamId: team.id,
      logCount: entries.length,
      artifactIds: stageArtifacts.map((artifact) => artifact.id),
    };
  };

  return { nodes: CANVAS_STAGES.map(nodeFor), logs };
}

/** 无团队时的阶段节点：九个阶段全部保持空态。 */
function pendingStageNodes(): StageNode[] {
  return CANVAS_STAGES.map((spec) => ({
    id: `stage:${spec.key}`,
    stage: spec.key,
    label: spec.label,
    status: "pending" as const,
    detail: spec.emptyDetail,
    logCount: 0,
    artifactIds: [],
  }));
}

/** 团队定位：给出 teamId 时取该团队，否则回到最近更新的团队（CLI 直连场景沿用既有契约）。 */
function resolveTeam(store: SwarmStore, teamId?: string): Team | null {
  const teams = store.readTeams();
  if (teams.length === 0) return null;
  if (teamId) return teams.find((item) => item.id === teamId) ?? null;
  return teams.reduce((latest, item) => (item.updatedAt > latest.updatedAt ? item : latest));
}

/** 空快照：没有团队时画布保持空态。 */
function emptySnapshot(): CanvasSnapshot {
  return {
    teamId: null,
    goal: null,
    status: null,
    updatedAt: null,
    nodes: [],
    runs: [],
    artifacts: [],
    attempts: [],
    stageNodes: pendingStageNodes(),
    generatedAt: new Date().toISOString(),
  };
}

/**
 * 能力插件 "canvas"：会话画布的数据面。
 *
 * 画布节点、阶段节点、运行、产物与行动记录都由插件从运行存档读出，UI 与 CLI 经
 * swarm.canvas.snapshot 取同一份快照，不在前端重建状态；阶段状态只用真实记录判定。
 */
export function createCanvasPlugin(cfg: RuntimeConfig): CapabilityPlugin {
  const store = new SwarmStore(cfg.storeDir);

  return {
    name: "canvas",
    def: {
      service: "swarm.canvas",
      methods: ["snapshot", "stage_logs"],
      description: "会话画布快照与阶段日志：角色任务节点、阶段状态、运行、产物与行动记录",
      dock: [
        {
          id: "canvas",
          title: "科研画布",
          kind: "graph",
          source: "swarm.canvas.snapshot",
          params: {},
          order: 50,
        },
      ],
    },
    panel: {
      title: "会话画布",
      description: "角色任务、科研阶段与产物入口",
      kind: "graph",
      source: "swarm.canvas.snapshot",
    },
    provider: {
      snapshot(...params: unknown[]): CanvasSnapshot {
        const [options] = params as [{ teamId?: string } | undefined];
        const team = resolveTeam(store, options?.teamId);
        if (!team) return emptySnapshot();

        const tasks = store
          .readTasks()
          .filter((task) => task.teamId === team.id)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        const artifacts = store.readArtifacts({ teamId: team.id });
        const artifactIds = new Set(artifacts.map((artifact) => artifact.id));
        const runs = store.readRuns({ teamId: team.id });

        return {
          teamId: team.id,
          goal: team.goal,
          status: team.status,
          updatedAt: team.updatedAt,
          nodes: tasks.map((task) => ({
            id: task.id,
            teamId: task.teamId,
            taskId: task.id,
            title: task.title,
            role: task.role,
            status: task.status,
            ...(task.score === undefined ? {} : { score: task.score }),
            ...(task.result === undefined ? {} : { result: task.result }),
            validationRounds: task.validationRounds,
            createdAt: task.createdAt,
            updatedAt: task.updatedAt,
            artifactRefs: [...artifactIds],
          })),
          runs: runs
            .slice()
            .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
            .map((run) => ({
              runId: run.id,
              status: run.status,
              stage: run.stage,
              planVersion: run.planVersion,
              updatedAt: run.updatedAt,
            })),
          artifacts: artifacts.map((artifact) => ({
            id: artifact.id,
            sessionId: artifact.sessionId,
            kind: artifact.kind,
            relativePath: artifact.relativePath,
            ...(artifact.bytes === undefined ? {} : { bytes: artifact.bytes }),
            ...(artifact.summary === undefined ? {} : { summary: artifact.summary }),
          })),
          attempts: store
            .readAttempts()
            .filter((attempt) => attempt.teamId === team.id)
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
            .slice(0, 50)
            .map((attempt) => ({
              id: attempt.id,
              taskId: attempt.taskId,
              role: attempt.role,
              action: attempt.action,
              summary: attempt.summary,
              createdAt: attempt.createdAt,
            })),
          stageNodes: collectTeamStageView(store, team).nodes,
          generatedAt: new Date().toISOString(),
        };
      },

      /** 阶段日志：该阶段真实运行事件，按时间正序；无记录返回空数组。 */
      stage_logs(...params: unknown[]): { entries: StageLogEntry[] } {
        const [options] = params as [{ teamId?: string; stage?: string } | undefined];
        const spec = CANVAS_STAGES.find((item) => item.key === options?.stage);
        if (!spec) throw new RuntimeError("INVALID_INPUT", `未知画布阶段：${String(options?.stage ?? "")}`);
        const team = resolveTeam(store, options?.teamId);
        if (!team) return { entries: [] };
        return { entries: collectTeamStageView(store, team).logs.get(spec.key) ?? [] };
      },
    },
  };
}
