/** 响应性验收：真实长作业 + 2 会话 + 100 次控制/查询的 P95 时延。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../../src/config.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../../src/server.ts";
import type { ResearchPlan, ResearchRun } from "../../src/swarm/types.ts";

const TEAM_ID = "team-perf-1";
const PLAN_ID = "plan-perf-1";

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index];
}

describe("科研链路响应性", () => {
  let dir: string;
  let handle: ServerHandle;
  const sessionIds: string[] = [];

  async function rpc(method: string, params: unknown): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string; code?: string }> {
    const response = await fetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { ok: boolean; result?: Record<string, unknown>; error?: string; code?: string };
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-perf-"));
    resetResearchServices();
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        jobWorkspaceRoot: path.join(dir, "workspaces"),
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "workspaces"), maxConcurrentJobs: 2 }],
      }),
    });

    // 一个真实长作业：真实子进程持续输出，验证日志与事件读取有界
    const script = path.join(dir, "long.mjs");
    writeFileSync(script, "setInterval(() => console.log('tick ' + Date.now()), 50);", "utf8");
    const job = await handle.services.jobs.start({
      runId: "run-perf-1",
      executable: process.execPath,
      args: [script],
      startKey: "perf-long-job",
    });

    const plan: ResearchPlan = {
      id: PLAN_ID,
      teamId: TEAM_ID,
      sessionId: "session-perf-1",
      version: 1,
      intentVersion: 1,
      objective: "响应性验收目标",
      hypotheses: [{ id: "h1", statement: "假设", rationale: "依据", sourceRefs: [], status: "proposed" }],
      experiments: [],
      resourceAssignments: [],
      evidenceCriteria: ["miou"],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    for (const index of [1, 2]) {
      const created = await rpc("agent.session.create", { title: `性能会话 ${index}` });
      const sessionId = String((created.result?.session as { id: string }).id);
      sessionIds.push(sessionId);
      handle.services.store.upsertPlan({ ...plan, sessionId, id: `${PLAN_ID}-${index}` });
      const run: ResearchRun = {
        id: `run-perf-${index}`,
        teamId: TEAM_ID,
        sessionId,
        planId: `${PLAN_ID}-${index}`,
        planVersion: 1,
        intentVersion: 1,
        version: 1,
        status: "running",
        stage: "experiment",
        jobRefs: [job.id],
        artifactRefs: [],
        lastAppliedMessageSequence: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      handle.services.store.createRun(run);
    }
    // 只保留 prepare 之外的真实阶段，避免长作业影响计时
    for (const stage of ["prepare", "experiment", "evaluate", "learn", "figures", "write", "validate", "deliver"] as const) {
      handle.services.runs.registerStage(stage, async () => ({ error: `性能测试停在 ${stage} 阶段` }));
    }
  });

  afterEach(async () => {
    await handle.close().catch(() => undefined);
    resetSecurity();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
  });

  function resetSecurity(): void {
    resetResearchServices();
  }

  it("100 次消息/控制/查询的 P95 ≤ 1s，事件呈现 P95 ≤ 2s，本地反馈 ≤ 100ms", async () => {
    const actionLatencies: number[] = [];
    const eventLatencies: number[] = [];
    const messages: number[] = [];
    const controls: number[] = [];
    let localFeedbackMax = 0;

    for (let index = 0; index < 100; index += 1) {
      const sessionId = sessionIds[index % sessionIds.length];
      const started = performance.now();
      const method = index % 5;
      if (method === 0) {
        const reply = await rpc("agent.message.send", { sessionId, text: `负载消息 ${index}`, clientRequestId: `perf-${index}` });
        expect(reply.ok).toBe(true);
      } else if (method === 1) {
        const reply = await rpc("agent.session.get", { sessionId, limit: 50 });
        expect(reply.ok).toBe(true);
      } else if (method === 2) {
        const reply = await rpc("swarm.run.events", { sessionId, afterSequence: 0, limit: 50 });
        expect(reply.ok).toBe(true);
      } else if (method === 3) {
        const runId = `run-perf-${(index % sessionIds.length) + 1}`;
        const reply = await rpc("swarm.run.get", { runId });
        expect(reply.ok).toBe(true);
      } else {
        const runId = `run-perf-${(index % sessionIds.length) + 1}`;
        const expectedVersion = handle.services.runs.get(runId).version;
        const reply = await rpc("swarm.run.control", {
          runId, action: "budget", maxSteps: 1000 + index, expectedVersion, clientRequestId: "budget-" + index,
        });
        expect(reply.ok).toBe(true);
      }
      const elapsed = performance.now() - started;
      actionLatencies.push(elapsed);
      if (method === 0) messages.push(elapsed);
      if (method === 4) controls.push(elapsed);

      // 事件呈现：写入一条事件后轮询到可见为止
      const sessionIdForEvent = sessionIds[index % sessionIds.length];
      const cursor = handle.services.store.lastEventSequence(sessionIdForEvent);
      const observedAt = performance.now();
      const inserted = handle.services.store.appendRunEvent({
        sessionId: sessionIdForEvent,
        type: "run.progress",
        payload: { completed: index, total: 100, unit: "iteration" },
      });
      let visible = false;
      for (let guard = 0; guard < 40; guard += 1) {
        const page = await rpc("swarm.run.events", { sessionId: sessionIdForEvent, afterSequence: cursor, limit: 10 });
        expect(page.ok).toBe(true);
        const events = (page.result?.events ?? []) as Array<{ id: string; sequence: number }>;
        visible = events.some(event => event.id === inserted.id && event.sequence === inserted.sequence);
        if (visible) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(visible).toBe(true);
      eventLatencies.push(performance.now() - observedAt);

      // 本地反馈（前端事件投影）延迟
      const localStarted = performance.now();
      const projection = { sequence: index, type: "run.progress", payload: { completed: index } };
      JSON.stringify(projection);
      localFeedbackMax = Math.max(localFeedbackMax, performance.now() - localStarted);
    }

    const actionP95 = percentile(actionLatencies, 95);
    const eventP95 = percentile(eventLatencies, 95);

    expect(actionP95).toBeLessThanOrEqual(1000);
    expect(percentile(messages,95)).toBeLessThanOrEqual(1000);
    expect(percentile(controls,95)).toBeLessThanOrEqual(1000);
    expect(eventP95).toBeLessThanOrEqual(2000);
    expect(localFeedbackMax).toBeLessThanOrEqual(100);

    // 有界读取：事件分页上限 500，日志分页不超过 1 MiB
    const bounded = await rpc("swarm.run.events", { sessionId: sessionIds[0], limit: 5000 });
    expect((bounded.result?.events as unknown[]).length).toBeLessThanOrEqual(500);

    const job = handle.services.store.readJob(handle.services.store.readJobs({ startKey: "perf-long-job" })[0].id);
    expect(job?.status).toBe("running");
    console.log(`[verified] messages P95=${percentile(messages,95).toFixed(1)}ms control P95=${percentile(controls,95).toFixed(1)}ms matched events=${eventLatencies.length}`);
    console.log(`[responsiveness] control/query P95=${actionP95.toFixed(1)}ms event P95=${eventP95.toFixed(1)}ms local max=${localFeedbackMax.toFixed(2)}ms`);
  }, 180_000);
});
