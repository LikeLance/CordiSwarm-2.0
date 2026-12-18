/** scheduler.ts 测试：register/publish/recent 与内核事件触发、存储落盘的联动。 */

import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Kernel } from "../src/kernel.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import { SwarmScheduler } from "../src/swarm/scheduler.ts";

function tempStore(): SwarmStore {
  const dir = mkdtempSync(path.join(tmpdir(), "cordiswarm-sched-"));
  return new SwarmStore(dir);
}

describe("SwarmScheduler", () => {
  it("register 收集事件 → publish 触发 handler 并落盘", () => {
    const kernel = new Kernel();
    const store = tempStore();
    const scheduler = new SwarmScheduler(kernel.ctx, store);

    const calls: Array<[string, unknown]> = [];
    scheduler.register((ev, data) => calls.push([ev, data]));

    scheduler.publish(SwarmScheduler.EVENTS.EXPERIMENT_DONE, { id: "e1" });

    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe(SwarmScheduler.EVENTS.EXPERIMENT_DONE);
    expect(calls[0][1]).toEqual({ id: "e1" });

    const rows = store.readEvents();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[rows.length - 1].type).toBe(SwarmScheduler.EVENTS.EXPERIMENT_DONE);
  });

  it("注销后 publish 不再触发 handler，但事件仍落盘", () => {
    const kernel = new Kernel();
    const store = tempStore();
    const scheduler = new SwarmScheduler(kernel.ctx, store);

    const calls: Array<[string, unknown]> = [];
    const unregister = scheduler.register((ev, data) => calls.push([ev, data]));

    scheduler.publish(SwarmScheduler.EVENTS.TASK_TRANSITION, { id: "t1" });
    expect(calls).toHaveLength(1);

    unregister();
    scheduler.publish(SwarmScheduler.EVENTS.TASK_TRANSITION, { id: "t2" });
    // handler 不再触发（事件数不变）
    expect(calls).toHaveLength(1);
    // 但事件仍落盘
    const rows = store.readEvents();
    expect(rows).toHaveLength(2);
  });

  it("recent() 返回最近 N 条序列化字符串（长度限制生效）", () => {
    const kernel = new Kernel();
    const store = tempStore();
    const scheduler = new SwarmScheduler(kernel.ctx, store);

    scheduler.publish(SwarmScheduler.EVENTS.GATE_RESULT, { id: "g1" });
    scheduler.publish(SwarmScheduler.EVENTS.TEAM_CREATED, { id: "t1" });
    scheduler.publish(SwarmScheduler.EVENTS.OUTCOME_RECORDED, { id: "o1" });

    const last1 = scheduler.recent(1);
    expect(last1).toHaveLength(1);
    expect(JSON.parse(last1[0]).type).toBe(SwarmScheduler.EVENTS.OUTCOME_RECORDED);

    const last2 = scheduler.recent(2);
    expect(last2).toHaveLength(2);
    expect(JSON.parse(last2[0]).type).toBe(SwarmScheduler.EVENTS.TEAM_CREATED);

    // 默认 recent() 返回全部历史条数内的记录
    const all = scheduler.recent();
    expect(all.length).toBeGreaterThanOrEqual(3);
  });
});