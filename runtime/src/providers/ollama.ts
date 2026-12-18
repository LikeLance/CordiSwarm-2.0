/** Ollama 本地服务管理：启动 / 停止 / 状态检测（OpenAI 兼容端点 127.0.0.1:11434/v1）。 */

import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { listModels } from "./client.ts";
import type { OllamaStatus } from "./types.ts";

export interface OllamaServiceOptions {
  /** OpenAI 兼容 base URL，如 http://127.0.0.1:11434/v1 */
  baseUrl: string;
  /** ollama 可执行文件（默认 PATH 中 ollama） */
  bin: string;
}

/** 轮询等待条件达成；超时抛 Error */
async function poll(until: () => Promise<boolean>, timeoutMs: number, intervalMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await until()) return;
    if (Date.now() >= deadline) throw new Error(`等待超时（${timeoutMs}ms）`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/** 定位 ollama 可执行文件：显式路径 > 环境变量 > 常见安装目录 > PATH（where/which） */
function locateOllamaBin(preferred: string): string {
  if (preferred && preferred !== "ollama") return preferred;
  const envBin = process.env.OLLAMA_BIN;
  if (envBin && envBin !== "ollama") return envBin;
  const candidates = [
    "C:\\Program Files\\Ollama\\ollama.exe",
    "C:\\Program Files (x86)\\Ollama\\ollama.exe",
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs", "Ollama", "ollama.exe") : "",
  ].filter((p): p is string => Boolean(p));
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  for (const cmd of ["where", "which"]) {
    try {
      const out = execFileSync(cmd, ["ollama"], { encoding: "utf8" });
      const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (first) return first;
    } catch {
      // 该查找器不存在或未找到，继续尝试下一个
    }
  }
  return preferred;
}

export class OllamaService {
  private readonly opts: OllamaServiceOptions;
  private child: ChildProcess | null = null;

  constructor(opts: OllamaServiceOptions) {
    this.opts = opts;
  }

  /** 服务根（http://127.0.0.1:11434）用于 /api/version；从 /v1 前缀推导 */
  private get origin(): string {
    return new URL(this.opts.baseUrl).origin;
  }

  /** 探测本地服务是否在线；网络异常视为未运行（不抛错） */
  async reachable(): Promise<{ version?: string } | null> {
    try {
      const resp = await fetch(`${this.origin}/api/version`, {
        signal: AbortSignal.timeout(2000),
      });
      if (!resp.ok) return null;
      const body = (await resp.json()) as { version?: string };
      return { version: typeof body.version === "string" ? body.version : undefined };
    } catch {
      return null;
    }
  }

  async status(): Promise<OllamaStatus> {
    const info = await this.reachable();
    const running = info !== null;
    let models: string[] = [];
    if (running) {
      models = await listModels(this.opts.baseUrl).catch(() => []);
    }
    return {
      running,
      managed: this.child !== null,
      baseUrl: this.opts.baseUrl,
      version: info?.version,
      models,
    };
  }

  /** 启动 ollama serve；已在运行则直接返回状态。失败抛 Error。 */
  async start(): Promise<OllamaStatus> {
    const current = await this.status();
    if (current.running) return current;

    const bin = locateOllamaBin(this.opts.bin);
    const child = spawn(bin, ["serve"], {
      stdio: "ignore",
      windowsHide: true,
    });
    // spawn 不会为可执行文件缺失同步抛错：等待 spawn/error 事件确定成败
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", (err) => {
        this.child = null;
        reject(new Error(`无法启动 ollama（${bin}）：${err.message}`));
      });
    });
    this.child = child;

    try {
      await poll(async () => (await this.reachable()) !== null, 30_000);
    } catch (err) {
      this.child = null;
      child.kill();
      throw new Error(`ollama 启动超时：${(err as Error).message}`);
    }
    return await this.status();
  }

  /** 停止 Ollama：优先结束本进程启动的实例；Windows 上外部实例按镜像名结束（用户主动「停止」）。 */
  async stop(): Promise<OllamaStatus> {
    const current = await this.status();
    if (!current.running) return current;
    if (this.child) {
      this.child.kill();
    } else if (process.platform === "win32") {
      try {
        execFileSync("taskkill", ["/IM", "ollama.exe", "/F"], { stdio: "ignore" });
      } catch (err) {
        throw new Error(`无法停止外部 Ollama 进程：${(err as Error).message}`);
      }
    } else {
      throw new Error("Ollama 由外部进程运行，本平台不支持自动停止");
    }
    this.child = null;
    await poll(async () => (await this.reachable()) === null, 10_000);
    return await this.status();
  }

  /** 释放句柄（服务停止时不保留僵尸引用） */
  dispose(): void {
    this.child = null;
  }
}
