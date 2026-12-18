/** dsh-compat 补充服务：settings/webServer/sessions/llm/systemPrompt/userQuestions 的真实行为与边界。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { Kernel } from "../src/kernel.ts";
import { createDshCompatPlugin } from "../src/plugins/dsh-compat.ts";
import type { DshRecorder } from "../src/dsh-compat/types.ts";
import type { DshLoadResult } from "../src/dsh-compat/types.ts";
import {
  createLlmService, createSessionsService, createSettingsService, createSystemPromptService,
  createUserQuestionsService, createWebServerService,
} from "../src/dsh-compat/host-services.ts";
import {
  matchDshWebRoute, resetDshCompatBridgesForTest, setDshCompatBridges,
} from "../src/dsh-compat/web-routes.ts";

/** 最小记录器：只保证 contribute/track 的注销语义可用。 */
function fakeRecorder(): DshRecorder {
  return {
    api: () => undefined,
    contribute: (_kind, _key, _ref, _value, release) => () => release?.(),
    track: (_label, dispose) => () => { void dispose(); },
    listener: (_event, dispose) => () => { dispose(); },
    issue: () => undefined,
  } as unknown as DshRecorder;
}

describe("dsh-compat 补充服务", () => {
  let root: string;
  let settingsFile: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "dsh-services-"));
    settingsFile = path.join(root, "dsh-settings.json");
    resetDshCompatBridgesForTest();
  });

  afterEach(() => {
    resetDshCompatBridgesForTest();
    rmSync(root, { recursive: true, force: true });
  });

  it("settings：installSection 装载即回调真实当前值，update 合并落盘并再次回调", async () => {
    setDshCompatBridges({ settingsFile });
    const seen: unknown[] = [];
    const settings = createSettingsService(fakeRecorder()) as {
      installSection: (ns: string, definition: { onChange: (value: unknown) => void }) => () => void;
      update: (ns: string, values: Record<string, unknown>) => Promise<void>;
      get: (ns: string) => unknown;
    };

    settings.installSection("closedloop", { onChange: (value) => seen.push(value) });
    expect(seen).toEqual([undefined]);

    await settings.update("closedloop", { disabled: ["a"] });
    await settings.update("closedloop", { writeGate: false });

    expect(JSON.parse(readFileSync(settingsFile, "utf8"))).toEqual({ closedloop: { disabled: ["a"], writeGate: false } });
    expect(seen.at(-1)).toEqual({ disabled: ["a"], writeGate: false });
    expect(settings.get("closedloop")).toEqual({ disabled: ["a"], writeGate: false });
  });

  it("webServer：prefix 路由命中 p 与 p/子路径，注销后不再命中", () => {
    const server = createWebServerService(fakeRecorder()) as {
      register: (route: { kind: string; path: string; handler: () => void }, label?: string) => () => void;
    };

    const release = server.register({ kind: "prefix", path: "/graded-mode/api", handler: () => undefined }, "closedloop: state api");
    expect(matchDshWebRoute("/graded-mode/api")?.path).toBe("/graded-mode/api");
    expect(matchDshWebRoute("/graded-mode/api/panel")?.path).toBe("/graded-mode/api");
    expect(matchDshWebRoute("/graded-mode/other")).toBeNull();

    release();
    expect(matchDshWebRoute("/graded-mode/api")).toBeNull();
  });

  it("webServer：旧版方法型 kind（get/delete）按方法与精确路径匹配", () => {
    const server = createWebServerService(fakeRecorder()) as {
      register: (route: { kind: string; path: string; handler: () => void }) => () => void;
    };

    server.register({ kind: "get", path: "/engram-relay/api/search", handler: () => undefined });
    server.register({ kind: "delete", path: "/engram-relay/api/graph/clean-dirty", handler: () => undefined });

    expect(matchDshWebRoute("/engram-relay/api/search", "GET")?.kind).toBe("get");
    expect(matchDshWebRoute("/engram-relay/api/search", "POST")).toBeNull();
    expect(matchDshWebRoute("/engram-relay/api/graph/clean-dirty", "DELETE")?.kind).toBe("delete");
    expect(matchDshWebRoute("/engram-relay/api/graph/clean-dirty", "GET")).toBeNull();
  });

  it("webServer：非法路由在注册期即抛真实错误", () => {
    const server = createWebServerService(fakeRecorder()) as { register: (route: unknown) => unknown };

    expect(() => server.register({ kind: "regex", path: "/x", handler: () => undefined })).toThrow(/kind/);
    expect(() => server.register({ kind: "exact", path: "x", handler: () => undefined })).toThrow(/path/);
    expect(() => server.register({ kind: "exact", path: "/x" })).toThrow(/handler/);
  });

  it("sessions / llm：有桥接时走真实实例，无桥接时报明确错误", () => {
    const sessions = createSessionsService(fakeRecorder()) as { list: (input?: unknown) => unknown };
    const llm = createLlmService(fakeRecorder()) as { listProviders: () => unknown[] };

    expect(() => sessions.list({})).toThrow(/未注入会话桥接/);
    expect(() => llm.listProviders()).toThrow(/未注入 LLM 桥接/);

    setDshCompatBridges({
      settingsFile,
      sessions: { list: () => ({ sessions: [{ id: "sess-1" }] }), get: () => ({ session: { id: "sess-1" } }) },
      llm: {
        listProviders: () => [{ id: "opencode-go-dsh" }],
        providerInfo: () => ({ id: "opencode-go-dsh" }),
        listModels: async () => ["deepseek-v4.1-flash"],
        current: () => ({ provider: "opencode-go-dsh" }),
      },
    });

    expect(sessions.list({})).toEqual({ sessions: [{ id: "sess-1" }] });
    expect(llm.listProviders()).toEqual([{ id: "opencode-go-dsh" }]);
  });

  it("systemPrompt 登记可注销；userQuestions.ask 无通道时抛 UNSUPPORTED_API", () => {
    const prompt = createSystemPromptService(fakeRecorder()) as {
      register: (entry: unknown) => () => void;
      list: () => unknown[];
    };
    const release = prompt.register({ name: "engram", order: 10, text: "memory" });
    expect(prompt.list()).toEqual([{ name: "engram", order: 10, text: "memory" }]);
    release();
    expect(prompt.list()).toEqual([]);

    const questions = createUserQuestionsService(fakeRecorder()) as { ask: () => unknown };
    expect(() => questions.ask()).toThrow(/UNSUPPORTED_API/);
  });

  it("集成：注入这六项服务的插件挂载后不再有 MISSING_SERVICE", async () => {
    setDshCompatBridges({ settingsFile });
    const dir = path.join(root, "plugin");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@dsh-external/services-fixture", version: "0.0.1", type: "module", main: "index.js" }));
    writeFileSync(
      path.join(dir, "index.js"),
      [
        'export const name = "services-fixture";',
        'export const inject = ["settings", "webServer", "sessions", "llm", "systemPrompt", "userQuestions"];',
        "export async function apply(ctx) {",
        '  ctx.settings.installSection("fixture", { onChange: () => undefined });',
        '  await ctx.settings.update("fixture", { ready: true });',
        '  ctx.webServer.register({ kind: "prefix", path: "/fixture/api", handler: (req, res) => res.end("ok") }, "fixture");',
        '  ctx.systemPrompt.section({ name: "fixture", order: 1, text: "hi" });',
        "}",
        "",
      ].join("\n"),
    );

    const registry = new CapabilityRegistry();
    const kernel = new Kernel();
    registry.register(createDshCompatPlugin());
    await registry.mount("dsh-compat", kernel.ctx);

    const loaded = (await registry.call("dsh.host.load", [dir, {}])) as DshLoadResult;
    expect(loaded.ok).toBe(true);
    expect(loaded.issues.map((issue) => issue.code)).not.toContain("MISSING_SERVICE");
    expect(matchDshWebRoute("/fixture/api")?.path).toBe("/fixture/api");
    expect(JSON.parse(readFileSync(settingsFile, "utf8"))).toEqual({ fixture: { ready: true } });

    await registry.unmount("dsh-compat");
    expect(matchDshWebRoute("/fixture/api")).toBeNull();
  });
});
