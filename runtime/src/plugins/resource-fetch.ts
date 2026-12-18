import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import type { RuntimeConfig } from "../config.ts";
import type { CapabilityPlugin, Provider } from "../capabilities/types.ts";
import { SwarmStore, hashFileSync } from "../swarm/store.ts";
import { redactText } from "../swarm/approval.ts";
import { RuntimeError, shortId } from "../swarm/types.ts";
import type { ResearchArtifact } from "../swarm/types.ts";

/** 资源种类：数据集与权重各自落在会话工作区的一个固定子目录。 */
export type ResourceKind = "dataset" | "weights";

/** 计划条目的实际探测结果。 */
export interface ResourcePlanItem {
  url: string;
  kind: ResourceKind;
  target: string;
  exists: boolean;
  sizeBytes: number;
  sha256Match?: boolean;
}

export interface ResourcePlan {
  items: ResourcePlanItem[];
}

export interface ResourcePlanRequest {
  sessionId: string;
  items: Array<{ url: string; kind: ResourceKind; sha256?: string; bytes?: number; name?: string }>;
}

export interface ResourceDownloadRequest {
  sessionId: string;
  url: string;
  kind?: ResourceKind;
  sha256?: string;
  name?: string;
}

export interface ResourceDownloadResult {
  path: string;
  bytes: number;
  resumed: boolean;
  sha256: string;
}

export interface ResourceProgressRequest {
  sessionId: string;
  url: string;
  kind?: ResourceKind;
  name?: string;
}

export interface ResourceProgress {
  bytes: number;
  total?: number;
  percent?: number;
  done: boolean;
  partPath: string;
}

export interface ResourceListRequest {
  sessionId: string;
}

export interface ResourceListItem {
  path: string;
  kind: ResourceKind;
  bytes: number;
  sha256: string;
  verified: boolean;
}

export interface ResourceVerifyRequest {
  sessionId: string;
  path: string;
  sha256: string;
}

export interface ResourceVerifyResult {
  ok: boolean;
  actual: string;
}

/** 未带文件名的 URL 的兜底目标名。 */
const DEFAULT_NAME = "download.bin";
/** 断点续传的中间文件后缀。 */
const PART_SUFFIX = ".part";
/** 种类 → 会话工作区子目录。 */
const KIND_DIRS: Record<ResourceKind, string> = { dataset: "datasets", weights: "weights" };
/** 下载整体超时与进度探测超时。 */
const DOWNLOAD_TIMEOUT_MS = 300_000;
const PROBE_TIMEOUT_MS = 10_000;
/** 摘要格式。 */
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const METHODS = ["plan", "download", "progress", "list", "verify"] as const;

/** 路径是否落在根目录内（含根本身）。 */
function inside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

/** 网络错误 → 可读诊断文本。 */
function describe(error: unknown): string {
  return redactText(error instanceof Error ? error.message : String(error));
}

/**
 * 权重与数据集获取能力 "resource-fetch"。
 *
 * - 目标只落在会话工作区的 datasets/ 与 weights/ 内，绝对路径、分隔符与符号链接逃逸按 ACCESS_DENIED 拒绝。
 * - 下载按 HTTP Range 断点续传：先写 <target>.part，服务端不支持 Range 时从头重写；
 *   完成后校验 sha256，一致才原子改名为主文件并登记产物，不一致则删除 .part 报 CHECKSUM_MISMATCH。
 * - 计划、进度、清单与校验都以真实文件与真实摘要为准。
 */
export function createResourceFetchPlugin(cfg: RuntimeConfig): CapabilityPlugin {
  const store = new SwarmStore(cfg.storeDir);
  const workspaceRoot = path.resolve(cfg.agentWorkspaceRoot);

  const requireSessionId = (value: unknown): string => {
    if (typeof value !== "string" || value.trim() === "") {
      throw new RuntimeError("INVALID_INPUT", "resource.fetch 需要 sessionId");
    }
    return value.trim();
  };

  const requireInput = (value: unknown, method: string): Record<string, unknown> => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new RuntimeError("INVALID_INPUT", `${method} 需要参数对象`);
    }
    return value as Record<string, unknown>;
  };

  const parseUrl = (value: unknown, method: string): URL => {
    if (typeof value !== "string" || value.trim() === "") {
      throw new RuntimeError("INVALID_INPUT", `${method} 需要 url`);
    }
    let parsed: URL;
    try {
      parsed = new URL(value.trim());
    } catch {
      throw new RuntimeError("INVALID_INPUT", `url 非法：${value}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new RuntimeError("INVALID_INPUT", `只允许 http/https：${parsed.protocol}`);
    }
    return parsed;
  };

  const parseKind = (value: unknown): ResourceKind => {
    if (value === undefined || value === null) return "dataset";
    if (value === "dataset" || value === "weights") return value;
    throw new RuntimeError("INVALID_INPUT", `kind 只能是 dataset 或 weights：${String(value)}`);
  };

  const requireSha256 = (value: unknown, method: string): string => {
    const text = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (!SHA256_PATTERN.test(text)) {
      throw new RuntimeError("INVALID_INPUT", `${method} 需要 64 位十六进制 sha256`);
    }
    return text;
  };

  const requireBytes = (value: unknown, method: string): number => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new RuntimeError("INVALID_INPUT", `${method} 需要非负整数 bytes`);
    }
    return value;
  };

  /** 目标文件名：纯文件名，带路径分隔符或绝对路径按越界拒绝。 */
  const requireName = (value: unknown, url: URL, method: string): string => {
    if (value !== undefined && value !== null && typeof value !== "string") {
      throw new RuntimeError("INVALID_INPUT", `${method} 的 name 必须是字符串`);
    }
    const declared = typeof value === "string" ? value.trim() : "";
    const fromUrl = path.posix.basename(url.pathname);
    const fallback = fromUrl === "" || fromUrl === "/" || fromUrl === "." || fromUrl === ".." ? DEFAULT_NAME : fromUrl;
    const name = declared === "" ? fallback : declared;
    if (name.includes("\0")) throw new RuntimeError("INVALID_INPUT", "name 含非法字符");
    if (name === "." || name === ".." || name.includes("/") || name.includes("\\") || path.isAbsolute(name)) {
      throw new RuntimeError("ACCESS_DENIED", `目标名越界：${name}`);
    }
    return name;
  };

  const sessionRoot = (sessionId: unknown): string => {
    const id = requireSessionId(sessionId);
    const root = path.join(workspaceRoot, id.replace(/[^a-zA-Z0-9._-]/g, "_"));
    mkdirSync(root, { recursive: true });
    return root;
  };

  /** 会话工作区内相对路径 → 绝对路径；目录与目标的真实路径都必须落在会话根内。 */
  const resolveInside = (
    sessionId: unknown,
    relativePath: unknown,
  ): { root: string; absolute: string; relative: string } => {
    if (typeof relativePath !== "string" || relativePath.trim() === "") {
      throw new RuntimeError("INVALID_INPUT", "路径不能为空");
    }
    const raw = relativePath.trim();
    if (path.isAbsolute(raw)) throw new RuntimeError("ACCESS_DENIED", `路径必须是会话工作区内的相对路径：${raw}`);
    const root = realpathSync(sessionRoot(sessionId));
    const absolute = path.resolve(root, raw);
    if (!inside(root, absolute)) throw new RuntimeError("ACCESS_DENIED", `路径越界：${raw}`);
    const directory = path.dirname(absolute);
    if (existsSync(directory) && !inside(root, realpathSync(directory))) {
      throw new RuntimeError("ACCESS_DENIED", `路径越界：${raw}`);
    }
    if (existsSync(absolute) && !inside(root, realpathSync(absolute))) {
      throw new RuntimeError("ACCESS_DENIED", `路径越界：${raw}`);
    }
    return { root, absolute, relative: path.relative(root, absolute).replace(/\\/g, "/") };
  };

  /** 资源目标：<会话工作区>/<datasets|weights>/<name>。 */
  const resolveTarget = (
    sessionId: unknown,
    kind: ResourceKind,
    name: unknown,
    url: URL,
    method: string,
  ): { root: string; absolute: string; relative: string } => {
    const file = requireName(name, url, method);
    return resolveInside(sessionId, `${KIND_DIRS[kind]}/${file}`);
  };

  /** 创建目标目录并复核真实路径仍在会话根内。 */
  const prepareDirectory = (target: { root: string; absolute: string; relative: string }): void => {
    const directory = path.dirname(target.absolute);
    mkdirSync(directory, { recursive: true });
    if (!inside(target.root, realpathSync(directory))) {
      throw new RuntimeError("ACCESS_DENIED", `路径越界：${target.relative}`);
    }
  };

  const realSize = (file: string): number => (existsSync(file) && statSync(file).isFile() ? statSync(file).size : 0);

  /** 远端总字节数：Range 探测失败时如实返回未知。 */
  const probeTotal = async (url: URL): Promise<number | undefined> => {
    try {
      const response = await fetch(url, {
        headers: { range: "bytes=0-0" },
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      await response.body?.cancel();
      const contentRange = response.headers.get("content-range");
      if (contentRange !== null) {
        const match = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(contentRange.trim());
        return match ? Number(match[1]) : undefined;
      }
      if (response.status !== 200) return undefined;
      const length = response.headers.get("content-length");
      return length !== null && /^\d+$/.test(length) ? Number(length) : undefined;
    } catch {
      return undefined;
    }
  };

  /** 摘要不一致：错误码在 RuntimeError 实例上覆写为专用码。 */
  const checksumMismatch = (message: string): RuntimeError => {
    const error = new RuntimeError("RESOURCE_UNAVAILABLE", message);
    (error as { code: string }).code = "CHECKSUM_MISMATCH";
    return error;
  };

  /** 登记产物：同一会话同一相对路径复用原产物 id。 */
  const register = (input: {
    sessionId: string;
    kind: ResourceKind;
    absolute: string;
    relative: string;
    bytes: number;
    hash: string;
    url: string;
  }): ResearchArtifact => {
    const existing = store
      .readArtifacts({ sessionId: input.sessionId })
      .find((artifact) => artifact.relativePath === input.relative);
    const artifact: ResearchArtifact = {
      id: existing?.id ?? shortId("art"),
      sessionId: input.sessionId,
      hostId: "local",
      workspacePath: sessionRoot(input.sessionId),
      kind: input.kind,
      relativePath: input.relative,
      hash: input.hash,
      bytes: input.bytes,
      sourceRef: input.url,
      createdAt: new Date().toISOString(),
    };
    return store.registerArtifact(artifact);
  };

  const provider: Provider = {
    /** 计划：逐条探测目标是否存在，并核对其真实字节数与摘要。 */
    async plan(input: ResourcePlanRequest): Promise<ResourcePlan> {
      const req = requireInput(input, "resource.fetch.plan");
      const sessionId = requireSessionId(req.sessionId);
      const items = req.items;
      if (!Array.isArray(items) || items.length === 0) {
        throw new RuntimeError("INVALID_INPUT", "resource.fetch.plan 需要非空 items");
      }
      const planned = items.map((item) => {
        const entry = requireInput(item, "resource.fetch.plan");
        const url = parseUrl(entry.url, "resource.fetch.plan");
        const kind = parseKind(entry.kind);
        if (entry.bytes !== undefined && entry.bytes !== null) requireBytes(entry.bytes, "resource.fetch.plan");
        const expected = entry.sha256 === undefined || entry.sha256 === null
          ? undefined
          : requireSha256(entry.sha256, "resource.fetch.plan");
        const target = resolveTarget(sessionId, kind, entry.name, url, "resource.fetch.plan");
        const exists = existsSync(target.absolute) && statSync(target.absolute).isFile();
        const sizeBytes = exists ? statSync(target.absolute).size : 0;
        return {
          url: url.toString(),
          kind,
          target: target.relative,
          exists,
          sizeBytes,
          ...(expected !== undefined && exists ? { sha256Match: hashFileSync(target.absolute) === expected } : {}),
        };
      });
      return { items: planned };
    },

    /** 下载：写 <target>.part，存在则按 Range 续传，校验通过后原子改名并登记产物。 */
    async download(input: ResourceDownloadRequest): Promise<ResourceDownloadResult> {
      const req = requireInput(input, "resource.fetch.download");
      const sessionId = requireSessionId(req.sessionId);
      const url = parseUrl(req.url, "resource.fetch.download");
      const kind = parseKind(req.kind);
      const expected = req.sha256 === undefined || req.sha256 === null
        ? undefined
        : requireSha256(req.sha256, "resource.fetch.download");
      const target = resolveTarget(sessionId, kind, req.name, url, "resource.fetch.download");
      prepareDirectory(target);
      const partFile = `${target.absolute}${PART_SUFFIX}`;
      const have = realSize(partFile);
      let resumed = have > 0;

      let response: Response;
      try {
        response = await fetch(url, {
          headers: resumed ? { range: `bytes=${have}-` } : {},
          signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        });
      } catch (error) {
        throw new RuntimeError("RESOURCE_UNAVAILABLE", `下载连接失败：${describe(error)}`);
      }
      if (response.status === 401 || response.status === 403) {
        throw new RuntimeError("ACCESS_DENIED", `下载被拒绝：HTTP ${response.status}`);
      }
      if (!response.ok || !response.body) {
        throw new RuntimeError("RESOURCE_UNAVAILABLE", `下载失败：HTTP ${response.status}`);
      }
      if (resumed) {
        const start = /^bytes\s+(\d+)-/i.exec(response.headers.get("content-range")?.trim() ?? "")?.[1];
        if (response.status === 206 && (start === undefined || Number(start) !== have)) {
          throw new RuntimeError(
            "RESOURCE_UNAVAILABLE",
            `续传起点不一致：.part 为 ${have} 字节，服务端返回 ${start ?? "未知"}`,
          );
        }
        if (response.status !== 206) resumed = false;
      }

      const handle = await open(partFile, resumed ? "a" : "w");
      try {
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          if (chunk.length > 0) await handle.write(chunk);
        }
      } catch (error) {
        throw new RuntimeError("RESOURCE_UNAVAILABLE", `下载中断（保留 .part 供续传）：${describe(error)}`);
      } finally {
        await handle.close();
      }

      const bytes = statSync(partFile).size;
      const actual = hashFileSync(partFile);
      if (expected !== undefined && actual !== expected) {
        rmSync(partFile, { force: true });
        throw checksumMismatch(`下载摘要不一致：期望 ${expected}，实际 ${actual}`);
      }
      renameSync(partFile, target.absolute);
      register({ sessionId, kind, absolute: target.absolute, relative: target.relative, bytes, hash: actual, url: url.toString() });
      return { path: target.relative, bytes, resumed, sha256: actual };
    },

    /** 进度：以 .part 或主文件的真实大小为准，未完成时探测远端总字节数。 */
    async progress(input: ResourceProgressRequest): Promise<ResourceProgress> {
      const req = requireInput(input, "resource.fetch.progress");
      const sessionId = requireSessionId(req.sessionId);
      const url = parseUrl(req.url, "resource.fetch.progress");
      const kind = parseKind(req.kind);
      const target = resolveTarget(sessionId, kind, req.name, url, "resource.fetch.progress");
      const partPath = `${target.relative}${PART_SUFFIX}`;
      const done = existsSync(target.absolute) && statSync(target.absolute).isFile();
      const bytes = done ? statSync(target.absolute).size : realSize(`${target.absolute}${PART_SUFFIX}`);
      const total = done ? bytes : await probeTotal(url);
      const percent = total === undefined || total <= 0 ? undefined : Math.min(100, Math.round((bytes / total) * 100));
      return {
        bytes,
        ...(total === undefined ? {} : { total }),
        ...(percent === undefined ? {} : { percent }),
        done,
        partPath,
      };
    },

    /** 清单：扫描会话工作区的 datasets/ 与 weights/，标注是否与登记的产物摘要一致。 */
    list(input: ResourceListRequest): { items: ResourceListItem[] } {
      const req = requireInput(input, "resource.fetch.list");
      const sessionId = requireSessionId(req.sessionId);
      const root = sessionRoot(sessionId);
      const artifacts = store.readArtifacts({ sessionId });
      const items: ResourceListItem[] = [];
      for (const kind of ["dataset", "weights"] as ResourceKind[]) {
        const directory = path.join(root, KIND_DIRS[kind]);
        if (!existsSync(directory)) continue;
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
          if (!entry.isFile() || entry.name.endsWith(PART_SUFFIX)) continue;
          const absolute = path.join(directory, entry.name);
          const relative = `${KIND_DIRS[kind]}/${entry.name}`;
          const sha256 = hashFileSync(absolute);
          items.push({
            path: relative,
            kind,
            bytes: statSync(absolute).size,
            sha256,
            verified: artifacts.some((artifact) => artifact.relativePath === relative && artifact.hash === sha256),
          });
        }
      }
      return { items: items.sort((a, b) => a.path.localeCompare(b.path)) };
    },

    /** 校验：重算工作区内文件的真实摘要并与期望值比较。 */
    verify(input: ResourceVerifyRequest): ResourceVerifyResult {
      const req = requireInput(input, "resource.fetch.verify");
      const sessionId = requireSessionId(req.sessionId);
      const expected = requireSha256(req.sha256, "resource.fetch.verify");
      const target = resolveInside(sessionId, req.path);
      if (!existsSync(target.absolute) || !statSync(target.absolute).isFile()) {
        throw new RuntimeError("NOT_FOUND", `文件不存在：${target.relative}`);
      }
      const actual = hashFileSync(target.absolute);
      return { ok: actual === expected, actual };
    },
  } as Provider;

  return {
    name: "resource-fetch",
    def: {
      service: "resource.fetch",
      methods: [...METHODS],
      description: "数据集与权重获取：计划探测、断点续传下载、进度、清单与摘要校验",
    },
    provider,
  };
}

export default createResourceFetchPlugin;
