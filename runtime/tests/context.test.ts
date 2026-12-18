/** 上下文预算插件 "context"：用量估算、注入落盘、机械折叠与边界行为。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig, type RuntimeConfig } from "../src/config.ts";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { Kernel } from "../src/kernel.ts";
import { createContextPlugin, type CompressResult, type ContextUsage } from "../src/plugins/context.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import { RuntimeError } from "../src/swarm/types.ts";
import type { MessageSource, SessionMessage, SessionMessageKind } from "../src/swarm/types.ts";

/** 估算口径：4 字符 ≈ 1 token。 */
const tokens = (text: string): number => Math.ceil(text.length / 4);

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

describe("上下文预算插件", () => {
  let dir: string;
  let cfg: RuntimeConfig;
  let kernel: Kernel;
  let registry: CapabilityRegistry;
  let store: SwarmStore;
  const now = new Date().toISOString();

  const session = (id: string): string => {
    store.upsertSession({ id, mode: "general", title: "上下文会话", createdAt: now, updatedAt: now });
    return id;
  };

  const append = (sessionId: string, kind: SessionMessageKind, content: string, id: string): void => {
    store.appendMessage({ id, sessionId, kind, content, receivedAt: now });
  };

  /** 新开存储读同一 storeDir，核实消息确实落盘。 */
  const reread = (sessionId: string): SessionMessage[] =>
    new SwarmStore(cfg.storeDir).readMessages(sessionId, { limit: 1000 }).messages;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-context-"));
    cfg = loadConfig({ storeDir: path.join(dir, "store") });
    store = new SwarmStore(cfg.storeDir);
    kernel = new Kernel();
    registry = new CapabilityRegistry();
    registry.register(createContextPlugin(cfg));
    await registry.mount("context", kernel.ctx);
  });

  afterEach(() => {
    kernel.ctx.dispose();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("usage 按字符估算 token 并标注 estimated", async () => {
    const id = session("sess-usage");
    const bodies: Array<[SessionMessageKind, string]> = [
      ["user", "用户".repeat(50)],
      ["assistant", "回答".repeat(75)],
      ["reasoning", "思考".repeat(20)],
      ["tool", "t".repeat(80)],
      ["status", "s".repeat(12)],
      ["product", "p".repeat(24)],
      ["context", "c".repeat(60)],
    ];
    bodies.forEach(([kind, content], index) => append(id, kind, content, `msg-${index + 1}`));

    const usage = (await registry.call("context.budget.usage", [id])) as ContextUsage;

    expect(usage.estimated).toBe(true);
    expect(usage.messageCount).toBe(7);
    expect(usage.byKind).toEqual(
      Object.fromEntries(bodies.map(([kind, content]) => [kind, tokens(content)])),
    );
    const output = tokens(bodies[1][1]) + tokens(bodies[2][1]);
    expect(usage.completionTokens).toBe(output);
    expect(usage.promptTokens).toBe(bodies.reduce((sum, [, content]) => sum + tokens(content), 0) - output);
    expect(Object.values(usage.byKind).reduce((sum, value) => sum + value, 0)).toBe(
      usage.promptTokens + usage.completionTokens,
    );
    expect(usage.cachedTokens).toBe(0);
    expect(usage.heaviest).toEqual([
      { messageId: "msg-2", kind: "assistant", chars: 150 },
      { messageId: "msg-1", kind: "user", chars: 100 },
      { messageId: "msg-4", kind: "tool", chars: 80 },
      { messageId: "msg-7", kind: "context", chars: 60 },
      { messageId: "msg-3", kind: "reasoning", chars: 40 },
    ]);

    session("sess-empty");
    const empty = (await registry.call("context.budget.usage", ["sess-empty"])) as ContextUsage;
    expect(empty.messageCount).toBe(0);
    expect(empty.heaviest).toEqual([]);
    expect(Object.values(empty.byKind).every((value) => value === 0)).toBe(true);
    expect(empty.promptTokens + empty.completionTokens).toBe(0);
  });

  it("inject 落盘为 context 消息并记录来源，listInjections 只列注入", async () => {
    const id = session("sess-inject");
    append(id, "user", "用户提问", "msg-user");

    const first = (await registry.call("context.budget.inject", [
      id,
      { name: "kb-prescan", form: "catalog", summary: "技能目录", content: "技能A\n技能B" },
    ])) as { messageId: string; sequence: number };
    expect(first.sequence).toBe(2);

    const second = (await registry.call("context.budget.inject", [
      id,
      { name: "recall", content: "长".repeat(200) },
    ])) as { messageId: string; sequence: number };
    expect(second.sequence).toBe(3);
    expect(second.messageId).not.toBe(first.messageId);

    const stored = reread(id);
    expect(stored.map((message) => message.kind)).toEqual(["user", "context", "context"]);
    const injected = stored.find((message) => message.id === first.messageId);
    expect(injected?.content).toBe("技能A\n技能B");
    expect(injected?.source).toEqual({ kind: "plugin", name: "kb-prescan", form: "catalog", summary: "技能目录" });

    const listed = (await registry.call("context.budget.listInjections", [id])) as {
      messages: Array<{ id: string; sequence: number; source: MessageSource; preview: string }>;
    };
    expect(listed.messages.map((item) => item.id)).toEqual([second.messageId, first.messageId]);
    expect(listed.messages[0]?.sequence).toBe(3);
    expect(listed.messages[0]?.source).toEqual({ kind: "plugin", name: "recall" });
    expect(listed.messages[0]?.preview).toBe(`${"长".repeat(120)}…`);
    expect(listed.messages[1]?.preview).toBe("技能A 技能B");

    const limited = (await registry.call("context.budget.listInjections", [id, 1])) as {
      messages: Array<{ id: string }>;
    };
    expect(limited.messages.map((item) => item.id)).toEqual([second.messageId]);

    await expectRuntimeError(() => registry.call("context.budget.inject", [id, { content: "缺少名称" }]), "INVALID_INPUT");
    await expectRuntimeError(() => registry.call("context.budget.inject", [id, { name: "x" }]), "INVALID_INPUT");
    expect(reread(id)).toHaveLength(3);
  });

  it("compress 机械折叠：原文保留、摘要带来源、savedChars 为真实差值", async () => {
    const id = session("sess-compress");
    const bodies = Array.from({ length: 30 }, (_, index) => `第${index + 1}条 ${"x".repeat(400)}`);
    bodies.forEach((content, index) =>
      append(id, index % 2 === 0 ? "user" : "assistant", content, `msg-${index + 1}`),
    );

    const before = reread(id);
    const result = (await registry.call("context.budget.compress", [id, { keepLast: 20 }])) as CompressResult;

    expect(result.foldedCount).toBe(10);
    expect(result.keptCount).toBe(20);
    expect(typeof result.summaryId).toBe("string");

    const after = reread(id);
    expect(after).toHaveLength(31);
    expect(after.slice(0, 30).map((message) => message.id)).toEqual(before.map((message) => message.id));
    expect(after.slice(0, 30).map((message) => message.content)).toEqual(before.map((message) => message.content));

    const summary = after[30];
    expect(summary?.id).toBe(result.summaryId);
    expect(summary?.kind).toBe("context");
    expect(summary?.source).toEqual({ kind: "plugin", name: "mechanical-compaction" });
    expect(summary?.content).toContain("#1 user:");
    expect(summary?.content).toContain("#10 assistant:");

    const foldedChars = before.slice(0, 10).reduce((sum, message) => sum + message.content.length, 0);
    expect(result.savedChars).toBe(foldedChars - (summary?.content.length ?? 0));
    expect(result.savedChars).toBeGreaterThan(0);

    const usage = (await registry.call("context.budget.usage", [id])) as ContextUsage;
    expect(usage.messageCount).toBe(31);
    expect(usage.byKind.context).toBeGreaterThan(0);
  });

  it("keepLast 边界：0 全折叠、1 保留最后一条、超大不写消息", async () => {
    const build = (id: string, count: number): string => {
      session(id);
      for (let index = 0; index < count; index += 1) {
        append(id, index % 2 === 0 ? "user" : "assistant", String(index + 1).padEnd(80, "y"), `msg-${index + 1}`);
      }
      return id;
    };

    const zero = (await registry.call("context.budget.compress", [build("sess-keep0", 6), { keepLast: 0 }])) as CompressResult;
    const zeroMessages = reread("sess-keep0");
    expect(zero).toMatchObject({ foldedCount: 6, keptCount: 0 });
    expect(zeroMessages).toHaveLength(7);
    expect(zeroMessages[6]?.content).toContain("#6 assistant:");
    const zeroFoldedChars = zeroMessages.slice(0, 6).reduce((sum, message) => sum + message.content.length, 0);
    expect(zero.savedChars).toBe(zeroFoldedChars - (zeroMessages[6]?.content.length ?? 0));

    const one = (await registry.call("context.budget.compress", [build("sess-keep1", 6), { keepLast: 1 }])) as CompressResult;
    const oneMessages = reread("sess-keep1");
    expect(one).toMatchObject({ foldedCount: 5, keptCount: 1 });
    expect(oneMessages).toHaveLength(7);
    expect(oneMessages[6]?.content).toContain("#5 user:");
    expect(oneMessages[6]?.content).not.toContain("#6 ");

    const huge = (await registry.call("context.budget.compress", [build("sess-keepHuge", 6), { keepLast: 10000 }])) as CompressResult;
    expect(huge).toEqual({ foldedCount: 0, keptCount: 6, summaryId: null, savedChars: 0 });
    const hugeMessages = reread("sess-keepHuge");
    expect(hugeMessages).toHaveLength(6);
    expect(hugeMessages.every((message) => message.kind !== "context")).toBe(true);

    const fallback = (await registry.call("context.budget.compress", [build("sess-default", 6)])) as CompressResult;
    expect(fallback).toEqual({ foldedCount: 0, keptCount: 6, summaryId: null, savedChars: 0 });
    expect(reread("sess-default")).toHaveLength(6);
  });

  it("会话不存在按 NOT_FOUND 拒绝，参数非法按 INVALID_INPUT 拒绝", async () => {
    await expectRuntimeError(() => registry.call("context.budget.usage", ["sess-missing"]), "NOT_FOUND");
    await expectRuntimeError(
      () => registry.call("context.budget.inject", ["sess-missing", { name: "x", content: "y" }]),
      "NOT_FOUND",
    );
    await expectRuntimeError(() => registry.call("context.budget.listInjections", ["sess-missing"]), "NOT_FOUND");
    await expectRuntimeError(
      () => registry.call("context.budget.compress", ["sess-missing", { keepLast: 1 }]),
      "NOT_FOUND",
    );

    const id = session("sess-invalid");
    await expectRuntimeError(() => registry.call("context.budget.usage", [""]), "INVALID_INPUT");
    await expectRuntimeError(() => registry.call("context.budget.inject", [id, "不是对象"]), "INVALID_INPUT");
    await expectRuntimeError(
      () => registry.call("context.budget.compress", [id, { keepLast: "10" }]),
      "INVALID_INPUT",
    );
    expect(reread(id)).toHaveLength(0);
  });

  it("服务定义与面板片段对应 server 具名 case", async () => {
    const plugin = createContextPlugin(cfg);
    expect(plugin.name).toBe("context");
    expect(plugin.def.service).toBe("context.budget");
    expect(plugin.def.methods).toEqual(["usage", "snapshot", "inject", "listInjections", "compress"]);

    const [panel] = registry.panels().filter((item) => item.name === "context");
    expect(panel).toMatchObject({
      name: "context",
      title: "上下文预算",
      kind: "summary",
      service: "context.budget",
      mounted: true,
    });
    expect(panel?.methods).toEqual(["usage", "snapshot", "inject", "listInjections", "compress"]);
    expect((panel?.description ?? "").length).toBeGreaterThan(0);

    const id = session("sess-fragment");
    append(id, "user", "片段校验", "msg-1");
    for (const method of plugin.def.methods) {
      expect(typeof plugin.provider[method]).toBe("function");
    }
    const usage = (await registry.call("context.budget.usage", [id])) as ContextUsage;
    expect(usage.messageCount).toBe(1);
    expect(usage.byKind.user).toBe(tokens("片段校验"));
  });
});
