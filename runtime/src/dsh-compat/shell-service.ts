/** ctx.shell shim：把 DSH ShellExecutor（packages/shell/shell/src/index.ts:64-99）映射到平台 shell。
 *
 * 每个实现注释 DSH API 名与出处 file:line；workdir 限制在允许根内，越界抛 ACCESS_DENIED。
 */

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { DshCompatError } from "./errors.ts";
import type { DshRoots } from "./roots.ts";
import type { DshRecorder } from "./types.ts";
import { DshOutputCollector, childEnv, type DshCollectedOutput, type DshSubprocessOutcome } from "./subprocess-service.ts";

/** 默认前台超时（packages/shell/bash-local/src/index.ts:107 timeoutMs）。 */
const DEFAULT_TIMEOUT_MS = 120_000;
/** 超时上限（bash-local/src/index.ts:108 maxTimeoutMs）。 */
const MAX_TIMEOUT_MS = 600_000;
/** 前台 stdout 缓冲上限（bash-local/src/index.ts:109 maxOutputBytes）。 */
const DEFAULT_MAX_OUTPUT_BYTES = 64_000;
/** TERM→KILL 宽限（bash-local/src/index.ts:35 DEFAULT_GRACE_MS）。 */
const GRACE_MS = 3_000;

/** ShellExecRequest（packages/shell/shell/src/types.ts:38-79）。 */
export interface DshShellExecRequest {
  command: string;
  workdir?: string | undefined;
  timeoutMs?: number | undefined;
  stdoutMaxBytes?: number | undefined;
  signal?: AbortSignal | undefined;
  stdin?: string | undefined;
  env?: Record<string, string> | undefined;
  dshEnv?: Record<string, string> | undefined;
  sandboxPolicy?: unknown;
}

/** ShellExecSpec（packages/shell/shell/src/types.ts:86-110）。 */
export interface DshShellExecSpec {
  command: string;
  workdir: string;
  timeoutMs: number;
  stdoutMaxBytes: number;
  signal?: AbortSignal | undefined;
  stdin?: string | undefined;
  env?: Record<string, string> | undefined;
  dshEnv?: Record<string, string> | undefined;
  sandboxPolicy: unknown;
}

/** ShellRunResult（packages/shell/shell/src/types.ts:113-138）。 */
export interface DshShellRunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  timeoutMs: number;
  stdout: DshCollectedOutput;
  stderr: DshCollectedOutput;
}

/** ShellProcessRead（packages/shell/shell/src/types.ts:144-153）。 */
export interface DshShellProcessRead {
  delta: string;
  lossy: boolean;
  stdoutSpillPath?: string;
  stderrSpillPath?: string;
}

/** ShellProcess（packages/shell/shell/src/types.ts:161-186）。 */
export interface DshShellProcess {
  status: "running" | "completed" | "killed";
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  readonly done: Promise<void>;
  readOutput(): DshShellProcessRead;
  kill(): boolean;
}

/** ctx.shell shim（bash-local/pwsh-local 的等价物）。 */
export class DshShellService {
  private readonly recorder: DshRecorder;
  private readonly roots: DshRoots;
  private readonly live = new Set<() => void>();

  constructor(options: { recorder: DshRecorder; roots: DshRoots }) {
    this.recorder = options.recorder;
    this.roots = options.roots;
    options.recorder.track("ctx.shell", () => this.dispose());
  }

  /** ctx.shell.sandboxMode —— packages/shell/shell/src/index.ts:74-76；非沙箱执行器。 */
  get sandboxMode(): undefined {
    return undefined;
  }

  /** ctx.shell.resolve(request) —— packages/shell/shell/src/index.ts:84。 */
  resolve(request: unknown): DshShellExecSpec {
    this.recorder.api("ctx.shell.resolve", "packages/shell/shell/src/index.ts:84");
    const value = request as DshShellExecRequest | null | undefined;
    if (value === null || typeof value !== "object" || typeof value.command !== "string" || value.command.length === 0) {
      throw new DshCompatError("INVALID_DEFINITION", "shell.resolve 需要非空 command", "ctx.shell.resolve");
    }
    const timeoutMs = clampTimeout(value.timeoutMs, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
    const stdoutMaxBytes = value.stdoutMaxBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    if (!Number.isFinite(stdoutMaxBytes) || stdoutMaxBytes <= 0) {
      throw new DshCompatError("INVALID_DEFINITION", "shell.resolve stdoutMaxBytes 必须为正有限数", "ctx.shell.resolve");
    }
    const workdir = this.roots.assert(
      value.workdir ?? this.roots.workspaceRoot,
      "ctx.shell.resolve(workdir)",
    );
    return {
      command: value.command,
      workdir,
      timeoutMs,
      stdoutMaxBytes,
      ...(value.signal === undefined ? {} : { signal: value.signal }),
      ...(value.stdin === undefined ? {} : { stdin: value.stdin }),
      ...(value.env === undefined ? {} : { env: value.env }),
      ...(value.dshEnv === undefined ? {} : { dshEnv: value.dshEnv }),
      sandboxPolicy: value.sandboxPolicy,
    };
  }

  /** ctx.shell.run(spec) —— packages/shell/shell/src/index.ts:92。 */
  async run(spec: unknown): Promise<DshShellRunResult> {
    this.recorder.api("ctx.shell.run", "packages/shell/shell/src/index.ts:92");
    const resolved = validateSpec(spec, "ctx.shell.run");
    const stdout = new DshOutputCollector({ maxBytes: resolved.stdoutMaxBytes });
    const stderr = new DshOutputCollector({ maxBytes: DEFAULT_MAX_OUTPUT_BYTES });
    const child = this.spawnChild(resolved, stdout, stderr);
    if (resolved.stdin !== undefined) child.stdin?.end(resolved.stdin);

    let cause: "timeout" | "abort" | undefined;
    let finished = false;
    const stop = (): void => {
      try {
        child.kill("SIGTERM");
      } catch {
        // 已退出：终止幂等。
      }
    };
    this.live.add(stop);
    const timer = setTimeout(() => {
      if (finished || cause !== undefined) return;
      cause = "timeout";
      stop();
    }, resolved.timeoutMs);
    timer.unref?.();
    const onAbort = (): void => {
      if (finished || cause !== undefined) return;
      cause = "abort";
      stop();
    };
    resolved.signal?.addEventListener("abort", onAbort, { once: true });
    if (resolved.signal?.aborted === true) onAbort();

    let outcome: DshSubprocessOutcome;
    try {
      outcome = await new Promise<DshSubprocessOutcome>((resolve, reject) => {
        let settled = false;
        child.once("error", (error) => {
          if (settled) return;
          settled = true;
          reject(error);
        });
        child.once("exit", (code, signal) => {
          if (settled) return;
          settled = true;
          void drain(child)
            .then(() => Promise.all([stdout.flush(), stderr.flush()]))
            .then(() => resolve({ exitCode: code, signal: signal as NodeJS.Signals | null }));
        });
      });
    } finally {
      finished = true;
      clearTimeout(timer);
      resolved.signal?.removeEventListener("abort", onAbort);
      this.live.delete(stop);
    }
    return {
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      timedOut: cause === "timeout",
      aborted: cause === "abort",
      timeoutMs: resolved.timeoutMs,
      stdout: stdout.collected(),
      stderr: stderr.collected(),
    };
  }

  /** ctx.shell.start(spec) —— packages/shell/shell/src/index.ts:99（后台进程，无执行器超时）。 */
  start(spec: unknown): DshShellProcess {
    this.recorder.api("ctx.shell.start", "packages/shell/shell/src/index.ts:99");
    const resolved = validateSpec(spec, "ctx.shell.start");
    const stdout = new DshOutputCollector({ maxBytes: resolved.stdoutMaxBytes });
    const stderr = new DshOutputCollector({ maxBytes: DEFAULT_MAX_OUTPUT_BYTES });
    const child = this.spawnChild(resolved, stdout, stderr);
    if (resolved.stdin !== undefined) child.stdin?.end(resolved.stdin);

    const state = { status: "running" as "running" | "completed" | "killed", exitCode: null as number | null, signal: null as NodeJS.Signals | null };
    let stdoutCursor = 0;
    let stderrCursor = 0;
    let failureText = "";
    const stop = (): void => {
      try {
        child.kill("SIGTERM");
      } catch {
        // 已退出：终止幂等。
      }
    };
    const done = new Promise<void>((resolve) => {
      child.once("error", (error) => {
        state.status = "killed";
        failureText = "[spawn failed] " + (error instanceof Error ? error.message : String(error));
        resolve();
      });
      child.once("exit", (code, signal) => {
        void drain(child)
          .then(() => Promise.all([stdout.flush(), stderr.flush()]))
          .then(() => {
            state.status = "completed";
            state.exitCode = code;
            state.signal = signal as NodeJS.Signals | null;
            this.live.delete(stop);
            resolve();
          });
      });
    });
    this.live.add(stop);
    return {
      get status() {
        return state.status;
      },
      get exitCode() {
        return state.exitCode;
      },
      get signal() {
        return state.signal;
      },
      done,
      readOutput(): DshShellProcessRead {
        const out = stdout.reader().readFrom(stdoutCursor);
        const err = stderr.reader().readFrom(stderrCursor);
        stdoutCursor = out.nextOffset;
        stderrCursor = err.nextOffset;
        const errText = err.text + (failureText.length > 0 && err.text.length === 0 ? failureText : "");
        return {
          delta: errText.length === 0 ? out.text : out.text + "\n--- stderr ---\n" + errText,
          lossy: out.lossy || err.lossy,
          ...(out.spillPath === undefined ? {} : { stdoutSpillPath: out.spillPath }),
          ...(err.spillPath === undefined ? {} : { stderrSpillPath: err.spillPath }),
        };
      },
      kill(): boolean {
        if (state.status !== "running") return false;
        stop();
        return true;
      },
    };
  }

  /** 释放：终止仍在运行的后台进程（packages/shell/shell/src/index.ts:59-62 语义）。 */
  dispose(): void {
    for (const stop of [...this.live]) {
      try {
        stop();
      } catch {
        // 单个目标失败不影响其余目标。
      }
    }
    this.live.clear();
  }

  /** 平台 shell 调用：win32 走 ComSpec 且 argv 原样投递，其余走 POSIX shell -c。 */
  private spawnChild(spec: DshShellExecSpec, stdout: DshOutputCollector, stderr: DshOutputCollector): ChildProcess {
    const invocation = shellInvocation(spec.command);
    const cwd = this.roots.assert(spec.workdir, "ctx.shell(workdir)");
    const child = nodeSpawn(invocation.argv[0], invocation.argv.slice(1), {
      cwd,
      env: childEnv({ ...spec.env, ...spec.dshEnv }),
      stdio: [spec.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(invocation.verbatim ? { windowsVerbatimArguments: true } : {}),
    });
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    return child;
  }
}

/** 平台 shell 调用（bash-local/src/index.ts:175-200 的等价物）。 */
function shellInvocation(command: string): { argv: string[]; verbatim: boolean } {
  if (process.platform === "win32") {
    const comspec = process.env["ComSpec"] ?? process.env["COMSPEC"] ?? "cmd.exe";
    // 与 Node child_process.exec 同款：自加引号 + windowsVerbatimArguments 原样投递。
    return { argv: [comspec, "/d", "/s", "/c", '"' + command + '"'], verbatim: true };
  }
  const shell = existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
  return { argv: [shell, "-c", command], verbatim: false };
}

function clampTimeout(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new DshCompatError("INVALID_DEFINITION", "shell timeoutMs 必须为正有限数", "ctx.shell.resolve(timeoutMs)");
  }
  return Math.min(value, max);
}

function validateSpec(spec: unknown, api: string): DshShellExecSpec {
  const value = spec as DshShellExecSpec | null | undefined;
  if (value === null || typeof value !== "object" || typeof value.command !== "string" || value.command.length === 0) {
    throw new DshCompatError("INVALID_DEFINITION", api + " 需要 ShellExecSpec{ command }", api);
  }
  if (typeof value.workdir !== "string" || value.workdir.length === 0) {
    throw new DshCompatError("INVALID_DEFINITION", api + " 需要 ShellExecSpec{ workdir }", api);
  }
  if (!Number.isFinite(value.timeoutMs) || value.timeoutMs <= 0) {
    throw new DshCompatError("INVALID_DEFINITION", api + " 需要 ShellExecSpec{ timeoutMs > 0 }", api);
  }
  return value;
}

/** 退出后排空仍然打开的收集管道。 */
async function drain(child: ChildProcess): Promise<void> {
  const streams = [child.stdout, child.stderr].filter((stream): stream is NonNullable<typeof stream> => stream !== null && !stream.readableEnded);
  if (streams.length === 0) return;
  const ended = Promise.all(
    streams.map(
      (stream) =>
        new Promise<void>((resolve) => {
          stream.once("end", () => resolve());
          stream.once("close", () => resolve());
        }),
    ),
  ).then(() => undefined);
  await Promise.race([
    ended,
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, GRACE_MS);
      void ended.then(() => clearTimeout(timer));
    }),
  ]);
}

/** 构造 ctx.shell 服务实例。 */
export function createShellService(options: { recorder: DshRecorder; roots: DshRoots }): DshShellService {
  return new DshShellService(options);
}
