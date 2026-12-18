import type { RuntimeConfig } from "../config.ts";
import { shortId } from "../shared/ids.ts";
import { redactText } from "./approval.ts";
import { evaluateBudget, type RunBudget } from "./run-budget.ts";
import { splitAssistantMessages } from "./thinking.ts";
import { RESEARCH_STAGES, RuntimeError } from "./types.ts";
import type {
  ProcessJob,
  ResearchArtifact,
  MetricEvidence,
  ResearchPlan,
  ResearchRun,
  ResearchRunStatus,
  ResearchStage,
  RunEvent,
  RunEventType,
  RunProgress,
  SessionMessage,
} from "./types.ts";
import type { SwarmStore } from "./store.ts";
import type { ProcessJobManager } from "../distributed/process-job.ts";

/** 阶段执行结果：未给出的字段沿用当前运行状态。 */
export interface StageOutcome {
  next?: ResearchStage;
  status?: ResearchRunStatus;
  operation?: string;
  progress?: RunProgress;
  artifacts?: ResearchArtifact[];
  metrics?: MetricEvidence[];
  error?: string;
  /** 该阶段产出的人工可读摘要，写入会话消息与事件。 */
  summary?: string;
}

/** 阶段处理器可用的运行时上下文。 */
export interface StageContext {
  run: ResearchRun;
  plan: ResearchPlan;
  store: SwarmStore;
  cfg: RuntimeConfig;
  jobs: ProcessJobManager;
  /** 执行阶段内可继续细分的操作，进度与事件随实际执行推进。 */
  step(operation: string, patch?: Partial<StageOutcome>): void;
  emit(type: RunEventType, payload: Record<string, unknown>): RunEvent;
  log(content: string, kind?: SessionMessage["kind"]): void;
  update(patch: Partial<ResearchRun>): ResearchRun;
  /** 登记产物并写入事件。 */
  register(artifact: Omit<ResearchArtifact, "id" | "createdAt"> & { id?: string }): ResearchArtifact;
  /** 等待作业进入终态；超时返回当前作业状态。 */
  waitForJob(jobId: string, opts?: { timeoutMs?: number; pollMs?: number }): Promise<ProcessJob>;
  /** 从最近检查点恢复后继续读取消息。 */
  pauseRequested(): boolean;
  stopRequested(): boolean;
}

export type StageHandler = (ctx: StageContext) => Promise<StageOutcome>;

/** 消息应用器：把新增用户消息落到意图/计划版本，由 agent-session 注册。 */
export type MessageApplier = (
  messages: SessionMessage[],
  ctx: { run: ResearchRun; plan: ResearchPlan; store: SwarmStore; cfg: RuntimeConfig },
) => Promise<{ intentVersion?: number; plan?: ResearchPlan; paused?: boolean } | void>;

const TERMINAL_JOB_STATUS: ProcessJob["status"][] = ["succeeded", "failed", "stopped", "paused", "unknown"];

/** 运行在重启后需要核对的活动态。 */
function drivable(status: ResearchRunStatus): boolean {
  return status === "queued" || status === "running" || status === "recovering";
}

/** 阶段推进：按 RESEARCH_STAGES 顺序前进，末段返回 null。 */
export function nextStage(stage: ResearchStage): ResearchStage | null {
  const index = RESEARCH_STAGES.indexOf(stage);
  if (index < 0 || index === RESEARCH_STAGES.length - 1) return null;
  return RESEARCH_STAGES[index + 1];
}

/** 新建一次运行记录。 */
export function createRunRecord(input: {
  teamId: string;
  sessionId: string;
  planId: string;
  planVersion: number;
  intentVersion: number;
  status?: ResearchRunStatus;
  stage?: ResearchStage;
  now?: string;
}): ResearchRun {
  const now = input.now ?? new Date().toISOString();
  return {
    id: shortId("run"),
    teamId: input.teamId,
    sessionId: input.sessionId,
    planId: input.planId,
    planVersion: input.planVersion,
    intentVersion: input.intentVersion,
    version: 1,
    status: input.status ?? "queued",
    stage: input.stage ?? "prepare",
    jobRefs: [],
    artifactRefs: [],
    lastAppliedMessageSequence: 0,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * 科研运行服务。
 *
 * - 启动立即返回句柄，阶段执行在后台推进；控制命令在每个阶段边界优先处理。
 * - 每次持久化状态/控制变更递增 version，调用方以 expectedVersion 提交控制。
 * - 阶段处理器由各插件注册；未注册的阶段只记录进度并推进。
 * - 暂停/终止调用实际作业适配器，状态以进程回执落定。
 */
export class ResearchRunService {
  private readonly store: SwarmStore;
  private readonly cfg: RuntimeConfig;
  private readonly jobs: ProcessJobManager;
  private readonly stages = new Map<ResearchStage, StageHandler>();
  private readonly waiting = new Set<string>();
  // 暂停后立即继续时，旧阶段的异步返回值不得覆盖新队列项。
  private readonly interrupted = new Set<string>();
  private readonly reattached = new Set<string>();
  private readonly maxActive = 2;
  private readonly drivers = new Map<string, Promise<void>>();
  private messageApplier: MessageApplier | null = null;
  private shutdownRequested = false;

  constructor(opts: { store: SwarmStore; cfg: RuntimeConfig; jobs: ProcessJobManager }) {
    this.store = opts.store;
    this.cfg = opts.cfg;
    this.jobs = opts.jobs;
  }

  /** 注册阶段处理器。 */
  registerStage(stage: ResearchStage, handler: StageHandler): void {
    this.stages.set(stage, handler);
  }

  /** 已注册阶段列表。 */
  registeredStages(): ResearchStage[] {
    return RESEARCH_STAGES.filter((stage) => this.stages.has(stage));
  }

  /** 注册消息应用器：新增消息在后续阶段执行前生效。 */
  onApplyMessages(applier: MessageApplier): void {
    this.messageApplier = applier;
  }

  /** 启动或重新挂接一个已批准计划的运行，立即返回句柄。 */
  start(input: {
    teamId: string;
    sessionId: string;
    planId: string;
    planVersion: number;
    intentVersion: number;
    run?: ResearchRun;
  }): ResearchRun {
    const existing = this.store.findRunByPlan(input.teamId, input.planId, input.planVersion);
    if (existing) {
      this.schedule(existing.id);
      return existing;
    }
    const run = input.run ?? createRunRecord(input);
    const created = this.store.createRun(run);
    this.schedule(created.id);
    return created;
  }

  queuePosition(runId: string): number | null {
    const index = [...this.waiting].indexOf(runId);
    return index < 0 ? null : index + 1;
  }

  /** 读取运行状态。 */
  get(runId: string): ResearchRun {
    const run = this.store.readRun(runId);
    if (!run) throw new RuntimeError("NOT_FOUND", `运行不存在：${runId}`);
    return run;
  }

  /** 会话内某运行的事件页。 */
  events(runId: string, opts: { afterSequence?: number; limit?: number } = {}): {
    events: RunEvent[];
    nextSequence: number;
    hasMore: boolean;
  } {
    const run = this.get(runId);
    return this.store.readRunEvents(run.sessionId, { ...opts, runId });
  }

  /**
   * 控制运行。pause 接受 queued/running，resume 接受 paused/blocked/stopped，
   * stop 接受活动态及 paused/blocked；重复同类请求返回当前状态。
   */
  async control(
    runId: string,
    action: "pause" | "resume" | "stop",
    expectedVersion: number,
  ): Promise<{ run: ResearchRun; acceptedAt: string }> {
    const acceptedAt = new Date().toISOString();
    const run = this.get(runId);
    if (run.version !== expectedVersion) {
      throw new RuntimeError("VERSION_CONFLICT", `运行版本冲突：期望 ${expectedVersion}，实际 ${run.version}`);
    }

    if (action === "pause") {
      if (run.status === "paused" || run.status === "pausing") return { run, acceptedAt };
      if (!["queued", "running", "recovering"].includes(run.status)) {
        throw new RuntimeError("INVALID_INPUT", `运行 ${runId} 当前状态 ${run.status} 不能暂停`);
      }
      this.waiting.delete(runId);
      if (this.drivers.has(runId)) this.interrupted.add(runId);
      const pausing = this.patch(run, { status: "pausing" }, { type: "run.control", payload: { action, status: "pausing" } });
      const paused = await this.settlePause(pausing);
      return { run: paused, acceptedAt };
    }

    if (action === "resume") {
      if (run.status === "queued" || run.status === "running" || run.status === "recovering") return { run, acceptedAt };
      if (!["paused", "blocked", "stopped"].includes(run.status)) {
        throw new RuntimeError("INVALID_INPUT", `运行 ${runId} 当前状态 ${run.status} 不能继续`);
      }
      const latestPlan = this.store.readPlans({ sessionId: run.sessionId }).sort((a,b) => b.version - a.version)[0];
      if (latestPlan && latestPlan.version > run.planVersion) {
        throw new RuntimeError("APPROVAL_REQUIRED", "研究方向已更新，请确认最新计划");
      }
      const queued = this.patch(
        run,
        { status: "queued", error: undefined },
        { type: "run.control", payload: { action, status: "queued" } },
      );
      this.schedule(queued.id);
      return { run: queued, acceptedAt };
    }

    if (run.status === "stopped" || run.status === "stopping") return { run, acceptedAt };
    if (["completed", "failed"].includes(run.status)) {
      throw new RuntimeError("INVALID_INPUT", `运行 ${runId} 已 ${run.status}，不能终止`);
    }
    this.waiting.delete(runId);
    if (this.drivers.has(runId)) this.interrupted.add(runId);
    const stopping = this.patch(run, { status: "stopping" }, { type: "run.control", payload: { action, status: "stopping" } });
    const stopped = await this.settleStop(stopping);
    return { run: stopped, acceptedAt };
  }

  /** 控制暂停：先让实际作业进入暂停，再把运行落到 paused。 */
  async settlePause(run: ResearchRun): Promise<ResearchRun> {
    for (const jobId of run.jobRefs) {
      const job = this.store.readJob(jobId);
      if (!job || job.status !== "running" || run.jobRefs.length === 0) continue;
      try {
        await this.jobs.pause(jobId);
      } catch {
        // 作业已退出时无需再次暂停
      }
    }
    const current = this.store.readRun(run.id) ?? run;
    return this.patch(current, { status: "paused" });
  }

  /** 控制终止：先停止实际作业，再把运行落到 stopped 并保留检查点。 */
  async settleStop(run: ResearchRun): Promise<ResearchRun> {
    for (const jobId of run.jobRefs) {
      const job = this.store.readJob(jobId);
      if (!job || ["succeeded", "failed", "stopped"].includes(job.status)) continue;
      try {
        const stopped = await this.jobs.stop(jobId);
        this.emit(run, "job.status", { jobId, status: stopped.status });
      } catch {
        // 作业已退出时无需再次停止
      }
    }
    const current = this.store.readRun(run.id) ?? run;
    return this.patch(current, { status: "stopped" });
  }

  /** 重启后核对活动运行：先进入 recovering，再按实际作业身份决定挂接或恢复。 */
  async recover(): Promise<ResearchRun[]> {
    const recovering: ResearchRun[] = [];
    const candidates = this.store.readRuns().filter(run => drivable(run.status))
      .sort((a,b) => Number(a.status === "queued") - Number(b.status === "queued") || a.createdAt.localeCompare(b.createdAt));
    for (const run of candidates) {
      const jobs = this.store.readJobs({ runId: run.id });
      const jobRefs = [...new Set([...run.jobRefs, ...jobs.map(job => job.id)])];
      let uncertain = false;
      for (const job of jobs) {
        if (!["running", "queued", "unknown", "checkpointing", "stopping"].includes(job.status)) continue;
        const probe = this.jobs.probe(job.id);
        this.emit(run, "job.status", { jobId: job.id, status: probe.job.status, verified: probe.verified });
        if (!probe.verified) uncertain = true;
        else this.reattached.add(job.id);
      }
      const status = uncertain ? "blocked" : run.status === "queued" ? "queued" : "recovering";
      const recovered = this.patch(run, { jobRefs, status, ...(uncertain ? { error: "作业状态待核实，请检查日志后继续" } : {}) },
        { type: "run.status", payload: { status } });
      recovering.push(recovered);
      if (!uncertain) this.schedule(run.id);
    }
    return recovering;
  }

  /** 等待全部后台驱动结束（测试与关闭流程使用）。 */
  async drain(): Promise<void> {
    while (this.drivers.size > 0) {
      await Promise.all([...this.drivers.values()]);
    }
  }

  /** 停止后台推进并等待实际作业退出。 */
  async shutdown(): Promise<void> {
    this.shutdownRequested = true;
    // 保留运行阶段；主动退出的子进程记为暂停，重启时只重做中断的实验。
    for (const job of this.store.readJobs({ status: "running" })) {
      if (this.drivers.has(job.runId)) await this.jobs.pause(job.id);
    }
    await this.drain();
  }

  // ---- 后台驱动 ----

  private schedule(runId: string): void {
    if (this.shutdownRequested) return;
    if (!drivable(this.get(runId).status) || (this.drivers.has(runId) && !this.interrupted.has(runId))) return;
    this.waiting.add(runId);
    this.pump();
  }

  private pump(): void {
    if (this.shutdownRequested) return;
    for (const id of this.waiting) {
      if (this.drivers.size >= this.maxActive) break;
      if (this.drivers.has(id)) continue;
      this.waiting.delete(id);
      const run = this.store.readRun(id);
      if (!run || !drivable(run.status)) continue;
      const driver = this.drive(id).catch(error => {
        if (this.interrupted.has(id)) return;
        const latest = this.store.readRun(id);
        if (latest && drivable(latest.status)) this.failRun(id, latest, redactText(String(error)));
      }).finally(() => {
        this.drivers.delete(id);
        this.interrupted.delete(id);
        this.pump();
      });
      this.drivers.set(id, driver);
    }
  }

  /** 失败落库：以最新版本写入，避免并发版本变化吞掉失败原因。 */
  private failRun(runId: string, fallback: ResearchRun, message: string): void {
    const latest = this.store.readRun(runId) ?? fallback;
    let failed: ResearchRun;
    try {
      failed = this.patch(latest, { status: "failed", error: message }, { type: "run.error", payload: { message } });
    } catch {
      failed = { ...latest, status: "failed", error: message, updatedAt: new Date().toISOString() };
      this.store.upsertRun(failed);
      this.emit(failed, "run.error", { message });
    }
    this.log(failed, `阶段 ${failed.stage} 执行失败：${message}`, "status");
  }

  private async drive(runId: string): Promise<void> {
    for (;;) {
      if (this.shutdownRequested) return;
      const run = this.store.readRun(runId);
      if (!run || !drivable(run.status)) return;

      // 阶段推进前检查预算：超限即暂停，把决定权交回队长
      if (run.status === "running") {
        const gate = this.checkBudget(run);
        if (gate !== null) return;
      }
      if (run.status === "queued" || run.status === "recovering") {
        this.patch(run, { status: "running" });
        continue;
      }

      await this.applyPendingMessages(run);
      const afterMessages = this.store.readRun(runId);
      if (this.interrupted.has(runId) || afterMessages?.status !== "running") return;

      const handler = this.stages.get(afterMessages.stage);
      if (!handler) {
        const message = `阶段 ${afterMessages.stage} 尚未接入执行能力`;
        const blocked = this.patch(afterMessages, { status: "blocked", error: message }, {
          type: "run.error",
          payload: { message },
        });
        this.log(blocked, message, "status");
        return;
      }

      const ctx = this.makeContext(afterMessages);
      let outcome: StageOutcome;
      try {
        outcome = await handler(ctx);
      } catch (error) {
        const message = redactText(error instanceof Error ? error.message : String(error));
        const latest = this.get(runId);
        if (this.interrupted.has(runId) || !drivable(latest.status) || this.shutdownRequested) return;
        if (error instanceof RuntimeError && error.code === "RESOURCE_UNAVAILABLE") {
          this.patch(latest, { status: "blocked", error: message }, { type: "run.error", payload: { message } });
          this.log(latest, message, "status");
        } else this.failRun(runId, afterMessages, message);
        return;
      }

      const beforeApply = this.store.readRun(runId);
      if (this.interrupted.has(runId) || beforeApply?.status !== "running" || this.shutdownRequested) return;

      if (outcome.error) {
        const blocked = this.patch(
          beforeApply,
          { status: "blocked", error: outcome.error, ...(outcome.progress ? { progress: outcome.progress } : {}) },
          { type: "run.error", payload: { message: outcome.error } },
        );
        this.log(blocked, outcome.summary ?? `阶段 ${blocked.stage} 需要处理：${outcome.error}`, "status");
        return;
      }

      this.applyOutcome(beforeApply, outcome);
      if (outcome.summary) this.log(this.store.readRun(runId) ?? beforeApply, outcome.summary, "assistant");
    }
  }

  /** 预算检查：超限时暂停运行、写事件与看板发现项，返回超限原因。 */
  private checkBudget(run: ResearchRun): string | null {
    const usage = this.store.readRunUsage(run.teamId);
    const state = evaluateBudget(usage, run.budget);
    if (!state.exceeded) return null;

    const message = `预算超限：${state.reason}；请在会话中调整预算后继续（swarm.run.control budget / resume）`;
    const paused = this.patch(
      run,
      { status: "paused", error: message },
      { type: "budget.exceeded", payload: { spentSteps: state.spentSteps, maxSteps: state.maxSteps, spentTokens: state.spentTokens, maxTokens: state.maxTokens } },
    );
    this.log(paused, message, "status");

    // 看板：给当前在办任务留下发现项，供队长决策与修复轮使用
    try {
      const board = this.store.readTeamBoard(run.teamId);
      const active = board?.tasks.find((task) => task.status === "claimed" || task.status === "in_progress");
      if (board && active) {
        active.findings = [
          ...(active.findings ?? []),
          { id: `B${(active.findings?.length ?? 0) + 1}`, severity: "high", problem: message, requiredFix: "调整预算或缩小范围后继续" },
        ];
        board.updatedAt = Date.now();
        this.store.upsertTeamBoard(board);
      }
    } catch {
      // 看板写入失败不影响暂停语义
    }
    return message;
  }

  /** 调整运行预算：只在运行存在时生效，恢复需另行 resume。 */
  setBudget(runId: string, budget: RunBudget, expectedVersion: number): ResearchRun {
    const run = this.get(runId);
    if (run.version !== expectedVersion) {
      throw new RuntimeError("VERSION_CONFLICT", `运行版本冲突：期望 ${expectedVersion}，实际 ${run.version}`);
    }
    return this.patch(run, { budget }, { type: "run.control", payload: { action: "budget", budget } });
  }

  private applyOutcome(run: ResearchRun, outcome: StageOutcome): void {
    if (outcome.status && outcome.status !== run.status) {
      this.patch(run, { status: outcome.status }, { type: "run.status", payload: { status: outcome.status } });
    }
    const current = this.store.readRun(run.id) ?? run;
    if (outcome.next && outcome.next !== current.stage) {
      this.patch(current, { stage: outcome.next }, { type: "run.stage", payload: { stage: outcome.next } });
    }
    const afterStage = this.store.readRun(run.id) ?? current;
    if (outcome.operation !== undefined || outcome.progress || outcome.next) {
      this.patch(afterStage, {
        ...(outcome.operation === undefined ? {} : { activeOperation: outcome.operation }),
        progress: outcome.progress ?? this.stageProgress(afterStage),
      });
    }
    // 阶段处理器可能已通过 ctx.register / 评估调用落库，这里只补登记缺失项，避免重复事件与重复证据
    if (outcome.artifacts) {
      for (const artifact of outcome.artifacts) {
        if (this.store.readArtifact(artifact.id)) continue;
        const registered = this.store.registerArtifact(artifact);
        const owner = this.store.readRun(run.id);
        if (owner && !owner.artifactRefs.includes(registered.id)) {
          this.patch(owner, { artifactRefs: [...owner.artifactRefs, registered.id] });
        }
        this.emit(registered.runId ? (this.store.readRun(registered.runId) ?? afterStage) : afterStage, "artifact", {
          artifactId: registered.id,
          kind: registered.kind,
          relativePath: registered.relativePath,
        });
      }
    }
    if (outcome.metrics) {
      const existing = new Set(this.store.readMetrics({ runId: run.id }).map((metric) => metric.id));
      for (const metric of outcome.metrics) {
        if (existing.has(metric.id)) continue;
        this.store.appendMetric(metric);
      }
    }
  }

  /** 阶段完成后的进度：按已推进阶段数记录。 */
  private stageProgress(run: ResearchRun): RunProgress {
    const completed = Math.max(1, RESEARCH_STAGES.indexOf(run.stage) + 1);
    return { completed, total: RESEARCH_STAGES.length, unit: "stage" };
  }

  private async applyPendingMessages(run: ResearchRun): Promise<void> {
    const page = this.store.readMessages(run.sessionId, {
      afterSequence: run.lastAppliedMessageSequence,
      limit: 500,
    });
    const userMessages = page.messages.filter((message) => message.kind === "user");
    const cursor = page.messages.length > 0 ? page.messages[page.messages.length - 1].sequence : run.lastAppliedMessageSequence;
    if (cursor === run.lastAppliedMessageSequence) return;
    const current = this.store.readRun(run.id) ?? run;
    if (userMessages.length === 0 || !this.messageApplier) {
      this.patch(current, { lastAppliedMessageSequence: cursor });
      return;
    }
    const plan = this.store.readPlan(current.planId, current.planVersion);
    if (!plan) {
      this.patch(current, { lastAppliedMessageSequence: cursor });
      return;
    }
    const result = await this.messageApplier(userMessages, { run: current, plan, store: this.store, cfg: this.cfg });
    const latest = this.store.readRun(run.id) ?? current;
    this.patch(latest, {
      lastAppliedMessageSequence: cursor,
      ...(result?.plan && result.plan.version !== run.planVersion && drivable(latest.status)
        ? { status: "blocked" as const, error: "研究计划已变更，等待审批" }
        : {}),
    });
    this.emit(this.store.readRun(run.id) ?? latest, "run.progress", { appliedMessages: userMessages.length, cursor });
  }

  private makeContext(run: ResearchRun): StageContext {
    const plan = this.store.readPlan(run.planId, run.planVersion);
    if (!plan) throw new RuntimeError("NOT_FOUND", `计划不存在：${run.planId} v${run.planVersion}`);
    const service = this;
    return {
      run,
      plan,
      store: this.store,
      cfg: this.cfg,
      jobs: this.jobs,
      step(operation, patch) {
        const current = service.store.readRun(run.id) ?? run;
        const updated = service.patch(current, {
          activeOperation: operation,
          ...(patch?.progress === undefined ? {} : { progress: patch.progress }),
        });
        service.emit(updated, "run.progress", {
          operation,
          ...(patch?.progress === undefined ? {} : { ...patch.progress }),
        });
      },
      emit(type, payload) {
        const current = service.store.readRun(run.id) ?? run;
        return service.emit(current, type, payload);
      },
      log(content, kind = "status") {
        service.log(service.store.readRun(run.id) ?? run, content, kind);
      },
      update(patch) {
        return service.patch(service.store.readRun(run.id) ?? run, patch);
      },
      register(artifact) {
        const registered = service.store.registerArtifact({
          ...artifact,
          id: artifact.id ?? shortId("art"),
          createdAt: new Date().toISOString(),
        });
        // 运行记录同步产物引用，供 swarm.run.get 与三个入口读取同一份清单
        const current = service.store.readRun(run.id);
        if (current && !current.artifactRefs.includes(registered.id)) {
          service.patch(current, { artifactRefs: [...current.artifactRefs, registered.id] });
        }
        service.emit(service.store.readRun(run.id) ?? run, "artifact", {
          artifactId: registered.id,
          kind: registered.kind,
          relativePath: registered.relativePath,
        });
        return registered;
      },
      async waitForJob(jobId, opts = {}) {
        const timeoutMs = opts.timeoutMs ?? 600_000;
        const pollMs = opts.pollMs ?? 200;
        const deadline = Date.now() + timeoutMs;
        let nextProbe = Date.now() + 1500;
        for (;;) {
          const job = service.store.readJob(jobId);
          if (!job) throw new RuntimeError("NOT_FOUND", `作业不存在：${jobId}`);
          if (TERMINAL_JOB_STATUS.includes(job.status)) {
            service.reattached.delete(jobId);
            return job;
          }
          if (service.reattached.has(jobId) && Date.now() >= nextProbe) {
            nextProbe = Date.now() + 1500;
            const probe = service.jobs.probe(jobId);
            if (!probe.verified) {
              service.reattached.delete(jobId);
              return probe.job;
            }
          }
          if (Date.now() > deadline || service.shutdownRequested) return job;
          await new Promise((resolve) => setTimeout(resolve, pollMs));
        }
      },
      pauseRequested() {
        if (service.shutdownRequested || service.interrupted.has(run.id)) return true;
        const current = service.store.readRun(run.id);
        return current?.status === "pausing" || current?.status === "paused";
      },
      stopRequested() {
        const current = service.store.readRun(run.id);
        return current?.status === "stopping" || current?.status === "stopped";
      },
    };
  }

  // ---- 持久化 ----

  /** 状态/控制变更：版本递增并写入事件。 */
  private patch(run: ResearchRun, patch: Partial<ResearchRun>, event?: { type: RunEventType; payload: Record<string, unknown> }): ResearchRun {
    const updated = this.store.updateRun(run.id, run.version, (current) => ({ ...current, ...patch }));
    if (event) this.emit(updated, event.type, event.payload);
    return updated;
  }

  private emit(run: ResearchRun, type: RunEventType, payload: Record<string, unknown>): RunEvent {
    return this.store.appendRunEvent({
      sessionId: run.sessionId,
      teamId: run.teamId,
      runId: run.id,
      type,
      payload,
    });
  }

  private log(run: ResearchRun, content: string, kind: SessionMessage["kind"]): void {
    for (const part of splitAssistantMessages(kind, content)) {
      this.store.appendMessage({
        id: shortId("msg"),
        sessionId: run.sessionId,
        kind: part.kind,
        content: redactText(part.content),
        receivedAt: new Date().toISOString(),
        appliedIntentVersion: run.intentVersion,
      });
    }
  }
}
