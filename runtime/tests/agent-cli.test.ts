/** CLI 契约测试：与 RPC 参数/结果一致、错误退出码、follow 中止与旧命令兼容。 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";
import { runAgentCli } from "../src/cli/agent-cli.ts";
import { RuntimeRpcClient } from "../src/shared/rpc-client.ts";
import type { ResearchPlan } from "../src/swarm/types.ts";

const SESSION_ID = "session-cli-1";
const TEAM_ID = "team-cli-1";
const PLAN_ID = "plan-cli-1";

function makePlan(): ResearchPlan {
  return {
    id: PLAN_ID,
    teamId: TEAM_ID,
    sessionId: SESSION_ID,
    version: 1,
    intentVersion: 1,
    objective: "CLI 验收研究目标",
    hypotheses: [{ id: "h1", statement: "假设", rationale: "依据", sourceRefs: [], status: "proposed" }],
    experiments: [],
    resourceAssignments: [],
    evidenceCriteria: ["miou"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("cordiswarm CLI", () => {
  let dir: string;
  let handle: ServerHandle;
  let baseUrl: string;
  let logs: string[];
  let errors: string[];

  async function cli(args: string[]): Promise<number> {
    return await runAgentCli([...args, "--url", baseUrl]);
  }

  function lastJson(): Record<string, unknown> {
    const raw = logs.at(-1) ?? "{}";
    return JSON.parse(raw) as Record<string, unknown>;
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-cli-"));
    resetResearchServices();
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "workspaces"), maxConcurrentJobs: 2 }],
      }),
    });
    baseUrl = `http://127.0.0.1:${handle.port}`;
    logs = [];
    errors = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map((item) => String(item)).join(" "));
    });
    handle.services.store.upsertSession({
      id: SESSION_ID,
      mode: "research",
      teamId: TEAM_ID,
      title: "CLI 会话",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      processedMessageSequence: 0,
    });
    handle.services.store.upsertPlan(makePlan());
    // 控制语义测试：把阶段停在边界，避免真实实验与编译影响版本判定
    for (const stage of ["prepare", "experiment", "evaluate", "learn", "figures", "write", "validate", "deliver"] as const) {
      handle.services.runs.registerStage(stage, async () => ({ error: `CLI 测试停在 ${stage} 阶段` }));
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await handle.close().catch(() => undefined);
    resetResearchServices();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
  });

  it("agent new/send/show 与 RPC 结果一致", async () => {
    expect(await cli(["agent", "new", "--title", "CLI 新会话", "--json"])).toBe(0);
    const created = lastJson();
    const sessionId = String((created.session as { id: string }).id);
    expect(sessionId).not.toBe("");

    expect(await cli(["agent", "send", sessionId, "你好", "--json"])).toBe(0);
    const sent = lastJson();
    expect(sent.sequence).toBe(1);

    const rpc = new RuntimeRpcClient(`${baseUrl}/rpc`);
    const direct = await rpc.call<{ messages: Array<{ content: string }> }>("agent.session.get", { sessionId });
    expect(direct.ok).toBe(true);

    expect(await cli(["agent", "show", sessionId, "--json"])).toBe(0);
    const shown = lastJson();
    expect((shown.messages as Array<{ content: string }>)[0].content).toBe("你好");
    expect((shown.messages as Array<{ content: string }>).length).toBe((direct.result?.messages ?? []).length);
  });

  it("research plan/status/start 委托同一 Runtime 并返回真实运行", async () => {
    expect(await cli(["research", "plan", TEAM_ID, PLAN_ID, "--version", "1", "--approve", "--json"])).toBe(0);
    const reviewed = lastJson();
    expect((reviewed.approval as { status: string }).status).toBe("approved");
    const runId = String(reviewed.runId);
    expect(runId).not.toBe("");

    const rpc = new RuntimeRpcClient(`${baseUrl}/rpc`);
    const direct = await rpc.call<{ runId: string; version: number }>("swarm.run.get", { runId });
    expect(direct.ok).toBe(true);

    expect(await cli(["research", "status", runId, "--json"])).toBe(0);
    const status = lastJson();
    expect(status.runId).toBe(runId);
    expect(status.version).toBe(direct.result?.version);

    expect(await cli(["research", "start", TEAM_ID, PLAN_ID, "--version", "1", "--json"])).toBe(0);
    expect(lastJson().runId).toBe(runId);
  });

  it("控制命令与事件查询返回真实状态，失败时以非零码退出", async () => {
    await cli(["research", "plan", TEAM_ID, PLAN_ID, "--version", "1", "--approve", "--json"]);
    const runId = String(lastJson().runId);

    const rpc = new RuntimeRpcClient(`${baseUrl}/rpc`);
    const deadline = Date.now() + 10_000;
    let snapshot = await rpc.call<{ version: number; status: string }>("swarm.run.get", { runId });
    while (Date.now() < deadline && ["queued", "running"].includes(String(snapshot.result?.status))) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      snapshot = await rpc.call<{ version: number; status: string }>("swarm.run.get", { runId });
    }
    expect(await cli(["research", "stop", runId, "--version", String(snapshot.result?.version), "--json"])).toBe(0);
    expect((lastJson().run as { status: string }).status).toBe("stopped");

    expect(await cli(["research", "events", runId, "--limit", "5", "--json"])).toBe(0);
    const events = lastJson().events as Array<{ sequence: number }>;
    expect(Array.isArray(events)).toBe(true);

    expect(await cli(["research", "status", "missing-run", "--json"])).toBe(1);
    expect(errors.join(" ")).toContain("NOT_FOUND");

    expect(await cli(["research", "pause", "missing-run", "--json"])).toBe(1);
  });

  it("事件订阅按游标补读且可中止", async () => {
    await cli(["research", "plan", TEAM_ID, PLAN_ID, "--version", "1", "--approve", "--json"]);
    const runId = String(lastJson().runId);
    const rpc = new RuntimeRpcClient(`${baseUrl}/rpc`);
    const snapshot = await rpc.call<{ version: number }>("swarm.run.get", { runId });
    await cli(["research", "stop", runId, "--version", String(snapshot.result?.version), "--json"]);

    const received: number[] = [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 300);
    const cursor = await rpc.follow({
      runId,
      afterSequence: 0,
      signal: controller.signal,
      reconnectDelayMs: 100,
      onEvent: (event) => received.push(event.sequence),
    });
    clearTimeout(timer);
    expect(typeof cursor).toBe("number");
    expect(received.length).toBeGreaterThan(0);
    expect(received).toEqual([...received].sort((a, b) => a - b));
  });

  it("未知命令打印用法并以非零码退出", async () => {
    expect(await cli(["agent", "unknown-command"])).toBe(1);
    expect(errors.join(" ")).toContain("未知命令");
    expect(await cli(["research", "unknown-command"])).toBe(1);
  });
});
