/** agent.session.cancel 契约：中止在跑的模型请求、写入真实状态、会话可立即继续下一轮。 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TEST_API_KEY } from "./helpers/test-values.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";

interface RpcReply {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
  code?: string;
}

interface MessageView {
  kind: string;
  content: string;
}

const realFetch = globalThis.fetch;

describe("agent.session.cancel", () => {
  let dir: string;
  let handle: ServerHandle;
  let blockChat: boolean;
  let chatCalls: number;
  let chatPayload: () => Record<string, unknown>;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };

  beforeAll(() => process.on("unhandledRejection", onUnhandled));
  afterAll(() => process.off("unhandledRejection", onUnhandled));

  async function rpc(method: string, params: unknown): Promise<RpcReply> {
    const response = await realFetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as RpcReply;
  }

  function messagesOf(data: Record<string, unknown>): MessageView[] {
    return (data.messages ?? []) as MessageView[];
  }

  async function newSession(presetId?: string): Promise<string> {
    const created = await rpc("agent.session.create", presetId === undefined ? { title: "取消测试会话" } : { title: "取消测试会话", presetId });
    expect(created.ok).toBe(true);
    return String((created.result?.session as { id: string }).id);
  }

  async function send(sessionId: string, text: string, clientRequestId: string): Promise<RpcReply> {
    return rpc("agent.message.send", { sessionId, text, clientRequestId });
  }

  async function view(sessionId: string): Promise<Record<string, unknown>> {
    const reply = await rpc("agent.session.get", { sessionId });
    expect(reply.ok).toBe(true);
    return reply.result ?? {};
  }

  async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await fn()) return true;
      if (Date.now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async function settle(ms = 50): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-cancel-"));
    process.env.SWARM_STORE_DIR = path.join(dir, "store");
    resetResearchServices();
    vi.stubEnv("OPENCODE_GO_API_KEY", TEST_API_KEY);
    unhandled.length = 0;
    blockChat = false;
    chatCalls = 0;
    chatPayload = () => ({ choices: [{ message: { content: "普通回复。" } }] });
    // 可中止的模型桩：blockChat 时挂起请求，只有 AbortSignal 中止才拒绝
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String((input as { url?: string })?.url ?? "");
      if (!url.includes("/chat/completions")) return await realFetch(input as RequestInfo, init);
      chatCalls += 1;
      if (!blockChat) {
        const payload = chatPayload();
        return { ok: true, text: async () => "", json: async () => payload };
      }
      const signal = init?.signal ?? null;
      return await new Promise((resolve, reject) => {
        const onAbort = (): void => reject(signal?.reason ?? new Error("aborted"));
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }));
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        agentWorkspaceRoot: path.join(dir, "agent-workspace"),
        sessionStreaming: false,
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "jobs"), maxConcurrentJobs: 2 }],
      }),
    });
  });

  afterEach(async () => {
    await handle.close();
    resetResearchServices();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    delete process.env.SWARM_STORE_DIR;
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("取消中止在跑的模型请求，写入状态并可立即继续下一轮", async () => {
    const sessionId = await newSession();
    blockChat = true;
    const sent = await send(sessionId, "讲一段很长的开场白", "req-cancel-1");
    expect(sent.ok).toBe(true);
    expect(await waitFor(() => chatCalls === 1)).toBe(true);

    const startedAt = Date.now();
    const cancelled = await rpc("agent.session.cancel", { sessionId });
    expect(cancelled.ok).toBe(true);
    expect(cancelled.result).toEqual({ cancelled: true });
    expect(Date.now() - startedAt).toBeLessThan(1000);

    expect(await waitFor(async () =>
      messagesOf(await view(sessionId)).some((message) => message.kind === "status" && message.content.includes("已停止本轮生成")),
    )).toBe(true);

    const data = await view(sessionId);
    const messages = messagesOf(data);
    expect(messages.some((message) => message.content.includes("模型调用失败"))).toBe(false);
    // 已消费位置不回退，被取消的用户消息不重新处理
    const consumed = handle.services.store.readSession(sessionId)?.processedMessageSequence ?? 0;
    expect(consumed).toBeGreaterThanOrEqual(Number(sent.result?.sequence));
    expect(chatCalls).toBe(1);

    // 取消后立即继续下一轮
    blockChat = false;
    chatPayload = () => ({ choices: [{ message: { content: "已继续下一轮。" } }] });
    const resent = await send(sessionId, "再讲一段", "req-cancel-2");
    expect(resent.ok).toBe(true);
    expect(await waitFor(async () =>
      messagesOf(await view(sessionId)).some((message) => message.kind === "assistant" && message.content.includes("已继续下一轮")),
    )).toBe(true);
    expect(chatCalls).toBe(2);

    await handle.services.sessions.drain(sessionId);
    const afterTurn = await rpc("agent.session.cancel", { sessionId });
    expect(afterTurn.ok).toBe(true);
    expect(afterTurn.result).toEqual({ cancelled: false });

    await settle();
    expect(unhandled).toEqual([]);
  });

  it("工具执行中取消：当前工具调用完成后不再发起后续轮次", async () => {
    const sessionId = await newSession("minimal");
    let releaseTool = (): void => undefined;
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    let toolStarted = false;
    const realCall = handle.registry.call.bind(handle.registry);
    vi.spyOn(handle.registry, "call").mockImplementation(async (serviceMethod: string, params: unknown[], subject?: string) => {
      if (serviceMethod === "agent.tools.list") {
        toolStarted = true;
        await toolGate;
      }
      return await realCall(serviceMethod, params, subject);
    });

    chatPayload = () => ({
      choices: [{
        message: {
          content: "",
          tool_calls: [{ id: "call-list", type: "function", function: { name: "list", arguments: JSON.stringify({ path: "." }) } }],
        },
      }],
    });
    const sent = await send(sessionId, "列出工作区文件", "req-tool-cancel");
    expect(sent.ok).toBe(true);
    expect(await waitFor(() => toolStarted)).toBe(true);

    const cancelled = await rpc("agent.session.cancel", { sessionId });
    expect(cancelled.ok).toBe(true);
    expect(cancelled.result).toEqual({ cancelled: true });

    releaseTool();
    expect(await waitFor(async () => {
      const messages = messagesOf(await view(sessionId));
      return messages.some((message) => message.kind === "tool")
        && messages.some((message) => message.kind === "status" && message.content.includes("已停止本轮生成"));
    })).toBe(true);

    const messages = messagesOf(await view(sessionId));
    expect(messages.some((message) => message.kind === "tool" && message.content.includes("list："))).toBe(true);
    await settle();
    expect(chatCalls).toBe(1);
    expect(unhandled).toEqual([]);
  });

  it("不限轮次执行超过四轮后仍可停止且不再启动后续调用", async () => {
    const sessionId = await newSession("minimal");
    chatPayload = () => {
      if (chatCalls >= 7) blockChat = true;
      return { choices: [{ message: { content: "", tool_calls: [{ id: `long-${chatCalls}`, type: "function",
        function: { name: "list", arguments: JSON.stringify({ path: "." }) } }],
      } }] };
    };
    await send(sessionId, "逐步浏览工作区", "req-long-cancel");
    expect(await waitFor(() => chatCalls >= 8)).toBe(true);
    const started = Date.now();
    expect((await rpc("agent.session.cancel", { sessionId })).result).toEqual({ cancelled: true });
    expect(Date.now() - started).toBeLessThan(1000);
    await handle.services.sessions.drain(sessionId);
    expect(chatCalls).toBe(8);
    const messages = messagesOf(await view(sessionId));
    expect(messages.filter(m => m.kind === "tool")).toHaveLength(7);
    expect(messages.some(m => m.content.includes("已停止本轮生成"))).toBe(true);
    expect(unhandled).toEqual([]);
  });

  it("用户设置上限后的汇总请求仍可停止", async () => {
    await rpc("store.write", { key: "agent-execution", value: { toolRoundLimit: 1 } });
    const sessionId = await newSession("minimal");
    chatPayload = () => {
      blockChat = true;
      return { choices: [{ message: { content: "", tool_calls: [{ id: "summary-list", type: "function",
        function: { name: "list", arguments: JSON.stringify({ path: "." }) } }],
      } }] };
    };
    await send(sessionId, "读取工作区目录并汇总", "req-summary-cancel");
    expect(await waitFor(() => chatCalls === 2)).toBe(true);
    expect((await rpc("agent.session.cancel", { sessionId })).result).toEqual({ cancelled: true });
    await handle.services.sessions.drain(sessionId);
    const messages = messagesOf(await view(sessionId));
    expect(messages.some(m => m.content.includes("已停止本轮生成"))).toBe(true);
    expect(messages.some(m => m.content.includes("达到你设置的上限"))).toBe(false);
  });

  it("没有在跑轮次时取消返回 false 且不报错", async () => {
    const sessionId = await newSession();
    const idle = await rpc("agent.session.cancel", { sessionId });
    expect(idle.ok).toBe(true);
    expect(idle.result).toEqual({ cancelled: false });
    expect(handle.services.sessions.cancel({ sessionId })).toEqual({ cancelled: false });

    const sent = await send(sessionId, "说一句普通的话", "req-idle");
    expect(sent.ok).toBe(true);
    expect(await waitFor(async () =>
      messagesOf(await view(sessionId)).some((message) => message.kind === "assistant" && message.content.includes("普通回复")),
    )).toBe(true);
    await handle.services.sessions.drain(sessionId);

    const after = await rpc("agent.session.cancel", { sessionId });
    expect(after.ok).toBe(true);
    expect(after.result).toEqual({ cancelled: false });
    expect(unhandled).toEqual([]);
  });
});
