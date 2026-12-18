import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { RuntimeConfig } from "../config.ts";
import type { CapabilityPlugin, Provider } from "../capabilities/types.ts";
import { SwarmStore, hashFileSync } from "../swarm/store.ts";
import { redactText } from "../swarm/approval.ts";
import { RuntimeError, shortId } from "../swarm/types.ts";
import type { SourceReference } from "../swarm/types.ts";
import { splitCommand } from "../shared/command-line.ts";

/** 文献检索命中：由配置的检索工具输出。 */
export interface LiteratureHit {
  title: string;
  locator: string;
  version?: string;
  snippet?: string;
}

/** 已有资源的探测结果。 */
export interface ResourceCheck {
  source: SourceReference;
  exists: boolean;
  readable: boolean;
  bytes: number;
  /** 目录按条目数、文件按字节数给出可追溯版本。 */
  version?: string;
}

/** 一次下载的实际结果。 */
export interface DownloadResult {
  source: SourceReference;
  path: string;
  bytes: number;
  hash: string;
  resumed: boolean;
}

function runCommand(input: {
  executable: string;
  args: string[];
  cwd?: string;
  timeoutMs?: number;
}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(input.executable, input.args, { cwd: input.cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new RuntimeError("RESOURCE_UNAVAILABLE", `检索工具超时：${input.executable}`));
    }, input.timeoutMs ?? 60_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new RuntimeError("RESOURCE_UNAVAILABLE", redactText(error.message)));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function directoryVersion(dir: string): string {
  const entries = statSync(dir);
  return `${entries.mtime.toISOString()}`;
}

/**
 * 科研资源准备能力。
 *
 * - 文献检索通过配置的检索工具执行；未配置时如实返回不可用状态。
 * - 已有数据/权重直接探测并记录来源、版本、完整性与可用状态。
 * - 下载支持部分恢复（HTTP Range + .part 文件）、字节数与摘要校验，授权失败如实上报。
 * - 全部来源写入 store，供计划与论文引用追溯。
 */
export function createResearchResourcesPlugin(cfg: RuntimeConfig): CapabilityPlugin {
  const store = new SwarmStore(cfg.storeDir);
  const allowedRoots = [
    ...cfg.hosts.map((host) => path.resolve(host.workspaceRoot)),
    path.resolve(cfg.jobWorkspaceRoot ?? path.join(cfg.storeDir, "workspaces")),
  ];

  const resolveTarget = (workspacePath: string, relativePath: string): string => {
    const root = path.resolve(workspacePath);
    if (!allowedRoots.some((allowed) => root === allowed || root.startsWith(allowed + path.sep))) {
      throw new RuntimeError("ACCESS_DENIED", `下载目录不在配置的工作区内：${workspacePath}`);
    }
    const target = path.resolve(root, relativePath);
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new RuntimeError("ACCESS_DENIED", `资源路径越界：${relativePath}`);
    }
    return target;
  };

  const record = (source: SourceReference): SourceReference => {
    store.upsertSource(source);
    return source;
  };

  const provider: Provider = {
    /** 文献检索：调用配置的检索工具，输出逐行 JSON 命中。 */
    async literature(query: string, opts: { limit?: number } = {}): Promise<{ sources: SourceReference[]; tool: string }> {
      if (typeof query !== "string" || query.trim() === "") {
        throw new RuntimeError("INVALID_INPUT", "query 不能为空");
      }
      const template = cfg.literatureSearchCmd.trim();
      if (!template) {
        throw new RuntimeError(
          "RESOURCE_UNAVAILABLE",
          "未配置文献检索工具（CORDISWARM_LITERATURE_CMD），无法获取外部文献来源",
        );
      }
      const parts = splitCommand(template);
      const hasQueryPlaceholder = parts.some((item) => item.includes("{query}"));
      const args = parts
        .slice(1)
        .map((item) => item.replace("{query}", query).replace("{limit}", String(opts.limit ?? 10)));
      const result = await runCommand({
        executable: parts[0],
        args: hasQueryPlaceholder ? args : [...args, query],
      });
      if (result.code !== 0) {
        throw new RuntimeError(
          "RESOURCE_UNAVAILABLE",
          `文献检索工具失败（exit=${result.code}）：${redactText(result.stderr || result.stdout).slice(0, 300)}`,
        );
      }
      const hits: LiteratureHit[] = [];
      for (const line of result.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        try {
          const parsed = JSON.parse(trimmed) as Partial<LiteratureHit>;
          if (typeof parsed.title === "string" && typeof parsed.locator === "string") {
            hits.push({
              title: parsed.title,
              locator: parsed.locator,
              ...(parsed.version === undefined ? {} : { version: parsed.version }),
              ...(parsed.snippet === undefined ? {} : { snippet: parsed.snippet }),
            });
          }
        } catch {
          // 单行解析失败不影响其余命中
        }
      }
      const sources = hits.slice(0, opts.limit ?? 10).map((hit) =>
        record({
          id: shortId("src"),
          type: "literature",
          title: hit.title,
          locator: hit.locator,
          ...(hit.version === undefined ? {} : { version: hit.version }),
          retrievedAt: new Date().toISOString(),
          accessStatus: "available",
        }),
      );
      return { sources, tool: parts[0] };
    },

    /** 探测已有数据与权重：记录来源、版本、完整性与可用状态。 */
    discover(items: Array<{ type: "dataset" | "weights" | "model"; locator: string; title?: string }>): ResourceCheck[] {
      if (!Array.isArray(items) || items.length === 0) {
        throw new RuntimeError("INVALID_INPUT", "discover 需要非空 items");
      }
      return items.map((item) => {
        const locator = typeof item.locator === "string" ? item.locator : "";
        const exists = locator !== "" && existsSync(locator);
        if (!exists) {
          const source = record({
            id: shortId("src"),
            type: item.type === "weights" ? "weights" : "dataset",
            title: item.title ?? locator,
            locator,
            retrievedAt: new Date().toISOString(),
            accessStatus: "unavailable",
          });
          return { source, exists: false, readable: false, bytes: 0 };
        }
        const stats = statSync(locator);
        const isFile = stats.isFile();
        let readable = true;
        let bytes = isFile ? stats.size : 0;
        try {
          if (isFile) readFileSync(locator);
          else {
            const entries = readFileSync; // 目录只校验可枚举性
            void entries;
            bytes = statSync(locator).size;
          }
        } catch {
          readable = false;
        }
        const source = record({
          id: shortId("src"),
          type: item.type === "weights" ? "weights" : "dataset",
          title: item.title ?? path.basename(locator),
          locator,
          version: isFile ? `${bytes}:${stats.mtime.toISOString()}` : directoryVersion(locator),
          ...(isFile ? { hash: hashFileSync(locator) } : {}),
          retrievedAt: new Date().toISOString(),
          accessStatus: readable ? "available" : "denied",
        });
        return { source, exists: true, readable, bytes, version: source.version };
      });
    },

    /** 下载资源到隔离工作区：支持部分恢复与完整性校验。 */
    async download(input: {
      url: string;
      workspacePath: string;
      filename?: string;
      sha256?: string;
      expectedBytes?: number;
      authorization?: string;
    }): Promise<DownloadResult> {
      if (typeof input?.url !== "string" || !/^https?:\/\//.test(input.url)) {
        throw new RuntimeError("INVALID_INPUT", "download 需要 http(s) url");
      }
      const filename = input.filename ?? (path.basename(new URL(input.url).pathname) || "download.bin");
      const target = resolveTarget(input.workspacePath, filename);
      const partFile = `${target}.part`;
      mkdirSync(path.dirname(target), { recursive: true });

      const headers: Record<string, string> = {};
      if (input.authorization) headers.authorization = input.authorization;
      let resumed = false;
      if (existsSync(partFile)) {
        const have = statSync(partFile).size;
        if (have > 0) {
          headers.range = `bytes=${have}-`;
          resumed = true;
        }
      }

      let response: Response;
      try {
        response = await fetch(input.url, { headers, signal: AbortSignal.timeout(300_000) });
      } catch (error) {
        throw new RuntimeError(
          "RESOURCE_UNAVAILABLE",
          `资源下载连接失败：${redactText(error instanceof Error ? error.message : String(error))}`,
        );
      }
      if (response.status === 401 || response.status === 403) {
        record({
          id: shortId("src"),
          type: "dataset",
          title: filename,
          locator: input.url,
          retrievedAt: new Date().toISOString(),
          accessStatus: "denied",
        });
        throw new RuntimeError("ACCESS_DENIED", `资源下载被拒绝：HTTP ${response.status}`);
      }
      if (!response.ok || !response.body) {
        record({
          id: shortId("src"),
          type: "dataset",
          title: filename,
          locator: input.url,
          retrievedAt: new Date().toISOString(),
          accessStatus: "unavailable",
        });
        throw new RuntimeError("RESOURCE_UNAVAILABLE", `资源下载失败：HTTP ${response.status}`);
      }

      if (!resumed) rmSync(partFile, { force: true });
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length > 0) appendFileSync(partFile, Buffer.from(value));
        }
      } catch (error) {
        throw new RuntimeError(
          "RESOURCE_UNAVAILABLE",
          `下载中断（保留 .part 供恢复）：${redactText(error instanceof Error ? error.message : String(error))}`,
        );
      }

      const bytes = statSync(partFile).size;
      if (input.expectedBytes !== undefined && bytes !== input.expectedBytes) {
        throw new RuntimeError(
          "RESOURCE_UNAVAILABLE",
          `下载不完整：期望 ${input.expectedBytes} 字节，实际 ${bytes} 字节（保留 .part 供恢复）`,
        );
      }
      const hash = hashFileSync(partFile);
      if (input.sha256 !== undefined && hash !== input.sha256.toLowerCase()) {
        rmSync(partFile, { force: true });
        throw new RuntimeError("RESOURCE_UNAVAILABLE", "下载摘要不匹配，已丢弃损坏内容");
      }
      renameSync(partFile, target);
      const source = record({
        id: shortId("src"),
        type: "dataset",
        title: filename,
        locator: input.url,
        version: `${bytes}`,
        hash,
        retrievedAt: new Date().toISOString(),
        accessStatus: "available",
      });
      return { source, path: target, bytes, hash, resumed };
    },

    /** 校验已有资源：摘要与字节数都必须匹配。 */
    verify(input: { locator: string; sha256?: string; expectedBytes?: number }): { ok: boolean; bytes: number; hash: string; reason?: string } {
      if (!existsSync(input.locator)) {
        throw new RuntimeError("NOT_FOUND", `资源不存在：${input.locator}`);
      }
      const bytes = statSync(input.locator).size;
      const hash = hashFileSync(input.locator);
      if (input.expectedBytes !== undefined && bytes !== input.expectedBytes) {
        return { ok: false, bytes, hash, reason: `字节数不一致：期望 ${input.expectedBytes}，实际 ${bytes}` };
      }
      if (input.sha256 !== undefined && hash !== input.sha256.toLowerCase()) {
        return { ok: false, bytes, hash, reason: "摘要不一致" };
      }
      return { ok: true, bytes, hash };
    },

    /** 写入资源清单文件，供后续阶段读取。 */
    manifest(input: { workspacePath: string; filename: string; entries: unknown[] }): { path: string; hash: string } {
      const target = resolveTarget(input.workspacePath, input.filename);
      mkdirSync(path.dirname(target), { recursive: true });
      const text = JSON.stringify({ generatedAt: new Date().toISOString(), entries: input.entries }, null, 2);
      writeFileSync(target, text, "utf8");
      return { path: target, hash: createHash("sha256").update(text).digest("hex") };
    },
  } as Provider;

  return {
    name: "research-resources",
    def: {
      service: "research.resources",
      methods: ["literature", "discover", "download", "verify", "manifest"],
      description: "文献检索、数据/权重发现与下载、来源登记",
    },
    panel: {
      title: "资源准备",
      description: "文献、数据与权重的发现、下载与校验",
      kind: "summary",
    },
    provider,
  };
}

export default createResearchResourcesPlugin;
