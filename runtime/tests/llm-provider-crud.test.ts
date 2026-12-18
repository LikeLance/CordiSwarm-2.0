/** 自定义供应商管理契约：持久化、删除保护、连接探测与 retryPolicy 重试。 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TEST_API_KEY } from "./helpers/test-values.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";

const realFetch = globalThis.fetch;

describe("自定义供应商", () => {
  let dir: string;
  let handle: ServerHandle;

  async function rpc(method: string, params: unknown): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string; code?: string }> {
    const response = await realFetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { ok: boolean; result?: Record<string, unknown>; error?: string; code?: string };
  }

  async function providers(): Promise<Array<Record<string, unknown>>> {
    const listed = await rpc("llm.providers", {});
    return (listed.result?.providers ?? []) as Array<Record<string, unknown>>;
  }

  function persistFile(): string {
    return path.join(dir, "store", "llm-config.json");
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-provider-crud-"));
    resetResearchServices();
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        agentWorkspaceRoot: path.join(dir, "workspaces"),
        deepseekApiKey: TEST_API_KEY,
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "jobs"), maxConcurrentJobs: 2 }],
      }),
    });
  });

  afterEach(async () => {
    await handle.close();
    resetResearchServices();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("upsert 后进入供应商列表且密钥只落盘不回包", async () => {
    const created = await rpc("llm.provider.upsert", {
      id: "my-gateway",
      name: "自建网关",
      kind: "remote",
      protocol: "openai-chat",
      baseUrl: "http://127.0.0.1:9/v1",
      defaultModel: "gw-chat",
      models: ["gw-chat", "gw-reasoner"],
      apiKey: TEST_API_KEY,
      apiKeyEnv: "MY_GATEWAY_KEY",
      contextWindow: 128000,
      defaultMaxTokens: 4096,
    });
    expect(created.ok).toBe(true);
    const provider = created.result?.provider as Record<string, unknown>;
    expect(provider).toMatchObject({ id: "my-gateway", name: "自建网关", baseUrl: "http://127.0.0.1:9/v1", defaultModel: "gw-chat" });
    expect(provider.apiKey).toBeUndefined();
    expect(JSON.stringify(created.result)).not.toContain(TEST_API_KEY);

    const listed = await providers();
    const found = listed.find((item) => item.id === "my-gateway");
    expect(found).toMatchObject({ name: "自建网关", models: ["gw-chat", "gw-reasoner"] });
    expect(found?.apiKey).toBeUndefined();
    expect(JSON.stringify(listed)).not.toContain(TEST_API_KEY);

    const stored = JSON.parse(readFileSync(persistFile(), "utf8")) as { customProviders?: Array<Record<string, unknown>> };
    expect(stored.customProviders?.find((item) => item.id === "my-gateway")?.apiKey).toBe(TEST_API_KEY);

    const removed = await rpc("llm.provider.remove", { id: "my-gateway" });
    expect(removed.ok).toBe(true);
    expect((removed.result?.providers as Array<Record<string, unknown>>).some((item) => item.id === "my-gateway")).toBe(false);

    const afterRemove = await providers();
    expect(afterRemove.some((item) => item.id === "my-gateway")).toBe(false);
    const persistedAfterRemove = JSON.parse(readFileSync(persistFile(), "utf8")) as { customProviders?: unknown };
    expect(persistedAfterRemove.customProviders ?? []).toEqual([]);
  });

  it("内置预设不可删除", async () => {
    const rejected = await rpc("llm.provider.remove", { id: "deepseek" });
    expect(rejected.ok).toBe(false);
    expect(rejected.code).toBe("INVALID_INPUT");
    expect((await providers()).some((item) => item.id === "deepseek")).toBe(true);
  });

  it("llm.provider.test 与 llm.provider.models 使用真实 /models 响应", async () => {
    await rpc("llm.provider.upsert", {
      id: "probe-gw",
      name: "探测网关",
      kind: "remote",
      protocol: "openai-chat",
      baseUrl: "http://127.0.0.1:9/v1",
      defaultModel: "probe-chat",
      models: [],
      apiKey: TEST_API_KEY,
    });

    let seenUrl = "";
    let seenAuth = "";
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      seenUrl = String(url);
      seenAuth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
      return new Response(JSON.stringify({ data: [{ id: "alpha" }, { id: "beta" }] }), { status: 200, headers: { "content-type": "application/json" } });
    });

    const tested = await rpc("llm.provider.test", { id: "probe-gw" });
    expect(tested.ok).toBe(true);
    expect(tested.result).toMatchObject({ ok: true, status: 200, modelCount: 2 });
    expect(typeof tested.result?.latencyMs).toBe("number");
    expect(seenUrl).toBe("http://127.0.0.1:9/v1/models");
    expect(seenAuth).toBe(`Bearer ${TEST_API_KEY}`);

    const models = await rpc("llm.provider.models", { id: "probe-gw" });
    expect(models.ok).toBe(true);
    expect(models.result?.models).toEqual(["alpha", "beta"]);

    vi.stubGlobal("fetch", async () => new Response("upstream down", { status: 503 }));
    const failedTest = await rpc("llm.provider.test", { id: "probe-gw" });
    expect(failedTest.ok).toBe(true);
    expect(failedTest.result?.ok).toBe(false);
    expect(String(failedTest.result?.error)).toContain("HTTP 503");
    expect(failedTest.result?.modelCount).toBeUndefined();

    const failedModels = await rpc("llm.provider.models", { id: "probe-gw" });
    expect(failedModels.result?.models).toEqual([]);
    expect(String(failedModels.result?.error)).toContain("HTTP 503");
  });

  it("retryPolicy.maxRetries 让 429 后重试成功", async () => {
    await rpc("llm.provider.upsert", {
      id: "retry-gw",
      name: "重试网关",
      kind: "remote",
      protocol: "openai-chat",
      baseUrl: "http://127.0.0.1:9/v1",
      defaultModel: "retry-chat",
      models: ["retry-chat"],
      apiKey: TEST_API_KEY,
      retryPolicy: { maxRetries: 1 },
    });
    const selected = await rpc("llm.select", { provider: "retry-gw", model: "retry-chat" });
    expect(selected.ok).toBe(true);

    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls += 1;
      if (calls === 1) return new Response("rate limited", { status: 429 });
      return new Response(JSON.stringify({ model: "retry-chat", choices: [{ message: { content: "重试成功" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const chat = await rpc("llm.chat", { messages: [{ role: "user", content: "hi" }] });
    expect(chat.ok).toBe(true);
    expect(chat.result?.content).toBe("重试成功");
    expect(calls).toBe(2);
  });

  it("非法入参被拒绝", async () => {
    const badId = await rpc("llm.provider.upsert", { id: "Bad Id", baseUrl: "http://x/v1", defaultModel: "m" });
    expect(badId.ok).toBe(false);
    expect(badId.code).toBe("INVALID_INPUT");

    const noBaseUrl = await rpc("llm.provider.upsert", { id: "ok-id", defaultModel: "m" });
    expect(noBaseUrl.ok).toBe(false);
    expect(noBaseUrl.code).toBe("INVALID_INPUT");

    const noModel = await rpc("llm.provider.upsert", { id: "ok-id", baseUrl: "http://x/v1" });
    expect(noModel.ok).toBe(false);
    expect(noModel.code).toBe("INVALID_INPUT");
  });
});