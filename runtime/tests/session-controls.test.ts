/** 会话控制契约：预设切换、访问模式、会话日志与附件提交。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TEST_API_KEY } from "./helpers/test-values.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";

const realFetch = globalThis.fetch;

describe("会话控制 RPC", () => {
  let dir: string;
  let handle: ServerHandle;

  async function rpc(method: string, params: unknown): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string }> {
    const response = await realFetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { ok: boolean; result?: Record<string, unknown>; error?: string };
  }

  async function newSession(params: Record<string, unknown> = {}): Promise<string> {
    const created = await rpc("agent.session.create", params);
    expect(created.ok).toBe(true);
    return String((created.result?.session as { id: string }).id);
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(homedir(), "cordis-controls-"));
    resetResearchServices();
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        jobWorkspaceRoot: path.join(dir, "store", "workspaces"),
        agentWorkspaceRoot: path.join(dir, "store", "workspaces", "sessions"),
        deepseekApiKey: TEST_API_KEY,
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "jobs"), maxConcurrentJobs: 2 }],
      }),
    });
  });

  afterEach(async () => {
    await handle.close();
    resetResearchServices();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("切换 agent 预设写入会话并留下状态消息", async () => {
    const sessionId = await newSession({ presetId: "standard" });
    const switched = await rpc("agent.session.preset", { sessionId, presetId: "minimal" });
    expect(switched.ok).toBe(true);
    expect((switched.result?.session as { presetId?: string }).presetId).toBe("minimal");

    const view = await rpc("agent.session.get", { sessionId });
    expect((view.result?.session as { presetId?: string }).presetId).toBe("minimal");
    const messages = view.result?.messages as Array<{ kind: string; content: string }>;
    expect(messages.some((message) => message.kind === "status" && message.content.includes("极简"))).toBe(true);

    const rejected = await rpc("agent.session.preset", { sessionId, presetId: "nope" });
    expect(rejected.ok).toBe(false);
  });

  it("访问模式可切换且非法取值被拒绝", async () => {
    const sessionId = await newSession({ presetId: "standard" });
    const view = await rpc("agent.session.get", { sessionId });
    expect((view.result?.session as { accessMode?: string }).accessMode).toBe("workspace-write");

    const readonly = await rpc("agent.session.access", { sessionId, accessMode: "readonly" });
    expect(readonly.ok).toBe(true);
    expect((readonly.result?.session as { accessMode?: string }).accessMode).toBe("readonly");

    const invalid = await rpc("agent.session.access", { sessionId, accessMode: "full-access" });
    expect(invalid.ok).toBe(false);
    expect(invalid.error).toContain("未知的访问模式");
  });

  it("只读预设创建的会话默认只读", async () => {
    const sessionId = await newSession({ presetId: "cordis" });
    const view = await rpc("agent.session.get", { sessionId });
    expect((view.result?.session as { accessMode?: string }).accessMode).toBe("readonly");
  });

  it("会话日志返回原文记录与文件路径", async () => {
    const sessionId = await newSession({ title: "日志会话" });
    await rpc("agent.message.send", { sessionId, text: "记录一条消息", clientRequestId: "req-log" });

    const log = await rpc("agent.session.log", { sessionId, limit: 50 });
    expect(log.ok).toBe(true);
    const file = log.result?.file as string;
    expect(file).toContain(sessionId);
    expect(existsSync(file)).toBe(true);
    const records = log.result?.records as Array<Record<string, unknown>>;
    expect(records[0]).toMatchObject({ record: "header", sessionId });
    expect(records.some((record) => record.record === "message" && record.content === "记录一条消息")).toBe(true);
  });

  it("创建会话时可直接指定访问模式，非法取值被拒绝", async () => {
    const readonly = await newSession({ presetId: "standard", accessMode: "readonly" });
    const view = await rpc("agent.session.get", { sessionId: readonly });
    expect((view.result?.session as { accessMode?: string }).accessMode).toBe("readonly");

    const invalid = await rpc("agent.session.create", { accessMode: "full-access" });
    expect(invalid.ok).toBe(false);
    expect(invalid.error).toContain("未知的访问模式");
  });

  it("列表搜索覆盖会话消息正文", async () => {
    const sessionId = await newSession({ title: "搜索会话" });
    await rpc("agent.message.send", { sessionId, text: "请看附件并总结其中的要点", clientRequestId: "req-search" });

    const byTitle = await rpc("agent.session.list", { query: "搜索会话" });
    expect((byTitle.result?.sessions as Array<Record<string, unknown>>).map((item) => item.id)).toEqual([sessionId]);

    const byBody = await rpc("agent.session.list", { query: "附件并总结" });
    expect((byBody.result?.sessions as Array<Record<string, unknown>>).map((item) => item.id)).toEqual([sessionId]);

    const miss = await rpc("agent.session.list", { query: "不存在的关键词" });
    expect(miss.result?.sessions).toEqual([]);
  });

  it("附件从注册工作区复制进会话工作区并写入消息", async () => {
    const sourceDir = path.join(dir, "store", "workspaces", "source-workspace");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(sourceDir, { recursive: true });
    const sourceFile = path.join(sourceDir, "notes.md");
    writeFileSync(sourceFile, "# 附件内容\n", "utf8");
    const added = await rpc("workspace.add", { path: sourceDir });
    expect(added.ok).toBe(true);

    const sessionId = await newSession({ title: "附件会话" });
    const sent = await rpc("agent.message.send", {
      sessionId,
      text: "带附件的消息",
      clientRequestId: "req-attach",
      attachments: [{ path: sourceFile }],
    });
    expect(sent.ok).toBe(true);

    const view = await rpc("agent.session.get", { sessionId });
    const messages = view.result?.messages as Array<{ content: string; attachments?: Array<{ path: string; kind: string }> }>;
    const user = messages.find((message) => message.content === "带附件的消息");
    expect(user?.attachments).toHaveLength(1);
    expect(user?.attachments?.[0]?.path).toBe("attachments/notes.md");

    const copied = path.join(dir, "store", "workspaces", "sessions", sessionId, "attachments", "notes.md");
    expect(existsSync(copied)).toBe(true);
    expect(readFileSync(copied, "utf8")).toContain("附件内容");
  });

  it("工作区之外的附件被拒绝", async () => {
    const outside = path.join(dir, "outside.txt");
    writeFileSync(outside, "不在任何工作区内", "utf8");
    const sessionId = await newSession({ title: "越界附件" });
    const sent = await rpc("agent.message.send", {
      sessionId,
      text: "越界附件",
      clientRequestId: "req-outside",
      attachments: [{ path: outside }],
    });
    expect(sent.ok).toBe(false);
    expect(sent.error).toContain("已注册的工作区");
  });
});
