import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server";
import { TEST_API_KEY } from "./helpers/test-values";

const realFetch = globalThis.fetch;
const CHARTER_JSON =
  '{"title":"蜂群项目","goals":[{"name":"闭环","phase":"M1","milestones":["单团队跑通"]}],"scope":["初始化"],"acceptance":["能创建项目"],"budget":{"resources":["本机"],"limits":["并发≤4"]},"risks":["上下文丢失"],"milestones":["M1"],"sources":["knowledge:kb-1"]}';
let dir = "";
let handle: ServerHandle;
/** 会话确认真实创建了用户主目录下的项目目录，测试结束时必须删除。 */
let workspacePath = "";

async function rpc(method: string, params: unknown) {
  const response = await realFetch(`http://127.0.0.1:${handle.port}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, params }),
  });
  return (await response.json()) as { ok: boolean; result?: Record<string, unknown>; error?: string };
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error("waitFor 超时");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function initState(sessionId: string): Promise<Record<string, unknown>> {
  const view = await rpc("agent.session.get", { sessionId });
  const session = view.result?.session as Record<string, unknown>;
  return session.init as Record<string, unknown>;
}

describe("项目初始化纲领确认", () => {
  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-project-confirm-"));
    workspacePath = "";
    resetResearchServices();
    vi.stubEnv("NP_KNOWLEDGE_ROOT", path.join(dir, "knowledge"));
    vi.stubEnv("OPENCODE_GO_API_KEY", TEST_API_KEY);
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : (input as Request).url);
      if (url.includes("/chat/completions")) {
        return { ok: true, text: async () => "", json: async () => ({ choices: [{ message: { content: CHARTER_JSON } }] }) };
      }
      return await realFetch(input as RequestInfo, init);
    }));
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        agentWorkspaceRoot: path.join(dir, "workspaces"),
        sessionStreaming: false,
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "jobs"), maxConcurrentJobs: 2 }],
      }),
    });
  });

  afterEach(async () => {
    await handle.close();
    resetResearchServices();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    if (workspacePath !== "") {
      rmSync(workspacePath, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("确认纲领后创建项目并落盘 charter.md / charter.json", async () => {
    const created = await rpc("agent.session.create", { mode: "project_init", title: "蜂群项目" });
    const sessionId = (created.result?.session as Record<string, unknown>).id as string;

    await rpc("agent.message.send", { sessionId, text: "我想做一个科研蜂群系统", clientRequestId: "c1" });
    await waitFor(async () => (await initState(sessionId)).phase === "questioning");
    for (const dimension of ["goal", "scope", "acceptance", "budget", "risk", "milestone"]) {
      await rpc("agent.message.send", { sessionId, text: `${dimension} 回答`, clientRequestId: `a-${dimension}` });
      await waitFor(async () => {
        const state = await initState(sessionId);
        if (state.phase === "awaiting_approval") return true;
        const pending = state.pending as Record<string, unknown> | null;
        return pending !== null && pending.dimension !== dimension;
      });
    }
    await waitFor(async () => (await initState(sessionId)).phase === "awaiting_approval");

    const confirmed = await rpc("project.init.confirm", { sessionId });
    expect(confirmed.ok).toBe(true);
    const workspace = confirmed.result?.workspace as Record<string, unknown>;
    workspacePath = workspace.path as string;
    expect(workspace.name).toBe("蜂群项目");
    const session = confirmed.result?.session as Record<string, unknown>;
    expect((session.init as Record<string, unknown>).phase).toBe("created");
    expect(session.workspaceId).toBe(workspace.id);

    const charterPath = path.join(workspacePath, "charter.md");
    const charterJsonPath = path.join(workspacePath, "charter.json");
    expect(readFileSync(charterPath, "utf8")).toContain("# 蜂群项目 项目纲领");
    expect(JSON.parse(readFileSync(charterJsonPath, "utf8"))).toMatchObject({ title: "蜂群项目" });

    const again = await rpc("project.init.confirm", { sessionId });
    expect(again.ok).toBe(false);
  });
});