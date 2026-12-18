import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server";
import { TEST_API_KEY } from "./helpers/test-values";

const realFetch = globalThis.fetch;
let dir = "";
let handle: ServerHandle;

async function rpc(method: string, params: unknown) {
  const response = await realFetch(`http://127.0.0.1:${handle.port}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, params }),
  });
  return (await response.json()) as { ok: boolean; result?: Record<string, unknown>; error?: string };
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error("waitFor 超时");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function initState(sessionId: string): Promise<Record<string, unknown>> {
  const view = await rpc("agent.session.get", { sessionId });
  const session = view.result?.session as Record<string, unknown>;
  return session.init as Record<string, unknown>;
}

describe("项目初始化提问轮次", () => {
  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-project-flow-"));
    resetResearchServices();
    vi.stubEnv("NP_KNOWLEDGE_ROOT", path.join(dir, "knowledge"));
    vi.stubEnv("OPENCODE_GO_API_KEY", TEST_API_KEY);
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : (input as Request).url);
      if (url.includes("/chat/completions")) {
        return { ok: true, text: async () => "", json: async () => ({ choices: [{ message: { content: "这一轮的问题：请描述目标。" } }] }) };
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

  it("首条想法进入 questioning，逐维提问并在六答后给出纲领草稿", async () => {
    const created = await rpc("agent.session.create", { mode: "project_init", title: "蜂群项目" });
    const sessionId = (created.result?.session as Record<string, unknown>).id as string;

    await rpc("agent.message.send", { sessionId, text: "我想做一个科研蜂群系统", clientRequestId: "c1" });
    await waitFor(async () => (await initState(sessionId)).phase === "questioning");
    const first = await initState(sessionId);
    expect((first.pending as Record<string, unknown>).dimension).toBe("goal");
    expect((first.idea as string)).toContain("科研蜂群");
    const firstSources = (first.pending as Record<string, unknown>).sources as string[];
    expect(firstSources.some((source) => source.startsWith("workspace:"))).toBe(true);

    for (const dimension of ["goal", "scope", "acceptance", "budget", "risk", "milestone"]) {
      const before = await initState(sessionId);
      expect((before.pending as Record<string, unknown>).dimension).toBe(dimension);
      await rpc("agent.message.send", { sessionId, text: `${dimension} 的回答`, clientRequestId: `a-${dimension}` });
      await waitFor(async () => {
        const state = await initState(sessionId);
        if (state.phase === "awaiting_approval") return true;
        const pending = state.pending as Record<string, unknown> | null;
        return pending !== null && pending.dimension !== dimension;
      });
    }

    await waitFor(async () => (await initState(sessionId)).phase === "awaiting_approval");
    const final = await initState(sessionId);
    const charter = final.charter as Record<string, unknown>;
    expect((charter.json as Record<string, unknown>).title).toBe("未命名项目");
    expect(charter.markdown as string).toContain("## 目标与价值");
    expect(final.entries as unknown[]).toHaveLength(6);
  });

  it("提问轮次只把解析后的题干写入对话流，原始 JSON 不落库", async () => {
    const question = JSON.stringify({
      question: "这项研究最终交付的核心价值是什么？",
      options: [
        { key: "A", label: "方法论结论" },
        { key: "B", label: "可复现基准" },
      ],
    });
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : (input as Request).url);
      if (url.includes("/chat/completions")) {
        return { ok: true, text: async () => "", json: async () => ({ choices: [{ message: { content: question } }] }) };
      }
      return await realFetch(input as RequestInfo, init);
    }));

    const created = await rpc("agent.session.create", { mode: "project_init", title: "提问 JSON 泄漏" });
    const sessionId = (created.result?.session as Record<string, unknown>).id as string;
    await rpc("agent.message.send", { sessionId, text: "对比 nnU-Net 与 MedSAM", clientRequestId: "c1" });
    await waitFor(async () => (await initState(sessionId)).phase === "questioning");

    const pending = (await initState(sessionId)).pending as Record<string, unknown>;
    expect(pending.question).toBe("这项研究最终交付的核心价值是什么？");

    const log = await rpc("agent.session.log", { sessionId });
    const records = (log.result?.records ?? []) as Array<Record<string, unknown>>;
    const assistant = records.filter((record) => record.kind === "assistant");
    expect(assistant.length).toBeGreaterThan(0);
    expect(assistant.map((record) => record.content as string)).toContain("这项研究最终交付的核心价值是什么？");
    for (const record of assistant) {
      expect(String(record.content)).not.toContain('"question"');
      expect(String(record.content)).not.toContain('"options"');
    }
  });

  it("起草失败时记录原因并可重试，重试成功后进入待确认", async () => {
    let failCharter = true;
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : (input as Request).url);
      if (url.includes("/chat/completions")) {
        const body = typeof init?.body === "string" ? init.body : "";
        if (failCharter && body.includes("项目纲领")) {
          return { ok: false, status: 400, text: async () => "upstream terminated", json: async () => ({ error: { message: "upstream terminated" } }) };
        }
        const content = JSON.stringify({ question: "这一维要确认什么？", options: [{ key: "A", label: "选项一" }] });
        return { ok: true, text: async () => "", json: async () => ({ choices: [{ message: { content } }] }) };
      }
      return await realFetch(input as RequestInfo, init);
    }));

    const created = await rpc("agent.session.create", { mode: "project_init", title: "起草失败重试" });
    const sessionId = (created.result?.session as Record<string, unknown>).id as string;
    await rpc("agent.message.send", { sessionId, text: "我想做一个科研蜂群系统", clientRequestId: "c1" });
    await waitFor(async () => (await initState(sessionId)).phase === "questioning");
    await rpc("agent.message.send", { sessionId, text: "A", clientRequestId: "a-goal" });
    await waitFor(async () => ((await initState(sessionId)).entries as unknown[]).length === 1);

    // 上一轮仍在处理时 draft 会被拒绝，重试到受理为止。
    const draftUntilAccepted = async (): Promise<{ ok: boolean; error?: string }> => {
      let reply: { ok: boolean; error?: string } = { ok: false };
      for (let i = 0; i < 40; i += 1) {
        reply = await rpc("project.init.draft", { sessionId });
        if (reply.ok) return reply;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return reply;
    };

    const first = await draftUntilAccepted();
    expect(first.ok, JSON.stringify(first.error)).toBe(true);
    await waitFor(async () => (await initState(sessionId)).phase === "drafting_charter");
    const failed = await initState(sessionId);
    expect((failed.failure as string).length).toBeGreaterThan(0);
    expect(failed.charter).toBeNull();

    failCharter = false;
    await draftUntilAccepted();
    await waitFor(async () => (await initState(sessionId)).phase === "awaiting_approval");
    const recovered = await initState(sessionId);
    expect(recovered.failure).toBeUndefined();
    expect((recovered.charter as Record<string, unknown>).markdown as string).toContain("## 目标与价值");
  });
});