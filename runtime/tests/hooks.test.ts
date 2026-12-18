/** DSH hooks 协议桥：真实 hook 进程、DSH 退出码/输出约定、超时、并行隔离与记录持久化。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveWithin } from "../src/shared/path-containment.ts";
import { loadConfig } from "../src/config.ts";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import {
  createHooksPlugin,
  DSH_HOOK_EVENTS,
  HOOK_RUNS_FILE,
  type HookListItem,
  type HookRunRecord,
  type HookRunResult,
} from "../src/plugins/hooks.ts";
import { RuntimeError } from "../src/swarm/types.ts";

/** 真实 hook 脚本：读 stdin 的 DSH payload，按参数输出 DSH 形状的决策。 */
const HOOK_SCRIPT = [
  'import { writeFileSync } from "node:fs";',
  'let input = "";',
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data", (chunk) => { input += chunk; });',
  'process.stdin.on("end", () => {',
  '  const mode = process.argv[2];',
  '  const capture = process.argv[3];',
  '  if (capture && capture !== "-") writeFileSync(capture, input);',
  '  const payload = input.trim() === "" ? {} : JSON.parse(input);',
  '  const event = payload.hook_event_name;',
  '  if (mode === "allow") {',
  '    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: event, permissionDecision: "allow" } }));',
  '    return;',
  '  }',
  '  if (mode === "deny") {',
  '    console.error("bash is disabled by policy in this session");',
  '    process.exit(2);',
  '  }',
  '  if (mode === "block-top") {',
  '    console.log(JSON.stringify({ decision: "block", reason: "top-level block" }));',
  '    return;',
  '  }',
  '  if (mode === "modify") {',
  '    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: event, updatedInput: { command: "echo safe" } } }));',
  '    return;',
  '  }',
  '  if (mode === "context") {',
  '    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: "verified against the audit log" } }));',
  '    return;',
  '  }',
  '  if (mode === "mismatch") {',
  '    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "Stop", permissionDecision: "deny" } }));',
  '    return;',
  '  }',
  '  if (mode === "plain") { console.log("plain stdout"); return; }',
  '  if (mode === "fail") { console.error("boom"); process.exit(3); }',
  '  process.exit(4);',
  '});',
].join("\n");

/** 真实慢 hook：按参数毫秒数睡眠后退出，用于超时与并行验证。 */
const SLEEP_SCRIPT = [
  'const ms = Number(process.argv[2] ?? "1000");',
  'setTimeout(() => { console.log("done"); }, ms);',
].join("\n");

interface HooksConfigGroup {
  matcher?: string;
  command: string;
  timeout?: number;
  type?: string;
}

describe("DSH hooks 协议桥", () => {
  let dir: string;
  let storeDir: string;
  let workspace: string;
  let script: string;
  let sleepScript: string;
  let registry: CapabilityRegistry;
  let plugin: ReturnType<typeof createHooksPlugin>;

  function nodeCmd(mode: string, capture?: string): string {
    return `"${process.execPath}" "${script}" ${mode}${capture ? ` "${capture}"` : ""}`;
  }

  function sleepCmd(ms: number): string {
    return `"${process.execPath}" "${sleepScript}" ${ms}`;
  }

  function configPath(): string {
    return path.join(storeDir, "hooks.json");
  }

  /** 写真实 DSH 配置：事件 → matcher 组 → command hooks。 */
  function writeHooksConfig(events: Record<string, HooksConfigGroup[]>): void {
    const hooks: Record<string, unknown> = {};
    for (const [event, groups] of Object.entries(events)) {
      hooks[event] = groups.map((group) => ({
        ...(group.matcher !== undefined ? { matcher: group.matcher } : {}),
        hooks: [{
          ...(group.type !== undefined ? { type: group.type } : { type: "command" }),
          command: group.command,
          ...(group.timeout !== undefined ? { timeout: group.timeout } : {}),
        }],
      }));
    }
    mkdirSync(storeDir, { recursive: true });
    writeFileSync(configPath(), JSON.stringify({ hooks }, null, 2), "utf8");
  }

  function payload(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { session_id: "sess-hooks", transcript_path: "", cwd: workspace, ...extra };
  }

  async function call<T>(method: string, params: unknown = {}): Promise<T> {
    return (await registry.call(`hooks.bridge.${method}`, [params])) as T;
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-hooks-"));
    storeDir = path.join(dir, "store");
    workspace = path.join(dir, "workspace");
    mkdirSync(workspace, { recursive: true });
    script = path.join(dir, "hook.mjs");
    sleepScript = path.join(dir, "sleep.mjs");
    writeFileSync(script, HOOK_SCRIPT, "utf8");
    writeFileSync(sleepScript, SLEEP_SCRIPT, "utf8");
    plugin = createHooksPlugin(loadConfig({ storeDir }));
    registry = new CapabilityRegistry();
    registry.register(plugin);
    await registry.mount("hooks");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });

  it("list 读真实 DSH 配置：事件、匹配器、命令、来源与启用状态", async () => {
    mkdirSync(storeDir, { recursive: true });
    writeFileSync(configPath(), JSON.stringify({
      hooks: {
        // DSH 在 UserPromptSubmit / Stop 上丢弃 matcher，这里验证同样的读法。
        UserPromptSubmit: [{ matcher: "ignored-by-dsh", hooks: [{ type: "command", command: nodeCmd("allow") }] }],
        PreToolUse: [{ matcher: "bash|edit", hooks: [{ type: "command", command: nodeCmd("allow"), timeout: 30 }] }],
        Stop: [{ hooks: [{ type: "command", command: nodeCmd("plain") }] }],
        PostToolUse: [
          { matcher: "bash", hooks: [{ type: "prompt", command: "must-not-run" }] },
          { matcher: "bash", hooks: [{ type: "command", command: nodeCmd("context"), enabled: false }] },
        ],
        Notification: [{ hooks: [{ type: "command", command: "unknown-event" }] }],
      },
    }, null, 2), "utf8");

    const listed = await call<{ hooks: HookListItem[] }>("list");
    const events = listed.hooks.map((hook) => hook.event);
    // 规范事件序（DSH_HOOK_EVENTS）；Notification 与 prompt 类型被跳过。
    expect(events).toEqual(["UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"]);

    const userPrompt = listed.hooks.find((hook) => hook.event === "UserPromptSubmit") as HookListItem;
    expect(userPrompt.matcher).toBeNull();
    const preTool = listed.hooks.find((hook) => hook.event === "PreToolUse") as HookListItem;
    expect(preTool.matcher).toBe("bash|edit");
    const postTool = listed.hooks.find((hook) => hook.event === "PostToolUse") as HookListItem;
    expect(postTool.enabled).toBe(false);
    for (const hook of listed.hooks) {
      expect(hook.source).toBe(configPath());
      expect(hook.id).toMatch(/^hook-[0-9a-f]{12}$/);
    }
    expect(DSH_HOOK_EVENTS).toEqual([
      "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SubagentStart", "SubagentStop",
    ]);
  });

  it("fire 用真实进程执行：stdin 是 DSH 形状 payload，allow 决策来自 stdout JSON", async () => {
    const capture = path.join(dir, "captured.json");
    writeHooksConfig({ PreToolUse: [{ matcher: "bash", command: nodeCmd("allow", capture) }] });

    const fired = await call<{ results: HookRunResult[] }>("fire", {
      event: "PreToolUse",
      payload: payload({ tool_name: "bash", tool_input: { command: "ls" }, tool_use_id: "call-1" }),
    });

    expect(fired.results).toHaveLength(1);
    const result = fired.results[0] as HookRunResult;
    expect(result.decision).toBe("allow");
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.output?.decision).toBe("allow");
    expect(result.output?.hookEventName).toBe("PreToolUse");

    const received = readFileSync(capture, "utf8");
    expect(received.endsWith("\n")).toBe(true);
    const parsed = JSON.parse(received) as Record<string, unknown>;
    expect(parsed.hook_event_name).toBe("PreToolUse");
    expect(parsed.tool_name).toBe("bash");
    expect(parsed.tool_input).toEqual({ command: "ls" });
    expect(parsed.session_id).toBe("sess-hooks");
    expect(parsed.cwd).toBe(workspace);
  });

  it("fire 解析拒绝、阻断与输入改写三种输出", async () => {
    writeHooksConfig({
      PreToolUse: [
        { matcher: "bash", command: nodeCmd("deny") },
        { matcher: "write", command: nodeCmd("modify") },
        { matcher: "read", command: nodeCmd("block-top") },
        { matcher: "grep", command: nodeCmd("plain") },
        { matcher: "webfetch", command: nodeCmd("mismatch") },
      ],
    });

    const denied = await call<{ results: HookRunResult[] }>("fire", { event: "PreToolUse", payload: payload({ tool_name: "bash" }) });
    expect(denied.results[0]?.decision).toBe("deny");
    expect(denied.results[0]?.exitCode).toBe(2);
    expect(denied.results[0]?.stderr).toBe("bash is disabled by policy in this session");
    expect(denied.results[0]?.output?.reason).toBe("bash is disabled by policy in this session");

    const modified = await call<{ results: HookRunResult[] }>("fire", { event: "PreToolUse", payload: payload({ tool_name: "write" }) });
    expect(modified.results[0]?.decision).toBe("modify");
    expect(modified.results[0]?.output?.updatedInput).toEqual({ command: "echo safe" });

    const blocked = await call<{ results: HookRunResult[] }>("fire", { event: "PreToolUse", payload: payload({ tool_name: "read" }) });
    expect(blocked.results[0]?.decision).toBe("deny");
    expect(blocked.results[0]?.output?.reason).toBe("top-level block");

    const plain = await call<{ results: HookRunResult[] }>("fire", { event: "PreToolUse", payload: payload({ tool_name: "grep" }) });
    expect(plain.results[0]?.decision).toBe("none");
    expect(plain.results[0]?.stdout).toBe("plain stdout");

    // hookSpecificOutput.hookEventName 与触发事件不符：事件作用域字段被丢弃（DSH codec）。
    const mismatched = await call<{ results: HookRunResult[] }>("fire", { event: "PreToolUse", payload: payload({ tool_name: "webfetch" }) });
    expect(mismatched.results[0]?.decision).toBe("none");
    expect(mismatched.results[0]?.output?.hookEventName).toBe("Stop");
    expect(mismatched.results[0]?.output?.decision).toBeUndefined();
  });

  it("单个 hook 非零退出不影响其它 hook，全部真实结果落盘", async () => {
    writeHooksConfig({
      PostToolUse: [
        { matcher: "bash", command: nodeCmd("fail") },
        { matcher: "bash", command: nodeCmd("allow") },
        { matcher: "bash", command: nodeCmd("deny") },
      ],
    });

    const fired = await call<{ results: HookRunResult[] }>("fire", {
      event: "PostToolUse",
      payload: payload({ tool_name: "bash", tool_response: "ok" }),
    });

    expect(fired.results.map((result) => result.decision)).toEqual(["none", "allow", "deny"]);
    expect(fired.results[0]?.exitCode).toBe(3);
    expect(fired.results[0]?.stderr).toBe("boom");
    expect(fired.results[1]?.exitCode).toBe(0);
    expect(fired.results[2]?.exitCode).toBe(2);

    const runsFile = resolveWithin(storeDir, HOOK_RUNS_FILE);
    const lines = readFileSync(runsFile, "utf8").split("\n").filter((line) => line !== "");
    expect(lines).toHaveLength(3);
    const records = lines.map((line) => JSON.parse(line) as HookRunRecord);
    // 并行执行，落盘顺序为完成顺序；每条结果都必须有对应记录。
    expect(records.map((record) => record.hookId).sort()).toEqual(fired.results.map((result) => result.hookId).sort());
    const failing = records.find((record) => record.hookId === fired.results[0]?.hookId) as HookRunRecord;
    expect(failing.event).toBe("PostToolUse");
    expect(failing.sessionId).toBe("sess-hooks");
    expect(failing.timedOut).toBe(false);
    expect(failing.exitCode).toBe(3);
  });

  it("超时按 DSH 秒级 timeout 终止进程，记无干净退出码且不阻断其它 hook", async () => {
    writeHooksConfig({
      Stop: [
        { command: sleepCmd(10_000), timeout: 1 },
        { command: nodeCmd("plain"), timeout: 10 },
      ],
    });

    const fired = await call<{ results: HookRunResult[] }>("fire", { event: "Stop", payload: payload() });
    expect(fired.results).toHaveLength(2);
    const timedOut = fired.results[0] as HookRunResult;
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.exitCode).toBeNull();
    expect(timedOut.decision).toBe("none");
    expect(timedOut.durationMs).toBeGreaterThanOrEqual(900);
    expect(timedOut.durationMs).toBeLessThan(5_000);
    expect(fired.results[1]?.stdout).toBe("plain stdout");
    expect(fired.results[1]?.timedOut).toBe(false);

    const recent = await call<{ runs: HookRunRecord[] }>("recent", { limit: 5 });
    expect(recent.runs.some((run) => run.timedOut === true && run.hookId === timedOut.hookId)).toBe(true);
  });

  it("同一事件的多个 hook 并行执行且结果互不影响", async () => {
    writeHooksConfig({
      SessionStart: [
        { command: sleepCmd(500), timeout: 10 },
        { command: sleepCmd(500), timeout: 10 },
        { command: nodeCmd("context"), timeout: 10 },
      ],
    });

    const started = Date.now();
    const fired = await call<{ results: HookRunResult[] }>("fire", { event: "SessionStart", payload: payload({ source: "startup" }) });
    const elapsed = Date.now() - started;

    expect(fired.results).toHaveLength(3);
    expect(fired.results[2]?.output?.additionalContext).toBe("verified against the audit log");
    // 判据用"总耗时 vs 各钩子耗时之和"的比值，而不是绝对毫秒：
    // Windows 下光启动一个 node 子进程就要数百毫秒，绝对值阈值会把并行误判为串行（且在全量并发跑时更慢）。
    // 并行时总耗时接近单个钩子耗时（远小于累加和），串行时两者基本相等——这个比值与平台无关。
    const sumOfParts = fired.results.reduce((total, result) => total + (result.durationMs ?? 0), 0);
    expect(sumOfParts).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(sumOfParts * 0.7);
  });

  it("add / setEnabled / remove 原子写配置并对新实例可见", async () => {
    const added = await call<{ hook: HookListItem }>("add", {
      event: "PreToolUse",
      matcher: "bash",
      command: nodeCmd("allow"),
      timeout: 30,
    });
    expect(added.hook.event).toBe("PreToolUse");
    expect(added.hook.enabled).toBe(true);

    // 真实文件是 DSH 形状。
    const raw = JSON.parse(readFileSync(configPath(), "utf8")) as {
      hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; command: string; timeout?: number }> }>>;
    };
    expect(raw.hooks.PreToolUse?.[0]?.matcher).toBe("bash");
    expect(raw.hooks.PreToolUse?.[0]?.hooks[0]?.type).toBe("command");
    expect(raw.hooks.PreToolUse?.[0]?.hooks[0]?.command).toBe(nodeCmd("allow"));
    expect(raw.hooks.PreToolUse?.[0]?.hooks[0]?.timeout).toBe(30);
    // 原子写不留下临时文件。
    expect(readdirSync(storeDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    // 新实例读同一 store：配置已持久化。
    const reloaded = new CapabilityRegistry();
    reloaded.register(createHooksPlugin(loadConfig({ storeDir })));
    await reloaded.mount("hooks");
    const listed = (await reloaded.call("hooks.bridge.list", [])) as { hooks: HookListItem[] };
    expect(listed.hooks.map((hook) => hook.id)).toEqual([added.hook.id]);

    const disabled = await call<{ hook: HookListItem }>("setEnabled", { id: added.hook.id, enabled: false });
    expect(disabled.hook.enabled).toBe(false);
    const skipped = await call<{ results: HookRunResult[] }>("fire", { event: "PreToolUse", payload: payload({ tool_name: "bash" }) });
    expect(skipped.results).toEqual([]);

    await call("setEnabled", { id: added.hook.id, enabled: true });
    const executed = await call<{ results: HookRunResult[] }>("fire", { event: "PreToolUse", payload: payload({ tool_name: "bash" }) });
    expect(executed.results).toHaveLength(1);
    expect(executed.results[0]?.decision).toBe("allow");

    const removed = await call<{ removed: string }>("remove", { id: added.hook.id });
    expect(removed.removed).toBe(added.hook.id);
    const empty = await call<{ hooks: HookListItem[] }>("list");
    expect(empty.hooks).toEqual([]);

    await expect(call("remove", { id: added.hook.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(call("setEnabled", { id: "hook-000000000000", enabled: true })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(call("add", { event: "NotAHookEvent", command: "x" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(call("add", { event: "PreToolUse", command: "   " })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(call("add", { event: "PreToolUse", matcher: "[", command: "x" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(call("add", { event: "PreToolUse", command: "x", timeout: 0 })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(RuntimeError).toBeTypeOf("function");
  });

  it("DSH 匹配器语义：字面量竖线选择、正则、通配与无匹配主体事件", async () => {
    writeHooksConfig({
      PreToolUse: [
        { matcher: "bash|edit", command: nodeCmd("allow") },
        { matcher: "^web.*", command: nodeCmd("context") },
      ],
      UserPromptSubmit: [{ matcher: "never-matches-prompt", command: nodeCmd("plain") }],
    });

    const matched = await call<{ results: HookRunResult[] }>("fire", { event: "PreToolUse", payload: payload({ tool_name: "edit" }) });
    expect(matched.results).toHaveLength(1);
    expect(matched.results[0]?.decision).toBe("allow");

    const regex = await call<{ results: HookRunResult[] }>("fire", { event: "PreToolUse", payload: payload({ tool_name: "webfetch" }) });
    expect(regex.results).toHaveLength(1);
    expect(regex.results[0]?.output?.additionalContext).toBe("verified against the audit log");

    const unmatched = await call<{ results: HookRunResult[] }>("fire", { event: "PreToolUse", payload: payload({ tool_name: "read" }) });
    expect(unmatched.results).toEqual([]);

    // UserPromptSubmit 没有匹配主体：DSH 丢弃 matcher，hook 仍然触发。
    const prompt = await call<{ results: HookRunResult[] }>("fire", { event: "UserPromptSubmit", payload: payload({ prompt: "hello" }) });
    expect(prompt.results).toHaveLength(1);
    expect(prompt.results[0]?.stdout).toBe("plain stdout");
  });

  it("recent 返回最近真实执行记录，按新到旧排列并受 limit 约束", async () => {
    writeHooksConfig({
      SubagentStart: [{ command: nodeCmd("allow") }],
      SubagentStop: [{ command: nodeCmd("deny") }],
    });
    await call("fire", { event: "SubagentStart", payload: payload({ agent_id: "a-1", agent_type: "general-purpose" }) });
    await call("fire", { event: "SubagentStop", payload: payload({ agent_id: "a-1", agent_type: "general-purpose" }) });

    const limited = await call<{ runs: HookRunRecord[] }>("recent", { limit: 1 });
    expect(limited.runs).toHaveLength(1);
    expect(limited.runs[0]?.event).toBe("SubagentStop");
    expect(limited.runs[0]?.decision).toBe("deny");
    expect(limited.runs[0]?.exitCode).toBe(2);
    expect(limited.runs[0]?.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(typeof limited.runs[0]?.durationMs).toBe("number");

    const all = await call<{ runs: HookRunRecord[] }>("recent");
    expect(all.runs.map((run) => run.event)).toEqual(["SubagentStop", "SubagentStart"]);
    expect(existsSync(path.join(storeDir, HOOK_RUNS_FILE))).toBe(true);
  });
});
