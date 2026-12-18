import { describe, expect, it } from "vitest";
import { emptyUsage, mergeUsage, totalTokens } from "../src/swarm/run-metrics.ts";
import { buildRunSummary, groupBoardStages, stageKeyOf } from "../src/swarm/run-summary.ts";
import { addTask, type TeamBoardState } from "../src/swarm/team-board.ts";
import { STAGE_TASK, experimentTaskId } from "../src/swarm/team-board-bridge.ts";

const AT = Date.UTC(2026, 8, 22, 18, 0, 0);

function board(): TeamBoardState {
  return {
    teamId: "team1",
    name: "小样本分割评测",
    captainSessionId: "sess1",
    phase: "running",
    taskSeq: 0,
    tasks: [],
    members: [],
    createdAt: AT,
    updatedAt: AT,
  };
}

describe("运行计量", () => {
  it("步数必加，token 仅在真实 usage 时累加", () => {
    const first = mergeUsage(emptyUsage("run1"), undefined);
    expect(first.steps).toBe(1);
    expect(first.metered).toBe(false);

    const second = mergeUsage(first, { promptTokens: 120, completionTokens: 30, cachedTokens: 10 });
    expect(second.steps).toBe(2);
    expect(second.metered).toBe(true);
    expect(totalTokens(second)).toBe(150);
    expect(second.cachedTokens).toBe(10);
  });
});

describe("运行摘要", () => {
  it("阶段按看板任务 id 前缀分组，状态与计数取真实任务", () => {
    const state = board();
    addTask(state, { subject: "确认数据与算力资源", kind: "requirements", id: STAGE_TASK.requirements }, AT);
    addTask(state, { subject: "基线评测", kind: "implementation", id: experimentTaskId("e1"), dependencies: [STAGE_TASK.requirements] }, AT);
    addTask(state, { subject: "对比评测", kind: "verification", id: experimentTaskId("e2") }, AT);
    addTask(state, { subject: "产出图表", kind: "integration", id: STAGE_TASK.figures }, AT);
    state.tasks[0]!.status = "completed";
    state.tasks[1]!.status = "in_progress";
    state.tasks[1]!.assignee = "执行者";
    state.tasks[1]!.attempt = 2;
    state.tasks[1]!.findings = [{ id: "F1", severity: "high", problem: "缺依赖", requiredFix: "补齐依赖" }];

    const stages = groupBoardStages(state);
    expect(stages.map((stage) => stage.id)).toEqual(["requirements", "experiment", "figures"]);
    expect(stages[0]).toMatchObject({ label: "需求确认", state: "done", done: 1, total: 1 });
    expect(stages[1]).toMatchObject({ state: "active", done: 0, total: 2 });
    expect(stages[1]!.tasks[0]).toMatchObject({ assignee: "执行者", attempt: 2, dependencies: 1, note: "缺依赖" });
    expect(stages[2]!.state).toBe("pending");
    expect(stageKeyOf("other:1")).toBe("other");
  });

  it("摘要只暴露可读字段与真实计量，未计量时标记 metered", () => {
    const state = board();
    addTask(state, { subject: "确认资源", kind: "requirements", id: STAGE_TASK.requirements }, AT);
    const summary = buildRunSummary({
      teamId: "team1",
      sessionId: "sess1",
      runId: "run1",
      version: 3,
      title: "小样本分割评测",
      status: "running",
      stage: "experiment",
      activeOperation: "执行 baseline 实验",
      submissionReady: false,
      progress: { completed: 1, total: 3, unit: "experiment" },
      usage: { scope: "team1", steps: 4, promptTokens: 100, completionTokens: 20, cachedTokens: 0, updatedAt: "", metered: true },
      artifacts: 2,
      subagents: { working: 1, total: 2 },
      board: state,
      updatedAt: "2026-09-22T18:00:00.000Z",
    });
    expect(summary.version).toBe(3);
    expect(summary.usage.totalTokens).toBe(120);
    expect(summary.usage.metered).toBe(true);
    expect(summary.subagents).toEqual({ working: 1, total: 2 });
    expect(summary.stages[0]!.label).toBe("需求确认");
    expect(JSON.stringify(summary)).not.toContain("attemptId");
  });

  it("没有看板时阶段为空，界面按空态处理", () => {
    const summary = buildRunSummary({
      teamId: "team1",
      sessionId: "sess1",
      runId: "run1",
      version: 1,
      title: "标题",
      status: "queued",
      stage: "prepare",
      activeOperation: "",
      submissionReady: false,
      progress: { completed: 0, total: 0, unit: "" },
      usage: emptyUsage("run1"),
      artifacts: 0,
      subagents: { working: 0, total: 0 },
      board: null,
      updatedAt: "",
    });
    expect(summary.stages).toEqual([]);
    expect(summary.usage.metered).toBe(false);
  });
});
