/** SwarmStore 跨进程并发回归：同一 store 目录被多个进程同时读改写时不得丢更新。
 *
 * 覆盖 store.ts 的 withLock 文件锁（跨进程）与 heldLocks 重入（同进程）。
 * 用临时目录注入，不依赖 SWARM_STORE_DIR。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SwarmStore } from "../src/swarm/store.ts";

const WORKER = fileURLToPath(new URL("./helpers/store-concurrency-worker.ts", import.meta.url));

let dir: string;

function runWorker(storeDir: string, count: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", WORKER, storeDir, String(count)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => { out += String(c); });
    child.stderr.on("data", (c) => { err += String(c); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(out.trim());
      else reject(new Error(`worker 退出码 ${code}: ${err.slice(0, 300)}`));
    });
  });
}

describe("SwarmStore 跨进程并发", () => {
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cs-store-conc-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("多进程同时读改写不丢更新", async () => {
    const workers = 4;
    const perWorker = 25;
    await Promise.all(Array.from({ length: workers }, () => runWorker(dir, perWorker)));
    const stored = new SwarmStore(dir).readTasks();
    expect(stored.length).toBe(workers * perWorker);
    // 每个进程写入的 id 都带自己的 pid，逐条核对可确认是"丢失"而非"覆盖"
    const prefixes = new Set(stored.map((t) => t.id.split("-").slice(0, 2).join("-")));
    expect(prefixes.size).toBe(workers);
  }, 60_000);

  it("写完后锁文件不残留", async () => {
    await runWorker(dir, 5);
    const left = [".state.lock"].filter((f) => existsSync(path.join(dir, f)));
    expect(left).toEqual([]);
  }, 60_000);

  it("陈旧锁（超过 5 分钟）会被自动清除并继续", async () => {
    const store = new SwarmStore(dir);
    const lockFile = path.join(dir, ".state.lock");
    const { openSync, closeSync, utimesSync } = await import("node:fs");
    const fd = openSync(lockFile, "w");
    closeSync(fd);
    const stale = new Date(Date.now() - 6 * 60_000);
    utimesSync(lockFile, stale, stale);
    // 若陈旧锁不被回收，这里会在 30s 后抛 store lock timeout
    expect(() => store.upsertTask({
      id: "after-stale-lock",
      teamId: "t1",
      role: "worker",
      title: "t",
      status: "idle",
      validationRounds: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })).not.toThrow();
  }, 60_000);
});
