/** state-machine.ts 测试：合法迁移链、非法迁移报错、score 轮次上限、TRANSITION_MATRIX。 */

import { describe, expect, it } from "vitest";
import {
  applyDecision,
  transition,
  StateMachineError,
  TERMINAL_STATUSES,
  TRANSITION_MATRIX,
  type TransitionLimits,
} from "../src/swarm/state-machine.ts";
import type { Task, Decision } from "../src/swarm/types.ts";

const baseTask: Task = {
  id: "t1",
  teamId: "team1",
  role: "worker",
  title: "test-task",
  status: "idle",
  validationRounds: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

/** 构造 Task 辅助；status 等字段可覆盖 */
function makeTask(overrides: Partial<Task> = {}): Task {
  return { ...baseTask, ...overrides };
}

function dec(action: Decision["action"], overrides: Partial<Decision> = {}): Decision {
  return { role: "validator", action, summary: "s", ...overrides };
}

describe("合法迁移链", () => {
  it("assign→start→submit→score(0.9)→approved", () => {
    let t = makeTask({ status: "idle" });

    const r1 = applyDecision(t, dec("assign"));
    expect(r1.task.status).toBe("assigned");
    expect(r1.event).toBe("assign");

    const r2 = applyDecision(r1.task, dec("start"));
    expect(r2.task.status).toBe("running");
    expect(r2.event).toBe("start");

    const r3 = applyDecision(r2.task, dec("submit", { role: "worker" }));
    expect(r3.task.status).toBe("awaiting_review");
    expect(r3.event).toBe("submit");

    const r4 = applyDecision(r3.task, dec("score", { role: "validator", score: 0.9 }));
    expect(r4.task.status).toBe("approved");
    expect(r4.event).toBe("approve");
  });

  it("transition 直接断言各步 status", () => {
    let status = transition(makeTask({ status: "idle" }), "assign");
    expect(status).toBe("assigned");
    status = transition(makeTask({ status: "assigned" }), "start");
    expect(status).toBe("running");
    status = transition(makeTask({ status: "running" }), "submit");
    expect(status).toBe("awaiting_review");
    status = transition(makeTask({ status: "awaiting_review" }), "approve");
    expect(status).toBe("approved");
  });
});

describe("非法迁移", () => {
  it("idle 直接 approve 抛 StateMachineError", () => {
    expect(() => applyDecision(makeTask({ status: "idle" }), dec("approve"))).toThrow(
      StateMachineError,
    );
  });

  it("approved 后 reassign 抛错", () => {
    expect(() => transition(makeTask({ status: "approved" }), "reassign")).toThrow(
      StateMachineError,
    );
  });

  it("score 在非 awaiting_review（running）抛错", () => {
    expect(() =>
      applyDecision(makeTask({ status: "running" }), dec("score", { score: 0.5 })),
    ).toThrow(StateMachineError);
  });
});

describe("轮次上限与终态", () => {
  const limits: TransitionLimits = { validationRoundMax: 2, scoreThreshold: 0.6 };

  it("低分进入 needs_revision 并累计 validationRounds", () => {
    const r = applyDecision(
      makeTask({ status: "awaiting_review" }),
      dec("score", { score: 0.4 }),
      limits,
    );
    expect(r.task.status).toBe("needs_revision");
    expect(r.event).toBe("revise");
    expect(r.task.validationRounds).toBe(1);
  });

  it("needs_revision 经 reassign 轮回回 assigned", () => {
    const t = makeTask({ status: "needs_revision", validationRounds: 1 });
    // reassign 是状态机事件（非 applyDecision action），经 transition 判定合法
    expect(transition(t, "reassign")).toBe("assigned");
    expect(() => applyDecision(t, dec("assign", { action: "assign" }), limits)).toThrow(
      StateMachineError,
    );
  });

  it("awaiting_review 可直接被 reassign 打回 assigned（worker 门禁失败重跑路径）", () => {
    // 修复回归：worker 提交后停在 awaiting_review，门禁判 revise 时必须能回到 assigned 重跑，
    // 否则第二轮 workerRound 对 awaiting_review 直接 submit 会抛非法迁移
    const t = makeTask({ status: "awaiting_review" });
    expect(transition(t, "reassign")).toBe("assigned");
    const r = applyDecision({ ...t, status: transition(t, "reassign") }, {
      role: "worker",
      action: "start",
      summary: "",
    }).task;
    expect(r.status).toBe("running");
    expect(
      applyDecision(r, { role: "worker", action: "submit", summary: "重跑后提交" }).task.status,
    ).toBe("awaiting_review");
  });

  it("第 1 轮低分 needs_revision，第 2 轮低分 invalidated（达上限）", () => {
    const limits2: TransitionLimits = { validationRoundMax: 2, scoreThreshold: 0.6 };

    // 第 1 轮 score(0.4)
    let t = makeTask({ status: "awaiting_review" });
    const r1 = applyDecision(t, dec("score", { score: 0.4 }), limits2);
    expect(r1.task.status).toBe("needs_revision");
    expect(r1.task.validationRounds).toBe(1);
    t = r1.task;

    // 轮回：needs_revision →(reassign) assigned → start → running → submit → awaiting_review
    t = { ...t, status: transition(t, "reassign") };
    expect(t.status).toBe("assigned");
    t = applyDecision(t, { role: "worker", action: "start", summary: "" }).task;
    expect(t.status).toBe("running");
    t = applyDecision(t, { role: "worker", action: "submit", summary: "" }).task;
    expect(t.status).toBe("awaiting_review");

    // 第 2 轮 score(0.4)
    const r2 = applyDecision(t, dec("score", { score: 0.4 }), limits2);
    expect(r2.task.status).toBe("invalidated");
    expect(r2.task.validationRounds).toBe(2);
  });

  it("TERMINAL_STATUSES 包含 approved/invalidated", () => {
    expect(TERMINAL_STATUSES).toContain("approved");
    expect(TERMINAL_STATUSES).toContain("invalidated");
  });

  it("invalidated 后任何 transition 抛错", () => {
    for (const ev of ["assign", "start", "submit", "approve", "revise", "reassign"] as const) {
      expect(() => transition(makeTask({ status: "invalidated" }), ev)).toThrow(
        StateMachineError,
      );
    }
  });
});

describe("TRANSITION_MATRIX", () => {
  it("长度 >0 且每项含 from/event/to", () => {
    expect(TRANSITION_MATRIX.length).toBeGreaterThan(0);
    for (const r of TRANSITION_MATRIX) {
      expect(typeof r.from).toBe("string");
      expect(typeof r.event).toBe("string");
      expect(typeof r.to).toBe("string");
    }
  });
});