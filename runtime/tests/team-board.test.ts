import { describe, expect, it } from "vitest";
import {
  addTask,
  claimTask,
  canClaim,
  dependencyOutputs,
  memberProgress,
  nextReadyTask,
  reassignTask,
  settleHandoff,
  settleTask,
  startTask,
  taskDepth,
  type BoardMember,
  type TeamBoardState,
} from "../src/swarm/team-board.ts";

const AT = Date.UTC(2026, 8, 21, 6, 0, 0);

function board(): TeamBoardState {
  return {
    teamId: "team1",
    name: "分割评测",
    captainSessionId: "sess1",
    phase: "running",
    taskSeq: 0,
    tasks: [],
    members: [],
    createdAt: AT,
    updatedAt: AT,
  };
}

function member(name: string): BoardMember {
  return { id: name, name, status: "idle", joinedAt: AT };
}

describe("任务图与代际", () => {
  it("依赖未完成不可领取，完成后可领取", () => {
    const state = board();
    const first = addTask(state, { subject: "需求" }, AT);
    const second = addTask(state, { subject: "实现", dependencies: [first.id] }, AT);
    const worker = member("阿一");
    state.members.push(worker);

    expect(canClaim(state, second)).toBe(false);
    expect(() => claimTask(state, second.id, worker, AT)).toThrow(/不可领取/);

    const claimed = claimTask(state, first.id, worker, AT);
    settleTask(state, first.id, claimed.attemptId, { status: "completed", output: "需求已定稿" }, AT);
    expect(canClaim(state, second)).toBe(true);
  });

  it("旧代际的迟到结算被丢弃，不覆盖新状态", () => {
    const state = board();
    const task = addTask(state, { subject: "实现" }, AT);
    const worker = member("阿一");
    const successor = member("阿二");
    state.members.push(worker, successor);
    const first = claimTask(state, task.id, worker, AT);

    const reassigned = reassignTask(state, task.id, successor, AT);
    expect(reassigned.revokedAttemptId).toBe(first.attemptId);
    expect(state.tasks[0]!.reassigning).toBe(true);
    expect(canClaim(state, state.tasks[0]!)).toBe(false);

    const late = settleTask(state, task.id, first.attemptId, { status: "completed", output: "旧代际结果" }, AT);
    expect(late.stale).toBe(true);
    expect(state.tasks[0]!.status).toBe("pending");
    expect(state.tasks[0]!.output).toBeUndefined();

    settleHandoff(state, task.id, AT);
    const second = claimTask(state, task.id, successor, AT);
    expect(second.attemptId).not.toBe(first.attemptId);
    const settled = settleTask(state, task.id, second.attemptId, { status: "completed", output: "新代际结果" }, AT);
    expect(settled.stale).toBe(false);
    expect(state.tasks[0]!.output).toBe("新代际结果");
  });

  it("领取后成员标记在办，结算后回到空闲", () => {
    const state = board();
    const task = addTask(state, { subject: "验证" }, AT);
    const worker = member("阿一");
    state.members.push(worker);
    const claimed = claimTask(state, task.id, worker, AT);
    expect(worker.status).toBe("working");
    startTask(state, task.id, claimed.attemptId, AT);
    expect(state.tasks[0]!.status).toBe("in_progress");
    settleTask(state, task.id, claimed.attemptId, { status: "failed", output: "失败现场" }, AT);
    expect(worker.status).toBe("idle");
    expect(memberProgress(state, "阿一").done).toBe(0);
    expect(memberProgress(state, "阿一").total).toBe(1);
  });

  it("改派中的任务不派发，队长显式接管后成员进度归位", () => {
    const state = board();
    const task = addTask(state, { subject: "实现" }, AT);
    const first = member("阿一");
    const second = member("阿二");
    state.members.push(first, second);
    claimTask(state, task.id, first, AT);
    expect(nextReadyTask(state, "阿二")).toBeNull();
    reassignTask(state, task.id, second, AT);
    expect(nextReadyTask(state, "阿二")).toBeNull();
    expect(memberProgress(state, "阿一").total).toBe(0);
    expect(memberProgress(state, "阿二").total).toBe(1);
    settleHandoff(state, task.id, AT);
    expect(nextReadyTask(state, "阿二")?.id).toBe(task.id);
  });

  it("依赖深度与产物注入按拓扑序并受预算约束", () => {
    const state = board();
    const a = addTask(state, { subject: "需求" }, AT);
    const b = addTask(state, { subject: "实现", dependencies: [a.id] }, AT);
    const c = addTask(state, { subject: "验证", dependencies: [b.id] }, AT);
    state.tasks[0]!.status = "completed";
    state.tasks[0]!.output = "甲".repeat(2_500);
    state.tasks[1]!.status = "completed";
    state.tasks[1]!.output = "乙".repeat(100);

    const byId = new Map(state.tasks.map((task) => [task.id, task]));
    expect(taskDepth(byId.get(c.id)!, byId)).toBe(2);
    const injected = dependencyOutputs(c.id, state.tasks, { perItem: 300, total: 500 });
    expect(injected.map((item) => item.id)).toEqual([a.id, b.id]);
    expect(injected[0]!.output.length).toBeLessThanOrEqual(301);
    expect(injected[0]!.truncated).toBe(true);
    expect(injected.reduce((sum, item) => sum + item.output.length, 0)).toBeLessThanOrEqual(500);
  });
});
