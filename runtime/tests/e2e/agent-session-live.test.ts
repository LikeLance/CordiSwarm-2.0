/**
 * US1 实时链路验收：真实模型 + 真实工作区工具 + 计划确认。
 *
 * 模型服务地址取 CORDISWARM_LIVE_LLM_URL / LLM_BASE_URL，默认本机 127.0.0.1:30000/v1。
 * 服务不可达时只验证「如实报告未连接」这一条真实行为；实时链路用例保持待验收。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../../src/config.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../../src/server.ts";
import { LlmProviderManager } from "../../src/providers/registry.ts";

const LIVE_URL = process.env.CORDISWARM_LIVE_LLM_URL ?? process.env.LLM_BASE_URL ?? "http://127.0.0.1:30000/v1";
const LIVE_MODEL = process.env.CORDISWARM_LIVE_LLM_MODEL ?? "";

async function probeLive(): Promise<string[]> {
  try {
    const probeUrl = new URL(`${LIVE_URL.replace(/\/+$/, "")}/models`);
    if (probeUrl.protocol !== "http:" && probeUrl.protocol !== "https:") throw new Error(`非 http(s) 探测地址：${probeUrl}`);
    const response = await fetch(probeUrl, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) return [];
    const payload = (await response.json()) as { data?: Array<{ id?: string }> };
    return (payload.data ?? []).map((item) => item.id ?? "").filter(Boolean);
  } catch {
    return [];
  }
}

const liveModels = process.env.CORDISWARM_LIVE_LLM_URL ? await probeLive() : [];
// 实时链路默认不参与常规测试套件：仅在显式提供 CORDISWARM_LIVE_LLM_URL 时执行
const liveAvailable = liveModels.length > 0;

describe("US1 实时链路验收", () => {
  let dir: string;
  let handle: ServerHandle;

  async function start(model: string, baseUrl: string): Promise<void> {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-live-"));
    resetResearchServices();
    const cfg = loadConfig({
      storeDir: path.join(dir, "store"),
      agentWorkspaceRoot: path.join(dir, "workspaces"),
      llmProvider: "local-llm",
      llmBaseUrl: baseUrl,
      llmModel: model,
    });
    handle = await startServer({ port: 0, cfg, llm: new LlmProviderManager(cfg) });
  }

  beforeAll(async () => undefined);
  afterAll(async () => {
    await handle?.close().catch(() => undefined);
    resetResearchServices();
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  async function rpc(method: string, params: unknown): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string; code?: string }> {
    const response = await fetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { ok: boolean; result?: Record<string, unknown>; error?: string; code?: string };
  }

  it("模型服务不可达时如实报告错误，不生成伪造回答", async () => {
    await start("unreachable-model", "http://127.0.0.1:1/v1");
    const created = await rpc("agent.session.create", { title: "未连接会话" });
    const sessionId = (created.result as { session: { id: string } }).session.id;
    await rpc("agent.message.send", { sessionId, text: "你好，介绍一下你自己", clientRequestId: "live-offline" });

    const deadline = Date.now() + 30_000;
    let messages: Array<{ kind: string; content: string }> = [];
    while (Date.now() < deadline) {
      const view = await rpc("agent.session.get", { sessionId });
      messages = (view.result as { messages: Array<{ kind: string; content: string }> }).messages;
      if (messages.some((message) => message.kind === "status")) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const status = messages.filter((message) => message.kind === "status");
    expect(status.length).toBeGreaterThan(0);
    expect(status.map((message) => message.content).join(" ")).toMatch(/模型调用失败|未配置 API Key/);
    expect(messages.some((message) => message.kind === "assistant")).toBe(false);
  });

  it.runIf(liveAvailable)("真实模型完成通用任务、工具调用与计划确认", async () => {
    await start(LIVE_MODEL || liveModels[0], LIVE_URL);
    const status = await rpc("llm.status", {});
    expect(status.ok).toBe(true);

    const created = await rpc("agent.session.create", { title: "实时验收会话" });
    const sessionId = (created.result as { session: { id: string } }).session.id;

    // 小模型可能先给自然语言回答：允许追加重试，验证链路最终能完成真实工具调用
    let wrote = false;
    for (let attempt = 0; attempt < 3 && !wrote; attempt += 1) {
      await rpc("agent.message.send", {
        sessionId,
        text: "请调用 write 工具把「实时链路验收」写入 notes/live.md；只输出工具调用 JSON，不要解释。",
        clientRequestId: `live-tool-${attempt}`,
      });
      wrote = await waitFor(async () => {
        const view = await rpc("agent.session.get", { sessionId });
        const messages = (view.result as { messages: Array<{ kind: string; content: string }> }).messages;
        return messages.some((message) => message.kind === "tool" && message.content.startsWith("write"));
      }, 60_000);
    }
    expect(wrote).toBe(true);

    const view = await rpc("agent.session.get", { sessionId });
    const artifactRefs = (view.result as { artifactRefs: string[] }).artifactRefs;
    expect(artifactRefs.length).toBeGreaterThan(0);

    await rpc("agent.message.send", {
      sessionId,
      text: "研究遥感影像分割实验，数据集用 /data/loveda，权重用 /models/segformer.pth，指标 mIoU，验收标准 mIoU 不低于 0.78，目标期刊 TGRS",
      clientRequestId: "live-plan",
    });
    const planned = await waitFor(async () => {
      const current = await rpc("agent.session.get", { sessionId });
      return current.result?.plan !== null && current.result?.plan !== undefined;
    }, 180_000);
    expect(planned).toBe(true);

    const plannedView = await rpc("agent.session.get", { sessionId });
    const result = plannedView.result as {
      teamId: string;
      plan: { id: string; version: number; hypotheses: Array<{ sourceRefs: string[] }> };
      approval: { id: string; actionDigest: string; status: string };
      run: { status: string };
    };
    expect(result.approval.status).toBe("pending");
    expect(result.plan.hypotheses.length).toBeGreaterThan(0);

    const reviewed = await rpc("swarm.plan.review", {
      teamId: result.teamId,
      planId: result.plan.id,
      version: result.plan.version,
      decision: "approve",
      clientRequestId: "live-review",
    });
    expect(reviewed.ok).toBe(true);
    expect(reviewed.result?.status).toBe("queued");
  }, 900_000);
});

async function waitFor(fn: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}