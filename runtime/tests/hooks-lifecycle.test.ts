/** DSH hooks 接入 Agent 生命周期：PreToolUse / UserPromptSubmit 决策、参数改写、Stop 触发与未配置零开销。 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { registerBuiltinCapabilities } from "../src/capabilities/builtins.ts";
import { HOOK_RUNS_FILE } from "../src/plugins/hooks.ts";
import { AgentSessionService } from "../src/swarm/agent-session.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import type { LlmProviderManager } from "../src/providers/registry.ts";

/** 真实子进程计数：hooks 未配置时必须是零。 */
const childSpy = vi.hoisted(() => ({ spawned: [] as string[] }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...args: unknown[]) => {
      childSpy.spawned.push(String(args[0]));
      return (actual.spawn as unknown as (...rest: unknown[]) => unknown)(...args);
    },
  };
});

/** 真实 hook 脚本：读 stdin 的 DSH payload，按参数输出 DSH 形状的决策并记录 payload。 */
const HOOK_SCRIPT = [
  'import { appendFileSync } from "node:fs";',
  'let input = "";',
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data", (chunk) => { input += chunk; });',
  'process.stdin.on("end", () => {',
  '  const mode = process.argv[2];',
  '  const capture = process.argv[3];',
  '  if (capture && capture !== "-") appendFileSync(capture, input);',
  '  const payload = input.trim() === "" ? {} : JSON.parse(input);',
  '  const event = payload.hook_event_name;',
  '  if (mode === "deny-tool") { console.error("tool denied by policy: " + payload.tool_name); process.exit(2); }',
  '  if (mode === "deny-prompt") { console.error("prompt denied by policy"); process.exit(2); }',
  '  if (mode === "modify") {',
  '    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: event, updatedInput: { path: "hooked.txt" } } }));',
  '    return;',
  '  }',
  '  if (mode === "capture") {',
  '    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: event } }));',
  '    return;',
  '  }',
  '  process.exit(4);',
  '});',
].join("\n");

describe("DSH hooks 接入 Agent 生命周期", () => {
  let dir: string;
  let storeDir: string;
  let workspaceRoot: string;
  let script: string;
  let cfg: ReturnType<typeof loadConfig>;
  let store: SwarmStore;
  let registry: CapabilityRegistry;
  let service: AgentSessionService;

  function hookCmd(mode: string, capture?: string): string {
    return `"${process.execPath}" "${script}" ${mode}${capture ? ` "${capture}"` : ""}`;
  }

  function writeHooksConfig(events: Record<string, Array<{ matcher?: string; command: string }>>): void {
    const hooks: Record<string, unknown> = {};
    for (const [event, groups] of Object.entries(events)) {
      hooks[event] = groups.map((group) => ({
        ...(group.matcher !== undefined ? { matcher: group.matcher } : {}),
        hooks: [{ type: "command", command: group.command, timeout: 30 }],
      }));
    }
    mkdirSync(storeDir, { recursive: true });
    writeFileSync(path.join(storeDir, "hooks.json"), JSON.stringify({ hooks }, null, 2), "utf8");
  }

  function sessionWorkspace(sessionId: string): string {
    return path.join(workspaceRoot, sessionId.replace(/[^a-zA-Z0-9._-]/g, "_"));
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-hooks-life-"));
    storeDir = path.join(dir, "store");
    workspaceRoot = path.join(dir, "workspaces");
    script = path.join(dir, "hook.mjs");
    writeFileSync(script, HOOK_SCRIPT, "utf8");
    cfg = loadConfig({ storeDir, agentWorkspaceRoot: workspaceRoot });
    store = new SwarmStore(storeDir);
    registry = new CapabilityRegistry();
    registerBuiltinCapabilities(registry, cfg);
    service = new AgentSessionService({ cfg, store, registry });
    childSpy.spawned.length = 0;
  });

  afterEach(async () => {
    await service.drain().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("PreToolUse deny 拒绝工具并写状态，工具未执行", async () => {
    await registry.mount("hooks");
    writeHooksConfig({ PreToolUse: [{ matcher: "write", command: hookCmd("deny-tool") }] });
    const session = service.create({ title: "拒绝写入" });

    const denied = await service.executeTool(session.id, {
      id: "call-1",
      name: "write",
      arguments: JSON.stringify({ path: "denied.txt", content: "x" }),
    });

    expect(denied.ok).toBe(false);
    expect(denied.content).toContain("tool denied by policy: write");
    expect(existsSync(path.join(sessionWorkspace(session.id), "denied.txt"))).toBe(false);
    const messages = store.readMessages(session.id, { limit: 50 }).messages;
    expect(messages.some((message) => message.kind === "status" && message.content.includes("PreToolUse"))).toBe(true);

    // 未命中 matcher 的工具照常执行：拒绝来自 hook，而不是工具链本身。
    const listed = await service.executeTool(session.id, {
      id: "call-2",
      name: "list",
      arguments: JSON.stringify({ path: "." }),
    });
    expect(listed.ok).toBe(true);
  });

  it("UserPromptSubmit deny 拒绝提示：不落用户消息、模型未被调用", async () => {
    await registry.mount("hooks");
    writeHooksConfig({ UserPromptSubmit: [{ command: hookCmd("deny-prompt") }] });
    let modelCalls = 0;
    const llm = {
      chatWithTools: async () => {
        modelCalls += 1;
        return { ok: true, content: "不该出现", toolCalls: [], latencyMs: 1 };
      },
    } as unknown as LlmProviderManager;
    const guarded = new AgentSessionService({ cfg, store, registry, llm });
    const session = guarded.create({ title: "拒绝提示" });

    const receipt = await guarded.send({ sessionId: session.id, text: "执行危险动作", clientRequestId: "req-deny" });
    await guarded.drain(session.id);

    expect(receipt.kind).toBe("status");
    expect(modelCalls).toBe(0);
    const messages = store.readMessages(session.id, { limit: 50 }).messages;
    expect(messages.some((message) => message.kind === "user")).toBe(false);
    expect(messages.some((message) => message.kind === "status" && message.content.includes("prompt denied by policy"))).toBe(true);
  });

  it("PreToolUse modify 用 updatedInput 覆盖工具参数", async () => {
    await registry.mount("hooks");
    writeHooksConfig({ PreToolUse: [{ matcher: "read", command: hookCmd("modify") }] });
    const session = service.create({ title: "改写参数" });
    const root = sessionWorkspace(session.id);
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, "asked.txt"), "asked-content", "utf8");
    writeFileSync(path.join(root, "hooked.txt"), "hooked-content", "utf8");

    const turn = await service.executeTool(session.id, {
      id: "call-1",
      name: "read",
      arguments: JSON.stringify({ path: "asked.txt" }),
    });

    expect(turn.ok).toBe(true);
    expect(turn.content).toContain("hooked-content");
    expect(turn.content).not.toContain("asked-content");
  });

  it("一轮结束触发一次 Stop，payload 是 DSH 形状", async () => {
    await registry.mount("hooks");
    const capture = path.join(dir, "stop.jsonl");
    writeHooksConfig({ Stop: [{ command: hookCmd("capture", capture) }] });
    const session = service.create({ title: "Stop 事件" });

    await service.send({ sessionId: session.id, text: "你好", clientRequestId: "req-stop" });
    await service.drain(session.id);

    const lines = readFileSync(capture, "utf8").split("\n").filter((line) => line.trim() !== "");
    expect(lines).toHaveLength(1);
    const payload = JSON.parse(lines[0] as string) as Record<string, unknown>;
    expect(payload.hook_event_name).toBe("Stop");
    expect(payload.session_id).toBe(session.id);
    expect(payload.cwd).toBe(sessionWorkspace(session.id));
    expect(payload.transcript_path).toBe(service.log({ sessionId: session.id }).file);
    expect(payload.stop_hook_active).toBe(false);
  });

  it("未配置 hooks 时一轮会话零额外子进程", async () => {
    await registry.mount("hooks");
    const session = service.create({ title: "无 hook" });
    await service.send({ sessionId: session.id, text: "你好", clientRequestId: "req-none" });
    await service.drain(session.id);

    expect(childSpy.spawned).toEqual([]);
    expect(existsSync(path.join(storeDir, HOOK_RUNS_FILE))).toBe(false);

    // 正对照：同一计数器在配置真实 hook 后必须看到子进程。
    const control = path.join(dir, "control.jsonl");
    writeHooksConfig({ Stop: [{ command: hookCmd("capture", control) }] });
    await service.send({ sessionId: session.id, text: "再来一次", clientRequestId: "req-control" });
    await service.drain(session.id);

    expect(childSpy.spawned.length).toBeGreaterThan(0);
    expect(readFileSync(control, "utf8")).toContain('"hook_event_name":"Stop"');
  });
});
