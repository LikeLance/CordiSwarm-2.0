/** ctx.fs shim：把 DSH FileSystem（packages/fs/fs/src/index.ts:86-278）映射到 Node fs。
 *
 * 每个实现注释 DSH API 名与出处 file:line；文件系统访问限制在允许根内，越界抛 ACCESS_DENIED。
 */

import { randomBytes } from "node:crypto";
import { createReadStream, type BigIntStats } from "node:fs";
import * as fsp from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DshCompatError, FsCompatError, errorText, type FsErrorCode } from "./errors.ts";
import type { DshRoots } from "./roots.ts";
import type { DshRecorder } from "./types.ts";

/** FsTarget（packages/fs/fs/src/types.ts:60-68）：targetKey 为 realpath 身份，displayPath 面向展示。 */
export interface DshFsTarget {
  targetKey: string;
  displayPath: string;
}

/** FsWriteIntent（packages/fs/fs/src/types.ts:123-125）。 */
export type DshFsWriteIntent = { kind: "createIfAbsent" } | { kind: "replaceIfVersion"; version: string };

/** FsEditRequest（packages/fs/fs/src/types.ts:147-154）。 */
export interface DshFsEditRequest {
  oldString: string;
  newString: string;
  replaceAll: boolean;
}

/** Node errno → FsErrorCode（packages/fs/fs/src/types.ts:175-188）。 */
const ERRNO_CODES: Record<string, FsErrorCode> = {
  ENOENT: "FS_NOT_FOUND",
  EISDIR: "FS_NOT_REGULAR_FILE",
  ENOTDIR: "FS_NOT_DIRECTORY",
  EACCES: "FS_PERMISSION_DENIED",
  EPERM: "FS_PERMISSION_DENIED",
  ELOOP: "FS_IO_ERROR",
  ENOSPC: "FS_IO_ERROR",
  EMFILE: "FS_IO_ERROR",
};

/** 二进制探测量（与 DSH 后端一致的 NUL 探测窗口）。 */
const TEXT_PROBE_BYTES = 8192;

function isAbort(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || (error as { code?: unknown }).code === "ABORT_ERR";
}

/** Node 错误 → FsError（已带 code 的原样透传）。 */
function toFsError(verb: string, displayPath: string, error: unknown): FsCompatError {
  if (error instanceof FsCompatError) return error;
  if (isAbort(error)) return new FsCompatError(verb + " aborted", "FS_ABORTED", { cause: error });
  const errno = (error as { code?: unknown } | null)?.code;
  const code = typeof errno === "string" ? ERRNO_CODES[errno] : undefined;
  return new FsCompatError(
    verb + ' "' + displayPath + '" 失败：' + errorText(error),
    code ?? "FS_IO_ERROR",
    { cause: error },
  );
}

/** 高分辨率身份与新鲜度令牌（packages/fs/fs-local/src/fsio.ts:74-76 的同类派生）。 */
function versionOf(info: BigIntStats): string {
  return info.dev + ":" + info.ino + ":" + info.size + ":" + info.mtimeNs + ":" + info.ctimeNs;
}

function typeOf(info: BigIntStats): "file" | "directory" | "other" {
  if (info.isFile()) return "file";
  if (info.isDirectory()) return "directory";
  return "other";
}

/** 缺失目标的 realpath 身份：realpath 最近的已存在祖先并接回缺失后缀（fsio.ts:138-146）。 */
async function realpathForMissing(absolute: string): Promise<string> {
  let current = absolute;
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = await fsp.realpath(current);
      return suffix.length === 0 ? real : path.join(real, ...suffix);
    } catch (error) {
      const errno = (error as { code?: unknown } | null)?.code;
      if (errno !== "ENOENT" && errno !== "ENOTDIR") throw error;
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** 行尾归一（packages/fs/fs-local/src/fsio.ts normalizeLineEndings/restoreLineEndings 的等价物）。 */
function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function dominantEol(text: string): string {
  return /\r\n/.test(text) ? "\r\n" : "\n";
}

function restoreLineEndings(text: string, eol: string): string {
  return eol === "\n" ? text : text.replace(/\n/g, eol);
}

function assertTextBuffer(buffer: Buffer, displayPath: string): void {
  if (buffer.subarray(0, TEXT_PROBE_BYTES).includes(0)) {
    throw new FsCompatError('"' + displayPath + '" 不是 UTF-8 文本（含 NUL 字节）', "FS_NOT_TEXT");
  }
}

/** 原子发布：同目录临时文件 + rename（fsio.ts writeFileAtomic 的等价物）。 */
async function writeFileAtomic(absolute: string, content: string, signal?: AbortSignal): Promise<void> {
  const temp = path.join(
    path.dirname(absolute),
    "." + path.basename(absolute) + "." + randomBytes(6).toString("hex") + ".tmp",
  );
  try {
    await fsp.writeFile(temp, content, signal === undefined ? { encoding: "utf8" } : { encoding: "utf8", signal });
    await fsp.rename(temp, absolute);
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * 本地 FileSystem 实现（packages/fs/fs/src/index.ts:86-278 的 13 个抽象成员全部落地）。
 * 语义差异：无 sandbox 后端（sandboxMode 恒 undefined，sandboxPolicy 参数按裸后端语义忽略）。
 */
export class DshFsService {
  readonly roots: DshRoots;
  private readonly recorder: DshRecorder;

  constructor(options: { roots: DshRoots; recorder: DshRecorder }) {
    this.roots = options.roots;
    this.recorder = options.recorder;
  }

  /** ctx.fs.sandboxMode —— packages/fs/fs/src/index.ts:103-105；裸后端不限制。 */
  get sandboxMode(): undefined {
    return undefined;
  }

  /** ctx.fs.resolve(path, opts) —— packages/fs/fs/src/index.ts:116。 */
  async resolve(input: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<DshFsTarget> {
    this.recorder.api("ctx.fs.resolve", "packages/fs/fs/src/index.ts:116");
    if (opts?.signal?.aborted) throw new FsCompatError("resolve aborted", "FS_ABORTED");
    if (typeof input !== "string" || input.trim().length === 0) {
      throw new FsCompatError("file_path must be a non-empty string", "FS_NOT_FOUND");
    }
    const base = typeof opts?.cwd === "string" && opts.cwd.length > 0 ? opts.cwd : this.roots.workspaceRoot;
    const displayPath = this.roots.assert(path.resolve(base, input), "ctx.fs.resolve");
    let targetKey: string;
    try {
      targetKey = await realpathForMissing(displayPath);
    } catch (error) {
      throw toFsError("resolve", displayPath, error);
    }
    // 逻辑路径与真实路径都必须在允许根内，挡掉经符号链接的越界。
    this.roots.assert(targetKey, "ctx.fs.resolve");
    if (opts?.signal?.aborted) throw new FsCompatError("resolve aborted", "FS_ABORTED");
    return { targetKey, displayPath };
  }

  /** ctx.fs.processPath(target) —— packages/fs/fs/src/index.ts:126。 */
  processPath(target: DshFsTarget): string {
    this.recorder.api("ctx.fs.processPath", "packages/fs/fs/src/index.ts:126");
    return this.targetPath(target, "ctx.fs.processPath");
  }

  /** ctx.fs.processPathFromHostPath(hostPath) —— packages/fs/fs/src/index.ts:136。 */
  processPathFromHostPath(hostPath: string): string | undefined {
    this.recorder.api("ctx.fs.processPathFromHostPath", "packages/fs/fs/src/index.ts:136");
    if (typeof hostPath !== "string" || !path.isAbsolute(hostPath)) return undefined;
    const resolved = path.resolve(hostPath);
    return this.roots.contains(resolved) ? resolved : undefined;
  }

  /** ctx.fs.fileUrl(target) —— packages/fs/fs/src/index.ts:148。 */
  fileUrl(target: DshFsTarget): string {
    this.recorder.api("ctx.fs.fileUrl", "packages/fs/fs/src/index.ts:148");
    return pathToFileURL(this.targetPath(target, "ctx.fs.fileUrl")).href;
  }

  /** ctx.fs.contains(parent, child) —— packages/fs/fs/src/index.ts:157。 */
  contains(parent: DshFsTarget, child: DshFsTarget): boolean {
    this.recorder.api("ctx.fs.contains", "packages/fs/fs/src/index.ts:157");
    const relative = path.relative(this.targetPath(parent, "ctx.fs.contains"), this.targetPath(child, "ctx.fs.contains"));
    return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
  }

  /** ctx.fs.stat(target, signal) —— packages/fs/fs/src/index.ts:165。 */
  async stat(target: DshFsTarget, signal?: AbortSignal): Promise<{ version: string; type: "file" | "directory" | "other"; size?: number } | undefined> {
    this.recorder.api("ctx.fs.stat", "packages/fs/fs/src/index.ts:165");
    const absolute = this.targetPath(target, "ctx.fs.stat");
    signal?.throwIfAborted();
    try {
      const info = await fsp.stat(absolute, { bigint: true });
      signal?.throwIfAborted();
      return { version: versionOf(info), type: typeOf(info), size: Number(info.size) };
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "ENOENT") return undefined;
      throw toFsError("stat", absolute, error);
    }
  }

  /** ctx.fs.lstat(path, opts, signal) —— packages/fs/fs/src/index.ts:181。 */
  async lstat(input: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<{ version: string; type: "file" | "directory" | "symlink" | "other"; size?: number } | undefined> {
    this.recorder.api("ctx.fs.lstat", "packages/fs/fs/src/index.ts:181");
    if (typeof input !== "string" || input.trim().length === 0) {
      throw new FsCompatError("file_path must be a non-empty string", "FS_NOT_FOUND");
    }
    const base = typeof opts?.cwd === "string" && opts.cwd.length > 0 ? opts.cwd : this.roots.workspaceRoot;
    const absolute = this.roots.assert(path.resolve(base, input), "ctx.fs.lstat");
    signal?.throwIfAborted();
    try {
      const info = await fsp.lstat(absolute, { bigint: true });
      signal?.throwIfAborted();
      const type = info.isSymbolicLink() ? "symlink" : typeOf(info);
      return { version: versionOf(info), type, size: Number(info.size) };
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "ENOENT") return undefined;
      throw toFsError("lstat", absolute, error);
    }
  }

  /** ctx.fs.readText(target, signal) —— packages/fs/fs/src/index.ts:189。 */
  async readText(target: DshFsTarget, signal?: AbortSignal): Promise<string> {
    this.recorder.api("ctx.fs.readText", "packages/fs/fs/src/index.ts:189");
    const absolute = this.targetPath(target, "ctx.fs.readText");
    await this.assertRegularFile(absolute, signal);
    try {
      const buffer = await fsp.readFile(absolute, signal === undefined ? {} : { signal });
      assertTextBuffer(buffer, absolute);
      return buffer.toString("utf8");
    } catch (error) {
      throw toFsError("readText", absolute, error);
    }
  }

  /** ctx.fs.streamText(target, signal) —— packages/fs/fs/src/index.ts:200。 */
  async streamText(target: DshFsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    this.recorder.api("ctx.fs.streamText", "packages/fs/fs/src/index.ts:200");
    const absolute = this.targetPath(target, "ctx.fs.streamText");
    return this.iterateText(absolute, signal);
  }

  /** ctx.fs.readBytes(target, signal, maxBytes) —— packages/fs/fs/src/index.ts:212。 */
  async readBytes(target: DshFsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    this.recorder.api("ctx.fs.readBytes", "packages/fs/fs/src/index.ts:212");
    const absolute = this.targetPath(target, "ctx.fs.readBytes");
    const info = await this.assertRegularFile(absolute, signal);
    if (Number(info.size) > maxBytes) {
      throw new FsCompatError('"' + absolute + '" 超过读取上限 ' + maxBytes + " 字节", "FS_TOO_LARGE");
    }
    try {
      const buffer = await fsp.readFile(absolute, signal === undefined ? {} : { signal });
      return new Uint8Array(buffer);
    } catch (error) {
      throw toFsError("readBytes", absolute, error);
    }
  }

  /** ctx.fs.readByteRange(target, range, signal) —— packages/fs/fs/src/index.ts:227。 */
  async readByteRange(target: DshFsTarget, range: { offset: number; length: number }, signal?: AbortSignal): Promise<Uint8Array> {
    this.recorder.api("ctx.fs.readByteRange", "packages/fs/fs/src/index.ts:227");
    const absolute = this.targetPath(target, "ctx.fs.readByteRange");
    const offset = range?.offset;
    const length = range?.length;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
      throw new DshCompatError("INVALID_DEFINITION", "readByteRange 需要非负整数 offset/length", "ctx.fs.readByteRange");
    }
    signal?.throwIfAborted();
    let handle: fsp.FileHandle | undefined;
    try {
      handle = await fsp.open(absolute, "r");
      const buffer = Buffer.alloc(length);
      const read = await handle.read(buffer, 0, length, offset);
      return new Uint8Array(buffer.subarray(0, read.bytesRead));
    } catch (error) {
      throw toFsError("readByteRange", absolute, error);
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  /** ctx.fs.listDir(target, signal) —— packages/fs/fs/src/index.ts:236。 */
  async listDir(target: DshFsTarget, signal?: AbortSignal): Promise<Array<{ name: string; type: "file" | "directory" | "other"; target: DshFsTarget }>> {
    this.recorder.api("ctx.fs.listDir", "packages/fs/fs/src/index.ts:236");
    const absolute = this.targetPath(target, "ctx.fs.listDir");
    signal?.throwIfAborted();
    try {
      const entries = await fsp.readdir(absolute, { withFileTypes: true });
      const sorted = [...entries].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
      const out: Array<{ name: string; type: "file" | "directory" | "other"; target: DshFsTarget }> = [];
      for (const entry of sorted) {
        const displayPath = this.roots.assert(path.join(absolute, entry.name), "ctx.fs.listDir");
        const type = entry.isFile() ? "file" : entry.isDirectory() ? "directory" : "other";
        out.push({ name: entry.name, type, target: { targetKey: await realpathForMissing(displayPath), displayPath } });
      }
      return out;
    } catch (error) {
      throw toFsError("listDir", absolute, error);
    }
  }

  /** ctx.fs.writeText(target, content, expected, signal, sandboxPolicy) —— packages/fs/fs/src/index.ts:250。 */
  async writeText(
    target: DshFsTarget,
    content: string,
    expected?: DshFsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<{ operation: "create" | "update"; version: string; before: string | null; after: string }> {
    this.recorder.api("ctx.fs.writeText", "packages/fs/fs/src/index.ts:250");
    void sandboxPolicy;
    const absolute = this.targetPath(target, "ctx.fs.writeText");
    if (typeof content !== "string") {
      throw new DshCompatError("INVALID_DEFINITION", "writeText 需要 string content", "ctx.fs.writeText");
    }
    signal?.throwIfAborted();
    const existing = await this.probe(absolute);
    if (existing !== undefined && existing.type !== "file") {
      throw new FsCompatError('cannot write "' + absolute + '": not a regular file', "FS_NOT_REGULAR_FILE");
    }
    if (expected?.kind === "replaceIfVersion") {
      if (existing === undefined) {
        throw new FsCompatError('cannot write "' + absolute + '": file no longer exists', "FS_STALE_VERSION");
      }
      if (existing.version !== expected.version) {
        throw new FsCompatError('cannot write "' + absolute + '": file changed since it was read', "FS_STALE_VERSION");
      }
    } else if (expected?.kind === "createIfAbsent" && existing !== undefined) {
      throw new FsCompatError('cannot overwrite existing "' + absolute + '" without reading it first', "FS_NOT_OBSERVED");
    }
    const before = existing === undefined ? null : await this.readDiffBasis(absolute);
    try {
      await writeFileAtomic(absolute, content, signal);
    } catch (error) {
      throw toFsError("writeText", absolute, error);
    }
    const after = await this.probe(absolute);
    if (after === undefined) throw new FsCompatError('writeText "' + absolute + '" 后目标消失', "FS_IO_ERROR");
    return { operation: existing === undefined ? "create" : "update", version: after.version, before, after: normalizeLineEndings(content) };
  }

  /** ctx.fs.editText(target, edit, expected, signal, sandboxPolicy) —— packages/fs/fs/src/index.ts:271。 */
  async editText(
    target: DshFsTarget,
    edit: DshFsEditRequest,
    expected?: { version: string },
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<{ version: string; before: string; after: string }> {
    this.recorder.api("ctx.fs.editText", "packages/fs/fs/src/index.ts:271");
    void sandboxPolicy;
    const absolute = this.targetPath(target, "ctx.fs.editText");
    if (edit === null || typeof edit !== "object" || typeof edit.oldString !== "string" || edit.oldString.length === 0) {
      throw new DshCompatError("INVALID_DEFINITION", "editText 需要非空 oldString", "ctx.fs.editText");
    }
    signal?.throwIfAborted();
    const existing = await this.probe(absolute);
    if (existing === undefined) {
      throw new FsCompatError('cannot edit "' + absolute + '": file changed since it was read', "FS_STALE_VERSION");
    }
    if (existing.type !== "file") {
      throw new FsCompatError('cannot edit "' + absolute + '": not a regular file', "FS_NOT_REGULAR_FILE");
    }
    if (expected !== undefined && existing.version !== expected.version) {
      throw new FsCompatError('cannot edit "' + absolute + '": file changed since it was read', "FS_STALE_VERSION");
    }
    let raw: string;
    try {
      const buffer = await fsp.readFile(absolute, signal === undefined ? {} : { signal });
      assertTextBuffer(buffer, absolute);
      raw = buffer.toString("utf8");
    } catch (error) {
      throw toFsError("editText", absolute, error);
    }
    const eol = dominantEol(raw);
    const normalized = normalizeLineEndings(raw);
    const oldString = normalizeLineEndings(edit.oldString);
    const matches = countOccurrences(normalized, oldString);
    if (edit.replaceAll !== true && matches !== 1) {
      throw matches === 0
        ? new FsCompatError('edit not found in "' + absolute + '"', "FS_EDIT_NOT_FOUND")
        : new FsCompatError('ambiguous edit in "' + absolute + '": ' + matches + " matches", "FS_AMBIGUOUS_EDIT");
    }
    if (edit.replaceAll === true && matches === 0) {
      throw new FsCompatError('edit not found in "' + absolute + '"', "FS_EDIT_NOT_FOUND");
    }
    const next = edit.replaceAll === true
      ? normalized.split(oldString).join(edit.newString)
      : normalized.replace(oldString, edit.newString);
    try {
      await writeFileAtomic(absolute, restoreLineEndings(next, eol), signal);
    } catch (error) {
      throw toFsError("editText", absolute, error);
    }
    const after = await this.probe(absolute);
    if (after === undefined) throw new FsCompatError('editText "' + absolute + '" 后目标消失', "FS_IO_ERROR");
    return { version: after.version, before: normalized, after: next };
  }

  /** FsTarget → 绝对路径，同时校验允许根（越界 ACCESS_DENIED）。 */
  private targetPath(target: unknown, api: string): string {
    const key = (target as { targetKey?: unknown } | null | undefined)?.targetKey;
    if (typeof key !== "string" || key.length === 0) {
      throw new DshCompatError("INVALID_DEFINITION", api + " 需要 FsTarget{ targetKey }", api);
    }
    return this.roots.assert(key, api);
  }

  private async probe(absolute: string): Promise<{ version: string; type: "file" | "directory" | "other"; size: number } | undefined> {
    try {
      const info = await fsp.stat(absolute, { bigint: true });
      return { version: versionOf(info), type: typeOf(info), size: Number(info.size) };
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "ENOENT") return undefined;
      throw toFsError("stat", absolute, error);
    }
  }

  private async assertRegularFile(absolute: string, signal?: AbortSignal): Promise<{ size: bigint }> {
    try {
      const info = await fsp.stat(absolute, { bigint: true });
      signal?.throwIfAborted();
      if (!info.isFile()) {
        throw new FsCompatError('"' + absolute + '" 不是常规文件', "FS_NOT_REGULAR_FILE");
      }
      return { size: info.size };
    } catch (error) {
      throw toFsError("stat", absolute, error);
    }
  }

  private async readDiffBasis(absolute: string): Promise<string | null> {
    try {
      const buffer = await fsp.readFile(absolute);
      if (buffer.subarray(0, TEXT_PROBE_BYTES).includes(0)) return null;
      return normalizeLineEndings(buffer.toString("utf8"));
    } catch {
      return null;
    }
  }

  private async *iterateText(absolute: string, signal?: AbortSignal): AsyncIterable<string> {
    const decoder = new TextDecoder("utf-8");
    let first = true;
    try {
      for await (const chunk of createReadStream(absolute, signal === undefined ? {} : { signal })) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        if (first) {
          first = false;
          assertTextBuffer(bytes, absolute);
        }
        yield decoder.decode(bytes, { stream: true });
      }
      yield decoder.decode();
    } catch (error) {
      throw toFsError("streamText", absolute, error);
    }
  }
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index >= 0) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

/** 构造 ctx.fs 服务实例。 */
export function createFsService(options: { roots: DshRoots; recorder: DshRecorder }): DshFsService {
  return new DshFsService(options);
}
