import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { JobHostConfig, RuntimeConfig } from "../config.ts";
import { shortId } from "../shared/ids.ts";
import { redactText } from "../swarm/approval.ts";
import { RuntimeError } from "../swarm/types.ts";
import type { ProcessJob, ProcessJobStatus } from "../swarm/types.ts";
import type { SwarmStore } from "../swarm/store.ts";

/** 启动一个参数化作业的请求。 */
export interface ProcessJobSpec {
  runId: string;
  experimentId?: string;
  hostId?: string;
  executable: string;
  args?: string[];
  env?: Record<string, string>;
  /** 启动幂等键：同一键只对应一个实际作业。 */
  startKey: string;
  jobId?: string;
  checkpointRef?: string;
  /** 覆盖主机默认工作目录（须落在主机工作区根内）。 */
  workspacePath?: string;
}

/** 作业身份探测结果。 */
export interface JobProbe {
  job: ProcessJob;
  alive: boolean;
  /** 启动标记与进程都核对成功。 */
  verified: boolean;
  detail: string;
}

/** 作业日志的一页。 */
export interface JobLogPage {
  text: string;
  offset: number;
  nextOffset: number;
  totalBytes: number;
  hasMore: boolean;
}

const LOG_PAGE_DEFAULT = 64 * 1024;
const LOG_PAGE_MAX = 1024 * 1024;
const STOP_GRACE_MS = 5000;

function shellQuote(value: string): string {
  return "\'" + value.replace(/\'/g, "\'\\\'\'" ) + "\'";
}

/** 远程作业命令构造器：创建工作目录、写入远端身份并 exec 用户命令。 */
export function buildRemoteCommand(input: { executable: string; args: string[]; workspacePath: string; marker: string }): string {
  const command = [shellQuote(input.executable), ...input.args.map(shellQuote)].join(" ");
  return [
    `mkdir -p ${shellQuote(input.workspacePath)}`,
    `cd ${shellQuote(input.workspacePath)}`,
    `printf '[identity] ${input.marker} pid=%s\n' \"$$\"`,
    `exec ${command}`,
  ].join(" && ");
}

/** 进程是否存活（信号 0 探测）。 */
function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 进程作业适配器。
 *
 * - 参数化命令在配置主机的隔离工作目录内执行；本机直接 spawn，远程主机经 ssh 执行。
 * - 启动前写入启动意图与幂等键，启动后写入含启动标记的日志行作为进程身份。
 * - 日志流按行写入文件；暂停/终止先进入过渡状态，再按实际进程回执落终态。
 * - 身份探测失败时保留 unknown，交由上层核对后决定挂起或恢复。
 */
export class ProcessJobManager {
  private readonly store: SwarmStore;
  private readonly cfg: RuntimeConfig;
  private readonly children = new Map<string, ChildProcess>();

  constructor(opts: { store: SwarmStore; cfg: RuntimeConfig }) {
    this.store = opts.store;
    this.cfg = opts.cfg;
  }

  /** 配置主机列表。 */
  hosts(): JobHostConfig[] {
    return this.cfg.hosts;
  }

  /** 选择执行主机：显式指定时按 id 查找，否则取可用槽位最多者。 */
  selectHost(hostId?: string): JobHostConfig {
    const hosts = this.cfg.hosts;
    if (hosts.length === 0) throw new RuntimeError("RESOURCE_UNAVAILABLE", "未配置任何作业主机");
    if (hostId) {
      const matched = hosts.find((host) => host.id === hostId);
      if (!matched) throw new RuntimeError("RESOURCE_UNAVAILABLE", `未配置作业主机：${hostId}`);
      return matched;
    }
    return [...hosts]
      .map((host) => ({ host, free: host.maxConcurrentJobs - this.activeCount(host.id) }))
      .sort((a, b) => b.free - a.free || a.host.id.localeCompare(b.host.id))[0].host;
  }

  /** 主机按实际容量排队：槽位用尽时拒绝启动。 */
  assertCapacity(host: JobHostConfig): void {
    if (this.activeCount(host.id) >= host.maxConcurrentJobs) {
      throw new RuntimeError("RESOURCE_UNAVAILABLE", `主机 ${host.id} 已达并行作业上限 ${host.maxConcurrentJobs}`);
    }
  }

  /** 主机上仍在活动的作业数。 */
  activeCount(hostId: string): number {
    return this.store
      .readJobs()
      .filter((job) => job.hostId === hostId)
      .filter((job) => ["queued", "running", "checkpointing", "stopping"].includes(job.status)).length;
  }

  /** 启动作业；相同 startKey 已存在时返回该作业而不重复启动。 */
  async start(spec: ProcessJobSpec): Promise<ProcessJob> {
    const existing = this.store.readJobs({ startKey: spec.startKey })[0];
    if (existing) return existing;
    const host = this.selectHost(spec.hostId);
    const workspacePath = this.resolveWorkspace(host, spec.workspacePath ?? spec.runId);
    this.assertCapacity(host);
    if (host.kind === "local") mkdirSync(workspacePath, { recursive: true });
    const now = new Date().toISOString();
    const job: ProcessJob = {
      id: spec.jobId ?? shortId("job"),
      runId: spec.runId,
      ...(spec.experimentId === undefined ? {} : { experimentId: spec.experimentId }),
      hostId: host.id,
      workspacePath,
      executable: spec.executable,
      args: spec.args ?? [],
      processIdentity: "",
      status: "queued",
      startKey: spec.startKey,
      ...(spec.checkpointRef === undefined ? {} : { checkpointRef: spec.checkpointRef }),
      logRefs: [],
      startedAt: now,
      heartbeatAt: now,
      updatedAt: now,
    };
    job.logRefs = [path.relative(this.store.dir, this.store.jobLogPath(job.id)).replace(/\\/g, "/")];
    this.store.upsertJob(job);
    return this.launch(job, host, spec);
  }

  /** 按作业 ID 重新挂接：核对身份后返回实际状态，不重复启动。 */
  attach(jobId: string): ProcessJob {
    const job = this.store.readJob(jobId);
    if (!job) throw new RuntimeError("NOT_FOUND", `作业不存在：${jobId}`);
    const probe = this.probe(jobId);
    return probe.job;
  }

  /** 探测作业身份与状态；无法核对的运行期作业进入 unknown。 */
  probe(jobId: string): JobProbe {
    const job = this.store.readJob(jobId);
    if (!job) throw new RuntimeError("NOT_FOUND", `作业不存在：${jobId}`);
    const [hostId, pidText, ...markerParts] = job.processIdentity.split(":");
    const pid = Number(pidText);
    const marker = markerParts.join(":");
    const logFile = this.store.jobLogPath(job.id);
    const logText = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
    const markerSeen = marker.length > 0 && logText.includes(`[identity] ${marker}`);
    const host = this.cfg.hosts.find((item) => item.id === job.hostId);
    const remote = host?.kind === "remote" && host.sshTarget !== "";
    let alive = false;
    let remoteMarkerSeen = false;
    if (remote && pid > 0) {
      const probe = runCommandSync({
        executable: "ssh",
        args: ["-o", "BatchMode=yes", host.sshTarget, "--", "sh", "-lc", `kill -0 ${pid} && printf '[identity] ${marker}\n'`],
        timeoutMs: 5000,
      });
      alive = probe.ok;
      remoteMarkerSeen = probe.stdout.includes(`[identity] ${marker}`);
    } else {
      const child = this.children.get(job.id);
      alive = child && child.pid === pid
        ? child.exitCode === null && !child.killed && isProcessAlive(pid)
        : isProcessAlive(pid);
    }
    const verified = alive && (remote ? remoteMarkerSeen : markerSeen) && hostId === job.hostId;

    if (!verified && ["running", "stopping", "checkpointing"].includes(job.status)) {
      const updated =
        job.status === "stopping"
          ? this.update(job, { status: "stopped", error: "进程身份无法核对，已按停止处理" })
          : this.update(job, { status: "unknown", error: "进程身份无法核对，等待人工或恢复核对" });
      return { job: updated, alive, verified, detail: "identity-mismatch" };
    }
    if (verified && job.status === "unknown") {
      const updated = this.update(job, { status: "running", error: undefined });
      return { job: updated, alive, verified, detail: "reattached" };
    }
    return { job, alive, verified, detail: verified ? "ok" : "not-alive" };
  }

  /** 读取作业日志的一页（默认 64 KiB，最大 1 MiB）。 */
  readLog(jobId: string, opts: { offset?: number; limit?: number } = {}): JobLogPage {
    const job = this.store.readJob(jobId);
    if (!job) throw new RuntimeError("NOT_FOUND", `作业不存在：${jobId}`);
    const file = this.store.jobLogPath(jobId);
    const totalBytes = existsSync(file) ? statSync(file).size : 0;
    const offset = Math.max(0, Math.min(Math.floor(opts.offset ?? 0), totalBytes));
    const limit = Math.max(1, Math.min(Math.floor(opts.limit ?? LOG_PAGE_DEFAULT), LOG_PAGE_MAX));
    if (!existsSync(file)) return { text: "", offset, nextOffset: offset, totalBytes: 0, hasMore: false };
    const buffer = readFileSync(file);
    const slice = buffer.subarray(offset, offset + limit);
    return {
      text: slice.toString("utf8"),
      offset,
      nextOffset: offset + slice.length,
      totalBytes,
      hasMore: offset + slice.length < totalBytes,
    };
  }

  /** 记录检查点引用。 */
  markCheckpoint(jobId: string, checkpointRef: string): ProcessJob {
    const job = this.store.readJob(jobId);
    if (!job) throw new RuntimeError("NOT_FOUND", `作业不存在：${jobId}`);
    return this.update(job, { checkpointRef });
  }

  /** 暂停：先进入 checkpointing，按实际进程退出确认后落到 paused。 */
  async pause(jobId: string): Promise<ProcessJob> {
    const job = this.store.readJob(jobId);
    if (!job) throw new RuntimeError("NOT_FOUND", `作业不存在：${jobId}`);
    if (job.status === "paused") return job;
    if (!["running", "unknown"].includes(job.status)) {
      throw new RuntimeError("INVALID_INPUT", `作业 ${jobId} 当前状态 ${job.status} 不能暂停`);
    }
    const transitional = this.update(job, { status: "checkpointing", error: undefined });
    const exited = await this.terminate(jobId, transitional);
    return this.update(exited, { status: exited.status === "unknown" ? "unknown" : "paused" });
  }

  /** 终止：先进入 stopping，按实际进程退出确认后落到 stopped。 */
  async stop(jobId: string): Promise<ProcessJob> {
    const job = this.store.readJob(jobId);
    if (!job) throw new RuntimeError("NOT_FOUND", `作业不存在：${jobId}`);
    if (job.status === "stopped") return job;
    if (["succeeded", "failed"].includes(job.status)) return job;
    const transitional = this.update(job, { status: "stopping" });
    const exited = await this.terminate(jobId, transitional);
    return this.update(exited, { status: exited.status === "unknown" ? "unknown" : "stopped" });
  }

  /** 从检查点恢复：沿用同一作业记录启动新的实际进程。 */
  async resume(jobId: string, opts: { args?: string[]; checkpointRef?: string } = {}): Promise<ProcessJob> {
    const job = this.store.readJob(jobId);
    if (!job) throw new RuntimeError("NOT_FOUND", `作业不存在：${jobId}`);
    if (["running", "queued"].includes(job.status)) return job;
    const tracked = this.children.get(jobId);
    if (tracked && tracked.exitCode === null && !tracked.killed) return job;
    if (tracked) this.children.delete(jobId);
    const host = this.selectHost(job.hostId);
    this.assertCapacity(host);
    const resumed: ProcessJob = {
      ...job,
      status: "queued",
      args: opts.args ?? job.args,
      ...(opts.checkpointRef === undefined ? {} : { checkpointRef: opts.checkpointRef }),
      error: undefined,
    };
    this.store.upsertJob(resumed);
    return this.launch(resumed, host, {
      runId: job.runId,
      executable: job.executable,
      args: resumed.args,
      startKey: job.startKey,
    });
  }

  /** 停止所有由本进程托管的作业（Runtime 关闭时使用，不做状态迁移）。 */
  async shutdown(): Promise<void> {
    const entries = [...this.children.entries()];
    await Promise.all(entries.map(async ([jobId, child]) => {
      const pid = child.pid ?? 0;
      if (!isProcessAlive(pid)) {
        this.children.delete(jobId);
        return;
      }
      // 等待 exit 回调完成落盘后再释放工作区目录。
      const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
      child.kill("SIGTERM");
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && isProcessAlive(pid)) await sleep(50);
      if (isProcessAlive(pid)) {
        child.kill("SIGKILL");
        const killDeadline = Date.now() + 2000;
        while (Date.now() < killDeadline && isProcessAlive(pid)) await sleep(50);
      }
      if (!isProcessAlive(pid)) await closed;
      this.children.delete(jobId);
    }));
  }

  // ---- 内部实现 ----

  private resolveWorkspace(host: JobHostConfig, segment: string): string {
    const root = path.resolve(host.workspaceRoot);
    const target = path.resolve(root, segment);
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new RuntimeError("ACCESS_DENIED", `作业工作目录越界：${segment}`);
    }
    return target;
  }

  private launch(job: ProcessJob, host: JobHostConfig, spec: ProcessJobSpec): ProcessJob {
    const logFile = this.store.jobLogPath(job.id);
    mkdirSync(path.dirname(logFile), { recursive: true });
    const marker = `${job.id}-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
    const remote = host.kind === "remote" && host.sshTarget !== "";
    const command = remote ? "ssh" : job.executable;
    const commandArgs = remote
      ? ["-o", "BatchMode=yes", host.sshTarget, "--", "sh", "-lc", buildRemoteCommand({ executable: job.executable, args: job.args, workspacePath: job.workspacePath, marker })]
      : [...job.args];

    this.appendLog(logFile, `[identity] ${marker}`);
    this.appendLog(logFile, `[start] ${redactText(job.executable)} ${redactText(job.args.join(" "))}`);

    const child = spawn(command, commandArgs, {
      cwd: remote ? undefined : job.workspacePath,
      env: { ...process.env, ...(spec.env ?? {}) },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const identity = `${host.id}:${child.pid ?? 0}:${marker}`;
    this.children.set(job.id, child);
    const started = this.update(job, { status: "running", processIdentity: identity, error: undefined });
    this.appendLog(logFile, `[identity] ${marker} pid=${child.pid ?? 0}`);

    const pipe = (stream: "stdout" | "stderr") => (chunk: Buffer): void => {
      const text = chunk.toString("utf8");
      for (const line of text.split(/\r?\n/)) {
        if (line.trim().length === 0) continue;
        const remoteIdentity = remote ? line.match(new RegExp(`^\\[identity\\] ${marker} pid=(\\d+)$`)) : null;
        if (remoteIdentity?.[1]) {
          const current = this.store.readJob(job.id) ?? job;
          this.update(current, { processIdentity: `${host.id}:${remoteIdentity[1]}:${marker}` });
        }
        this.appendLog(logFile, `[${stream}] ${redactText(line)}`);
      }
      this.heartbeat(job.id);
    };
    child.stdout?.on("data", pipe("stdout"));
    child.stderr?.on("data", pipe("stderr"));

    child.on("error", (error) => {
      this.appendLog(logFile, `[error] ${redactText(error.message)}`);
      this.children.delete(job.id);
      const current = this.store.readJob(job.id);
      if (current && ["running", "queued", "checkpointing", "stopping"].includes(current.status)) {
        this.update(current, { status: "failed", error: redactText(error.message) });
      }
    });

    child.on("exit", (code, signal) => {
      this.children.delete(job.id);
      this.appendLog(logFile, `[exit] code=${code ?? "null"} signal=${signal ?? "null"}`);
      const current = this.store.readJob(job.id);
      if (!current) return;
      const exitCode = typeof code === "number" ? code : null;
      const next: ProcessJobStatus =
        current.status === "stopping"
          ? "stopped"
          : current.status === "checkpointing"
            ? "paused"
            : code === 0
              ? "succeeded"
              : "failed";
      this.update(current, {
        status: next,
        exitCode,
        ...(next === "failed" ? { error: `进程退出码 ${exitCode ?? "null"}` } : {}),
      });
    });

    return started;
  }

  /** 终止实际进程：先 SIGTERM，宽限期后 SIGKILL，以进程真实存活状态作为回执。 */
  private async terminate(jobId: string, job: ProcessJob | undefined, graceMs = STOP_GRACE_MS): Promise<ProcessJob> {
    if (!job) throw new RuntimeError("NOT_FOUND", `作业不存在：${jobId}`);
    const child = this.children.get(jobId);
    const pid = Number((job.processIdentity || "").split(":")[1]);
    const aliveNow = (): boolean => (Number.isInteger(pid) && pid > 0 ? isProcessAlive(pid) : false);

    if (aliveNow()) {
      if (child && child.exitCode === null) child.kill("SIGTERM");
      else {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // 进程可能在探测与信号之间退出
        }
      }
      const deadline = Date.now() + graceMs;
      while (Date.now() < deadline && aliveNow()) await sleep(50);
      if (aliveNow()) {
        if (child && child.exitCode === null) child.kill("SIGKILL");
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // 已经在 SIGTERM 后退出
        }
        const killDeadline = Date.now() + 2000;
        while (Date.now() < killDeadline && aliveNow()) await sleep(50);
      }
    }
    const exited = !aliveNow();
    const current = this.store.readJob(jobId) ?? job;
    const status: ProcessJobStatus = exited ? (job.status === "checkpointing" ? "paused" : "stopped") : "unknown";
    return this.update(current, {
      status,
      ...(exited ? {} : { error: "控制请求已发出，但实际作业状态未知，等待核对" }),
    });
  }

  private heartbeat(jobId: string): void {
    const job = this.store.readJob(jobId);
    if (!job || job.status !== "running") return;
    this.store.upsertJob({ ...job, heartbeatAt: new Date().toISOString() });
  }

  private update(job: ProcessJob, patch: Partial<ProcessJob>): ProcessJob {
    const updated: ProcessJob = { ...job, ...patch, updatedAt: new Date().toISOString() };
    if ("error" in patch && patch.error === undefined) delete updated.error;
    this.store.upsertJob(updated);
    return updated;
  }

  private appendLog(file: string, line: string): void {
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      appendFileSync(file, `[${new Date().toISOString()}] ${line}\n`, "utf8");
    } catch {
      // 存储目录已被移除时不再阻塞进程事件处理
    }
  }
}

/** 直接以同步方式执行一条命令并返回结果（用于一次性探测，如 `/v1/models`、编译器等）。 */
export function runCommandSync(input: {
  executable: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
}): { ok: boolean; code: number | null; stdout: string; stderr: string } {
  const result = spawnSync(input.executable, input.args ?? [], {
    cwd: input.cwd,
    env: { ...process.env, ...(input.env ?? {}) },
    timeout: input.timeoutMs ?? 30_000,
    encoding: "utf8",
    windowsHide: true,
  });
  return {
    ok: result.status === 0,
    code: result.status,
    stdout: redactText(result.stdout ?? ""),
    stderr: redactText(result.stderr ?? ""),
  };
}

/** 写入启动标记文件，供恢复时核对作业身份。 */
export function writeStartMarker(file: string, content: Record<string, unknown>): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(content, null, 2), "utf8");
}
