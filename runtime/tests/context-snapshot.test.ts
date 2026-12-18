/** context.budget.snapshot 的契约：分区计数、估算口径、窗口来源、折叠后下降与 RPC 出口。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig, type RuntimeConfig } from "../src/config.ts";
import { TEST_API_KEY } from "./helpers/test-values.ts";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { Kernel } from "../src/kernel.ts";
import { createContextPlugin, type CompressResult, type ContextBudgetSnapshot } from "../src/plugins/context.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";
import { writeJsonAtomic } from "../src/shared/json-store.ts";
import { resolveAgentPreset } from "../src/swarm/presets.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import { RuntimeError } from "../src/swarm/types.ts";
import type { SessionMessageKind } from "../src/swarm/types.ts";

/** 估算口径：4 字符 ≈ 1 token。 */
const tokens = (chars: number): number => Math.ceil(chars / 4);

/** 快照分区顺序。 */
const SECTION_KEYS = ["system", "history", "reasoning", "tools", "injected", "artifacts"];

/** 上下文窗口回退值：供应商配置与 /models 都取不到窗口字段时使用。 */
const FALLBACK_WINDOW_TOKENS = 8192;

/** 本地 stub 供应商 /models 返回的真实窗口。 */
const STUB_MAX_MODEL_LEN = 4096;

/** stub 供应商的模型名与 baseUrl 路径。 */
const STUB_MODEL = "spark25";

/** 启动一个返回指定 JSON 的本地 /models 端点，返回其 baseUrl 与请求计数。 */
async function startModelsStub(
  body: unknown,
  status = 200,
): Promise<{ baseUrl: string; requests: () => number; close: () => Promise<void> }> {
  let served = 0;
  const server: Server = createServer((_request, response) => {
    served += 1;
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests: () => served,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** 断言调用以 RuntimeError 失败，并返回该错误以核对错误码。 */
async function expectRuntimeError(call: () => Promise<unknown>, code: string): Promise<RuntimeError> {
  let caught: unknown = null;
  await call().then(
    () => {
      caught = null;
    },
    (error: unknown) => {
      caught = error;
    },
  );
  expect(caught, "应抛出 RuntimeError").toBeInstanceOf(RuntimeError);
  const failure = caught as RuntimeError;
  expect(failure.code).toBe(code);
  return failure;
}

describe("上下文快照", () => {
  let dir: string;
  let cfg: RuntimeConfig;
  let kernel: Kernel;
  let registry: CapabilityRegistry;
  let store: SwarmStore;
  let models: Awaited<ReturnType<typeof startModelsStub>>;
  const now = new Date().toISOString();

  const session = (id: string, presetId?: string): string => {
    store.upsertSession({
      id,
      mode: "general",
      ...(presetId === undefined ? {} : { presetId }),
      title: "快照会话",
      createdAt: now,
      updatedAt: now,
    });
    return id;
  };

  const append = (sessionId: string, kind: SessionMessageKind, content: string, id: string): void => {
    store.appendMessage({ id, sessionId, kind, content, receivedAt: now });
  };

  const artifact = (sessionId: string, id: string, relativePath: string, summary: string): void => {
    store.registerArtifact({
      id,
      sessionId,
      hostId: "local",
      workspacePath: path.join(dir, "workspaces", sessionId),
      kind: "figure",
      relativePath,
      hash: "0".repeat(64),
      createdAt: now,
      summary,
    });
  };

  const snapshot = async (sessionId: string): Promise<ContextBudgetSnapshot> =>
    (await registry.call("context.budget.snapshot", [sessionId])) as ContextBudgetSnapshot;

  const part = (snap: ContextBudgetSnapshot, key: string) => snap.sections.find((item) => item.key === key)!;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-context-snapshot-"));
    models = await startModelsStub({ data: [{ id: STUB_MODEL, max_model_len: STUB_MAX_MODEL_LEN }] });
    cfg = loadConfig({ storeDir: path.join(dir, "store"), llmBaseUrl: models.baseUrl });
    store = new SwarmStore(cfg.storeDir);
    writeJsonAtomic(path.join(cfg.storeDir, "llm-config.json"), { provider: "local-llm", model: STUB_MODEL });
    kernel = new Kernel();
    registry = new CapabilityRegistry();
    registry.register(createContextPlugin(cfg));
    await registry.mount("context", kernel.ctx);
  });

  afterEach(async () => {
    kernel.ctx.dispose();
    await models.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("空会话：只计预设系统提示词，各分区归零", async () => {
    const id = session("sess-empty", "minimal");
    const prompt = resolveAgentPreset("minimal").systemPrompt;
    const snap = await snapshot(id);

    expect(snap.budget.estimated).toBe(true);
    expect(snap.budget.windowTokens).toBe(STUB_MAX_MODEL_LEN);
    expect(snap.budget.windowSource).toBe(`provider:${models.baseUrl}/models#max_model_len`);
    expect(snap.sections.map((item) => item.key)).toEqual(SECTION_KEYS);
    expect(part(snap, "system")).toEqual({
      key: "system",
      label: "系统提示词",
      tokens: tokens(prompt.length),
      chars: prompt.length,
      count: 1,
    });
    for (const key of ["history", "reasoning", "tools", "injected", "artifacts"]) {
      expect(part(snap, key)).toMatchObject({ chars: 0, tokens: 0, count: 0 });
    }
    expect(snap.budget.usedTokens).toBe(tokens(prompt.length));
    expect(snap.budget.percent).toBe(Number(((tokens(prompt.length) / STUB_MAX_MODEL_LEN) * 100).toFixed(2)));
    expect(snap.injections).toEqual([]);
    expect(snap.heaviest).toEqual([]);
  });

  it("分区计数：系统提示词、历史、思考、工具、注入与产物取真实记录", async () => {
    const id = session("sess-sections", "standard");
    append(id, "user", "用户".repeat(50), "msg-1");
    append(id, "assistant", "回答".repeat(75), "msg-2");
    append(id, "reasoning", "思考".repeat(20), "msg-3");
    append(id, "tool", "t".repeat(80), "msg-4");
    append(id, "status", "s".repeat(12), "msg-5");
    const injected = (await registry.call("context.budget.inject", [
      id,
      { name: "kb-prescan", form: "catalog", summary: "技能目录", content: "技能A\n技能B" },
    ])) as { messageId: string; sequence: number };
    artifact(id, "art-1", "figures/loss-curve.drawio", "损失曲线");

    const prompt = resolveAgentPreset("standard").systemPrompt;
    const artifactChars = "figure figures/loss-curve.drawio 损失曲线".length;
    const snap = await snapshot(id);

    expect(part(snap, "system")).toMatchObject({ chars: prompt.length, count: 1 });
    expect(part(snap, "history")).toMatchObject({ chars: 250, count: 2, tokens: tokens(250) });
    expect(part(snap, "reasoning")).toMatchObject({ chars: 40, count: 1, tokens: tokens(40) });
    expect(part(snap, "tools")).toMatchObject({ chars: 80, count: 1, tokens: tokens(80) });
    expect(part(snap, "injected")).toMatchObject({ chars: 7, count: 1, tokens: tokens(7) });
    expect(part(snap, "artifacts")).toMatchObject({ chars: artifactChars, count: 1 });
    expect(snap.budget.usedTokens).toBe(snap.sections.reduce((sum, item) => sum + item.tokens, 0));
    expect(snap.sections.reduce((sum, item) => sum + item.chars, 0)).toBe(
      prompt.length + 250 + 40 + 80 + 7 + artifactChars,
    );
    expect(snap.injections).toEqual([
      {
        id: injected.messageId,
        sequence: injected.sequence,
        name: "kb-prescan",
        form: "catalog",
        summary: "技能目录",
        chars: 7,
      },
    ]);
    expect(snap.heaviest).toEqual([
      { messageId: "msg-2", kind: "assistant", chars: 150 },
      { messageId: "msg-1", kind: "user", chars: 100 },
      { messageId: "msg-4", kind: "tool", chars: 80 },
      { messageId: "msg-3", kind: "reasoning", chars: 40 },
      { messageId: injected.messageId, kind: "context", chars: 7 },
    ]);
  });

  it("percent 随上下文增长单调不减", async () => {
    const id = session("sess-monotonic", "minimal");
    const seen: number[] = [(await snapshot(id)).budget.percent];
    for (let round = 0; round < 3; round += 1) {
      append(id, "user", "u".repeat(400 * (round + 1)), `msg-${round}`);
      seen.push((await snapshot(id)).budget.percent);
    }

    expect(seen.every((value, index) => index === 0 || value >= seen[index - 1]!)).toBe(true);
    expect(seen[3]).toBeGreaterThan(seen[0]!);
  });

  it("compress 后 usedTokens 与 percent 真实下降，原文保留在日志中", async () => {
    const id = session("sess-fold", "minimal");
    const bodies = Array.from({ length: 30 }, (_, index) => `第${index + 1}条 ${"x".repeat(400)}`);
    bodies.forEach((content, index) =>
      append(id, index % 2 === 0 ? "user" : "assistant", content, `msg-${index + 1}`),
    );

    const before = await snapshot(id);
    const result = (await registry.call("context.budget.compress", [id, { keepLast: 20 }])) as CompressResult;
    const after = await snapshot(id);

    expect(result.foldedCount).toBe(10);
    expect(after.budget.usedTokens).toBeLessThan(before.budget.usedTokens);
    expect(after.budget.percent).toBeLessThan(before.budget.percent);
    expect(part(after, "history")).toMatchObject({ count: 20 });
    expect(part(after, "injected")).toMatchObject({ count: 1 });
    expect(after.injections).toEqual([
      {
        id: result.summaryId,
        sequence: 31,
        name: "mechanical-compaction",
        summary: expect.stringContaining("mechanical-compaction"),
        chars: expect.any(Number),
      },
    ]);
    const foldedIds = bodies.slice(0, 10).map((_, index) => `msg-${index + 1}`);
    expect(after.heaviest.some((item) => foldedIds.includes(item.messageId))).toBe(false);
    expect(after.heaviest[0]?.messageId).toBe(result.summaryId);

    const stored = new SwarmStore(cfg.storeDir).readMessages(id, { limit: 100 }).messages;
    expect(stored).toHaveLength(31);
    expect(stored[30]?.content).toContain("#1 user:");
  });

  it("未知会话按 NOT_FOUND 拒绝，空 sessionId 按 INVALID_INPUT 拒绝", async () => {
    await expectRuntimeError(() => registry.call("context.budget.snapshot", ["sess-missing"]), "NOT_FOUND");
    await expectRuntimeError(() => registry.call("context.budget.snapshot", [""]), "INVALID_INPUT");
  });
});

describe("上下文窗口来源", () => {
  let dir: string;
  let kernel: Kernel;
  let registry: CapabilityRegistry;
  let store: SwarmStore;
  let models: { baseUrl: string; requests: () => number; close: () => Promise<void> } | null = null;
  const now = new Date().toISOString();

  /** 挂一个已存在的会话，返回 sessionId。 */
  const session = (id: string): string => {
    store.upsertSession({ id, mode: "general", presetId: "minimal", title: "窗口来源", createdAt: now, updatedAt: now });
    return id;
  };

  const snapshot = async (sessionId: string): Promise<ContextBudgetSnapshot> =>
    (await registry.call("context.budget.snapshot", [sessionId])) as ContextBudgetSnapshot;

  /** 用给定 baseUrl 装配一个上下文插件注册表。 */
  const mount = async (llmBaseUrl: string): Promise<void> => {
    const cfg = loadConfig({ storeDir: path.join(dir, "store"), llmBaseUrl });
    store = new SwarmStore(cfg.storeDir);
    writeJsonAtomic(path.join(cfg.storeDir, "llm-config.json"), { provider: "local-llm", model: STUB_MODEL });
    kernel = new Kernel();
    registry = new CapabilityRegistry();
    registry.register(createContextPlugin(cfg));
    await registry.mount("context", kernel.ctx);
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-context-window-"));
  });

  afterEach(async () => {
    kernel.ctx.dispose();
    await models?.close();
    models = null;
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("供应商 /models 的真实 max_model_len 生效，percent 按该窗口计算", async () => {
    // vLLM 把真实窗口放在 meta.max_model_len。
    models = await startModelsStub({
      data: [{ id: STUB_MODEL, max_model_len: STUB_MAX_MODEL_LEN, meta: { max_model_len: STUB_MAX_MODEL_LEN } }],
    });
    await mount(models.baseUrl);
    const id = session("sess-window-real");
    store.appendMessage({ id: "msg-window", sessionId: id, kind: "user", content: "x".repeat(4096), receivedAt: now });

    const snap = await snapshot(id);

    expect(snap.budget.windowTokens).toBe(STUB_MAX_MODEL_LEN);
    expect(snap.budget.windowSource).toBe(`provider:${models.baseUrl}/models#max_model_len`);
    expect(snap.budget.usedTokens).toBeGreaterThan(0);
    expect(snap.budget.percent).toBe(
      Number(((snap.budget.usedTokens / STUB_MAX_MODEL_LEN) * 100).toFixed(2)),
    );
  });

  it("端点不可达时回退 8192 并在 windowSource 如实写明", async () => {
    const probe = await startModelsStub({ data: [] });
    const closed = probe.baseUrl;
    await probe.close();
    await mount(closed);
    const snap = await snapshot(session("sess-window-fallback"));

    expect(snap.budget.windowTokens).toBe(FALLBACK_WINDOW_TOKENS);
    expect(snap.budget.windowSource).toBe(`fallback:${FALLBACK_WINDOW_TOKENS}`);
  });

  it("5 分钟缓存生效：第二次 snapshot 不重复请求供应商", async () => {
    models = await startModelsStub({ data: [{ id: STUB_MODEL, max_model_len: STUB_MAX_MODEL_LEN }] });
    await mount(models.baseUrl);
    const id = session("sess-window-cache");

    const first = await snapshot(id);
    expect(first.budget.windowTokens).toBe(STUB_MAX_MODEL_LEN);
    expect(models.requests()).toBe(1);

    const second = await snapshot(id);
    expect(second.budget.windowTokens).toBe(STUB_MAX_MODEL_LEN);
    expect(models.requests()).toBe(1);
  });
});

describe("上下文快照 RPC", () => {
  let dir: string;
  let handle: ServerHandle;
  let models: Awaited<ReturnType<typeof startModelsStub>>;
  const now = new Date().toISOString();

  async function rpc(
    method: string,
    params: unknown,
  ): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string; code?: string }> {
    const response = await fetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { ok: boolean; result?: Record<string, unknown>; error?: string; code?: string };
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-context-snapshot-rpc-"));
    resetResearchServices();
    models = await startModelsStub({ data: [{ id: STUB_MODEL, max_model_len: STUB_MAX_MODEL_LEN }] });
    const cfg = loadConfig({
      storeDir: path.join(dir, "store"),
      agentWorkspaceRoot: path.join(dir, "workspaces"),
      deepseekApiKey: TEST_API_KEY,
      llmBaseUrl: models.baseUrl,
      hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "jobs"), maxConcurrentJobs: 2 }],
    });
    writeJsonAtomic(path.join(cfg.storeDir, "llm-config.json"), { provider: "local-llm", model: STUB_MODEL });
    const seed = new SwarmStore(cfg.storeDir);
    seed.upsertSession({ id: "sess-rpc", mode: "general", presetId: "minimal", title: "快照 RPC", createdAt: now, updatedAt: now });
    seed.appendMessage({ id: "msg-rpc", sessionId: "sess-rpc", kind: "user", content: "真实提问", receivedAt: now });
    handle = await startServer({ port: 0, cfg });
  });

  afterEach(async () => {
    await handle.close();
    await models.close();
    resetResearchServices();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("context.budget.snapshot 经具名 case 返回真实分区，未知会话报 NOT_FOUND", async () => {
    const response = await rpc("context.budget.snapshot", { sessionId: "sess-rpc" });
    expect(response.ok).toBe(true);

    const snap = response.result as unknown as ContextBudgetSnapshot;
    expect(snap.sections.map((item) => item.key)).toEqual(SECTION_KEYS);
    expect(snap.sections.find((item) => item.key === "history")).toMatchObject({ chars: 4, count: 1 });
    expect(snap.budget).toMatchObject({ windowTokens: STUB_MAX_MODEL_LEN, estimated: true });

    const missing = await rpc("context.budget.snapshot", { sessionId: "sess-none" });
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe("NOT_FOUND");
  });
});
