/** ctx.subprocess shim：把 DSH SubprocessRuntime（packages/subprocess/subprocess/src/index.ts:115-154）
 * 映射到 Node child_process。
 *
 * 每个实现注释 DSH API 名与出处 file:line；spawnTerminal（真实 PTY + 前台进程组）无 shim，抛 UNSUPPORTED_API。
 */

import { spawn as nodeSpawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { access, stat } from "node:fs/promises";
import { constants as fsConstants, createWriteStream, mkdtempSync, rmSync, statSync, type WriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, extname, isAbsolute, join, resolve as resolvePath } from "node:path";
import type { Readable, Writable } from "node:stream";
import { randomBytes } from "node:crypto";
import { errorText, unsupportedApi } from "./errors.ts";
import type { DshRoots } from "./roots.ts";
import type { DshRecorder } from "./types.ts";

/** DSH_ENV_PREFIX（packages/subprocess/subprocess/src/types.ts:13）。 */
export const DSH_ENV_PREFIX = "DSH_";

/** SENSITIVE_ENV_PATTERN（packages/subprocess/subprocess/src/index.ts:45）。 */
const SENSITIVE_ENV_PATTERN = /KEY|PASSWORD|SECRET|TOKEN/i;

/** MAX_TIMER_DELAY_MS（Node 定时器上限，graceMs 上界）。 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** 内存收集上限缺省值。 */
const DEFAULT_STDERR_MAX_BYTES = 64_000;

/** SubprocessOutcome（packages/subprocess/subprocess/src/types.ts:114-119）。 */
export interface DshSubprocessOutcome {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

/** CollectedOutput（packages/subprocess/subprocess/src/types.ts:22-29）。 */
export interface DshCollectedOutput {
  text: string;
  truncated: boolean;
  spillPath?: string;
}

/** SubprocessOutputRead（packages/subprocess/subprocess/src/types.ts:122-131）。 */
export interface DshSubprocessOutputRead {
  text: string;
  nextOffset: number;
  lossy: boolean;
  spillPath?: string;
}

/** SubprocessOutputReader（packages/subprocess/subprocess/src/types.ts:140-149）。 */
export interface DshSubprocessOutputReader {
  readFrom(fromByte: number): DshSubprocessOutputRead;
}

/** SubprocessCollect（packages/subprocess/subprocess/src/types.ts:44-52）。 */
export interface DshSubprocessCollect {
  maxBytes: number;
  spill?: { maxBytes: number };
}

/** SubprocessOutputMode（packages/subprocess/subprocess/src/types.ts:60）。 */
export type DshSubprocessOutputMode = "pipe" | "inherit" | DshSubprocessCollect;

/** SubprocessStdio（packages/subprocess/subprocess/src/types.ts:63-67）。 */
export interface DshSubprocessStdio {
  stdin: "ignore" | "pipe" | { readonly data: string };
  stdout: DshSubprocessOutputMode;
  stderr: DshSubprocessOutputMode;
}

/** SubprocessSpawnSpec（packages/subprocess/subprocess/src/types.ts:75-105）。 */
export interface DshSubprocessSpawnSpec {
  argv: readonly string[];
  cwd: string;
  stdio: DshSubprocessStdio;
  graceMs: number;
  signal?: AbortSignal | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

/** SubprocessHandle（packages/subprocess/subprocess/src/types.ts:167-192）。 */
export interface DshSubprocessHandle {
  readonly stdin: Writable | undefined;
  readonly stdout: Readable | undefined;
  readonly stderr: Readable | undefined;
  readonly collected: { stdout?: DshSubprocessOutputReader; stderr?: DshSubprocessOutputReader };
  readonly done: Promise<DshSubprocessOutcome>;
  terminate(): void;
  waitForExit(signal?: AbortSignal): Promise<boolean>;
}

/** scrubbedParentEnv（packages/subprocess/subprocess/src/index.ts:64-78）：剔除凭据形状与 DSH_* 变量。 */
export function scrubbedParentEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !SENSITIVE_ENV_PATTERN.test(key) && !key.toUpperCase().startsWith(DSH_ENV_PREFIX)) {
      env[key] = value;
    }
  }
  return env;
}

/** childEnv（packages/subprocess/subprocess-local/src/spawn.ts:46-56）：显式条目按平台语义覆盖清洗后的父环境。 */
export function childEnv(extra?: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  const env = scrubbedParentEnv();
  if (process.platform !== "win32") return { ...env, ...extra };
  let entries: Array<[string, string | undefined]> = Object.entries(env);
  for (const [key, value] of Object.entries(extra ?? {})) {
    const normalized = key.toUpperCase();
    entries = entries.filter(([inherited]) => inherited.toUpperCase() !== normalized);
    entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

/**
 * 一个输出流的收集器：保留尾部 maxBytes 内存窗口，offset 读取非消费
 * （packages/subprocess/subprocess/src/types.ts:31-52 的 Collect 语义）。
 */
export class DshOutputCollector {
  private readonly maxBytes: number;
  private readonly spillTarget: { path: string; maxBytes: number } | undefined;
  private chunks: Buffer[] = [];
  private retained = 0;
  private total = 0;
  private spill: { path: string; maxBytes: number; written: number; intact: boolean; stream: WriteStream } | undefined;

  constructor(options: { maxBytes: number; spill?: { maxBytes: number; dir: string } | undefined }) {
    this.maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes >= 0 ? Math.floor(options.maxBytes) : 0;
    if (options.spill === undefined) {
      this.spillTarget = undefined;
      return;
    }
    const path = join(options.spill.dir, "spill-" + randomBytes(8).toString("hex") + ".log");
    this.spillTarget = { path, maxBytes: options.spill.maxBytes };
    this.spill = {
      path,
      maxBytes: options.spill.maxBytes,
      written: 0,
      intact: true,
      stream: createWriteStream(path, { flags: "w" }),
    };
  }

  /** 追加一段输出。 */
  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.total += chunk.length;
    this.chunks.push(chunk);
    this.retained += chunk.length;
    while (this.retained > this.maxBytes) {
      const head = this.chunks[0];
      if (head === undefined) break;
      const excess = this.retained - this.maxBytes;
      if (head.length <= excess) {
        this.chunks.shift();
        this.retained -= head.length;
      } else {
        this.chunks[0] = head.subarray(excess);
        this.retained -= excess;
      }
    }
    const spill = this.spill;
    if (spill === undefined || !spill.intact) return;
    if (spill.written + chunk.length > spill.maxBytes) {
      spill.intact = false;
      spill.stream.destroy();
      spill.stream.once("close", () => rmSync(spill.path, { force: true }));
      return;
    }
    spill.written += chunk.length;
    spill.stream.write(chunk);
  }

  /** 偏移读取器：并发读取互不消费（packages/subprocess/subprocess/src/types.ts:140-149）。 */
  reader(): DshSubprocessOutputReader {
    return {
      readFrom: (fromByte: number): DshSubprocessOutputRead => {
        const requested = Number.isFinite(fromByte) && fromByte > 0 ? Math.floor(fromByte) : 0;
        const windowStart = this.total - this.retained;
        const lossy = requested < windowStart;
        const start = lossy ? windowStart : requested;
        const text = this.retained === 0 ? "" : Buffer.concat(this.chunks).subarray(start - windowStart).toString("utf8");
        const spill = this.spill;
        return {
          text,
          nextOffset: this.total,
          lossy,
          ...(spill !== undefined && spill.intact ? { spillPath: spill.path } : {}),
        };
      },
    };
  }

  /** 结算输出（进程退出后仍在读的管道在此排空）。 */
  async flush(): Promise<void> {
    const spill = this.spill;
    if (spill === undefined || !spill.intact) return;
    await new Promise<void>((resolve) => {
      spill.stream.end(() => resolve());
    });
  }

  /** 尾部窗口的最终 CollectedOutput 投影。 */
  collected(): DshCollectedOutput {
    const read = this.reader().readFrom(0);
    return {
      text: read.text,
      truncated: read.lossy,
      ...(read.spillPath === undefined ? {} : { spillPath: read.spillPath }),
    };
  }
}

/** 溢出文件的临时目录：按需创建，服务释放时删除。 */
export class DshSpillStore {
  private dir: string | undefined;
  private readonly recorder: DshRecorder;

  constructor(recorder: DshRecorder) {
    this.recorder = recorder;
  }

  /** 取（必要时创建）溢出目录。 */
  get(): string {
    if (this.dir === undefined) {
      this.dir = mkdtempSync(join(tmpdir(), "dsh-compat-spill-"));
      this.recorder.track("ctx.subprocess spill dir", () => {
        if (this.dir !== undefined) rmSync(this.dir, { recursive: true, force: true });
        this.dir = undefined;
      });
    }
    return this.dir;
  }
}

/** 校验 SubprocessSpawnSpec（packages/subprocess/subprocess-local/src/spawn.ts:361-378）。 */
export function validateSpawnSpec(spec: unknown): DshSubprocessSpawnSpec {
  const value = spec as DshSubprocessSpawnSpec | null | undefined;
  if (value === null || typeof value !== "object") {
    throw new Error("subprocess.spawn 需要 SubprocessSpawnSpec");
  }
  if (!Number.isFinite(value.graceMs) || value.graceMs <= 0 || value.graceMs > MAX_TIMER_DELAY_MS) {
    throw new Error("subprocess graceMs must be a positive finite number no greater than " + MAX_TIMER_DELAY_MS);
  }
  if (value.signal?.aborted) {
    let reason = "aborted";
    try {
      reason = String(value.signal.reason ?? reason);
    } catch {
      // 调用方自有的 reason 不得越过稳定错误边界。
    }
    throw new Error("aborted before spawn: " + reason);
  }
  const argv = value.argv;
  if (!Array.isArray(argv) || argv.length === 0 || typeof argv[0] !== "string" || argv[0].length === 0) {
    throw new Error("invalid argv: expected a non-empty program name at argv[0]");
  }
  if (typeof value.cwd !== "string" || value.cwd.length === 0 || !isAbsolute(value.cwd)) {
    throw new Error("invalid cwd: expected an absolute directory path");
  }
  const stdio = value.stdio;
  if (stdio === null || typeof stdio !== "object") {
    throw new Error("invalid stdio: expected explicit per-stream dispositions");
  }
  return value;
}

function outputMode(mode: DshSubprocessOutputMode, api: string): DshSubprocessCollect | "pipe" | "inherit" {
  if (mode === "pipe" || mode === "inherit") return mode;
  if (mode !== null && typeof mode === "object" && Number.isFinite(mode.maxBytes) && mode.maxBytes >= 0) return mode;
  throw unsupportedApi(api, "packages/subprocess/subprocess/src/types.ts:60");
}

/** 退出后给仍开着的收集管道留的排空窗口（types.ts:82-90 graceMs 语义）。 */
async function drainStreams(child: ChildProcess, graceMs: number): Promise<void> {
  const streams = [child.stdout, child.stderr].filter((stream): stream is Readable => stream !== null && !stream.readableEnded);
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
      const timer = setTimeout(resolve, graceMs);
      void ended.then(() => clearTimeout(timer));
    }),
  ]);
}

/** ctx.subprocess shim。 */
export class DshSubprocessService {
  private readonly recorder: DshRecorder;
  private readonly spill: DshSpillStore;
  private readonly roots: DshRoots;
  private readonly live = new Set<DshSubprocessHandle>();

  constructor(options: { recorder: DshRecorder; roots: DshRoots }) {
    this.recorder = options.recorder;
    this.roots = options.roots;
    this.spill = new DshSpillStore(options.recorder);
    options.recorder.track("ctx.subprocess", () => this.dispose());
  }

  /** ctx.subprocess.resolveExecutable(command, env, signal) —— packages/subprocess/subprocess/src/index.ts:131。 */
  async resolveExecutable(command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string> {
    this.recorder.api("ctx.subprocess.resolveExecutable", "packages/subprocess/subprocess/src/index.ts:131");
    if (typeof command !== "string" || command.length === 0) throw new Error("subprocess: executable must be non-empty");
    signal?.throwIfAborted();
    const environment = childEnv(env);
    const absolute = isAbsolute(command);
    if (!absolute && (command.includes("/") || (process.platform === "win32" && command.includes("\\")))) {
      throw new Error("subprocess: command " + JSON.stringify(command) + " is a relative path; use an absolute path or a bare PATH name");
    }
    const candidates = absolute ? [command] : executableCandidates(command, environment);
    for (const candidate of candidates) {
      signal?.throwIfAborted();
      try {
        const info = await stat(candidate);
        if (!info.isFile()) continue;
        await access(candidate, fsConstants.X_OK);
        signal?.throwIfAborted();
        return candidate;
      } catch {
        // 试下一个 PATH 候选；最终失败给一条稳定错误。
      }
    }
    signal?.throwIfAborted();
    throw new Error(
      absolute
        ? "subprocess: command " + JSON.stringify(command) + " is not an executable file"
        : "subprocess: command " + JSON.stringify(command) + " was not found on PATH",
    );
  }

  /** ctx.subprocess.spawn(spec) —— packages/subprocess/subprocess/src/index.ts:144。 */
  spawn(spec: unknown): DshSubprocessHandle {
    this.recorder.api("ctx.subprocess.spawn", "packages/subprocess/subprocess/src/index.ts:144");
    const request = validateSpawnSpec(spec);
    // 执行世界限制在允许根内：越界抛 ACCESS_DENIED。
    const cwd = this.roots.assert(resolvePath(request.cwd), "ctx.subprocess.spawn(cwd)");
    try {
      if (!statSync(cwd).isDirectory()) throw new Error("not a directory");
    } catch (error) {
      throw new Error("subprocess: cwd " + JSON.stringify(request.cwd) + " 不可用（" + errorText(error) + "）");
    }
    const stdoutMode = outputMode(request.stdio.stdout, "ctx.subprocess.spawn(stdio.stdout)");
    const stderrMode = outputMode(request.stdio.stderr, "ctx.subprocess.spawn(stdio.stderr)");
    const stdoutCollector = typeof stdoutMode === "object" ? this.collector(stdoutMode) : undefined;
    const stderrCollector = typeof stderrMode === "object" ? this.collector(stderrMode) : undefined;
    const stdio: StdioOptions = [
      request.stdio.stdin === "ignore" ? "ignore" : "pipe",
      stdoutMode === "inherit" ? "inherit" : "pipe",
      stderrMode === "inherit" ? "inherit" : "pipe",
    ];
    const env = childEnv(request.env);
    const [program, ...args] = request.argv as readonly string[];
    const child = nodeSpawn(program, args, { cwd, env, stdio, windowsHide: true });
    child.stdout?.on("data", (chunk: Buffer) => stdoutCollector?.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrCollector?.push(chunk));
    if (typeof request.stdio.stdin === "object" && request.stdio.stdin !== null) {
      child.stdin?.end(String(request.stdio.stdin.data));
    }

    let escalation: NodeJS.Timeout | undefined;
    const clearEscalation = (): void => {
      if (escalation !== undefined) {
        clearTimeout(escalation);
        escalation = undefined;
      }
    };
    const terminate = (): void => {
      clearEscalation();
      try {
        child.kill("SIGTERM");
      } catch {
        // 已退出的子进程：终止保持幂等。
      }
      escalation = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // 同上。
        }
      }, request.graceMs);
      escalation.unref?.();
    };
    const onAbort = (): void => terminate();
    request.signal?.addEventListener("abort", onAbort, { once: true });

    const done = new Promise<DshSubprocessOutcome>((resolve, reject) => {
      let settled = false;
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        request.signal?.removeEventListener("abort", onAbort);
        clearEscalation();
        reject(error);
      });
      child.once("exit", (code, signal) => {
        if (settled) return;
        settled = true;
        clearEscalation();
        request.signal?.removeEventListener("abort", onAbort);
        void drainStreams(child, request.graceMs)
          .then(() => Promise.all([stdoutCollector?.flush(), stderrCollector?.flush()]))
          .then(() => resolve({ exitCode: code, signal: signal as NodeJS.Signals | null }));
      });
    });

    const handle: DshSubprocessHandle = {
      stdin: child.stdin ?? undefined,
      stdout: child.stdout ?? undefined,
      stderr: child.stderr ?? undefined,
      collected: {
        ...(stdoutCollector === undefined ? {} : { stdout: stdoutCollector.reader() }),
        ...(stderrCollector === undefined ? {} : { stderr: stderrCollector.reader() }),
      },
      done,
      terminate,
      waitForExit: async (signal?: AbortSignal): Promise<boolean> => {
        if (signal?.aborted) return false;
        const aborted = new Promise<boolean>((resolve) => {
          signal?.addEventListener("abort", () => resolve(false), { once: true });
        });
        return Promise.race([done.then(() => true, () => true), aborted]);
      },
    };
    this.live.add(handle);
    void done.then(
      () => this.live.delete(handle),
      () => this.live.delete(handle),
    );
    return handle;
  }

  /** ctx.subprocess.spawnTerminal(spec) —— packages/subprocess/subprocess/src/index.ts:153（PTY + 前台进程组无 shim）。 */
  spawnTerminal(): never {
    throw unsupportedApi("ctx.subprocess.spawnTerminal", "packages/subprocess/subprocess/src/index.ts:153");
  }

  /** 释放：终止全部仍存活的托管进程（index.ts:107 语义）。 */
  dispose(): void {
    for (const handle of [...this.live]) {
      try {
        handle.terminate();
      } catch {
        // 单个目标失败不影响其余目标。
      }
    }
    this.live.clear();
  }

  private collector(mode: DshSubprocessCollect): DshOutputCollector {
    return new DshOutputCollector({
      maxBytes: mode.maxBytes,
      spill: mode.spill === undefined ? undefined : { maxBytes: mode.spill.maxBytes, dir: this.spill.get() },
    });
  }
}

function executableCandidates(command: string, env: NodeJS.ProcessEnv): string[] {
  const path = environmentValue(env, "PATH") ?? "";
  const extensions = process.platform === "win32" && extname(command) === ""
    ? (environmentValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";")
    : [""];
  return path
    .split(delimiter)
    .flatMap((directory) => extensions.map((extension) => resolvePath(process.cwd(), directory, command + extension)));
}

function environmentValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (process.platform !== "win32") return env[name];
  const key = Object.keys(env).find((item) => item.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/** 构造 ctx.subprocess 服务实例。 */
export function createSubprocessService(options: { recorder: DshRecorder; roots: DshRoots }): DshSubprocessService {
  return new DshSubprocessService(options);
}
