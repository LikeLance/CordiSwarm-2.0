/** DSH 三服务 shim 契约：Service 型插件真实加载、fs/subprocess/shell 真实调用、越界与不支持 API 的结构化失败。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { Kernel } from "../src/kernel.ts";
import { createDshCompatPlugin } from "../src/plugins/dsh-compat.ts";
import { DshCompatError } from "../src/dsh-compat/errors.ts";
import type { DshLoadResult } from "../src/dsh-compat/types.ts";

/** 捕获 ctx.fs / ctx.subprocess / ctx.shell 与工作区路径，供测试从真实插件上下文调用。 */
const SERVICES_FIXTURE = `export const name = "dsh-compat-services-fixture";
export const inject = ["fs", "subprocess", "shell"];
export async function apply(ctx) {
  globalThis.__dshServices = {
    fs: ctx.fs,
    subprocess: ctx.subprocess,
    shell: ctx.shell,
    workdir: ctx.fs.processPath(await ctx.fs.resolve(".")),
  };
}
`;

/** 插件自身在 apply 内真实调用 fs，覆盖 resolve/processPath/fileUrl/读写/编辑/列举/越界。 */
const FS_FIXTURE = `export const name = "dsh-compat-fs-fixture";
export const inject = ["fs"];
export async function apply(ctx) {
  const fs = ctx.fs;
  const state = globalThis.__dshFs = {};
  const target = await fs.resolve("notes/hello.txt");
  state.target = { targetKey: target.targetKey, displayPath: target.displayPath };
  state.processPath = fs.processPath(target);
  state.fileUrl = fs.fileUrl(target);
  state.contains = fs.contains(await fs.resolve("."), target);
  state.created = await fs.writeText(target, "hello workspace", { kind: "createIfAbsent" });
  state.createGuard = await fs.writeText(target, "again", { kind: "createIfAbsent" }).then(() => null, (error) => error.code);
  state.staleGuard = await fs.writeText(target, "again", { kind: "replaceIfVersion", version: "bogus" }).then(() => null, (error) => error.code);
  state.text = await fs.readText(target);
  state.bytes = Array.from(await fs.readByteRange(target, { offset: 0, length: 5 }));
  state.stream = [];
  for await (const chunk of await fs.streamText(target)) state.stream.push(chunk);
  state.stat = await fs.stat(target);
  state.lstat = await fs.lstat("notes/hello.txt");
  state.dir = (await fs.listDir(await fs.resolve("notes"))).map((entry) => entry.name + ":" + entry.type);
  state.edited = await fs.editText(target, { oldString: "workspace", newString: "cordiswarm", replaceAll: false });
  state.after = await fs.readText(target);
  state.missingEdit = await fs.editText(target, { oldString: "absent-text", newString: "x", replaceAll: false }).then(() => null, (error) => error.code);
  state.missing = await fs.stat(await fs.resolve("notes/none.txt"));
  state.escape = await fs.resolve("../outside.txt").then(() => null, (error) => ({ code: error.code, api: error.api }));
}
`;

/** 仍不支持的宿主服务：inject 命中不到 shim。 */
const UNSUPPORTED_FIXTURE = `export const name = "dsh-compat-terminals-fixture";
export const inject = ["terminals"];
export function apply(ctx) {
  return ctx.terminals;
}
`;

interface FsTargetLike {
  targetKey: string;
  displayPath: string;
}

interface FsLike {
  resolve(input: string, opts?: { cwd?: string }): Promise<FsTargetLike>;
  processPath(target: FsTargetLike): string;
  fileUrl(target: FsTargetLike): string;
  contains(parent: FsTargetLike, child: FsTargetLike): boolean;
  stat(target: FsTargetLike): Promise<{ version: string; type: string; size?: number } | undefined>;
  lstat(input: string): Promise<{ version: string; type: string } | undefined>;
  readText(target: FsTargetLike): Promise<string>;
  streamText(target: FsTargetLike): Promise<AsyncIterable<string>>;
  readBytes(target: FsTargetLike, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array>;
  readByteRange(target: FsTargetLike, range: { offset: number; length: number }): Promise<Uint8Array>;
  listDir(target: FsTargetLike): Promise<Array<{ name: string; type: string; target: FsTargetLike }>>;
  writeText(
    target: FsTargetLike,
    content: string,
    expected?: unknown,
  ): Promise<{ operation: string; version: string; before: string | null; after: string }>;
  editText(target: FsTargetLike, edit: { oldString: string; newString: string; replaceAll: boolean }): Promise<{ version: string; before: string; after: string }>;
}

interface OutputReadLike {
  text: string;
  nextOffset: number;
  lossy: boolean;
  spillPath?: string;
}

interface SubprocessHandleLike {
  stdin: { end(data: string): void } | undefined;
  stdout: AsyncIterable<unknown> | undefined;
  collected: {
    stdout?: { readFrom(fromByte: number): OutputReadLike };
    stderr?: { readFrom(fromByte: number): OutputReadLike };
  };
  done: Promise<{ exitCode: number | null; signal: string | null }>;
  terminate(): void;
  waitForExit(signal?: AbortSignal): Promise<boolean>;
}

interface SubprocessLike {
  resolveExecutable(command: string, env?: Record<string, string>, signal?: AbortSignal): Promise<string>;
  spawn(spec: unknown): SubprocessHandleLike;
  spawnTerminal(spec: unknown): unknown;
}

interface ShellSpecLike {
  command: string;
  workdir: string;
  timeoutMs: number;
  stdoutMaxBytes: number;
}

interface ShellRunLike {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  timeoutMs: number;
  stdout: { text: string; truncated: boolean };
  stderr: { text: string; truncated: boolean };
}

interface ShellProcessLike {
  status: string;
  exitCode: number | null;
  done: Promise<void>;
  readOutput(): { delta: string; lossy: boolean };
  kill(): boolean;
}

interface ShellLike {
  sandboxMode: unknown;
  resolve(request: { command: string; workdir?: string; timeoutMs?: number }): ShellSpecLike;
  run(spec: unknown): Promise<ShellRunLike>;
  start(spec: unknown): ShellProcessLike;
}

interface CapturedServices {
  fs: FsLike;
  subprocess: SubprocessLike;
  shell: ShellLike;
  workdir: string;
}

interface FsFixtureState {
  target: FsTargetLike;
  processPath: string;
  fileUrl: string;
  contains: boolean;
  created: { operation: string; version: string; before: string | null; after: string };
  createGuard: string | null;
  staleGuard: string | null;
  text: string;
  bytes: number[];
  stream: string[];
  stat: { version: string; type: string; size?: number } | undefined;
  lstat: { version: string; type: string } | undefined;
  dir: string[];
  edited: { version: string; before: string; after: string };
  after: string;
  missingEdit: string | null;
  missing: unknown;
  escape: { code: string; api: string } | null;
}

/** 捕获结构化失败（同步或异步）。 */
async function captureFailure(run: () => unknown | Promise<unknown>): Promise<{ code?: string; api?: string; message: string }> {
  try {
    await run();
  } catch (error) {
    return error as { code?: string; api?: string; message: string };
  }
  throw new Error("expected failure");
}

function writePackage(dir: string, name: string, source: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.1", type: "module", main: "index.js" }, null, 2), "utf8");
  writeFileSync(path.join(dir, "index.js"), source, "utf8");
  return dir;
}

describe("dsh-compat 服务 shim（fs / subprocess / shell）", () => {
  let base: string;
  let packages: string;
  let outside: string;
  let registry: CapabilityRegistry;
  let kernel: Kernel;

  const load = async (packageDir: string, config?: unknown): Promise<DshLoadResult> =>
    (await registry.call("dsh.host.load", [
      config === undefined ? { packageDir, roots: [base] } : { packageDir, config, roots: [base] },
    ])) as DshLoadResult;

  const captured = (): CapturedServices => (globalThis as unknown as { __dshServices: CapturedServices }).__dshServices;
  const fsState = (): FsFixtureState => (globalThis as unknown as { __dshFs: FsFixtureState }).__dshFs;

  /** 加载捕获型插件并返回它拿到的三个服务。 */
  const capture = async (): Promise<CapturedServices> => {
    const dir = writePackage(path.join(packages, "services"), "@deepseek-ai/dsh-plugin-compat-services", SERVICES_FIXTURE);
    const result = await load(dir);
    expect(result.ok).toBe(true);
    expect(result.plugin.injected).toEqual(["fs", "subprocess", "shell"]);
    expect(result.plugin.contributions).toEqual([]);
    return captured();
  };

  beforeEach(async () => {
    base = mkdtempSync(path.join(tmpdir(), "dsh-svc-root-"));
    packages = mkdtempSync(path.join(tmpdir(), "dsh-svc-pkgs-"));
    outside = mkdtempSync(path.join(tmpdir(), "dsh-svc-out-"));
    mkdirSync(path.join(base, "notes"), { recursive: true });
    writeFileSync(path.join(outside, "secret.txt"), "outside", "utf8");
    process.env["DSH_COMPAT_TOKEN"] = "leak";
    registry = new CapabilityRegistry();
    kernel = new Kernel();
    registry.register(createDshCompatPlugin());
    await registry.mount("dsh-compat", kernel.ctx);
  });

  afterEach(async () => {
    await registry.unmount("dsh-compat");
    kernel.ctx.dispose();
    delete process.env["DSH_COMPAT_TOKEN"];
    for (const dir of [base, packages, outside]) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });

  it("fs：插件内真实完成 resolve/processPath/fileUrl、读写、列举、streamText 与编辑", async () => {
    const dir = writePackage(path.join(packages, "fs"), "@deepseek-ai/dsh-plugin-compat-fs", FS_FIXTURE);
    const result = await load(dir);
    expect(result.ok).toBe(true);

    const state = fsState();
    // Windows 临时目录经 os.tmpdir() 给出 8.3 短名，realpath 后为长名：两者都算在根内。
    const expectedPath = path.join(base, "notes", "hello.txt");
    const realPath = path.join(realpathSync.native(base), "notes", "hello.txt");
    expect(state.target.targetKey).toBe(state.processPath);
    expect(state.target.displayPath).toBe(expectedPath);
    expect(state.processPath.toLowerCase()).toBe(realPath.toLowerCase());
    expect(state.fileUrl.startsWith("file://")).toBe(true);
    expect(state.fileUrl).toContain("hello.txt");
    expect(state.contains).toBe(true);

    expect(state.created.operation).toBe("create");
    expect(state.created.before).toBeNull();
    expect(state.created.after).toBe("hello workspace");
    expect(state.text).toBe("hello workspace");
    expect(state.createGuard).toBe("FS_NOT_OBSERVED");
    expect(state.staleGuard).toBe("FS_STALE_VERSION");
    expect(state.bytes).toEqual([104, 101, 108, 108, 111]);
    expect(state.stream.join("")).toBe("hello workspace");
    expect(state.stat?.type).toBe("file");
    expect(state.stat?.size).toBe(15);
    expect(state.lstat?.type).toBe("file");
    expect(state.dir).toEqual(["hello.txt:file"]);

    expect(state.edited.before).toBe("hello workspace");
    expect(state.edited.after).toBe("hello cordiswarm");
    expect(state.after).toBe("hello cordiswarm");
    expect(state.missingEdit).toBe("FS_EDIT_NOT_FOUND");
    expect(state.missing).toBeUndefined();

    // 越界：resolve 出的目标不在允许根内，抛 ACCESS_DENIED 并记录触发 API。
    expect(state.escape).toEqual({ code: "ACCESS_DENIED", api: "ctx.fs.resolve" });
    expect(result.plugin.api.map((use) => use.api)).toContain("ctx.fs.readText");
  });

  it("fs：越界 FsTarget / 路径抛 ACCESS_DENIED，缺失目标 FS_NOT_FOUND，二进制 FS_NOT_TEXT", async () => {
    const services = await capture();
    const outsideFile = path.join(outside, "secret.txt");
    const outsideTarget: FsTargetLike = { targetKey: outsideFile, displayPath: outsideFile };

    for (const failure of [
      await captureFailure(() => services.fs.readText(outsideTarget)),
      await captureFailure(() => services.fs.stat(outsideTarget)),
      await captureFailure(() => services.fs.listDir(outsideTarget)),
      await captureFailure(() => services.fs.processPath(outsideTarget)),
      await captureFailure(() => services.fs.resolve(outsideFile)),
      await captureFailure(() => services.fs.lstat(outsideFile)),
      await captureFailure(() => services.fs.writeText(outsideTarget, "x")),
    ]) {
      expect(failure.code).toBe("ACCESS_DENIED");
    }

    const missing = await services.fs.resolve("notes/none.txt");
    expect(await services.fs.stat(missing)).toBeUndefined();
    expect((await captureFailure(() => services.fs.readText(missing))).code).toBe("FS_NOT_FOUND");

    writeFileSync(path.join(base, "binary.bin"), Buffer.from([0x61, 0x00, 0x62]));
    const binary = await services.fs.resolve("binary.bin");
    expect((await captureFailure(() => services.fs.readText(binary))).code).toBe("FS_NOT_TEXT");
    expect((await captureFailure(() => services.fs.readBytes(binary, undefined, 2))).code).toBe("FS_TOO_LARGE");
    expect(Array.from(await services.fs.readBytes(binary, undefined, 8))).toEqual([0x61, 0x00, 0x62]);
  });

  it("subprocess：真实跑命令并取回 stdout/stderr/exitCode，显式 env 经凭据清洗", async () => {
    const services = await capture();
    expect(services.workdir.toLowerCase()).toBe(realpathSync.native(base).toLowerCase());
    const executable = await services.subprocess.resolveExecutable(process.execPath);
    expect(path.isAbsolute(executable)).toBe(true);
    expect(executable.toLowerCase()).toBe(process.execPath.toLowerCase());
    expect((await captureFailure(() => services.subprocess.resolveExecutable("definitely-not-a-real-binary-xyz"))).message).toContain("PATH");

    const handle = services.subprocess.spawn({
      argv: [
        executable,
        "-e",
        "process.stdout.write('out:' + (process.env.DSH_COMPAT_TOKEN || 'absent')); process.stderr.write('err'); process.exit(4)",
      ],
      cwd: services.workdir,
      stdio: { stdin: "ignore", stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
      graceMs: 2000,
    });
    expect(handle.stdin).toBeUndefined();
    expect(await handle.done).toEqual({ exitCode: 4, signal: null });
    expect(handle.collected.stdout?.readFrom(0).text).toBe("out:absent");
    expect(handle.collected.stderr?.readFrom(0).text).toBe("err");
    expect(await handle.waitForExit()).toBe(true);
  });

  it("subprocess：collect 尾部窗口 lossy、pipe 原始流与托管进程终止", async () => {
    const services = await capture();
    const common = { cwd: services.workdir, graceMs: 2000 };

    const tail = services.subprocess.spawn({
      ...common,
      argv: [process.execPath, "-e", "process.stdout.write('0123456789')"],
      stdio: { stdin: "ignore", stdout: { maxBytes: 4 }, stderr: "inherit" },
    });
    await tail.done;
    const read = tail.collected.stdout?.readFrom(0);
    expect(read?.text).toBe("6789");
    expect(read?.lossy).toBe(true);
    expect(read?.nextOffset).toBe(10);
    expect(tail.collected.stderr).toBeUndefined();

    const piped = services.subprocess.spawn({
      ...common,
      argv: [
        process.execPath,
        "-e",
        "process.stdin.on('data', (chunk) => process.stdout.write('echo:' + chunk)); process.stdin.on('end', () => process.exit(0))",
      ],
      stdio: { stdin: "pipe", stdout: "pipe", stderr: { maxBytes: 64 } },
    });
    piped.stdin?.end("ping");
    let raw = "";
    for await (const chunk of piped.stdout ?? []) raw += String(chunk);
    expect(raw).toBe("echo:ping");
    expect(await piped.done).toEqual({ exitCode: 0, signal: null });

    const long = services.subprocess.spawn({
      ...common,
      argv: [process.execPath, "-e", "setTimeout(() => {}, 30000)"],
      stdio: { stdin: "ignore", stdout: { maxBytes: 64 }, stderr: "inherit" },
    });
    long.terminate();
    expect(await long.waitForExit()).toBe(true);
  });

  it("subprocess：cwd 越界 ACCESS_DENIED，spawnTerminal 仍抛 UNSUPPORTED_API", async () => {
    const services = await capture();
    const request = {
      argv: [process.execPath, "-e", ""],
      cwd: outside,
      stdio: { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
      graceMs: 2000,
    };
    expect((await captureFailure(() => services.subprocess.spawn(request))).code).toBe("ACCESS_DENIED");

    const failure = await captureFailure(() => services.subprocess.spawnTerminal({}));
    expect(failure.code).toBe("UNSUPPORTED_API");
    expect(failure.api).toBe("ctx.subprocess.spawnTerminal");
    expect(failure.message).toContain("packages/subprocess/subprocess/src/index.ts:153");
  });

  it("shell：run 真实执行，命令串原样投递到平台 shell（转义不被二次解释）", async () => {
    const services = await capture();
    const spec = services.shell.resolve({
      command: `node -e "process.stdout.write(process.argv[1])" "a&b|c d"`,
      workdir: services.workdir,
    });
    expect(spec.workdir).toBe(services.workdir);
    expect(spec.timeoutMs).toBe(120000);
    expect(spec.stdoutMaxBytes).toBe(64000);
    expect(services.shell.sandboxMode).toBeUndefined();

    const result = await services.shell.run(spec);
    expect(result.stdout.text).toBe("a&b|c d");
    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.timedOut).toBe(false);
    expect(result.aborted).toBe(false);
    expect(result.stdout.truncated).toBe(false);
  });

  it("shell：失败路径返回非零退出码与 stderr 原文，不抛异常", async () => {
    const services = await capture();
    const failing = await services.shell.run(
      services.shell.resolve({ command: `node -e "process.stderr.write('boom'); process.exit(7)"`, workdir: services.workdir }),
    );
    expect(failing.exitCode).toBe(7);
    expect(failing.stderr.text).toContain("boom");
    expect(failing.timedOut).toBe(false);

    const missing = await services.shell.run(
      services.shell.resolve({ command: "definitely-not-a-real-cmd-xyz", workdir: services.workdir }),
    );
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr.text.length).toBeGreaterThan(0);

    const escaped = await captureFailure(() => services.shell.resolve({ command: "node -e \"\"", workdir: outside }));
    expect(escaped.code).toBe("ACCESS_DENIED");
  });

  it("shell：超时按首个原因分类 timedOut，后台进程 done/readOutput/kill 真实结算", async () => {
    const services = await capture();
    const timed = await services.shell.run(
      services.shell.resolve({
        command: "node -e \"setTimeout(() => {}, 1200)\"",
        workdir: services.workdir,
        timeoutMs: 300,
      }),
    );
    expect(timed.timedOut).toBe(true);
    expect(timed.aborted).toBe(false);
    expect(timed.timeoutMs).toBe(300);

    const background = services.shell.start(
      services.shell.resolve({ command: `node -e "process.stdout.write('bg')"`, workdir: services.workdir }),
    );
    expect(background.status).toBe("running");
    await background.done;
    expect(background.status).toBe("completed");
    expect(background.exitCode).toBe(0);
    expect(background.readOutput().delta).toBe("bg");
    expect(background.readOutput().delta).toBe("");
    expect(background.kill()).toBe(false);
  });

  it("仍不支持的宿主服务（terminals）inject 命中不到 shim，加载以 MISSING_SERVICE 上报", async () => {
    const dir = writePackage(path.join(packages, "terminals"), "@deepseek-ai/dsh-plugin-compat-terminals", UNSUPPORTED_FIXTURE);
    const result = await load(dir);
    expect(result.ok).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toEqual(["MISSING_SERVICE"]);
    expect(result.issues[0].message).toContain("terminals");
  });
});
