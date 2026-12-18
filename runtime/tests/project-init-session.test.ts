import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";
import { TEST_API_KEY } from "./helpers/test-values.ts";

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

describe("项目初始化会话创建", () => {
  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-project-init-"));
    resetResearchServices();
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        agentWorkspaceRoot: path.join(dir, "workspaces"),
        deepseekApiKey: TEST_API_KEY,
        sessionStreaming: false,
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "jobs"), maxConcurrentJobs: 2 }],
      }),
    });
  });

  afterEach(async () => {
    await handle.close();
    resetResearchServices();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("mode=project_init 会初始化状态机并默认 planner 预设", async () => {
    const created = await rpc("agent.session.create", { mode: "project_init", title: "新项目" });
    expect(created.ok).toBe(true);
    const session = created.result?.session as Record<string, unknown>;
    expect(session.mode).toBe("project_init");
    expect(session.presetId).toBe("planner");
    expect((session.init as Record<string, unknown>).phase).toBe("collecting");
    expect((session.init as Record<string, unknown>).entries).toEqual([]);
  });

  it("缺省创建仍是 general 模式", async () => {
    const created = await rpc("agent.session.create", {});
    expect((created.result?.session as Record<string, unknown>).mode).toBe("general");
    expect((created.result?.session as Record<string, unknown>).init).toBeUndefined();
  });
});