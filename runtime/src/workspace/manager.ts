/** 工作区：本机目录注册、浏览与项目目录操作。 */
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { loadConfig, type RuntimeConfig } from "../config.ts";
import { readJsonFile, writeJsonAtomic } from "../shared/json-store.ts";
import { RuntimeError } from "../swarm/types.ts";

export interface WorkspaceRecord {
  id: string;
  name: string;
  path: string;
  kind: "project" | "knowledge" | "runtime";
  createdAt: string;
  source: "created" | "added";
}

interface WorkspaceFile {
  version: 1;
  items: WorkspaceRecord[];
}

function fileOf(cfg: RuntimeConfig): string {
  return path.join(cfg.storeDir, "workspaces.json");
}

function loadFile(cfg: RuntimeConfig): WorkspaceFile {
  return readJsonFile<WorkspaceFile>(fileOf(cfg), { version: 1, items: [] });
}

function saveFile(cfg: RuntimeConfig, data: WorkspaceFile): void {
  writeJsonAtomic(fileOf(cfg), data);
}

/** 兼容旧调用方的用户主目录信息；工作区操作不使用该目录。 */
export function userHomeDir(): string {
  return os.homedir();
}

function sanitizeName(name: string): string {
  const t = name.trim();
  if (!t) throw new RuntimeError("INVALID_INPUT", "工作区名称不能为空");
  if (/[\\/]/.test(t) || t === "." || t === ".." || t.includes("\0")) {
    throw new RuntimeError("INVALID_INPUT", "工作区名称不能包含路径分隔符或 ..");
  }
  if (t.length > 64) throw new RuntimeError("INVALID_INPUT", "工作区名称过长（≤64）");
  return t;
}

function rootOf(cfg: RuntimeConfig): string {
  const root = path.resolve(cfg.jobWorkspaceRoot ?? path.join(cfg.storeDir, "workspaces"));
  mkdirSync(root, { recursive: true });
  return realpathSync(root);
}

function resolveHostPath(input: string, cfg: RuntimeConfig, options: { mustExist?: boolean } = {}): string {
  const raw = input.trim();
  if (!raw) return realpathSync(os.homedir());
  const absolute = path.isAbsolute(raw) || /^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith("\\\\")
    ? path.resolve(raw)
    : resolveInRoot(raw, cfg, options);
  if (options.mustExist !== false) {
    if (!existsSync(absolute)) throw new RuntimeError("NOT_FOUND", `路径不存在：${absolute}`);
    return realpathSync(absolute);
  }
  const parent = path.dirname(absolute);
  if (existsSync(parent)) {
    const realParent = realpathSync(parent);
    return path.join(realParent, path.basename(absolute));
  }
  return absolute;
}

function withinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function resolveInRoot(input: string, cfg: RuntimeConfig, options: { mustExist?: boolean } = {}): string {
  const root = rootOf(cfg);
  const raw = input.trim();
  if (!raw) return root;
  const absolute = path.isAbsolute(raw) || /^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith("\\\\")
    ? path.resolve(raw)
    : path.resolve(root, raw);
  if (!withinRoot(root, absolute)) {
    throw new RuntimeError("ACCESS_DENIED", `目录越界：${input}`);
  }
  if (options.mustExist !== false) {
    if (!existsSync(absolute)) throw new RuntimeError("NOT_FOUND", `路径不存在：${absolute}`);
    const real = realpathSync(absolute);
    if (!withinRoot(root, real)) throw new RuntimeError("ACCESS_DENIED", `目录越界：${input}`);
    return real;
  }
  const parent = path.dirname(absolute);
  if (existsSync(parent)) {
    const realParent = realpathSync(parent);
    if (!withinRoot(root, realParent)) throw new RuntimeError("ACCESS_DENIED", `目录越界：${input}`);
    return path.join(realParent, path.basename(absolute));
  }
  return absolute;
}

export function listWorkspaces(cfg: RuntimeConfig = loadConfig()): WorkspaceRecord[] {
  return loadFile(cfg).items;
}

/** 在隔离工作区根内新建项目工作区。第二个参数保留旧版 RuntimeConfig 调用形式。 */
export function createWorkspace(name: string, cfg?: RuntimeConfig): WorkspaceRecord;
export function createWorkspace(name: string, storagePath: string | undefined, cfg?: RuntimeConfig): WorkspaceRecord;
export function createWorkspace(name: string, storagePathOrConfig?: string | RuntimeConfig, cfgArg: RuntimeConfig = loadConfig()): WorkspaceRecord {
  const legacyConfig = typeof storagePathOrConfig === "object" && storagePathOrConfig !== null ? storagePathOrConfig : undefined;
  const storagePath = typeof storagePathOrConfig === "string" ? storagePathOrConfig : undefined;
  const cfg = legacyConfig ?? cfgArg;
  const safe = sanitizeName(name);
  const root = storagePath?.trim() ? undefined : rootOf(cfg);
  const dir = storagePath?.trim()
    ? resolveHostPath(storagePath, cfg, { mustExist: false })
    : path.join(root!, safe);
  if (existsSync(dir)) {
    if (storagePath?.trim()) throw new RuntimeError("INVALID_INPUT", `目标目录已存在，请直接注册该目录：${dir}`);
    const existing = lstatSync(dir);
    if (existing.isSymbolicLink()) throw new RuntimeError("ACCESS_DENIED", `目录越界：${safe}`);
    if (!existing.isDirectory()) throw new Error(`目标已存在且不是目录：${dir}`);
  } else {
    mkdirSync(dir, { recursive: true });
  }
  const canonical = realpathSync(dir);
  if (root && !withinRoot(root, canonical)) throw new RuntimeError("ACCESS_DENIED", `目录越界：${storagePath ?? safe}`);
  const record: WorkspaceRecord = {
    id: `ws-${Date.now().toString(36)}`,
    name: safe,
    path: canonical,
    kind: "project",
    createdAt: new Date().toISOString(),
    source: "created",
  };
  const data = loadFile(cfg);
  data.items = [...data.items.filter((item) => item.path !== record.path), record];
  saveFile(cfg, data);
  return record;
}

/** 把项目纲领写入隔离工作区目录：charter.md 与 charter.json。 */
export function writeProjectCharter(workspaceId: string, markdown: string, json: Record<string, unknown>, cfg: RuntimeConfig = loadConfig()): WorkspaceRecord {
  const record = listWorkspaces(cfg).find((item) => item.id === workspaceId);
  if (!record) throw new Error(`工作区不存在：${workspaceId}`);
  const real = existsSync(record.path) ? realpathSync(record.path) : record.path;
  if (!existsSync(real)) throw new Error(`工作区目录不存在：${real}`);
  writeFileSync(path.join(real, "charter.md"), markdown, "utf8");
  writeJsonAtomic(path.join(real, "charter.json"), json);
  return { ...record, path: real };
}

/** 注册隔离工作区根内的已存在目录。 */
export function addWorkspaceFolder(folderPath: string, cfg: RuntimeConfig = loadConfig()): WorkspaceRecord {
  const abs = resolveHostPath(folderPath, cfg);
  if (!statSync(abs).isDirectory()) throw new Error(`不是目录：${abs}`);
  const record: WorkspaceRecord = {
    id: `ws-${Date.now().toString(36)}`,
    name: path.basename(abs) || abs,
    path: abs,
    kind: "project",
    createdAt: new Date().toISOString(),
    source: "added",
  };
  const data = loadFile(cfg);
  data.items = [...data.items.filter((item) => item.path !== abs), record];
  saveFile(cfg, data);
  return record;
}

/** 重命名注册表中的工作区：只改显示名，磁盘目录保持不变。 */
export function renameWorkspace(workspaceId: string, name: string, cfg: RuntimeConfig = loadConfig()): WorkspaceRecord {
  const safe = sanitizeName(name);
  const data = loadFile(cfg);
  const index = data.items.findIndex((item) => item.id === workspaceId);
  if (index < 0) throw new RuntimeError("NOT_FOUND", `工作区不存在：${workspaceId}`);
  const updated: WorkspaceRecord = { ...data.items[index]!, name: safe };
  data.items = [...data.items.slice(0, index), updated, ...data.items.slice(index + 1)];
  saveFile(cfg, data);
  return updated;
}

/** 从注册表移除工作区：只删注册条目，磁盘目录与其下会话都保留。 */
export function removeWorkspace(workspaceId: string, cfg: RuntimeConfig = loadConfig()): void {
  const data = loadFile(cfg);
  const remaining = data.items.filter((item) => item.id !== workspaceId);
  if (remaining.length === data.items.length) throw new RuntimeError("NOT_FOUND", `工作区不存在：${workspaceId}`);
  data.items = remaining;
  saveFile(cfg, data);
}

/** 浏览主机上的可用目录；Windows 展示每个已挂载盘符，其他系统从文件系统根开始。 */
export function browseDirectories(inputPath?: string, cfg: RuntimeConfig = loadConfig()): { path: string; parent: string | null; roots: Array<{ name: string; path: string }>; entries: Array<{ name: string; path: string; kind: "directory" }> } {
  const abs = resolveHostPath(inputPath?.trim() ?? "", cfg);
  if (!statSync(abs).isDirectory()) throw new RuntimeError("NOT_FOUND", `目录不存在：${abs}`);
  const entries = readdirSync(abs, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => ({ name: entry.name, path: path.join(abs, entry.name), kind: "directory" as const }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const parent = path.dirname(abs);
  const roots = process.platform === "win32"
    ? Array.from({ length: 26 }, (_, index) => String.fromCharCode(65 + index) + ":\\")
        .filter((drive) => existsSync(drive))
        .map((drive) => ({ name: drive, path: drive }))
    : [{ name: path.parse(abs).root || "/", path: path.parse(abs).root || "/" }];
  return { path: abs, parent: parent === abs ? null : parent, roots, entries };
}

/** 把拖入的文件暂存到指定工作区，返回可直接作为会话附件使用的路径。 */
export function importWorkspaceAttachments(
  workspaceId: string,
  roots: Array<{ name: string; kind: "file" | "dir" }>,
  files: Array<{ relativePath: string; contentBase64: string }>,
  cfg: RuntimeConfig = loadConfig(),
): Array<{ path: string; name: string; kind: "file" | "dir" }> {
  const workspace = listWorkspaces(cfg).find((item) => item.id === workspaceId);
  if (!workspace) throw new RuntimeError("NOT_FOUND", `工作区不存在：${workspaceId}`);
  const workspaceRoot = realpathSync(workspace.path);
  const importRoot = path.join(workspaceRoot, ".cordiswarm", "attachments", randomUUID());
  mkdirSync(importRoot, { recursive: true });
  const cleanPart = (value: string): string => {
    const part = value.trim();
    if (!part || part === "." || part === ".." || /[\\/\0]/.test(part)) {
      throw new RuntimeError("INVALID_INPUT", `附件路径无效：${value}`);
    }
    return part;
  };
  for (const item of files) {
    const raw = item.relativePath.replace(/\\/g, "/");
    const segments = raw.split("/").map(cleanPart);
    const target = path.resolve(importRoot, ...segments);
    if (!withinRoot(importRoot, target)) throw new RuntimeError("INVALID_INPUT", `附件路径无效：${item.relativePath}`);
    const bytes = Buffer.from(item.contentBase64, "base64");
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
  return roots.map((root) => {
    const name = cleanPart(root.name);
    const target = path.resolve(importRoot, name);
    if (!withinRoot(importRoot, target)) throw new RuntimeError("INVALID_INPUT", `附件路径无效：${root.name}`);
    if (root.kind === "dir") mkdirSync(target, { recursive: true });
    return { path: target, name, kind: root.kind };
  });
}

/** 在隔离根内新建文件夹，返回新目录绝对路径。 */
export function createSubdirectory(parentPath: string, name: string, cfg: RuntimeConfig = loadConfig()): { path: string } {
  const parent = resolveHostPath(parentPath, cfg);
  if (!statSync(parent).isDirectory()) throw new RuntimeError("INVALID_INPUT", `不是可读目录：${parent}`);
  const trimmed = name.trim();
  if (trimmed === "" || trimmed === "." || trimmed === ".." || /[\\/]/.test(trimmed) || trimmed.includes("\0")) {
    throw new RuntimeError("INVALID_INPUT", "文件夹名不能为空，且不能包含路径分隔符");
  }
  const target = path.join(parent, trimmed);
  if (existsSync(target)) throw new RuntimeError("INVALID_INPUT", `同名目录已存在：${trimmed}`);
  try {
    mkdirSync(target);
  } catch (error) {
    throw new RuntimeError("RESOURCE_UNAVAILABLE", `新建文件夹失败：${error instanceof Error ? error.message : String(error)}`);
  }
  return { path: target };
}

/** 列出隔离根内目录一层子项。 */
export function listDirEntries(dirPath: string, limit = 200, cfg: RuntimeConfig = loadConfig()): Array<{ name: string; kind: "dir" | "file" }> {
  const abs = resolveHostPath(dirPath, cfg);
  if (!statSync(abs).isDirectory()) throw new RuntimeError("NOT_FOUND", `不是可读目录：${abs}`);
  const entries: Array<{ name: string; kind: "dir" | "file" }> = [];
  const boundedLimit = Math.max(0, Math.floor(limit));
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (entries.length >= boundedLimit) break;
    if (entry.isSymbolicLink()) continue;
    try {
      const candidate = path.join(abs, entry.name);
      const direct = lstatSync(candidate);
      if (!direct.isDirectory() && !direct.isFile()) continue;
      const canonical = realpathSync(candidate);
      if (lstatSync(candidate).isSymbolicLink()) continue;
      entries.push({ name: entry.name, kind: direct.isDirectory() ? "dir" : "file" });
    } catch {
      continue;
    }
  }
  return entries;
}
