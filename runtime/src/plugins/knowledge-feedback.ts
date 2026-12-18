import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { loadConfig, type RuntimeConfig } from "../config.ts";
import type { CapabilityPlugin, Provider } from "../capabilities/types.ts";
import { reflectFromRun, retrieveExperiences } from "../swarm/experience.ts";
import { SwarmStore } from "../swarm/store.ts";
import { RESEARCH_STAGES, RuntimeError } from "../swarm/types.ts";
import type { IntentAlignment, IntentFit } from "../swarm/intent-fit.ts";
import type { Experience, ResearchRun, ResearchStage } from "../swarm/types.ts";

/**
 * 实验失败回流知识库。
 *
 * - collect：只读 swarm store 的真实记录，提取失败与异常（failed/stopped 运行、run.error 事件、
 *   意图拟合门禁未过、运行已越过 evaluate 阶段却没有指标证据），以及仓库级审计问题
 *   （运行时审计报告未通过项、W4 独立审计声明的 P0/P1）。
 * - distill：把一条失败项按既有 Experience 契约沉淀进 store，并在 swarm store 与
 *   cfg.knowledgeDir 指向的知识库 lessons.md 各追加一行人类可读教训。
 * - suggest：按关键词从已有经验里检索，供后续执行前注入。
 */

/** 失败码：每条失败项来自哪类真实记录。 */
export type FailureCode =
  | "RUN_FAILED"
  | "RUN_STOPPED"
  | "RUN_ERROR"
  | "GATE_NOT_PASSED"
  | "METRIC_MISSING"
  | "AUDIT_P0"
  | "AUDIT_P1"
  | "AUDIT_FAIL";

/** 一条从真实记录里提取出的失败项。 */
export interface FailureLesson {
  /** 失败所属运行；空字符串表示仓库级审计问题，不绑定具体运行。 */
  runId: string;
  stage: string;
  code: FailureCode;
  message: string;
  evidence: string[];
  at: string;
}

/** collect 过滤条件：按会话或运行收敛，limit 限制返回条数（默认全部，按时间倒序）。 */
export interface CollectOptions {
  sessionId?: string;
  runId?: string;
  limit?: number;
}

/** 注入用的经验摘要。 */
export interface SuggestItem {
  id: string;
  goal: string;
  verdict: Experience["verdict"];
  score: number;
  reflection: string;
  tags: string[];
}

/** 折叠空白为单行文本，供教训行与反思文本使用。 */
function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** 事件载荷字段转证据文本。 */
function formatValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  return JSON.stringify(value);
}

/** 读取运行；不存在抛 NOT_FOUND。 */
function requireRun(store: SwarmStore, runId: string): ResearchRun {
  const run = store.readRun(runId);
  if (!run) throw new RuntimeError("NOT_FOUND", `运行不存在：${runId}`);
  return run;
}

/** alignment 以 unknown 落盘，读取时校验关键字段。 */
function asAlignment(value: unknown): IntentAlignment | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<IntentAlignment>;
  if (typeof raw.score !== "number" || !Array.isArray(raw.fits)) return null;
  const strings = (items: unknown): string[] =>
    Array.isArray(items) ? items.filter((item): item is string => typeof item === "string") : [];
  return {
    objective: typeof raw.objective === "string" ? raw.objective : "",
    round: typeof raw.round === "number" ? raw.round : 0,
    status: raw.status === "aligned" || raw.status === "blocked" ? raw.status : "adjusting",
    score: raw.score,
    requiredAligned: raw.requiredAligned === true,
    fits: raw.fits.filter((fit): fit is IntentFit => Boolean(fit) && typeof fit === "object"),
    openGaps: strings(raw.openGaps),
    nextActions: strings(raw.nextActions),
  };
}

/** 运行是否已越过 evaluate 阶段（此后没有指标证据即视为异常）。 */
function reachedEvaluate(stage: string): boolean {
  return RESEARCH_STAGES.indexOf(stage as ResearchStage) >= RESEARCH_STAGES.indexOf("evaluate");
}

/** 运行自身记录的真实失败证据。 */
function runEvidence(run: ResearchRun): string[] {
  const evidence: string[] = [];
  if (run.error) evidence.push(run.error);
  if (run.activeOperation) evidence.push(`activeOperation=${run.activeOperation}`);
  if (run.checkpointRef) evidence.push(`checkpointRef=${run.checkpointRef}`);
  if (run.progress) evidence.push(`progress=${run.progress.completed}/${run.progress.total}${run.progress.unit}`);
  for (const ref of run.artifactRefs) evidence.push(`artifactRef=${ref}`);
  return evidence;
}

/** 最新一轮意图拟合显示门禁未过时的失败项。 */
function gateLesson(run: ResearchRun, alignment: IntentAlignment, recordedAt: string): FailureLesson | null {
  if (alignment.requiredAligned && alignment.status !== "blocked") return null;
  const gapped = alignment.fits.filter((fit) => fit.status !== "aligned");
  const message =
    alignment.openGaps.length > 0
      ? alignment.openGaps.join("；")
      : `意图拟合未通过（status=${alignment.status}，score=${alignment.score}）`;
  const evidence = [
    `alignment.round=${alignment.round}`,
    `status=${alignment.status}`,
    `score=${alignment.score}`,
    `requiredAligned=${alignment.requiredAligned}`,
    ...gapped.flatMap((fit) => [
      `${fit.criterionId}:${fit.status}`,
      ...(fit.evidence ? [`${fit.criterionId}.evidence=${fit.evidence}`] : []),
      ...(fit.gap ? [fit.gap] : []),
    ]),
  ];
  return { runId: run.id, stage: run.stage, code: "GATE_NOT_PASSED", message, evidence, at: recordedAt };
}

/** 运行时审计报告（npm run audit 落盘）中未通过的检查项。 */
function runtimeAuditLessons(file: string, relative: string): FailureLesson[] {
  if (!existsSync(file)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (err) {
    return [
      {
        runId: "",
        stage: "validate",
        code: "AUDIT_FAIL",
        message: `审计报告无法解析：${String(err)}`,
        evidence: [relative],
        at: "",
      },
    ];
  }
  if (!raw || typeof raw !== "object") return [];
  const report = raw as { generatedAt?: unknown; ok?: unknown; checks?: unknown };
  const at = typeof report.generatedAt === "string" ? report.generatedAt : "";
  const checks = Array.isArray(report.checks) ? report.checks : [];
  const failed = checks.filter(
    (check): check is { id?: unknown; label?: unknown; pass?: unknown; detail?: unknown } =>
      Boolean(check) && typeof check === "object" && (check as { pass?: unknown }).pass === false,
  );
  if (report.ok !== false && failed.length === 0) return [];
  const lessons = failed.map((check) => {
    const id = typeof check.id === "string" ? check.id : "";
    const label = typeof check.label === "string" ? check.label : id;
    const detail = typeof check.detail === "string" ? check.detail : "";
    return {
      runId: "",
      stage: "validate",
      code: "AUDIT_FAIL" as const,
      message: `${label}（${id}）：${detail}`,
      evidence: [`report=${relative}`, `check=${id}`, `pass=false`, ...(detail ? [`detail=${detail}`] : [])],
      at,
    };
  });
  if (lessons.length === 0) {
    return [
      {
        runId: "",
        stage: "validate",
        code: "AUDIT_FAIL",
        message: `运行时审计未通过（ok=false）：${relative}`,
        evidence: [relative],
        at,
      },
    ];
  }
  return lessons;
}

/** W4 独立审计结果（np_run.py 契约：verdict=pass 且 P0=0 且 P1=0）中声明的 P0/P1。 */
function w4AuditLessons(file: string, relative: string): FailureLesson[] {
  if (!existsSync(file)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (err) {
    return [
      {
        runId: "",
        stage: "validate",
        code: "AUDIT_FAIL",
        message: `审计结果无法解析：${String(err)}`,
        evidence: [relative],
        at: "",
      },
    ];
  }
  if (!raw || typeof raw !== "object") return [];
  const report = raw as Record<string, unknown>;
  const verdict = typeof report.verdict === "string" ? report.verdict : "";
  if (verdict === "pass") return [];
  const at = typeof report.generatedAt === "string" ? report.generatedAt : typeof report.generated_at === "string" ? report.generated_at : "";
  const describe = (item: unknown): string => {
    if (typeof item === "string") return oneLine(item);
    if (item && typeof item === "object") {
      const record = item as Record<string, unknown>;
      for (const key of ["message", "detail", "title", "description", "summary"]) {
        if (typeof record[key] === "string") return oneLine(record[key] as string);
      }
      return JSON.stringify(item);
    }
    return String(item);
  };
  const bySeverity = (items: unknown, severity: "P0" | "P1"): FailureLesson[] =>
    (Array.isArray(items) ? items : []).map((item) => ({
      runId: "",
      stage: "validate" as const,
      code: severity === "P0" ? ("AUDIT_P0" as const) : ("AUDIT_P1" as const),
      message: describe(item),
      evidence: [`report=${relative}`, `severity=${severity}`, `verdict=${verdict}`],
      at,
    }));
  const findings: FailureLesson[] = (Array.isArray(report.findings) ? report.findings : []).map((item) => {
    const severity = item && typeof item === "object" ? (item as Record<string, unknown>).severity : undefined;
    const declared = severity === "P0" || severity === "P1";
    return {
      runId: "",
      stage: "validate",
      code: declared ? (severity === "P0" ? "AUDIT_P0" : "AUDIT_P1") : "AUDIT_FAIL",
      message: describe(item),
      evidence: [`report=${relative}`, `verdict=${verdict}`, ...(declared ? [`severity=${severity}`] : [])],
      at,
    };
  });
  const lessons: FailureLesson[] = [
    ...bySeverity(report.p0, "P0"),
    ...bySeverity(report.p1, "P1"),
    ...findings,
  ];
  if (lessons.length === 0) {
    return [
      {
        runId: "",
        stage: "validate",
        code: "AUDIT_FAIL",
        message: `W4 审计判定：${verdict || "未知"}（须 pass）`,
        evidence: [`report=${relative}`, `verdict=${verdict}`],
        at,
      },
    ];
  }
  return lessons;
}

/** 仓库级审计问题：运行时审计报告 + W4 独立审计结果。 */
function auditLessons(cfg: RuntimeConfig): FailureLesson[] {
  const relative = (file: string): string => path.relative(cfg.repoRoot, file).split(path.sep).join("/");
  const targets: Array<[string, (file: string, relative: string) => FailureLesson[]]> = [
    [path.join(cfg.repoRoot, "runtime", "reports", "audit-report.json"), runtimeAuditLessons],
    [path.join(cfg.repoRoot, ".neural-paper", "reviews", "audit", "audit-result.json"), w4AuditLessons],
  ];
  return targets.flatMap(([file, read]) => read(file, relative(file)));
}

/** collect 主体：只读 store 与审计报告，按时间倒序返回失败项。 */
function collectLessons(store: SwarmStore, cfg: RuntimeConfig, options: CollectOptions): FailureLesson[] {
  const runs =
    options.runId === undefined
      ? store.readRuns(options.sessionId === undefined ? {} : { sessionId: options.sessionId })
      : [requireRun(store, options.runId)];
  const lessons: FailureLesson[] = [];

  for (const run of runs) {
    if (run.status === "failed" || run.status === "stopped") {
      lessons.push({
        runId: run.id,
        stage: run.stage,
        code: run.status === "failed" ? "RUN_FAILED" : "RUN_STOPPED",
        message: run.error ?? `运行状态 ${run.status}`,
        evidence: runEvidence(run),
        at: run.updatedAt,
      });
    }

    for (const event of store.readRunEvents(run.sessionId, { runId: run.id }).events) {
      if (event.type !== "run.error") continue;
      const payload = event.payload ?? {};
      const experimentId = typeof payload.experimentId === "string" ? payload.experimentId : "";
      const fingerprint = typeof payload.fingerprint === "string" ? payload.fingerprint : "";
      const consecutive = typeof payload.consecutive === "number" ? payload.consecutive : null;
      const action = typeof payload.action === "string" ? payload.action : "";
      lessons.push({
        runId: run.id,
        stage: run.stage,
        code: "RUN_ERROR",
        message:
          `实验 ${experimentId} 失败指纹 ${fingerprint}` +
          `${consecutive === null ? "" : `（连续 ${consecutive} 次）`}${action ? `，动作 ${action}` : ""}`,
        evidence: Object.entries(payload).map(([key, value]) => `${key}=${formatValue(value)}`),
        at: event.createdAt,
      });
    }

    const latest = store.readAlignments(run.id).at(-1);
    const alignment = latest ? asAlignment(latest.alignment) : null;
    if (latest && alignment) {
      const gate = gateLesson(run, alignment, latest.recordedAt);
      if (gate) lessons.push(gate);
    }

    const terminal = run.status === "failed" || run.status === "stopped";
    if (!terminal && reachedEvaluate(run.stage) && store.readMetrics({ runId: run.id }).length === 0) {
      lessons.push({
        runId: run.id,
        stage: run.stage,
        code: "METRIC_MISSING",
        message: `运行已进入 ${run.stage} 阶段但没有指标证据`,
        evidence: [`stage=${run.stage}`, `metrics.runId=${run.id} 记录数=0`, `progress=${run.progress ? `${run.progress.completed}/${run.progress.total}${run.progress.unit}` : "未记录"}`],
        at: run.updatedAt,
      });
    }
  }

  if (options.runId === undefined && options.sessionId === undefined) {
    lessons.push(...auditLessons(cfg));
  }

  const ordered = lessons.sort((a, b) => b.at.localeCompare(a.at));
  if (options.limit === undefined) return ordered;
  return ordered.slice(0, Math.max(0, Math.floor(options.limit)));
}

/** 校验 distill 传入的失败项。 */
function asLesson(value: unknown): FailureLesson {
  if (!value || typeof value !== "object") {
    throw new RuntimeError("INVALID_INPUT", "distill 需要 lesson 对象");
  }
  const raw = value as Record<string, unknown>;
  const code = typeof raw.code === "string" ? raw.code.trim() : "";
  const message = typeof raw.message === "string" ? raw.message : "";
  if (!code || !message) {
    throw new RuntimeError("INVALID_INPUT", "lesson 需要非空 code 与 message");
  }
  return {
    runId: typeof raw.runId === "string" ? raw.runId : "",
    stage: typeof raw.stage === "string" ? raw.stage : "",
    code: code as FailureCode,
    message,
    evidence: Array.isArray(raw.evidence) ? raw.evidence.map((item) => String(item)) : [],
    at: typeof raw.at === "string" ? raw.at : "",
  };
}

/** 经验评分：优先用最新一轮意图拟合得分，其次用运行真实进度占比。 */
function scoreOf(run: ResearchRun, alignment: IntentAlignment | null): number {
  if (alignment && Number.isFinite(alignment.score)) return alignment.score;
  const progress = run.progress;
  if (progress && progress.total > 0) {
    return Number(Math.min(1, Math.max(0, progress.completed / progress.total)).toFixed(4));
  }
  return 0;
}

/** 人类可读教训行（单行）。 */
export function lessonLineOf(lesson: FailureLesson, experienceId: string): string {
  const owner = lesson.runId === "" ? "仓库" : lesson.runId;
  return `${lesson.at} | ${owner} | ${lesson.stage} | ${lesson.code} | ${oneLine(lesson.message)} | 经验=${experienceId}`;
}

/** 教训同时落进 swarm store（archive 可见）与 cfg.knowledgeDir 指向的知识库。 */
function appendLessonLine(store: SwarmStore, knowledgeDir: string, line: string): void {
  if (!store.readLessons().includes(line)) store.appendLesson(line);
  const file = path.join(knowledgeDir, "lessons.md");
  const existing = existsSync(file)
    ? readFileSync(file, "utf8").split(/\r?\n/).map((item) => item.trim())
    : [];
  if (existing.includes(line)) return;
  mkdirSync(knowledgeDir, { recursive: true });
  appendFileSync(file, `${line}\n`, "utf8");
}

/** 能力插件 "knowledge-feedback"：实验失败回流知识库。 */
export function createKnowledgeFeedbackPlugin(cfg?: RuntimeConfig): CapabilityPlugin {
  const config = cfg ?? loadConfig();

  return {
    name: "knowledge-feedback",
    def: {
      service: "knowledge.feedback",
      methods: ["collect", "distill", "suggest"],
      description: "从真实运行失败中沉淀可复用经验与教训",
      dock: [
        {
          id: "lessons",
          title: "经验教训",
          kind: "list",
          source: "knowledge.feedback.collect",
          params: {},
          order: 40,
        },
      ],
    },
    provider: {
      async collect(...params: unknown[]): Promise<{ lessons: FailureLesson[] }> {
        const options = (params[0] ?? {}) as CollectOptions;
        const store = new SwarmStore(config.storeDir);
        return { lessons: collectLessons(store, config, options) };
      },

      async distill(...params: unknown[]): Promise<{ experience: Experience; lessonLine: string }> {
        const input = (params[0] ?? {}) as { runId?: unknown; lesson?: unknown };
        const runId = typeof input.runId === "string" ? input.runId : "";
        const lesson = asLesson(input.lesson);
        const store = new SwarmStore(config.storeDir);
        const run = requireRun(store, runId);
        if (lesson.runId !== "" && lesson.runId !== runId) {
          throw new RuntimeError(
            "INVALID_INPUT",
            `lesson.runId=${lesson.runId} 与 distill runId=${runId} 不一致`,
          );
        }
        const alignment = (() => {
          const latest = store.readAlignments(run.id).at(-1);
          return latest ? asAlignment(latest.alignment) : null;
        })();
        const goal =
          store.readTeams().find((team) => team.id === run.teamId)?.goal ??
          store.readPlan(run.planId, run.planVersion)?.objective ??
          run.id;
        const evidenceText = lesson.evidence.map(oneLine).filter(Boolean).join("；");
        const reflection =
          `运行 ${run.id}（阶段 ${lesson.stage}）${lesson.code}：${oneLine(lesson.message)}` +
          `${evidenceText ? `；证据：${evidenceText}` : ""}`;
        const experience = reflectFromRun({
          goal,
          teamId: run.teamId,
          verdict: lesson.code === "RUN_STOPPED" ? "partial" : "invalidated",
          score: scoreOf(run, alignment),
          summary: reflection,
          tags: [lesson.code, lesson.stage],
          artifactRefs: [...run.artifactRefs],
          intentVersion: run.intentVersion,
          planVersion: run.planVersion,
        });
        store.appendExperience(experience);
        const lessonLine = lessonLineOf(lesson, experience.id);
        appendLessonLine(store, config.knowledgeDir, lessonLine);
        return { experience, lessonLine };
      },

      async suggest(...params: unknown[]): Promise<{ items: SuggestItem[] }> {
        const input = (params[0] ?? {}) as { query?: unknown; limit?: unknown };
        const query = typeof input.query === "string" ? input.query.trim() : "";
        if (!query) throw new RuntimeError("INVALID_INPUT", "suggest 需要非空 query");
        const limit =
          typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit > 0
            ? Math.floor(input.limit)
            : 3;
        const store = new SwarmStore(config.storeDir);
        const items = retrieveExperiences(store, query, limit).map((exp) => ({
          id: exp.id,
          goal: exp.goal,
          verdict: exp.verdict,
          score: exp.score,
          reflection: exp.reflection,
          tags: exp.tags,
        }));
        return { items };
      },
    } as Provider,
  };
}

export default createKnowledgeFeedbackPlugin;
