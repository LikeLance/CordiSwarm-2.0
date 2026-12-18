/** 会话存储契约测试：按工作区分组的仅追加日志、日志重建索引、旧版迁移、列表与思考段拆分。 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SwarmStore } from "../src/swarm/store.ts";
import { splitAssistantMessages, splitThinkingEnvelope } from "../src/swarm/thinking.ts";
import { loadConfig } from "../src/config.ts";
import { TEST_API_KEY } from "./helpers/test-values.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";

const realFetch = globalThis.fetch;

describe("会话日志存储", () => {
  let dir: string;
  let store: SwarmStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-session-log-"));
    store = new SwarmStore(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("会话按工作区分组，日志首行是头部，其后仅追加记录", () => {
    const workspace = "C:\\Users\\dev\\CordiSwarm";
    store.createSession({ id: "sess-a", title: "会话 A", mode: "general", workspacePath: workspace });
    store.appendMessage({
      id: "msg-1",
      sessionId: "sess-a",
      kind: "user",
      content: "第一个问题",
      receivedAt: "2026-01-01T00:00:00.000Z",
    });
    store.appendRunEvent({ sessionId: "sess-a", type: "run.status", payload: { status: "created" } });

    const file = path.join(dir, "sessions", "--C-Users-dev-CordiSwarm--", "sess-a", "session.jsonl");
    expect(existsSync(file)).toBe(true);
    const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.length > 0);
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0])).toMatchObject({
      record: "header",
      version: 1,
      sessionId: "sess-a",
      title: "会话 A",
      workspacePath: workspace,
    });
    expect(JSON.parse(lines[1])).toMatchObject({ record: "message", sequence: 1, kind: "user", content: "第一个问题" });
    expect(JSON.parse(lines[2])).toMatchObject({ record: "event", sequence: 1, type: "run.status" });
  });

  it("列表摘要由日志头部与尾部派生，并带工作区与最后一条消息", () => {
    store.createSession({ id: "sess-a", title: "会话 A", mode: "general", workspacePath: "/tmp/alpha" });
    store.appendMessage({
      id: "msg-1",
      sessionId: "sess-a",
      kind: "user",
      content: "  列出\n历史会话  ",
      receivedAt: "2026-01-01T00:00:00.000Z",
    });
    store.createSession({ id: "sess-b", title: "会话 B", mode: "general" });
    store.appendMessage({
      id: "msg-2",
      sessionId: "sess-b",
      kind: "assistant",
      content: "无工作区会话",
      receivedAt: "2026-01-02T00:00:00.000Z",
    });

    const summaries = store.listSessionLogs();
    expect(summaries.map((item) => item.id).sort()).toEqual(["sess-a", "sess-b"]);
    const alpha = summaries.find((item) => item.id === "sess-a");
    expect(alpha).toMatchObject({ title: "会话 A", workspacePath: "/tmp/alpha", lastMessage: { kind: "user", preview: "列出 历史会话" } });
    expect(alpha?.sizeBytes).toBeGreaterThan(0);
    expect(summaries.find((item) => item.id === "sess-b")?.workspacePath).toBeNull();
  });

  it("索引缺失时由会话日志重建会话", () => {
    store.createSession({ id: "sess-a", title: "会话 A", mode: "general", workspacePath: "/tmp/alpha" });
    store.appendMessage({
      id: "msg-1",
      sessionId: "sess-a",
      kind: "user",
      content: "重建来源",
      receivedAt: "2026-01-01T00:00:00.000Z",
    });
    rmSync(path.join(dir, "sessions.json"));

    const rebuilt = store.readSessions();
    expect(rebuilt).toHaveLength(1);
    expect(rebuilt[0]).toMatchObject({ id: "sess-a", title: "会话 A", workspacePath: "/tmp/alpha" });
    expect(store.readMessages("sess-a").messages).toHaveLength(1);
  });

  it("旧版 messages 与 events 文件迁移进会话日志且保持原文件", () => {
    store.createSession({ id: "sess-legacy", title: "旧会话", mode: "general" });
    mkdirSync(path.join(dir, "messages"), { recursive: true });
    mkdirSync(path.join(dir, "events"), { recursive: true });
    const legacyMessage = { id: "msg-old", sessionId: "sess-legacy", sequence: 1, kind: "user", content: "旧消息", receivedAt: "2026-01-01T00:00:00.000Z" };
    const legacyEvent = { id: "evt-old", sessionId: "sess-legacy", sequence: 1, type: "run.status", payload: { status: "created" }, createdAt: "2026-01-01T00:00:00.000Z" };
    writeFileSync(path.join(dir, "messages", "sess-legacy.jsonl"), JSON.stringify(legacyMessage) + "\n", "utf8");
    writeFileSync(path.join(dir, "events", "sess-legacy.jsonl"), JSON.stringify(legacyEvent) + "\n", "utf8");

    const messages = store.readMessages("sess-legacy").messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ id: "msg-old", content: "旧消息" });
    expect(store.readRunEvents("sess-legacy").events).toHaveLength(1);
    expect(existsSync(path.join(dir, "messages", "sess-legacy.jsonl"))).toBe(true);
    expect(existsSync(path.join(dir, "sessions", "_default", "sess-legacy", "session.jsonl"))).toBe(true);

    // 迁移后新消息进入同一个日志，序号继续递增
    const appended = store.appendMessage({
      id: "msg-new",
      sessionId: "sess-legacy",
      kind: "assistant",
      content: "迁移后回复",
      receivedAt: "2026-01-02T00:00:00.000Z",
    });
    expect(appended.sequence).toBe(2);
    expect(store.readMessages("sess-legacy").messages.map((item) => item.id)).toEqual(["msg-old", "msg-new"]);
  });

  it("标题变更作为日志记录追加，头部保持不变", () => {
    store.createSession({ id: "sess-a", title: "新会话", mode: "general" });
    store.appendSessionTitle("sess-a", "整理遥感实验计划");
    const file = path.join(dir, "sessions", "_default", "sess-a", "session.jsonl");
    const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.length > 0);
    expect(JSON.parse(lines[0]).title).toBe("新会话");
    expect(JSON.parse(lines[1])).toMatchObject({ record: "title", title: "整理遥感实验计划" });
    expect(store.listSessionLogs()[0]?.title).toBe("整理遥感实验计划");
  });
});

describe("思考段拆分", () => {
  it("成对标签、只带闭合标签与只带开标签都分离思考与正文", () => {
    expect(splitThinkingEnvelope("<think>先检索</think>已生成计划")).toEqual({ reasoning: "先检索", text: "已生成计划" });
    expect(splitThinkingEnvelope("<thinking>先检索</thinking>已生成计划")).toEqual({ reasoning: "先检索", text: "已生成计划" });
    expect(splitThinkingEnvelope("先检索</think>已生成计划")).toEqual({ reasoning: "先检索", text: "已生成计划" });
    expect(splitThinkingEnvelope("<think>先检索")).toEqual({ reasoning: "先检索", text: "" });
    expect(splitThinkingEnvelope("已生成计划")).toEqual({ reasoning: "", text: "已生成计划" });
  });

  it("assistant 内容拆成 reasoning 与正文两条消息，其它类型原样保留", () => {
    expect(splitAssistantMessages("assistant", "先检索</think>已生成计划")).toEqual([
      { kind: "reasoning", content: "先检索" },
      { kind: "assistant", content: "已生成计划" },
    ]);
    expect(splitAssistantMessages("assistant", "<think>只有思考")).toEqual([{ kind: "reasoning", content: "只有思考" }]);
    expect(splitAssistantMessages("status", "阶段完成")).toEqual([{ kind: "status", content: "阶段完成" }]);
  });
});

describe("会话列表 RPC", () => {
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

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-session-list-"));
    resetResearchServices();
    vi.stubEnv("OPENCODE_GO_API_KEY", TEST_API_KEY);
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String((input as { url?: string })?.url ?? "");
      if (url.includes("/chat/completions")) {
        return {
          ok: true,
          text: async () => "",
          json: async () => ({
            choices: [{ message: { content: "先确认用户意图，再给出可直接执行的安排</think>你好，我是 CordiSwarm 的通用助手。" } }],
          }),
        };
      }
      return await realFetch(input as RequestInfo, init);
    }));
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        agentWorkspaceRoot: path.join(dir, "workspaces"),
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

  it("列出真实会话、按工作区归属分组并按关键词搜索，首条用户消息成为标题", async () => {
    const workspaceA = await rpc("workspace.create", { name: `alpha-${Date.now().toString(36)}` });
    const workspaceAId = String((workspaceA.result as { id: string }).id);
    const workspaceB = await rpc("workspace.create", { name: `beta-${Date.now().toString(36)}` });
    const workspaceBId = String((workspaceB.result as { id: string }).id);

    const alpha = await rpc("agent.session.create", { workspaceId: workspaceAId });
    const alphaId = String((alpha.result?.session as { id: string }).id);
    await rpc("agent.message.send", { sessionId: alphaId, text: "整理周末出行清单", clientRequestId: "req-1" });

    const beta = await rpc("agent.session.create", { title: "手工标题", workspaceId: workspaceBId });
    const betaId = String((beta.result?.session as { id: string }).id);
    await rpc("agent.message.send", { sessionId: betaId, text: "另一条消息", clientRequestId: "req-2" });

    const listed = await rpc("agent.session.list", {});
    expect(listed.ok).toBe(true);
    const sessions = listed.result?.sessions as Array<Record<string, unknown>>;
    expect(sessions).toHaveLength(2);
    expect(listed.result?.total).toBe(2);
    expect(sessions.find((item) => item.id === alphaId)).toMatchObject({
      title: "整理周末出行清单",
      workspaceId: workspaceAId,
    });
    expect(sessions.find((item) => item.id === betaId)?.title).toBe("手工标题");
    const workspaces = listed.result?.workspaces as Array<Record<string, unknown>>;
    expect(workspaces.find((item) => item.id === workspaceAId)).toMatchObject({ sessions: 1 });
    expect(workspaces.find((item) => item.id === workspaceBId)).toMatchObject({ sessions: 1 });

    const filtered = await rpc("agent.session.list", { workspaceId: workspaceAId });
    expect((filtered.result?.sessions as Array<Record<string, unknown>>).map((item) => item.id)).toEqual([alphaId]);

    const searched = await rpc("agent.session.list", { query: "出行" });
    expect((searched.result?.sessions as Array<Record<string, unknown>>).map((item) => item.id)).toEqual([alphaId]);

    const missing = await rpc("agent.session.list", { query: "不存在的关键词" });
    expect(missing.result?.sessions).toEqual([]);
    expect(missing.result?.total).toBe(0);
  });

  it("assistant 内容里的思考段单独成 reasoning 消息，正文不带思考标签", async () => {
    const created = await rpc("agent.session.create", { title: "思考拆分会话" });
    const sessionId = String((created.result?.session as { id: string }).id);
    await rpc("agent.message.send", { sessionId, text: "说说今天的安排", clientRequestId: "req-think" });

    const deadline = Date.now() + 20_000;
    let messages: Array<{ kind: string; content: string }> = [];
    for (;;) {
      const view = await rpc("agent.session.get", { sessionId });
      messages = (view.result?.messages ?? []) as Array<{ kind: string; content: string }>;
      if (messages.some((message) => message.kind === "assistant" && message.content.includes("通用助手")) || Date.now() > deadline) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(messages.some((message) => message.kind === "reasoning" && message.content.includes("先确认用户意图"))).toBe(true);
    const assistant = messages.find((message) => message.kind === "assistant");
    expect(assistant?.content).toContain("通用助手");
    expect(assistant?.content).not.toContain("</think>");
    expect(assistant?.content).not.toContain("先确认用户意图");
  });
});
