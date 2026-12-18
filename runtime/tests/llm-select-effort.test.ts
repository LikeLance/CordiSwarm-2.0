/** llm.select 思考强度契约：全部档位生效、非法值不改变当前值、默认回落到项目配置。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";

const realFetch = globalThis.fetch;

describe("llm.select 思考强度档位", () => {
  let dir: string;
  let handle: ServerHandle;

  async function rpc(method: string, params: unknown): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string }> {
    const response = await realFetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { ok: boolean; result?: Record<string, unknown>; error?: string };
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-llm-effort-"));
    resetResearchServices();
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        agentWorkspaceRoot: path.join(dir, "workspaces"),
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "jobs"), maxConcurrentJobs: 2 }],
      }),
    });
  });

  afterEach(async () => {
    await handle.close();
    resetResearchServices();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("无持久化配置时回落到项目配置的 agent-default-model.reasoningEffort", async () => {
    const status = await rpc("llm.status", {});
    expect(status.ok).toBe(true);
    expect(status.result).toMatchObject({
      provider: "opencode-go-dsh",
      model: "space-bunny-free",
      thinkingEffort: "xhigh",
    });
  });

  it("select 接受全部档位，非法值不改变当前值", async () => {
    const max = await rpc("llm.select", { provider: "deepseek", thinkingEffort: "max" });
    expect(max.ok).toBe(true);
    expect(max.result?.thinkingEffort).toBe("max");

    const minimal = await rpc("llm.select", { provider: "deepseek", thinkingEffort: "minimal" });
    expect(minimal.result?.thinkingEffort).toBe("minimal");

    const xhigh = await rpc("llm.select", { provider: "deepseek", thinkingEffort: "xhigh" });
    expect(xhigh.result?.thinkingEffort).toBe("xhigh");

    const invalid = await rpc("llm.select", { provider: "deepseek", thinkingEffort: "ultra" });
    expect(invalid.ok).toBe(true);
    expect(invalid.result?.thinkingEffort).toBe("xhigh");

    const status = await rpc("llm.status", {});
    expect(status.result?.thinkingEffort).toBe("xhigh");
  });
});