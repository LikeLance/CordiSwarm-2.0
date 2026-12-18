import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.ts";

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  error: string | null;
}

export interface RunOpts {
  timeoutMs?: number;
  cwd?: string;
  env?: Record<string, string>;
}

/** 通用子进程执行：超时兜底、聚合 stdout/stderr、进程级错误转为 error 字段 */
function spawnCommand(
  file: string,
  args: string[],
  opts: RunOpts,
  baseEnv: Record<string, string> = {},
): Promise<RunResult> {
  const timeoutMs = opts.timeoutMs ?? 0;
  return new Promise<RunResult>((resolve) => {
    const child = spawn(file, args, {
      shell: false,
      cwd: opts.cwd,
      env: {
        ...process.env,
        ...baseEnv,
        ...opts.env,
      },
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: RunResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(result);
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (err) => {
      finish({ stdout, stderr, exitCode: null, error: err.message });
    });

    child.on("close", (code) => {
      finish({ stdout, stderr, exitCode: code, error: null });
    });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        child.kill();
        finish({ stdout, stderr, exitCode: null, error: "ETIMEDOUT" });
      }, timeoutMs);
    }
  });
}

/** 知识引擎根目录（np_knowledge.py 与 Rust 后端共用） */
function knowledgeRootEnv(): Record<string, string> {
  const config = loadConfig();
  return {
    NP_KNOWLEDGE_ROOT: process.env.NP_KNOWLEDGE_ROOT ?? config.knowledgeDir,
  };
}

export function runPython(script: string, args: string[] = [], opts: RunOpts = {}): Promise<RunResult> {
  const config = loadConfig();
  const timeoutMs = opts.timeoutMs ?? config.bridgeTimeoutMs;
  const scriptPath = path.join(config.scriptsDir, script);
  return spawnCommand(config.python, [scriptPath, ...args], { ...opts, timeoutMs }, knowledgeRootEnv());
}

/** Rust 知识引擎支持的子命令；其余（add/update/promote/validate/kb-report）仍走 Python */
const NATIVE_KNOWLEDGE_COMMANDS = new Set(["engine", "prescan", "recipe-search"]);

/** Rust np-knowledge 二进制路径；未构建/无覆盖时返回 null */
function nativeKnowledgeBinPath(): string | null {
  const override = process.env.NP_KNOWLEDGE_BIN;
  if (override) return existsSync(override) ? override : null;
  const cfg = loadConfig();
  const name = process.platform === "win32" ? "np-knowledge.exe" : "np-knowledge";
  const bin = path.join(cfg.repoRoot, "native", "target", "release", name);
  return existsSync(bin) ? bin : null;
}

/**
 * 知识引擎统一入口：默认 Rust 核（engine/prescan/recipe-search），
 * 未构建或 NP_KNOWLEDGE_BACKEND=python 时回退 np_knowledge.py。
 */
export function npKnowledge(args: string[] = [], opts: RunOpts = {}): Promise<RunResult> {
  const backend = process.env.NP_KNOWLEDGE_BACKEND ?? "rust";
  const command = args[0] ?? "";
  if (backend !== "python" && NATIVE_KNOWLEDGE_COMMANDS.has(command)) {
    const bin = nativeKnowledgeBinPath();
    if (bin) {
      return spawnCommand(bin, args, { ...opts, timeoutMs: opts.timeoutMs ?? 120_000 }, knowledgeRootEnv());
    }
  }
  return runPython("np_knowledge.py", args, opts);
}

export function npRun(args: string[] = [], opts?: RunOpts): Promise<RunResult> {
  return runPython("np_run.py", args, opts);
}
