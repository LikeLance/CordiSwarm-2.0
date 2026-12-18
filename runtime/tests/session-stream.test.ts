/** 会话轮次事件流契约：事件缓冲与续传、真流式增量、轮次状态与失败回退。 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TEST_API_KEY } from "./helpers/test-values.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";
import { SessionStreamHub } from "../src/swarm/session-stream.ts";

const realFetch = globalThis.fetch;
const encoder = new TextEncoder();

/** 把若干 SSE 块拼成响应体流。 */
function sseBody(blocks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const block of blocks) controller.enqueue(encoder.encode(block));
      controller.close();
    },
  });
}

const STREAM_CHUNKS = [
  'data: {"choices":[{"delta":{"reasoning_content":"想想"}}]}\n\n',
  'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
  'data: {"choices":[{"delta":{"content":"世界"}}]}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":4,"prompt_tokens_details":{"cached_tokens":3}}}\n\n',
  "data: [DONE]\n\n",
];

interface StreamEvent {
  sessionId?: string;
  type: string;
  [key: string]: unknown;
}

describe("会话轮次事件流", () => {
  let dir: string;
  let handle: ServerHandle | null = null;
  let streaming = true;

  async function rpc(method: string, params: unknown): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string }> {
    const response = await realFetch(`http://127.0.0.1:${handle!.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { ok: boolean; result?: Record<string, unknown>; error?: string };
  }

  /** 订阅会话轮次事件流并收集事件。 */
  async function openTurnStream(sessionId: string): Promise<{ events: StreamEvent[]; close: () => void }> {
    const controller = new AbortController();
    const events: StreamEvent[] = [];
    const response = await realFetch(`http://127.0.0.1:${handle!.port}/rpc/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "agent.turn.stream", params: { sessionId } }),
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    void (async () => {
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";
        for (const block of blocks) {
          const data = block
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("");
          if (!data) continue;
          try {
            events.push(JSON.parse(data) as StreamEvent);
          } catch {
            // 忽略无法解析的事件
          }
        }
      }
    })();
    return { events, close: () => controller.abort() };
  }

  async function waitFor(fn: () => boolean, timeoutMs = 15_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (fn()) return true;
      if (Date.now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-session-stream-"));
    resetResearchServices();
    streaming = true;
    vi.stubEnv("OPENCODE_GO_API_KEY", TEST_API_KEY);
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String((input as { url?: string })?.url ?? "");
      if (url.includes("/chat/completions")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
        if (body.stream === true) {
          if (!streaming) return { ok: false, status: 500, text: async () => "不支持流式", json: async () => ({}) };
          return { ok: true, status: 200, body: sseBody(STREAM_CHUNKS), text: async () => "", json: async () => ({}) };
        }
        return {
          ok: true,
          status: 200,
          text: async () => "",
          json: async () => ({ choices: [{ message: { content: "非流式回复" } }] }),
        };
      }
      return await realFetch(input as RequestInfo, init);
    }));
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        agentWorkspaceRoot: path.join(dir, "workspaces"),
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "jobs"), maxConcurrentJobs: 1 }],
      }),
    });
  });

  afterEach(async () => {
    if (handle) await handle.close();
    handle = null;
    resetResearchServices();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("事件按会话编号、可续传，缓冲滚过时要求重新同步", () => {
    const hub = new SessionStreamHub(3);
    const seen: StreamEvent[] = [];
    const stop = hub.subscribe("s1", (event) => seen.push(event as unknown as StreamEvent));
    for (let index = 1; index <= 5; index += 1) hub.publish("s1", { type: "message_delta", delta: String(index) });
    expect(hub.lastSequence("s1")).toBe(5);
    expect(seen).toHaveLength(5);
    expect(hub.subscriberCount("s1")).toBe(1);
    stop();
    expect(hub.subscriberCount("s1")).toBe(0);

    const resumed = hub.read("s1", 4);
    expect(resumed.events.map((event) => event.sequence)).toEqual([5]);
    expect(resumed.missed).toBe(false);
    const stale = hub.read("s1", 1);
    expect(stale.missed).toBe(true);
    expect(stale.events).toEqual([]);
    expect(hub.read("other", 0)).toMatchObject({ missed: false, latestSequence: 0 });
  });

  it("会话轮次推送增量、落库消息与轮次状态", async () => {
    const created = await rpc("agent.session.create", { title: "流式会话" });
    const sessionId = String((created.result?.session as { id: string }).id);
    const stream = await openTurnStream(sessionId);

    const sent = await rpc("agent.message.send", { sessionId, text: "打个招呼", clientRequestId: "req-stream" });
    expect(sent.ok).toBe(true);

    const finished = await waitFor(() => stream.events.some((event) => event.type === "done"));
    expect(finished).toBe(true);

    const deltas = stream.events.filter((event) => event.type === "message_delta");
    expect(
      deltas
        .filter((event) => event.kind === "assistant")
        .map((event) => event.delta)
        .join(""),
    ).toBe("你好世界");
    expect(deltas.some((event) => event.kind === "reasoning" && event.delta === "想想")).toBe(true);

    const assistant = stream.events.find(
      (event) => event.type === "message" && (event.message as { kind?: string } | undefined)?.kind === "assistant",
    );
    expect((assistant?.message as { content?: string } | undefined)?.content).toBe("你好世界");

    const states = stream.events.filter((event) => event.type === "turn_state");
    expect(states[0]).toMatchObject({ running: true });
    expect(states.at(-1)).toMatchObject({ running: false });

    const view = await rpc("agent.session.get", { sessionId });
    expect((view.result?.turn as { running?: boolean } | undefined)?.running).toBe(false);
    const messages = (view.result?.messages ?? []) as Array<{ kind: string; content: string }>;
    expect(messages.some((message) => message.kind === "assistant" && message.content === "你好世界")).toBe(true);
    stream.close();
  });

  it("流式不可用时回退非流式并如实落库", async () => {
    streaming = false;
    const created = await rpc("agent.session.create", { title: "回退会话" });
    const sessionId = String((created.result?.session as { id: string }).id);
    const stream = await openTurnStream(sessionId);

    await rpc("agent.message.send", { sessionId, text: "打个招呼", clientRequestId: "req-fallback" });
    const finished = await waitFor(() => stream.events.some((event) => event.type === "done"));
    expect(finished).toBe(true);
    expect(stream.events.some((event) => event.type === "message_delta")).toBe(false);

    const view = await rpc("agent.session.get", { sessionId });
    const messages = (view.result?.messages ?? []) as Array<{ kind: string; content: string }>;
    expect(messages.some((message) => message.kind === "assistant" && message.content === "非流式回复")).toBe(true);
    stream.close();
  });
});
