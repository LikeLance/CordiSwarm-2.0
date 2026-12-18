/** 锁文件争抢返回 EPERM/EACCES 时的回归：必须视为"被占用"并重试。
 *
 * Windows 上多个进程同抢刚被创建/删除的锁文件时，`openSync(lockFile, "wx")` 会返回
 * EPERM 而不是 EEXIST。若只按 EEXIST 处理，并发写会直接抛错、整个操作失败（数据丢失）。
 * 这里用模块级 mock 强制第一次抢锁返回 EPERM，验证实现会重试并成功写入。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

let epermOnce = false;

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: ((...args: unknown[]) => {
      if (epermOnce) {
        epermOnce = false;
        const err = new Error("EPERM: operation not permitted, open '.state.lock'") as Error & { code: string };
        err.code = "EPERM";
        throw err;
      }
      return (actual.openSync as unknown as (...a: unknown[]) => number)(...args);
    }) as never,
  };
});

const { SwarmStore } = await import("../src/swarm/store.ts");

let dir: string;

describe("SwarmStore 锁争抢错误码", () => {
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cs-store-eperm-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("首次抢锁返回 EPERM 时重试而不是让写入失败", () => {
    epermOnce = true;
    const store = new SwarmStore(dir);
    expect(() =>
      store.upsertTask({
        id: "eperm-retry",
        teamId: "t1",
        role: "worker",
        title: "t",
        status: "idle",
        validationRounds: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    ).not.toThrow();
    expect(new SwarmStore(dir).readTasks().map((t) => t.id)).toContain("eperm-retry");
    // 重试必须已发生：被注入的 EPERM 已被消耗
    expect(epermOnce).toBe(false);
  });
});
