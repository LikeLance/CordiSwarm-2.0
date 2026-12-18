/** src/distributed/process-job.ts 单元测试：临时目录中的实际子进程。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveWithin } from "../src/shared/path-containment.ts";
import { loadConfig } from "../src/config.ts";
import { ProcessJobManager } from "../src/distributed/process-job.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import type { ProcessJob } from "../src/swarm/types.ts";

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 20_000, intervalMs = 50): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("waitFor 超时");
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

describe("ProcessJobManager", () => {
  let dir: string;
  let store: SwarmStore;
  let manager: ProcessJobManager;
  let scriptDir: string;
  const extraManagers: ProcessJobManager[] = [];

  function script(name: string, body: string): string {
    const file = resolveWithin(scriptDir, name);
    writeFileSync(file, body, "utf8");
    return file;
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-job-"));
    scriptDir = mkdtempSync(path.join(tmpdir(), "cordis-script-"));
    store = new SwarmStore(dir);
    manager = new ProcessJobManager({
      store,
      cfg: loadConfig({
        storeDir: dir,
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "workspaces"), maxConcurrentJobs: 3 }],
      }),
    });
  });

  afterEach(async () => {
    await manager.shutdown();
    for (const extra of extraManagers.splice(0)) await extra.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 200));
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
    rmSync(scriptDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
  });

  it("启动真实子进程：状态 running→succeeded，日志落盘且退出码为 0", async () => {
    const file = script("ok.mjs", "console.log('第一行'); console.log('第二行');");
    const job = await manager.start({ runId: "run-1", executable: process.execPath, args: [file], startKey: "k1" });

    expect(job.status).toBe("running");
    expect(job.hostId).toBe("local");
    expect(job.workspacePath.startsWith(path.join(dir, "workspaces"))).toBe(true);
    expect(job.processIdentity.split(":")[0]).toBe("local");

    const finished = await waitFor(() => {
      const current = store.readJob(job.id);
      return current && current.status === "succeeded" ? current : null;
    });
    expect(finished.exitCode).toBe(0);

    const log = manager.readLog(job.id);
    expect(log.text).toContain("第一行");
    expect(log.text).toContain("第二行");
    expect(log.text).toContain("[identity]");
    expect(log.hasMore).toBe(false);
    expect(log.nextOffset).toBe(log.totalBytes);
  });

  it("持续日志按时写入并在分页读取时给出偏移", async () => {
    const file = script(
      "stream.mjs",
      "let i = 0; const timer = setInterval(() => { console.log('tick-' + (++i)); if (i >= 6) { clearInterval(timer); } }, 80);",
    );
    const job = await manager.start({ runId: "run-2", executable: process.execPath, args: [file], startKey: "k2" });

    const page = await waitFor(() => {
      const current = manager.readLog(job.id);
      return current.text.includes("tick-3") ? current : null;
    });
    const second = manager.readLog(job.id, { offset: page.nextOffset });
    expect(second.offset).toBe(page.nextOffset);
    expect(second.totalBytes).toBeGreaterThanOrEqual(page.nextOffset);
    expect(page.text).toContain("tick-1");

    await waitFor(() => store.readJob(job.id)?.status === "succeeded");
  });

  it("非零退出码记为 failed 并保留错误", async () => {
    const file = script("fail.mjs", "console.error('boom'); process.exit(3);");
    const job = await manager.start({ runId: "run-3", executable: process.execPath, args: [file], startKey: "k3" });
    const finished = await waitFor(() => {
      const current = store.readJob(job.id);
      return current && current.status === "failed" ? current : null;
    });
    expect(finished.exitCode).toBe(3);
    expect(finished.error).toContain("3");
    expect(manager.readLog(job.id).text).toContain("boom");
  });

  it("重复启动防护：同一 startKey 返回同一作业且只产生一个进程记录", async () => {
    const file = script("long.mjs", "setTimeout(() => {}, 60000);");
    const first = await manager.start({ runId: "run-4", executable: process.execPath, args: [file], startKey: "dup" });
    const second = await manager.start({ runId: "run-4", executable: process.execPath, args: [file], startKey: "dup" });
    expect(second.id).toBe(first.id);
    expect(store.readJobs({ startKey: "dup" })).toHaveLength(1);

    const attached = manager.attach(first.id);
    expect(attached.id).toBe(first.id);
    expect(store.readJobs({ startKey: "dup" })).toHaveLength(1);

    const probe = manager.probe(first.id);
    expect(probe.alive).toBe(true);
    expect(probe.verified).toBe(true);
  });

  it("身份探测在进程退出后不再认为存活，身份标记缺失时进入 unknown", async () => {
    const file = script("short.mjs", "console.log('done');");
    const job = await manager.start({ runId: "run-5", executable: process.execPath, args: [file], startKey: "k5" });
    await waitFor(() => store.readJob(job.id)?.status === "succeeded");
    const afterExit = manager.probe(job.id);
    expect(afterExit.alive).toBe(false);
    expect(afterExit.job.status).toBe("succeeded");

    const live = script("live.mjs", "setTimeout(() => {}, 60000);");
    const running = await manager.start({ runId: "run-6", executable: process.execPath, args: [live], startKey: "k6" });
    store.upsertJob({ ...running, processIdentity: "local:999999:missing-marker" });
    const lost = manager.probe(running.id);
    expect(lost.verified).toBe(false);
    expect(lost.job.status).toBe("unknown");
    expect(lost.job.error).toContain("身份");
  });

  it("暂停先经过 checkpointing 且实际进程退出，恢复后重新运行，终止落到 stopped", async () => {
    const file = script("pause.mjs", "setInterval(() => console.log('alive'), 100);");
    const job = await manager.start({ runId: "run-7", executable: process.execPath, args: [file], startKey: "k7" });
    await waitFor(() => manager.readLog(job.id).text.includes("alive"));

    const paused = await manager.pause(job.id);
    expect(paused.status).toBe("paused");
    expect(manager.probe(job.id).alive).toBe(false);
    expect(paused.checkpointRef ?? null).toBeNull();

    const resumed = await manager.resume(job.id, { args: [file, "--resume"] });
    expect(resumed.status).toBe("running");
    await waitFor(() => manager.probe(job.id).alive);

    const stopped = await manager.stop(job.id);
    expect(stopped.status).toBe("stopped");
    expect(manager.probe(job.id).alive).toBe(false);

    const again = await manager.stop(job.id);
    expect(again.status).toBe("stopped");
  });

  it("按主机容量调度：满负荷时拒绝启动，越界工作目录被拒绝", async () => {
    const busy = script("busy.mjs", "setTimeout(() => {}, 60000);");
    const single = new ProcessJobManager({
      store,
      cfg: loadConfig({
        storeDir: dir,
        hosts: [{ id: "gpu", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "gpu"), maxConcurrentJobs: 1 }],
      }),
    });
    extraManagers.push(single);
    await single.start({ runId: "run-8", executable: process.execPath, args: [busy], startKey: "k8" });
    await expect(
      single.start({ runId: "run-9", executable: process.execPath, args: [busy], startKey: "k9" }),
    ).rejects.toThrowError(/并行作业上限/);

    await expect(
      single.start({ runId: "run-10", executable: process.execPath, args: [busy], startKey: "k10", workspacePath: "../../escape" }),
    ).rejects.toThrowError(/越界/);
  });
});
