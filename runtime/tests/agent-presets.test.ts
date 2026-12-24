/** Agent 预设契约：预设清单、会话归属与前端的可选值。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TEST_API_KEY } from "./helpers/test-values.ts";
import { AGENT_PRESETS, DEFAULT_AGENT_PRESET_ID, getAgentPreset, resolveAgentPreset } from "../src/swarm/presets.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";

const realFetch = globalThis.fetch;

describe("agent 预设定义", () => {
  it("七个预设各自声明工具集、能力与访问模式", () => {
    expect(AGENT_PRESETS.map((preset) => preset.id).sort()).toEqual([
      "auditor",
      "cordis",
      "executor",
      "minimal",
      "planner",
      "ptc",
      "standard",
    ]);
    const minimal = getAgentPreset("minimal");
    expect(minimal?.tools).toEqual(["read", "list", "write", "command", "document"]);
    expect(minimal?.capabilities).toEqual(["agent-tools"]);
    expect(minimal?.research).toBe(false);

    const standard = getAgentPreset("standard");
    expect(standard?.tools).toEqual([
      "read",
      "list",
      "write",
      "command",
      "document",
      "knowledge",
      "skill",
      "web_search",
      "web_fetch",
      "artifact",
      "team_spawn",
      "team_message",
      "team_status",
      "team_wait",
      "team_task_create",
      "team_task_retry",
      "team_fetch",
    ]);
    expect(standard?.capabilities).toContain("experiment-runner");
    expect(standard?.research).toBe(true);

    const cordis = getAgentPreset("cordis");
    expect(cordis?.accessMode).toBe("readonly");
    expect(cordis?.tools).not.toContain("write");
    expect(cordis?.tools).not.toContain("command");
    expect(cordis?.tools).toContain("team_spawn");

    for (const id of ["planner", "executor", "auditor"] as const) {
      const preset = getAgentPreset(id);
      expect(preset?.tools).toEqual(standard.tools);
      expect(preset?.capabilities).toEqual(standard.capabilities);
      expect(preset?.accessMode).toBe("workspace-write");
      expect(preset?.research).toBe(true);
      expect(preset?.systemPrompt.length).toBeGreaterThan(100);
    }
    expect(getAgentPreset("planner")?.name).toBe("项目启动规划师");
    expect(getAgentPreset("executor")?.name).toBe("代码执行代理");
    expect(getAgentPreset("auditor")?.name).toBe("代码审计专家");

    expect(resolveAgentPreset(undefined).id).toBe(DEFAULT_AGENT_PRESET_ID);
    expect(resolveAgentPreset("nope").id).toBe(DEFAULT_AGENT_PRESET_ID);
    expect(getAgentPreset("nope")).toBeNull();
  });
});

describe("agent 预设 RPC", () => {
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

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-presets-"));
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
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("agent.preset.list 返回七个预设与默认值", async () => {
    const listed = await rpc("agent.preset.list", {});
    expect(listed.ok).toBe(true);
    const presets = listed.result?.presets as Array<Record<string, unknown>>;
    expect(presets).toHaveLength(7);
    expect(listed.result?.default).toBe(DEFAULT_AGENT_PRESET_ID);
    expect(presets.filter((preset) => preset.isDefault === true).map((preset) => preset.id)).toEqual([DEFAULT_AGENT_PRESET_ID]);
    expect(presets.find((preset) => preset.id === "minimal")).toMatchObject({ research: false, accessMode: "workspace-write" });
    for (const id of ["planner", "executor", "auditor"]) {
      const preset = presets.find((item) => item.id === id);
      expect(preset).toMatchObject({ research: true, accessMode: "workspace-write", trust: "system" });
      expect(preset?.tools).toEqual(getAgentPreset("standard")?.tools);
    }
  });

  it("会话按预设创建，未知预设被拒绝", async () => {
    const created = await rpc("agent.session.create", { presetId: "minimal", title: "极简会话" });
    expect(created.ok).toBe(true);
    const sessionId = String((created.result?.session as { id: string }).id);
    expect((created.result?.session as { presetId?: string }).presetId).toBe("minimal");

    const view = await rpc("agent.session.get", { sessionId });
    expect((view.result?.session as { presetId?: string }).presetId).toBe("minimal");

    for (const presetId of ["planner", "executor", "auditor"]) {
      const role = await rpc("agent.session.create", { presetId, title: presetId });
      expect(role.ok).toBe(true);
      expect((role.result?.session as { presetId?: string }).presetId).toBe(presetId);
    }

    const fallback = await rpc("agent.session.create", {});
    expect((fallback.result?.session as { presetId?: string }).presetId).toBe(DEFAULT_AGENT_PRESET_ID);

    const rejected = await rpc("agent.session.create", { presetId: "does-not-exist" });
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain("未知的 agent 预设");
  });
});
