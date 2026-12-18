/** 作业与终端面板能力：插件服务契约与真实子进程作业。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig, type RuntimeConfig } from "../src/config.ts";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { ProcessJobManager } from "../src/distributed/process-job.ts";
import { createJobsPlugin, type JobLogPage, type JobSummary } from "../src/plugins/jobs.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import { RuntimeError } from "../src/swarm/types.ts";
import type { ProcessJob, ResearchRun } from "../src/swarm/types.ts";

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 20_000, intervalMs = 50): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("waitFor 超时");
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** 断言调用以 RuntimeError 失败，并返回该错误以核对错误码。 */
async function expectRuntimeError(call: () => Promise<unknown>, code: string): Promise<RuntimeError> {
  let caught: unknown = null;
  await call().then(
    () => {
      caught = null;
    },
    (error: unknown) => {
      caught = error;
    },
  );
  expect(caught, "应抛出 RuntimeError").toBeInstanceOf(RuntimeError);
  const failure = caught as RuntimeError;
  expect(failure.code).toBe(code);
  return failure;
}

describe("jobs.console 作业与终端面板", () => {
  let dir: string;
  let cfg: RuntimeConfig;
  let store: SwarmStore;
  let registry: CapabilityRegistry;
  let spawner: ProcessJobManager;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-jobs-panel-"));
    cfg = loadConfig({
      storeDir: path.join(dir, "store"),
      hosts: [
        {
          id: "local",
          kind: "local",
          sshTarget: "",
          workspaceRoot: path.join(dir, "workspaces"),
          maxConcurrentJobs: 4,
        },
      ],
    });
    store = new SwarmStore(cfg.storeDir);
    registry = new CapabilityRegistry();
    registry.register(createJobsPlugin(cfg));
    await registry.mount("jobs");
    spawner = new ProcessJobManager({ store, cfg });
  });

  afterEach(async () => {
    await spawner.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 200));
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
  });

  const call = <T>(method: string, params: unknown = {}): Promise<T> =>
    registry.call(method, [params]) as Promise<T>;
  const list = async (params: unknown = {}): Promise<{ jobs: JobSummary[] }> =>
    await call<{ jobs: JobSummary[] }>("jobs.console.list", params);
  const get = async (jobId: string): Promise<{ job: JobSummary }> =>
    await call<{ job: JobSummary }>("jobs.console.get", { jobId });
  const readLog = async (params: unknown): Promise<JobLogPage> => await call<JobLogPage>("jobs.console.read", params);

  const startJob = (input: { runId: string; startKey: string; code: string; experimentId?: string }): Promise<ProcessJob> =>
    spawner.start({
      runId: input.runId,
      executable: process.execPath,
      args: ["-e", input.code],
      startKey: input.startKey,
      ...(input.experimentId === undefined ? {} : { experimentId: input.experimentId }),
    });

  const makeRun = (): ResearchRun => ({
    id: "run-1",
    teamId: "team-1",
    sessionId: "sess-1",
    planId: "plan-1",
    planVersion: 1,
    intentVersion: 1,
    version: 1,
    status: "running",
    stage: "experiment",
    jobRefs: [],
    artifactRefs: [],
    lastAppliedMessageSequence: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });

  it("插件定义暴露 jobs.console 服务与作业面板来源", () => {
    const described = registry.describe().find((item) => item.name === "jobs");
    expect(described?.def.service).toBe("jobs.console");
    expect(described?.def.methods).toEqual(["list", "get", "read", "kill", "wait", "follow"]);
    const panel = registry.panels().find((item) => item.name === "jobs");
    expect(panel?.source).toBe("jobs.console.list");
    expect(panel?.mounted).toBe(true);
  });

  it("列表与详情来自真实作业记录，会话归属按 runId 解析", async () => {
    store.upsertRun(makeRun());
    const plain = await startJob({ runId: "run-1", startKey: "k1", code: "console.log('hello');" });
    const experiment = await startJob({
      runId: "run-2",
      startKey: "k2",
      code: "console.log('world');",
      experimentId: "exp-1",
    });
    await waitFor(async () => (await list({ status: "succeeded" })).jobs.length === 2);

    const all = await list();
    expect(all.jobs.map((row) => row.id).sort()).toEqual([plain.id, experiment.id].sort());
    const row = all.jobs.find((item) => item.id === plain.id);
    expect(row?.sessionId).toBe("sess-1");
    expect(row?.kind).toBe("process");
    expect(row?.label).toContain("console.log('hello')");
    expect(row?.status).toBe("succeeded");
    expect(row?.exitCode).toBe(0);
    expect(row?.finishedAt).toBeTruthy();
    expect(row?.outputBytes).toBeGreaterThan(0);

    const detail = await get(experiment.id);
    expect(detail.job.id).toBe(experiment.id);
    expect(detail.job.kind).toBe("experiment");
    expect(detail.job.sessionId).toBe("run-2");

    expect((await list({ sessionId: "sess-1" })).jobs.map((item) => item.id)).toEqual([plain.id]);
    expect((await list({ limit: 1 })).jobs).toHaveLength(1);

    const failure = await expectRuntimeError(() => list({ status: "bogus" }), "INVALID_INPUT");
    expect(failure.message).toContain("bogus");
  });

  it("日志按字节游标增量读取，offset 前进且 hasMore 正确", async () => {
    const job = await startJob({
      runId: "run-log",
      startKey: "k1",
      code: "for (let i = 1; i <= 8; i += 1) console.log('line-' + i);",
    });
    await waitFor(() => store.readJob(job.id)?.status === "succeeded");

    const full = await readLog({ jobId: job.id });
    expect(full.hasMore).toBe(false);
    expect(full.nextOffset).toBe(full.bytes);
    expect(full.content).toContain("[identity]");
    expect(full.content).toContain("line-8");
    expect(full.content).toContain("[exit]");

    let offset = 0;
    let collected = "";
    const offsets: number[] = [];
    for (;;) {
      const page = await readLog({ jobId: job.id, offset, limit: 32 });
      offsets.push(page.nextOffset);
      collected += page.content;
      if (!page.hasMore) break;
      expect(page.nextOffset).toBeGreaterThan(offset);
      offset = page.nextOffset;
    }
    expect(offsets.length).toBeGreaterThan(1);
    expect(offsets[offsets.length - 1]).toBe(full.bytes);
    for (let i = 1; i <= 8; i += 1) expect(collected).toContain(`line-${i}`);

    const head = await readLog({ jobId: job.id, limit: 32 });
    expect(head.nextOffset).toBe(32);
    expect(head.hasMore).toBe(true);

    const tail = await readLog({ jobId: job.id, offset: full.bytes });
    expect(tail).toEqual({ content: "", nextOffset: full.bytes, hasMore: false, bytes: full.bytes });
    const followed = await call<JobLogPage>("jobs.console.follow", { jobId: job.id, offset: full.bytes });
    expect(followed).toEqual(tail);
  });

  it("kill 终止真实进程并使状态落终态，已完成作业返回 false", async () => {
    const running = await startJob({
      runId: "run-kill",
      startKey: "k1",
      code: "setInterval(() => console.log('alive'), 50);",
    });
    await waitFor(() => store.readJob(running.id)?.status === "running");
    await waitFor(() => spawner.probe(running.id).alive);

    const killed = await call<{ killed: boolean }>("jobs.console.kill", { jobId: running.id });
    expect(killed.killed).toBe(true);
    const stopped = await get(running.id);
    expect(stopped.job.status).toBe("stopped");
    expect(stopped.job.finishedAt).toBeTruthy();
    expect(spawner.probe(running.id).alive).toBe(false);

    const again = await call<{ killed: boolean }>("jobs.console.kill", { jobId: running.id });
    expect(again.killed).toBe(false);

    const done = await startJob({ runId: "run-kill", startKey: "k2", code: "console.log('done');" });
    await waitFor(() => store.readJob(done.id)?.status === "succeeded");
    const finished = await call<{ killed: boolean }>("jobs.console.kill", { jobId: done.id });
    expect(finished.killed).toBe(false);
  });

  it("wait 在真实终态返回，超时返回 timedOut", async () => {
    const quick = await startJob({ runId: "run-wait", startKey: "k1", code: "console.log('quick');" });
    const settled = await call<{ status: string; timedOut: boolean }>("jobs.console.wait", {
      jobId: quick.id,
      timeoutMs: 20_000,
    });
    expect(settled).toEqual({ status: "succeeded", timedOut: false });

    const long = await startJob({ runId: "run-wait", startKey: "k2", code: "setInterval(() => {}, 50);" });
    await waitFor(() => store.readJob(long.id)?.status === "running");
    const started = Date.now();
    const pending = await call<{ status: string; timedOut: boolean }>("jobs.console.wait", {
      jobId: long.id,
      timeoutMs: 300,
    });
    expect(pending.timedOut).toBe(true);
    expect(pending.status).toBe("running");
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);

    expect((await call<{ killed: boolean }>("jobs.console.kill", { jobId: long.id })).killed).toBe(true);
    const after = await call<{ status: string; timedOut: boolean }>("jobs.console.wait", { jobId: long.id });
    expect(after).toEqual({ status: "stopped", timedOut: false });
  });

  it("作业不存在按 NOT_FOUND 拒绝，缺少 jobId 按 INVALID_INPUT 拒绝", async () => {
    for (const method of [
      "jobs.console.get",
      "jobs.console.read",
      "jobs.console.kill",
      "jobs.console.wait",
      "jobs.console.follow",
    ]) {
      await expectRuntimeError(() => call(method, { jobId: "job-missing" }), "NOT_FOUND");
    }
    await expectRuntimeError(() => call("jobs.console.get", {}), "INVALID_INPUT");
    await expectRuntimeError(() => call("jobs.console.list", { status: 3 }), "INVALID_INPUT");
  });
});
