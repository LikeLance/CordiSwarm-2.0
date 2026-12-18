import { existsSync, statSync } from "node:fs";
import type { RuntimeConfig } from "../config.ts";
import type { CapabilityPlugin, Provider } from "../capabilities/types.ts";
import { ProcessJobManager } from "../distributed/process-job.ts";
import { redactText } from "../swarm/approval.ts";
import { SwarmStore } from "../swarm/store.ts";
import { RuntimeError } from "../swarm/types.ts";
import type { ProcessJob, ProcessJobStatus } from "../swarm/types.ts";

/** 作业列表与详情条目：取自 store 的作业记录与真实日志文件。 */
export interface JobSummary {
  id: string;
  kind: "experiment" | "process";
  label: string;
  status: ProcessJobStatus;
  sessionId: string;
  startedAt: string;
  finishedAt?: string;
  outputBytes: number;
  exitCode?: number;
}

/** 作业日志的一页：nextOffset 为下一次增量读取的游标。 */
export interface JobLogPage {
  content: string;
  nextOffset: number;
  hasMore: boolean;
  bytes: number;
}

/** 作业状态全集，供 list 的 status 过滤校验。 */
const JOB_STATUSES: readonly ProcessJobStatus[] = [
  "queued",
  "running",
  "checkpointing",
  "paused",
  "stopping",
  "stopped",
  "succeeded",
  "failed",
  "unknown",
];

/** 已落定状态：进程回执或控制回执确认后的静止状态。 */
const SETTLED_STATUSES: ReadonlySet<ProcessJobStatus> = new Set([
  "paused",
  "stopped",
  "succeeded",
  "failed",
  "unknown",
]);

const LIST_LIMIT_DEFAULT = 100;
const LIST_LIMIT_MAX = 500;
const WAIT_TIMEOUT_DEFAULT = 30_000;
const WAIT_TIMEOUT_MAX = 600_000;
const WAIT_POLL_MS = 100;

/** 列表条数归一化：缺失或非法取默认值，并按上限截断。 */
function positiveLimit(value: unknown, fallback: number, max: number): number {
  const parsed = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(1, Math.min(parsed, max));
}

/** 方法参数：统一为对象参数，未传视为空对象。 */
function options(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new RuntimeError("INVALID_INPUT", "jobs.console 方法参数必须是对象");
  }
  return value as Record<string, unknown>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 作业与终端面板能力 "jobs"：复用 ProcessJobManager 与 store 的作业模型。
 *
 * - 列表与详情读 store 的作业记录，会话归属由 runId 对应的科研运行解析。
 * - 日志按字节偏移读取真实作业日志文件，nextOffset 作为增量游标。
 * - 终止与等待都以实际进程状态为准；作业不存在按 NOT_FOUND 拒绝。
 */
export function createJobsPlugin(cfg: RuntimeConfig): CapabilityPlugin {
  const store = new SwarmStore(cfg.storeDir);
  const jobs = new ProcessJobManager({ store, cfg });

  /** 作业记录：不存在按 NOT_FOUND 拒绝。 */
  const requireJob = (jobId: unknown): ProcessJob => {
    if (typeof jobId !== "string" || jobId.trim() === "") {
      throw new RuntimeError("INVALID_INPUT", "jobs.console 需要非空 jobId");
    }
    const job = store.readJob(jobId.trim());
    if (!job) throw new RuntimeError("NOT_FOUND", `作业不存在：${jobId}`);
    return job;
  };

  /** 会话归属解析：runId 对应的科研运行；无运行记录的直接作业回落为 runId。 */
  const sessionResolver = (): ((runId: string) => string) => {
    const byRun = new Map(store.readRuns().map((run) => [run.id, run.sessionId]));
    return (runId: string): string => byRun.get(runId) ?? runId;
  };

  /** 真实日志文件字节数：文件缺失为 0。 */
  const logBytes = (jobId: string): number => {
    const file = store.jobLogPath(jobId);
    return existsSync(file) ? statSync(file).size : 0;
  };

  const summarize = (job: ProcessJob, sessionOf: (runId: string) => string): JobSummary => ({
    id: job.id,
    kind: job.experimentId === undefined ? "process" : "experiment",
    label: redactText([job.executable, ...job.args].join(" ").trim()),
    status: job.status,
    sessionId: sessionOf(job.runId),
    startedAt: job.startedAt,
    ...(SETTLED_STATUSES.has(job.status) ? { finishedAt: job.updatedAt } : {}),
    outputBytes: logBytes(job.id),
    ...(typeof job.exitCode === "number" ? { exitCode: job.exitCode } : {}),
  });

  const readPage = (opts: Record<string, unknown>): JobLogPage => {
    const job = requireJob(opts.jobId);
    const page = jobs.readLog(job.id, {
      ...(typeof opts.offset === "number" ? { offset: opts.offset } : {}),
      ...(typeof opts.limit === "number" ? { limit: opts.limit } : {}),
    });
    return { content: page.text, nextOffset: page.nextOffset, hasMore: page.hasMore, bytes: page.totalBytes };
  };

  const provider: Provider = {
    /** 作业列表：按会话与状态过滤，按启动时间倒序截断。 */
    list: (...params: unknown[]): { jobs: JobSummary[] } => {
      const opts = options(params[0]);
      const status = opts.status;
      if (status !== undefined && !JOB_STATUSES.includes(status as ProcessJobStatus)) {
        throw new RuntimeError("INVALID_INPUT", `jobs.console.list 的 status 非法：${String(status)}`);
      }
      const sessionId = typeof opts.sessionId === "string" && opts.sessionId.trim() !== "" ? opts.sessionId.trim() : undefined;
      const limit = positiveLimit(opts.limit, LIST_LIMIT_DEFAULT, LIST_LIMIT_MAX);
      const sessionOf = sessionResolver();
      return {
        jobs: store
          .readJobs(status === undefined ? {} : { status: status as ProcessJobStatus })
          .map((job) => summarize(job, sessionOf))
          .filter((row) => sessionId === undefined || row.sessionId === sessionId)
          .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.id.localeCompare(b.id))
          .slice(0, limit),
      };
    },

    /** 作业详情：不存在按 NOT_FOUND 拒绝。 */
    get: (...params: unknown[]): { job: JobSummary } => ({
      job: summarize(requireJob(options(params[0]).jobId), sessionResolver()),
    }),

    /** 日志增量读：offset 为字节游标，nextOffset 供下一次读取。 */
    read: (...params: unknown[]): JobLogPage => readPage(options(params[0])),

    /** 终止作业：进程实际存活才发起终止，已完成或已落定的作业返回 false。 */
    kill: async (...params: unknown[]): Promise<{ killed: boolean }> => {
      const job = requireJob(options(params[0]).jobId);
      if (SETTLED_STATUSES.has(job.status)) return { killed: false };
      const alive = jobs.probe(job.id).alive;
      const stopped = await jobs.stop(job.id);
      return { killed: alive && stopped.status === "stopped" };
    },

    /** 等待作业落定：轮询真实状态直到终态或超时。 */
    wait: async (...params: unknown[]): Promise<{ status: ProcessJobStatus; timedOut: boolean }> => {
      const opts = options(params[0]);
      const job = requireJob(opts.jobId);
      const timeoutMs =
        typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs)
          ? Math.max(0, Math.min(Math.floor(opts.timeoutMs), WAIT_TIMEOUT_MAX))
          : WAIT_TIMEOUT_DEFAULT;
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const current = store.readJob(job.id);
        if (!current) throw new RuntimeError("NOT_FOUND", `作业不存在：${job.id}`);
        if (SETTLED_STATUSES.has(current.status)) return { status: current.status, timedOut: false };
        if (Date.now() >= deadline) return { status: current.status, timedOut: true };
        await sleep(Math.min(WAIT_POLL_MS, Math.max(0, deadline - Date.now())));
      }
    },

    /** 终端跟随：返回与 read 同形的日志页。 */
    follow: (...params: unknown[]): JobLogPage => readPage(options(params[0])),
  };

  return {
    name: "jobs",
    def: {
      service: "jobs.console",
      methods: ["list", "get", "read", "kill", "wait", "follow"],
      description: "作业与终端面板：作业列表、详情、日志增量读取、终止与等待",
      dock: [
        {
          id: "jobs",
          title: "作业",
          kind: "list",
          source: "jobs.console.list",
          params: { sessionId: "$session" },
          order: 30,
        },
      ],
    },
    panel: {
      title: "作业与终端",
      description: "真实子进程作业的状态、日志与终止",
      kind: "summary",
      source: "jobs.console.list",
    },
    provider,
  };
}

export default createJobsPlugin;
