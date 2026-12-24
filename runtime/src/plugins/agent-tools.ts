import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { RuntimeConfig } from "../config.ts";
import type { CapabilityPlugin, Provider } from "../capabilities/types.ts";
import { npKnowledge } from "../bridge.ts";
import { SwarmStore, hashFileSync } from "../swarm/store.ts";
import { documentBuffer } from "../shared/documents.ts";
import { createApproval, actionDigest, redactText, requireApproval } from "../swarm/approval.ts";
import { RuntimeError, shortId, resolveSessionPermission } from "../swarm/types.ts";
import type { ResearchArtifact, SessionPermission, SessionSandbox, SourceReference } from "../swarm/types.ts";
import type { EngineResult } from "./kb-engine.ts";

/** 一次工具调用的输出上限：文本 64 KiB，命令输出 256 KiB。 */
const TEXT_PAGE_DEFAULT = 64 * 1024;
const TEXT_PAGE_MAX = 1024 * 1024;
const COMMAND_OUTPUT_MAX = 256 * 1024;
const COMMAND_TIMEOUT_DEFAULT = 120_000;

export interface AgentToolOptions {
  sessionId: string;
  /** 危险动作的审批摘要；未批准时返回 APPROVAL_REQUIRED。 */
  approvalDigest?: string;
  signal?: AbortSignal;
}

/** 文件系统根与操作系统目录：danger-full-access 下仍拒绝访问。 */
function systemDirectories(): string[] {
  const directories = ["/bin", "/boot", "/dev", "/etc", "/lib", "/proc", "/sbin", "/sys", "/usr", "/var", "/System", "/Library"];
  const windows = process.env.SystemRoot ?? process.env.windir;
  if (windows) {
    const parent = path.dirname(path.resolve(windows));
    directories.push(
      path.resolve(windows),
      path.join(parent, "Program Files"),
      path.join(parent, "Program Files (x86)"),
      path.join(parent, "ProgramData"),
    );
  }
  return directories.map((item) => path.resolve(item));
}

/** 目标是否为文件系统根或操作系统目录。 */
function isSystemPath(target: string): boolean {
  if (target === path.parse(target).root) return true;
  return systemDirectories().some((item) => target === item || target.startsWith(item + path.sep));
}

export interface WorkspaceReadResult {
  relativePath: string;
  content: string;
  offset: number;
  nextOffset: number;
  totalBytes: number;
  hasMore: boolean;
}

export interface WorkspaceWriteResult {
  artifact: ResearchArtifact;
  absolutePath: string;
  bytes: number;
  hash: string;
  overwritten: boolean;
}

export interface CommandRunResult {
  executable: string;
  args: string[];
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  artifacts?: ResearchArtifact[];
}

/** 工作区文件写入/删除或命令执行的审批摘要。 */
export function toolActionDigest(input: {
  kind: "command" | "write" | "delete";
  command?: string;
  args?: string[];
  relativePath?: string;
  content?: string;
  hostId?: string;
}): string {
  return actionDigest({
    kind: input.kind,
    ...(input.command === undefined ? {} : { command: input.command }),
    args: input.kind === "write" && input.content !== undefined
      ? [createHash("sha256").update(input.content).digest("hex")]
      : input.args ?? [],
    paths: input.relativePath === undefined ? [] : [input.relativePath],
    ...(input.hostId === undefined ? {} : { hostId: input.hostId }),
  });
}

/**
 * 通用 Agent 工具能力。
 *
 * - 工作区文件读写、列目录与删除都限制在会话专属工作目录内，越界与符号链接
 *   逃逸按 ACCESS_DENIED 拒绝。
 * - 覆盖已有文件、删除文件与执行参数化命令属于高风险动作，必须绑定审批摘要；
 *   命令、参数或内容变化都会让摘要失效，需要重新确认。
 * - 写入的文件登记为会话产物，知识检索结果保存为可追溯来源。
 */
export function createAgentToolsPlugin(cfg: RuntimeConfig): CapabilityPlugin {
  const store = new SwarmStore(cfg.storeDir);
  const workspaceRoot = cfg.agentWorkspaceRoot;

  const sessionRoot = (sessionId: string): string => {
    if (typeof sessionId !== "string" || sessionId.trim() === "") {
      throw new RuntimeError("INVALID_INPUT", "agent.tools 需要 sessionId");
    }
    const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
    const root = path.join(workspaceRoot, safe);
    mkdirSync(root, { recursive: true });
    return root;
  };

  /** 会话权限：显式字段优先，缺失时由既有 accessMode 推导。 */
  const permissionFor = (sessionId: string): SessionPermission =>
    resolveSessionPermission(store.readSession(sessionId));

  const requireWritableSandbox = (sessionId: string, action: string): void => {
    if (permissionFor(sessionId).sandbox === "read-only") {
      throw new RuntimeError("ACCESS_DENIED", `沙箱为 read-only：${action}不可用`);
    }
  };

  const requireApprovalFlow = (sessionId: string, action: string): void => {
    if (permissionFor(sessionId).approval !== "never") return;
    throw new RuntimeError("APPROVAL_REQUIRED", `审批策略为 never：${action}直接拒绝，未发起审批请求`);
  };

  const resolveInside = (
    sessionId: string,
    relativePath: string,
    sandbox: SessionSandbox = permissionFor(sessionId).sandbox,
  ): { root: string; absolute: string; relative: string } => {
    if (typeof relativePath !== "string" || relativePath.trim() === "") {
      throw new RuntimeError("INVALID_INPUT", "路径不能为空");
    }
    const fullAccess = sandbox === "danger-full-access";
    if (path.isAbsolute(relativePath) && !fullAccess) {
      throw new RuntimeError("ACCESS_DENIED", "工作区路径必须是相对路径");
    }
    const root = sessionRoot(sessionId);
    const absolute = path.resolve(root, relativePath);
    const realRoot = realpathSync(root);
    const probe = existsSync(absolute) ? realpathSync(absolute) : absolute;
    if (fullAccess) {
      if (isSystemPath(probe)) throw new RuntimeError("ACCESS_DENIED", `系统目录不可访问：${relativePath}`);
    } else if (probe !== realRoot && !probe.startsWith(realRoot + path.sep)) {
      throw new RuntimeError("ACCESS_DENIED", `工作区路径越界：${relativePath}`);
    }
    const relative = path.relative(root, absolute).replace(/\\/g, "/");
    return { root, absolute, relative: relative === "" ? "." : relative };
  };

  const requireHighRiskApproval = (sessionId: string, digest: string, summary: string, tool?: { name: string; arguments: string }): void => {
    try {
      requireApproval(store.readApprovals({ sessionId }).filter(a => !a.executedAt && a.status !== "superseded" && !(a.tool && a.status === "rejected")), digest);
    } catch (error) {
      if (error instanceof RuntimeError && error.code === "APPROVAL_REQUIRED") {
        const pending = store.readApprovals({ sessionId }).find(a => a.actionDigest === digest && a.status === "pending");
        const id = pending?.id ?? shortId("approval");
        if (!pending) store.upsertApproval({ ...createApproval({ id, sessionId, kind: "destructive", subjectVersion: 1, summary: redactText(summary), digest }), ...(tool ? { tool } : {}) });
        throw new RuntimeError("APPROVAL_REQUIRED", summary + "，等待用户确认", id);
      }
      throw error;
    }
  };

  const registerFile = (input: {
    sessionId: string;
    absolutePath: string;
    relativePath: string;
    kind: ResearchArtifact["kind"];
    summary?: string;
  }): ResearchArtifact => {
    const root = sessionRoot(input.sessionId);
    const inside = input.absolutePath === root || input.absolutePath.startsWith(root + path.sep);
    const artifact: ResearchArtifact = {
      id: shortId("art"),
      sessionId: input.sessionId,
      hostId: "local",
      workspacePath: inside ? root : path.dirname(input.absolutePath),
      kind: input.kind,
      relativePath: inside ? input.relativePath : path.basename(input.absolutePath),
      hash: hashFileSync(input.absolutePath),
      bytes: statSync(input.absolutePath).size,
      createdAt: new Date().toISOString(),
      ...(input.summary === undefined ? {} : { summary: input.summary }),
    };
    return store.registerArtifact(artifact);
  };

  const provider: Provider = {
    /** 读取工作区内文件的一段内容。 */
    read(sessionId: string, relativePath: string, opts: { offset?: number; limit?: number } = {}): WorkspaceReadResult {
      const target = resolveInside(sessionId, relativePath);
      if (!existsSync(target.absolute)) throw new RuntimeError("NOT_FOUND", `文件不存在：${target.relative}`);
      if (statSync(target.absolute).isDirectory()) {
        throw new RuntimeError("INVALID_INPUT", `目标是目录：${target.relative}`);
      }
      const buffer = readFileSync(target.absolute);
      const offset = Math.max(0, Math.min(Math.floor(opts.offset ?? 0), buffer.length));
      const limit = Math.max(1, Math.min(Math.floor(opts.limit ?? TEXT_PAGE_DEFAULT), TEXT_PAGE_MAX));
      const slice = buffer.subarray(offset, offset + limit);
      return {
        relativePath: target.relative,
        content: slice.toString("utf8"),
        offset,
        nextOffset: offset + slice.length,
        totalBytes: buffer.length,
        hasMore: offset + slice.length < buffer.length,
      };
    },

    /** 列出工作区目录；目录本身就是会话边界。 */
    list(sessionId: string, relativeDir: string = "."): Array<{ name: string; kind: "file" | "directory"; bytes: number }> {
      const target = resolveInside(sessionId, relativeDir);
      if (!existsSync(target.absolute)) throw new RuntimeError("NOT_FOUND", `目录不存在：${target.relative}`);
      return readdirSync(target.absolute, { withFileTypes: true }).map((entry) => {
        const entryPath = path.join(target.absolute, entry.name);
        return {
          name: entry.name,
          kind: entry.isDirectory() ? "directory" as const : "file" as const,
          bytes: entry.isDirectory() ? 0 : statSync(entryPath).size,
        };
      });
    },

    /** 写入工作区文件，覆盖已有文件必须先由用户确认。 */
    write(
      sessionId: string,
      relativePath: string,
      content: string,
      opts: AgentToolOptions & { kind?: ResearchArtifact["kind"]; summary?: string } = { sessionId },
    ): WorkspaceWriteResult {
      if (typeof content !== "string") throw new RuntimeError("INVALID_INPUT", "content 必须是字符串");
      requireWritableSandbox(sessionId, "写入文件");
      const target = resolveInside(sessionId, relativePath);
      const overwritten = existsSync(target.absolute);
      if (overwritten) {
        requireApprovalFlow(sessionId, "覆盖已有文件");
        const digest = toolActionDigest({ kind: "write", relativePath: target.relative, content });
        if (opts.approvalDigest && opts.approvalDigest !== digest) throw new RuntimeError("APPROVAL_REQUIRED", "写入请求已变更，请确认当前请求");
        requireHighRiskApproval(sessionId, digest, "覆盖文件 " + target.relative, { name: "write", arguments: JSON.stringify({ path: relativePath, content }) });
      }
      mkdirSync(path.dirname(target.absolute), { recursive: true });
      writeFileSync(target.absolute, content, "utf8");
      const artifact = registerFile({
        sessionId,
        absolutePath: target.absolute,
        relativePath: target.relative,
        kind: opts.kind ?? "file",
        ...(opts.summary === undefined ? {} : { summary: opts.summary }),
      });
      return {
        artifact,
        absolutePath: target.absolute,
        bytes: artifact.bytes ?? statSync(target.absolute).size,
        hash: artifact.hash,
        overwritten,
      };
    },

    /** 删除工作区文件；始终需要审批。 */
    remove(sessionId: string, relativePath: string, opts: AgentToolOptions): { removed: string } {
      requireWritableSandbox(sessionId, "删除文件");
      requireApprovalFlow(sessionId, "删除文件");
      const target = resolveInside(sessionId, relativePath);
      const digest = toolActionDigest({ kind: "delete", relativePath: target.relative });
      if (opts?.approvalDigest !== digest) {
        throw new RuntimeError("APPROVAL_REQUIRED", `删除文件需要审批 ${digest.slice(0, 12)}`);
      }
      requireHighRiskApproval(sessionId, digest, "删除文件");
      if (!existsSync(target.absolute)) throw new RuntimeError("NOT_FOUND", `文件不存在：${target.relative}`);
      rmSync(target.absolute, { recursive: true, force: true });
      return { removed: target.relative };
    },

    /** 执行参数化命令；命令与参数都绑定审批。 */
    async command(sessionId: string, executable: string, args: string[] = [], opts: AgentToolOptions & { cwd?: string; timeoutMs?: number } = { sessionId }): Promise<CommandRunResult> {
      if (typeof executable !== "string" || executable.trim() === "") {
        throw new RuntimeError("INVALID_INPUT", "executable 不能为空");
      }
      requireWritableSandbox(sessionId, "执行命令");
      requireApprovalFlow(sessionId, "执行命令");
      const target = resolveInside(sessionId, opts.cwd ?? ".");
      const digest = toolActionDigest({ kind: "command", command: executable, args, relativePath: target.relative, hostId: "local" });
      if (opts.approvalDigest && opts.approvalDigest !== digest) throw new RuntimeError("APPROVAL_REQUIRED", "命令请求已变更，请确认当前请求");
      requireHighRiskApproval(sessionId, digest, "执行命令 " + executable + " " + args.join(" "), { name: "command", arguments: JSON.stringify({ executable, args }) });
      mkdirSync(target.absolute, { recursive: true });
      const snapshot = (): Map<string, string> => {
        const files = new Map<string, string>();
        const walk = (dir: string): void => { for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (["node_modules", ".git", ".venv", "__pycache__"].includes(entry.name) || entry.isSymbolicLink()) continue;
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(file);
          else if (entry.isFile()) { const stat = statSync(file, { throwIfNoEntry: false }); if (stat) files.set(file, stat.size + ":" + stat.mtimeMs); }
        } };
        walk(target.absolute);
        return files;
      };
      const before = snapshot();
      return await new Promise<CommandRunResult>((resolve, reject) => {
        const child = spawn(executable, args, { cwd: target.absolute, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], signal: opts.signal });
        let stdout = "";
        let stderr = "";
        let truncated = false;
        const append = (current: string, chunk: string): string => {
          if (current.length >= COMMAND_OUTPUT_MAX) {
            truncated = true;
            return current;
          }
          const next = current + chunk;
          if (next.length > COMMAND_OUTPUT_MAX) {
            truncated = true;
            return next.slice(0, COMMAND_OUTPUT_MAX);
          }
          return next;
        };
        child.stdout?.on("data", (chunk: Buffer) => {
          stdout = append(stdout, chunk.toString("utf8"));
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          stderr = append(stderr, chunk.toString("utf8"));
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new RuntimeError("RESOURCE_UNAVAILABLE", `命令超时：${executable}`));
        }, Math.max(1, opts.timeoutMs ?? COMMAND_TIMEOUT_DEFAULT));
        child.on("error", (error) => {
          clearTimeout(timer);
          reject(new RuntimeError("RESOURCE_UNAVAILABLE", redactText(error.message)));
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (opts.signal?.aborted) return;
          try { resolve({
            executable,
            args,
            exitCode: code,
            stdout: redactText(stdout),
            stderr: redactText(stderr),
            truncated,
            artifacts: [...snapshot()].filter(([file, state]) => before.get(file) !== state).map(([file]) => registerFile({ sessionId, absolutePath: file, relativePath: path.relative(sessionRoot(sessionId), file).replace(/\\/g, "/"), kind: path.extname(file).toLowerCase() === ".pdf" ? "pdf" : "file" })),
          }); } catch (error) { reject(error); }
        });
      });
    },

    async document(sessionId: string, input: { path: string; format: "pdf" | "docx"; title?: string; content: string }): Promise<{ artifact: ResearchArtifact; absolutePath: string }> {
      requireWritableSandbox(sessionId, "生成文档");
      if (input.format !== "pdf" && input.format !== "docx") throw new RuntimeError("INVALID_INPUT", "文档格式应为 pdf 或 docx");
      if (typeof input.content !== "string" || !input.content.trim()) throw new RuntimeError("INVALID_INPUT", "文档正文不能为空");
      const target = resolveInside(sessionId, input.path);
      if (path.extname(target.absolute).toLowerCase() !== "." + input.format) throw new RuntimeError("INVALID_INPUT", "文件扩展名与文档格式不一致");
      if (existsSync(target.absolute)) {
        requireApprovalFlow(sessionId, "覆盖文档");
        const digest = toolActionDigest({ kind: "write", relativePath: target.relative, content: JSON.stringify(input) });
        requireHighRiskApproval(sessionId, digest, "覆盖文档 " + target.relative, { name: "document", arguments: JSON.stringify(input) });
      }
      const buffer = await documentBuffer(input);
      mkdirSync(path.dirname(target.absolute), { recursive: true });
      writeFileSync(target.absolute, buffer);
      const artifact = registerFile({ sessionId, absolutePath: target.absolute, relativePath: target.relative, kind: input.format === "pdf" ? "pdf" : "file" });
      if (input.format === "docx") { artifact.previewText = [input.title, input.content].filter(Boolean).join("\n\n"); store.registerArtifact(artifact); }
      return { artifact, absolutePath: target.absolute };
    },

    /** 知识库检索：返回真实匹配结果并保存可追溯来源。 */
    async knowledge(sessionId: string, query: string, opts: { trace?: boolean } = {}): Promise<{ matches: EngineResult; source: SourceReference }> {
      if (typeof query !== "string" || query.trim() === "") {
        throw new RuntimeError("INVALID_INPUT", "query 不能为空");
      }
      const result = await npKnowledge(["engine", query, ...(opts.trace ? ["--trace"] : [])]);
      if (result.exitCode !== 0) {
        throw new RuntimeError(
          "RESOURCE_UNAVAILABLE",
          `知识检索失败（exit=${result.exitCode}）：${redactText(result.stderr || result.stdout).slice(0, 500)}`,
        );
      }
      const lines = result.stdout.split(/\r?\n/);
      const start = lines.findIndex((line) => line.trimStart().startsWith("{"));
      if (start === -1) {
        throw new RuntimeError("RESOURCE_UNAVAILABLE", `知识检索输出无法解析：${redactText(result.stdout).slice(0, 300)}`);
      }
      const matches = JSON.parse(lines.slice(start).join("\n")) as EngineResult;
      const source: SourceReference = {
        id: shortId("src"),
        type: "knowledge",
        title: matches.title ?? query,
        locator: `knowledge:${matches.id ?? "gap"}`,
        retrievedAt: new Date().toISOString(),
        accessStatus: matches.hit ? "available" : "unavailable",
      };
      store.upsertSource(source);
      return { matches, source };
    },

    /** 读取已登记产物；跨会话访问被拒绝。 */
    artifact(sessionId: string, artifactId: string, opts: { offset?: number; limit?: number } = {}): WorkspaceReadResult & { artifact: ResearchArtifact } {
      const artifact = store.readArtifact(artifactId);
      if (!artifact) throw new RuntimeError("NOT_FOUND", `产物不存在：${artifactId}`);
      if (artifact.sessionId !== sessionId) throw new RuntimeError("ACCESS_DENIED", "产物不属于该会话");
      const absolute = store.resolveArtifactPath(artifact);
      const buffer = readFileSync(absolute);
      const offset = Math.max(0, Math.min(Math.floor(opts.offset ?? 0), buffer.length));
      const limit = Math.max(1, Math.min(Math.floor(opts.limit ?? TEXT_PAGE_DEFAULT), TEXT_PAGE_MAX));
      const slice = buffer.subarray(offset, offset + limit);
      return {
        artifact,
        relativePath: artifact.relativePath,
        content: redactText(slice.toString("utf8")),
        offset,
        nextOffset: offset + slice.length,
        totalBytes: buffer.length,
        hasMore: offset + slice.length < buffer.length,
      };
    },
  } as Provider;

  return {
    name: "agent-tools",
    def: {
      service: "agent.tools",
      methods: ["read", "list", "write", "remove", "command", "document", "knowledge", "artifact"],
      description: "工作区文件、参数化命令、知识检索与产物访问",
    },
    panel: {
      title: "工作区工具",
      description: "工作区文件、命令与产物的读写入口",
      kind: "summary",
    },
    provider,
  };
}

export default createAgentToolsPlugin;
