/**
 * US2 恢复验收：真实子进程 + Runtime 重启。
 *
 * 场景覆盖：存活作业挂接、重复启动防护、身份未知时保持核对、用户停止后重启保持停止、
 * 消息游标恢复后继续读取新消息。
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../../src/config.ts";
import { ProcessJobManager } from "../../src/distributed/process-job.ts";
import { ResearchRunService } from "../../src/swarm/research-run.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../../src/server.ts";
import { SwarmStore } from "../../src/swarm/store.ts";
import type { ResearchPlan, ResearchRun } from "../../src/swarm/types.ts";

const SESSION_ID = "session-recovery-1";
const TEAM_ID = "team-recovery-1";
const RUN_ID = "run-recovery-1";
const PLAN_ID = "plan-recovery-1";

function makePlan(): ResearchPlan {
  return {
    id: PLAN_ID,
    teamId: TEAM_ID,
    sessionId: SESSION_ID,
    version: 1,
    intentVersion: 1,
    objective: "恢复验收研究目标",
    hypotheses: [{ id: "h1", statement: "假设", rationale: "依据", sourceRefs: [], status: "proposed" }],
    experiments: [],
    resourceAssignments: [],
    evidenceCriteria: ["miou"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeRun(status: ResearchRun["status"], jobRefs: string[], cursor = 0): ResearchRun {
  return {
    id: RUN_ID,
    teamId: TEAM_ID,
    sessionId: SESSION_ID,
    planId: PLAN_ID,
    planVersion: 1,
    intentVersion: 1,
    version: 1,
    status,
    // explore 阶段在本用例未接入处理器：运行保持活动态等待用户停止，不触发后续真实工具链。
    stage: "explore",
    jobRefs,
    artifactRefs: [],
    lastAppliedMessageSequence: cursor,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
  };
}

describe("US2 恢复验收", () => {
  let dir: string;
  let storeDir: string;
  let cfg: ReturnType<typeof loadConfig>;
  let preJobs: ProcessJobManager;
  let handle: ServerHandle | null = null;
  let longJobId = "";
  let longPid = 0;

  async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await fn()) return true;
      if (Date.now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async function rpc(method: string, params: unknown): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string; code?: string }> {
    const response = await fetch(`http://127.0.0.1:${handle!.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { ok: boolean; result?: Record<string, unknown>; error?: string; code?: string };
  }

  async function startRuntime(): Promise<void> {
    resetResearchServices();
    handle = await startServer({ port: 0, cfg });
  }

  async function restartRuntime(): Promise<void> {
    await handle?.close().catch(() => undefined);
    handle = null;
    await startRuntime();
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-recovery-"));
    storeDir = path.join(dir, "store");
    longPid = 0;
    cfg = loadConfig({
      storeDir,
      jobWorkspaceRoot: path.join(dir, "workspaces"),
      hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "workspaces"), maxConcurrentJobs: 2 }],
    });

    // 重启前的现场：一个仍在运行的真实作业、一个活动运行与待消费消息
    const store = new SwarmStore(storeDir);
    preJobs = new ProcessJobManager({ store, cfg });
    store.upsertSession({
      id: SESSION_ID,
      mode: "research",
      teamId: TEAM_ID,
      title: "恢复会话",
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
      processedMessageSequence: 0,
    });
    store.upsertPlan(makePlan());
    store.appendMessage({ id: "m1", sessionId: SESSION_ID, kind: "user", content: "第一条", receivedAt: "2026-09-01T00:00:01.000Z" });
    store.appendMessage({ id: "m2", sessionId: SESSION_ID, kind: "user", content: "第二条", receivedAt: "2026-09-01T00:00:02.000Z" });
    store.appendMessage({ id: "m3", sessionId: SESSION_ID, kind: "user", content: "重启后补充", receivedAt: "2026-09-01T00:00:03.000Z" });

    const script = path.join(dir, "long.mjs");
    writeFileSync(script, "setInterval(() => console.log('alive'), 200);", "utf8");
    const job = await preJobs.start({
      runId: RUN_ID,
      executable: process.execPath,
      args: [script],
      startKey: "recovery-job",
    });
    longJobId = job.id;
    longPid = Number(job.processIdentity.split(":")[1]);
    store.upsertRun(makeRun("running", [job.id], 2));
  });

  afterEach(async () => {
    await handle?.close().catch(() => undefined);
    handle = null;
    await preJobs.shutdown().catch(() => undefined);
    // 清理重启前遗留的真实进程
    try {
      const store = new SwarmStore(storeDir);
      const survivor = new ProcessJobManager({ store, cfg });
      const job = store.readJob(longJobId);
      if (job && ["running", "stopping", "checkpointing"].includes(job.status)) {
        const pid = longPid || Number(job.processIdentity.split(":")[1]);
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // 进程已退出
          }
        }
      }
      await survivor.shutdown();
    } catch {
      // 清理失败不影响其余用例
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    resetResearchServices();
    rmSync(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 200 });
  });

  it("重启后核对作业身份并挂接存活进程，重复启动不再产生第二个进程", async () => {
    await startRuntime();

    const recovered = await waitFor(() => handle!.services.store.readRun(RUN_ID)?.status !== "recovering");
    expect(recovered).toBe(true);

    const probe = handle!.services.jobs.probe(longJobId);
    expect(probe.alive).toBe(true);
    expect(probe.verified).toBe(true);
    expect(probe.job.status).toBe("running");

    const again = await handle!.services.jobs.start({
      runId: RUN_ID,
      executable: process.execPath,
      args: [path.join(dir, "long.mjs")],
      startKey: "recovery-job",
    });
    expect(again.id).toBe(longJobId);
    expect(handle!.services.store.readJobs({ startKey: "recovery-job" })).toHaveLength(1);

    const events = handle!.services.store.readRunEvents(SESSION_ID).events;
    expect(events.some((event) => event.type === "run.status" && event.payload.status === "recovering")).toBe(true);
  }, 60_000);

  it("身份无法核对时保留 unknown 等待人工处理", async () => {
    await startRuntime();
    await waitFor(() => handle!.services.store.readRun(RUN_ID)?.status !== "recovering");

    const job = handle!.services.store.readJob(longJobId);
    handle!.services.store.upsertJob({ ...job!, processIdentity: "local:999999:missing-marker" });
    const probe = handle!.services.jobs.probe(longJobId);
    expect(probe.verified).toBe(false);
    expect(probe.job.status).toBe("unknown");
    expect(probe.job.error).toContain("身份");
  }, 60_000);

  it("用户停止后重启保持停止，控制命令落到实际作业", async () => {
    await startRuntime();
    await waitFor(() => handle!.services.store.readRun(RUN_ID)?.status !== "recovering");

    const current = handle!.services.store.readRun(RUN_ID)!;
    const stopped = await rpc("swarm.run.control", {
      runId: RUN_ID,
      action: "stop",
      expectedVersion: current.version,
      clientRequestId: "recovery-stop",
    });
    expect(stopped.ok).toBe(true);
    expect((stopped.result?.run as { status: string }).status).toBe("stopped");

    const job = handle!.services.store.readJob(longJobId)!;
    const dead = await waitFor(() => handle!.services.jobs.probe(longJobId).alive === false, 15_000);
    expect(dead).toBe(true);
    expect(job.id).toBe(longJobId);

    await restartRuntime();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(handle!.services.store.readRun(RUN_ID)?.status).toBe("stopped");
    const events = handle!.services.store.readRunEvents(SESSION_ID).events;
    const recoveringForRun = events.filter((event) => event.type === "run.status" && event.payload.status === "recovering");
    expect(recoveringForRun.length).toBe(1);
  }, 90_000);

  it("消息游标恢复：重启后从已应用位置继续读取新消息", async () => {
    const store = new SwarmStore(storeDir);
    const jobs = new ProcessJobManager({ store, cfg });
    const runs = new ResearchRunService({ store, cfg, jobs });
    const applied: number[][] = [];
    runs.onApplyMessages(async (messages) => {
      applied.push(messages.map((message) => message.sequence));
    });
    runs.registerStage("learn", async (ctx) => {
      ctx.update({ lastAppliedMessageSequence: ctx.run.lastAppliedMessageSequence });
      return { next: "figures", operation: "恢复后的阶段" };
    });

    // 重启前游标为 2，重启后新增第 4 条消息
    store.appendMessage({ id: "m4", sessionId: SESSION_ID, kind: "user", content: "继续追加", receivedAt: "2026-09-01T00:00:04.000Z" });
    const current = store.readRun(RUN_ID)!;
    store.upsertRun({ ...current, status: "queued" });
    runs.start({ teamId: TEAM_ID, sessionId: SESSION_ID, planId: PLAN_ID, planVersion: 1, intentVersion: 1 });
    await runs.drain();

    const history = applied.flat();
    expect(history).toContain(3);
    expect(history).toContain(4);
    expect(history).not.toContain(1);
    expect(store.readRun(RUN_ID)?.lastAppliedMessageSequence).toBe(4);

    const checkpoints = store.readAlignments(RUN_ID);
    void checkpoints;
    await runs.shutdown();
    await jobs.shutdown();
  }, 60_000);
});
