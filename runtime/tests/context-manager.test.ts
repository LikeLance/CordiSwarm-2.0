/** swarm/context-manager.ts 单元测试：预算裁剪 + 行动压缩。 */

import { describe, expect, it } from "vitest";
import {
  compressAttempts,
  prepareContext,
  resolveBudget,
} from "../src/swarm/context-manager.ts";
import type { Attempt, BlackboardSnapshot } from "../src/swarm/types.ts";

function makeAttempts(n: number): Attempt[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `att-${i}`,
    teamId: "t1",
    taskId: `task-${i % 3}`,
    role: (i % 2 === 0 ? "explorer" : "worker") as Attempt["role"],
    action: "submit",
    parentHash: i > 0 ? `att-${i - 1}` : undefined,
    summary: `attempt ${i}`,
    createdAt: `2026-01-${String((i % 28) + 1).padStart(2, "0")}T00:00:00.000Z`,
  }));
}

function makeSnapshot(overrides?: Partial<BlackboardSnapshot>): BlackboardSnapshot {
  return {
    knowledge: { entryCount: 5, principles: 2, recipes: 3 },
    tasks: [],
    attempts: [],
    recentEvents: [],
    ...overrides,
  };
}

describe("resolveBudget", () => {
  it("缺省字段用默认值，覆盖字段生效", () => {
    const b = resolveBudget({ maxTasks: 3 });
    expect(b.maxTasks).toBe(3);
    expect(b.maxAttempts).toBeGreaterThan(0);
    expect(b.maxEvents).toBeGreaterThan(0);
  });
});

describe("compressAttempts", () => {
  it("数量 <= keep 时不折叠", () => {
    const c = compressAttempts(makeAttempts(3), 5);
    expect(c.kept).toHaveLength(3);
    expect(c.retired).toBe(0);
    expect(c.compact).toBe("");
  });

  it("超量时保新折叠旧并输出 role:action 计数", () => {
    const c = compressAttempts(makeAttempts(7), 3);
    expect(c.kept).toHaveLength(3);
    expect(c.kept[2].id).toBe("att-6");
    expect(c.retired).toBe(4);
    // 旧尝试按 role 分组：explorer×2 / worker×2
    expect(c.compact).toContain("explorer:submit×2");
    expect(c.compact).toContain("worker:submit×2");
  });
});

describe("prepareContext", () => {
  it("对超量任务/行动/事件做裁剪并给出统计", () => {
    const snapshot = makeSnapshot({
      tasks: Array.from({ length: 5 }, (_, i) => ({
        id: `task-${i}`,
        teamId: "t1",
        role: (i % 3 === 0 ? "explorer" : i % 3 === 1 ? "worker" : "validator") as Attempt["role"],
        status: "running" as const,
        goal: "g",
        createdAt: "",
        updatedAt: "",
      })),
      attempts: makeAttempts(7),
      recentEvents: Array.from({ length: 30 }, (_, i) => `evt-${i}`),
    });

    const p = prepareContext(snapshot, { maxTasks: 2, maxAttempts: 3, maxEvents: 4 });
    expect(p.view.tasks).toHaveLength(2);
    expect(p.view.attempts).toHaveLength(3);
    expect(p.view.recentEvents).toHaveLength(4);

    const s = p.summary;
    expect(s.taskCount).toBe(5);
    expect(s.retainedTasks).toBe(2);
    expect(s.retiredTasks).toBe(3);
    expect(s.attemptCount).toBe(7);
    expect(s.retainedAttempts).toBe(3);
    expect(s.retiredAttempts).toBe(4);
    expect(s.eventCount).toBe(30);
    expect(s.retainedEvents).toBe(4);
    expect(s.retiredEvents).toBe(26);
    expect(s.compact).toContain("tasks=2(+3 retired)");
  });

  it("压缩后的视图 keep 最新 attempt（保序）", () => {
    const snapshot = makeSnapshot({ attempts: makeAttempts(5) });
    const p = prepareContext(snapshot, { maxAttempts: 2 });
    expect(p.view.attempts.map((a) => a.id)).toEqual(["att-3", "att-4"]);
  });
});
