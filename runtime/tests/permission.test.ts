/** 权限双旋钮契约：沙箱模式 × 审批策略；工具可见性、执行门禁与旧字段兼容。 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TEST_API_KEY } from "./helpers/test-values.ts";
import { createApproval, decideApproval } from "../src/swarm/approval.ts";
import { toolActionDigest } from "../src/plugins/agent-tools.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";
import type { Session } from "../src/swarm/types.ts";

const realFetch = globalThis.fetch;

interface RpcReply {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
  code?: string;
}

describe("权限双旋钮", () => {
  let dir: string;
  let handle: ServerHandle;
  /** 每轮模型请求实际暴露的工具名。 */
  let exposedTools: string[][];

  function workspaceOf(sessionId: string): string {
    return path.join(dir, "agent-workspace", sessionId);
  }

  async function rpc(method: string, params: unknown): Promise<RpcReply> {
    const response = await realFetch("http://127.0.0.1:" + handle.port + "/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as RpcReply;
  }

  async function newSession(params: Record<string, unknown> = {}): Promise<string> {
    const created = await rpc("agent.session.create", params);
    expect(created.ok).toBe(true);
    return String((created.result?.session as { id: string }).id);
  }

  async function permissionOf(sessionId: string): Promise<Record<string, unknown>> {
    const reply = await rpc("permission.get", { sessionId });
    expect(reply.ok).toBe(true);
    return reply.result ?? {};
  }

  async function sessionOf(sessionId: string): Promise<Session> {
    const view = await rpc("agent.session.get", { sessionId });
    expect(view.ok).toBe(true);
    return view.result?.session as Session;
  }

  async function statusMessages(sessionId: string): Promise<string[]> {
    const view = await rpc("agent.session.get", { sessionId });
    const messages = (view.result?.messages ?? []) as Array<{ kind: string; content: string }>;
    return messages.filter((message) => message.kind === "status").map((message) => message.content);
  }

  async function execute(sessionId: string, name: string, args: Record<string, unknown>): Promise<{ ok: boolean; content: string }> {
    const turn = await handle.services.sessions.executeTool(sessionId, {
      id: "call-permission",
      name,
      arguments: JSON.stringify(args),
    });
    return { ok: turn.ok, content: turn.content };
  }

  async function runOnce(sessionId: string, text: string): Promise<string[]> {
    const before = exposedTools.length;
    const sent = await rpc("agent.message.send", {
      sessionId,
      text,
      clientRequestId: "req-" + Math.random().toString(36).slice(2),
    });
    expect(sent.ok).toBe(true);
    await handle.services.sessions.drain(sessionId);
    expect(exposedTools.length).toBeGreaterThan(before);
    return exposedTools.at(-1) ?? [];
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-permission-"));
    resetResearchServices();
    vi.stubEnv("OPENCODE_GO_API_KEY", TEST_API_KEY);
    exposedTools = [];
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String((input as { url?: string })?.url ?? "");
      if (url.includes("/chat/completions")) {
        const body = typeof init?.body === "string"
          ? (JSON.parse(init.body) as { tools?: Array<{ function?: { name?: string } }> })
          : {};
        exposedTools.push((body.tools ?? []).map((tool) => tool.function?.name ?? ""));
        return { ok: true, text: async () => "", json: async () => ({ choices: [{ message: { content: "本轮没有工具调用。" } }] }) };
      }
      return await realFetch(input as RequestInfo, init);
    }));
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        agentWorkspaceRoot: path.join(dir, "agent-workspace"),
        sessionStreaming: false,
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "jobs"), maxConcurrentJobs: 2 }],
      }),
    });
  });

  afterEach(async () => {
    await handle.close();
    resetResearchServices();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("缺省权限由预设与既有 accessMode 推导，预设清单可用", async () => {
    const standard = await newSession({ presetId: "standard" });
    expect(await permissionOf(standard)).toMatchObject({ sandbox: "workspace-write", approval: "ask" });
    expect((await sessionOf(standard)).sandbox).toBe("workspace-write");

    const cordis = await newSession({ presetId: "cordis" });
    expect(await permissionOf(cordis)).toMatchObject({ sandbox: "read-only", approval: "ask" });

    const readonly = await newSession({ presetId: "standard", accessMode: "readonly" });
    expect(await permissionOf(readonly)).toMatchObject({ sandbox: "read-only", approval: "ask" });

    const presets = (await permissionOf(standard)).presets as Array<{ id: string; label: string; description: string }>;
    expect(presets.map((preset) => preset.id)).toEqual([
      "read-only",
      "workspace-write",
      "workspace-write-never",
      "danger-full-access",
    ]);
    expect(presets.every((preset) => preset.label.length > 0 && preset.description.length > 0)).toBe(true);

    const missing = await rpc("permission.get", { sessionId: "sess-missing" });
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("会话不存在");
  });

  it("旧存档只有 accessMode 时按 read-only / workspace-write 推导", async () => {
    const now = new Date().toISOString();
    handle.services.store.upsertSession({
      id: "legacy-readonly",
      mode: "general",
      title: "旧只读会话",
      accessMode: "readonly",
      createdAt: now,
      updatedAt: now,
    });
    handle.services.store.upsertSession({
      id: "legacy-write",
      mode: "general",
      title: "旧会话",
      createdAt: now,
      updatedAt: now,
    });
    expect(await permissionOf("legacy-readonly")).toMatchObject({ sandbox: "read-only", approval: "ask" });
    expect(await permissionOf("legacy-write")).toMatchObject({ sandbox: "workspace-write", approval: "ask" });
  });

  it("permission.set 两个旋钮独立生效并同步旧 accessMode", async () => {
    const sessionId = await newSession({ presetId: "minimal" });

    const readOnly = await rpc("permission.set", { sessionId, sandbox: "read-only" });
    expect(readOnly.ok).toBe(true);
    expect(readOnly.result?.permission).toEqual({ sandbox: "read-only", approval: "ask" });
    expect((await sessionOf(sessionId)).accessMode).toBe("readonly");

    const never = await rpc("permission.set", { sessionId, approval: "never" });
    expect(never.result?.permission).toEqual({ sandbox: "read-only", approval: "never" });
    expect((await sessionOf(sessionId)).accessMode).toBe("readonly");

    const full = await rpc("permission.set", { sessionId, sandbox: "danger-full-access", approval: "ask" });
    expect(full.result?.permission).toEqual({ sandbox: "danger-full-access", approval: "ask" });
    const updated = await sessionOf(sessionId);
    expect(updated.accessMode).toBe("workspace-write");
    expect(updated.sandbox).toBe("danger-full-access");
    expect(updated.approval).toBe("ask");
    expect((await statusMessages(sessionId)).some((message) => message.includes("权限已更新"))).toBe(true);

    const badSandbox = await rpc("permission.set", { sessionId, sandbox: "full-access" });
    expect(badSandbox.ok).toBe(false);
    expect(badSandbox.error).toContain("未知的沙箱模式");

    const badApproval = await rpc("permission.set", { sessionId, approval: "always" });
    expect(badApproval.ok).toBe(false);
    expect(badApproval.error).toContain("未知的审批策略");

    const empty = await rpc("permission.set", { sessionId });
    expect(empty.ok).toBe(false);
    expect(empty.error).toContain("需要 sandbox 或 approval");
  });

  it("旧 RPC agent.session.access 映射到沙箱模式", async () => {
    const sessionId = await newSession({ presetId: "minimal" });

    const readonly = await rpc("agent.session.access", { sessionId, accessMode: "readonly" });
    expect(readonly.ok).toBe(true);
    expect((readonly.result?.session as Session).sandbox).toBe("read-only");
    expect(await permissionOf(sessionId)).toMatchObject({ sandbox: "read-only", approval: "ask" });

    const writable = await rpc("agent.session.access", { sessionId, accessMode: "workspace-write" });
    expect(writable.ok).toBe(true);
    expect((writable.result?.session as Session).sandbox).toBe("workspace-write");
    expect(await permissionOf(sessionId)).toMatchObject({ sandbox: "workspace-write", approval: "ask" });

    const invalid = await rpc("agent.session.access", { sessionId, accessMode: "full-access" });
    expect(invalid.ok).toBe(false);
    expect(invalid.error).toContain("未知的访问模式");
  });

  it("permission 插件以 permission.policy 服务登记", async () => {
    const sessionId = await newSession({ presetId: "minimal" });
    await permissionOf(sessionId);

    const capability = handle.registry.describe().find((item) => item.name === "permission");
    expect(capability?.def.service).toBe("permission.policy");
    expect(capability?.def.methods).toEqual(["get", "set"]);
    const panel = handle.registry.panels().find((item) => item.name === "permission");
    expect(panel?.mounted).toBe(true);
  });

  it("三种沙箱下工具可见性：read-only 不暴露 write 与 command", async () => {
    const readonly = await newSession({ presetId: "minimal", accessMode: "readonly" });
    expect(await runOnce(readonly, "看看工作区里有哪些文件")).toEqual(["read", "list"]);

    const workspaceWrite = await newSession({ presetId: "minimal" });
    const writableTools = await runOnce(workspaceWrite, "看看工作区里有哪些文件");
    expect(writableTools).toContain("write");
    expect(writableTools).toContain("command");

    const fullAccess = await newSession({ presetId: "minimal" });
    await rpc("permission.set", { sessionId: fullAccess, sandbox: "danger-full-access" });
    const fullTools = await runOnce(fullAccess, "看看工作区里有哪些文件");
    expect(fullTools).toContain("write");
    expect(fullTools).toContain("command");
  });

  it("read-only 沙箱下违规调用被拒绝并写状态", async () => {
    const sessionId = await newSession({ presetId: "minimal", accessMode: "readonly" });

    const writeTurn = await execute(sessionId, "write", { path: "notes/a.txt", content: "x" });
    expect(writeTurn.ok).toBe(false);
    expect(writeTurn.content).toContain("ACCESS_DENIED");
    expect(writeTurn.content).toContain("read-only");
    expect(existsSync(path.join(workspaceOf(sessionId), "notes", "a.txt"))).toBe(false);

    const commandTurn = await execute(sessionId, "command", { executable: process.execPath, args: ["-e", "console.log(1)"] });
    expect(commandTurn.ok).toBe(false);
    expect(commandTurn.content).toContain("ACCESS_DENIED");

    const statuses = await statusMessages(sessionId);
    expect(statuses.some((message) => message.includes("沙箱为 read-only") && message.includes("write"))).toBe(true);
    expect(statuses.some((message) => message.includes("沙箱为 read-only") && message.includes("command"))).toBe(true);
  });

  it("workspace-write 沙箱允许工作区内写入，越界与未审批命令被拒，已审批命令执行", async () => {
    const sessionId = await newSession({ presetId: "minimal" });

    const written = await execute(sessionId, "write", { path: "notes/plan.md", content: "任务笔记" });
    expect(written.ok).toBe(true);
    expect(readFileSync(path.join(workspaceOf(sessionId), "notes", "plan.md"), "utf8")).toBe("任务笔记");

    const escape = await execute(sessionId, "write", { path: "../escape.txt", content: "越界" });
    expect(escape.ok).toBe(false);
    expect(escape.content).toContain("ACCESS_DENIED");
    expect(existsSync(path.join(dir, "agent-workspace", "escape.txt"))).toBe(false);

    const args = ["-e", "console.log('perm-ok')"];
    const denied = await execute(sessionId, "command", { executable: process.execPath, args });
    expect(denied.ok).toBe(false);
    expect(denied.content).toContain("APPROVAL_REQUIRED");

    const digest = toolActionDigest({ kind: "command", command: process.execPath, args, relativePath: ".", hostId: "local" });
    handle.services.store.upsertApproval(
      decideApproval(
        createApproval({
          id: "approval-command",
          sessionId,
          kind: "destructive",
          subjectVersion: 1,
          summary: "执行命令",
          digest,
        }),
        { decision: "approve" },
      ),
    );
    const approved = await execute(sessionId, "command", { executable: process.execPath, args, approvalDigest: digest });
    expect(approved.ok).toBe(true);
    expect(approved.content).toContain("perm-ok");
  });

  it("danger-full-access 允许工作区外路径，工作区内相对路径仍然可用", async () => {
    const sessionId = await newSession({ presetId: "minimal" });
    await rpc("permission.set", { sessionId, sandbox: "danger-full-access" });

    const outside = path.join(dir, "outside", "note.txt");
    const written = await execute(sessionId, "write", { path: outside, content: "工作区外的内容" });
    expect(written.ok).toBe(true);
    expect(readFileSync(outside, "utf8")).toBe("工作区外的内容");

    const readBack = await execute(sessionId, "read", { path: outside });
    expect(readBack.ok).toBe(true);
    expect(readBack.content).toContain("工作区外的内容");

    const inside = await execute(sessionId, "write", { path: "inside.txt", content: "工作区内" });
    expect(inside.ok).toBe(true);
    expect(existsSync(path.join(workspaceOf(sessionId), "inside.txt"))).toBe(true);
  });

  it("danger-full-access 下穿越到系统目录与文件系统根仍被拒绝", async () => {
    // 系统目录目标按平台选取：Windows 用 SystemRoot，POSIX 用 /usr 下的真实文件。
    const windowsRoot = process.env.SystemRoot ?? process.env.windir;
    if (process.platform === "win32") expect(windowsRoot).toBeTruthy();
    const systemFile = process.platform === "win32" ? path.join(windowsRoot ?? "", "win.ini") : "/usr/bin/env";

    const sessionId = await newSession({ presetId: "minimal" });
    await rpc("permission.set", { sessionId, sandbox: "danger-full-access" });

    // 实际行为：工作区外的普通路径放行，穿越到系统目录与文件系统根仍按 ACCESS_DENIED 拒绝。
    const traversal = path.relative(workspaceOf(sessionId), systemFile);
    const systemTurn = await execute(sessionId, "read", { path: traversal });
    expect(systemTurn.ok).toBe(false);
    expect(systemTurn.content).toContain("ACCESS_DENIED");
    expect(systemTurn.content).toContain("系统目录不可访问");

    const rootTraversal = path.relative(workspaceOf(sessionId), path.parse(dir).root);
    const rootTurn = await execute(sessionId, "list", { path: rootTraversal });
    expect(rootTurn.ok).toBe(false);
    expect(rootTurn.content).toContain("ACCESS_DENIED");
  });

  it("approval=never 拒绝高风险操作且不产生审批记录", async () => {
    const sessionId = await newSession({ presetId: "minimal" });
    await rpc("permission.set", { sessionId, approval: "never" });

    const args = ["-e", "console.log('never')"];
    const denied = await execute(sessionId, "command", { executable: process.execPath, args });
    expect(denied.ok).toBe(false);
    expect(denied.content).toContain("APPROVAL_REQUIRED");
    expect(denied.content).toContain("command");
    expect(handle.services.store.readApprovals({ sessionId })).toEqual([]);
    expect((await statusMessages(sessionId)).some((message) => message.includes("审批策略为 never") && message.includes("command"))).toBe(true);

    const digest = toolActionDigest({ kind: "command", command: process.execPath, args, relativePath: ".", hostId: "local" });
    handle.services.store.upsertApproval(
      decideApproval(
        createApproval({
          id: "approval-never",
          sessionId,
          kind: "destructive",
          subjectVersion: 1,
          summary: "执行命令",
          digest,
        }),
        { decision: "approve" },
      ),
    );
    const stillDenied = await execute(sessionId, "command", { executable: process.execPath, args, approvalDigest: digest });
    expect(stillDenied.ok).toBe(false);
    expect(stillDenied.content).toContain("APPROVAL_REQUIRED");

    const created = await execute(sessionId, "write", { path: "new.txt", content: "新建" });
    expect(created.ok).toBe(true);
    expect(readFileSync(path.join(workspaceOf(sessionId), "new.txt"), "utf8")).toBe("新建");

    const overwrite = await execute(sessionId, "write", { path: "new.txt", content: "覆盖" });
    expect(overwrite.ok).toBe(false);
    expect(overwrite.content).toContain("APPROVAL_REQUIRED");
    expect((await statusMessages(sessionId)).some((message) => message.includes("审批策略为 never") && message.includes("write"))).toBe(true);
    expect(readFileSync(path.join(workspaceOf(sessionId), "new.txt"), "utf8")).toBe("新建");
  });
});
