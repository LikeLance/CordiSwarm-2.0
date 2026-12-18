import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SwarmStore } from "../src/swarm/store.ts";
import {
  BOARD_ROLES,
  STAGE_TASK,
  acceptance,
  claimStageTask,
  commandResult,
  settleRemainingTasks,
  completeStageTask,
  deployBoardFromPlan,
  experimentTaskId,
  failStageTask,
  publishNote,
  readyTaskFor,
  takePendingMessages,
} from "../src/swarm/team-board-bridge.ts";
import { reassignTask } from "../src/swarm/team-board.ts";
import { resolveDependenciesBySubject } from "../src/swarm/team-board-bridge.ts";
import { isBoardTaskKind } from "../src/swarm/agent-session.ts";
import type { ResearchPlan, ResearchRun } from "../src/swarm/types.ts";

let dir = "";
let store: SwarmStore;

const RUN = { id: "run1", teamId: "team1", sessionId: "sess1", planId: "plan1", planVersion: 1 } as ResearchRun;
const PLAN = {
  id: "plan1",
  teamId: "team1",
  sessionId: "sess1",
  version: 1,
  objective: "小样本分割评测",
  experiments: [
    { id: "e1", title: "基线评测", purpose: "baseline", metrics: ["dice"] },
    { id: "e2", title: "对比评测", purpose: "comparison", dependsOn: ["e1"], metrics: ["dice"] },
  ],
  evidenceCriteria: ["证据可复核"],
} as unknown as ResearchPlan;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "team-bridge-"));
  store = new SwarmStore(dir);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("看板与运行的桥", () => {
  it("按计划部署任务图：需求 → 实验（带 dependsOn）→ 配图 → 成稿 → 投稿校验", () => {
    const board = deployBoardFromPlan(store, RUN, PLAN);
    expect(board.planVersion).toBe(1);
    expect(board.members.map((member) => member.name)).toEqual(Object.values(BOARD_ROLES));
    expect(board.tasks.map((task) => task.id)).toEqual([
      STAGE_TASK.requirements,
      experimentTaskId("e1"),
      experimentTaskId("e2"),
      STAGE_TASK.figures,
      STAGE_TASK.write,
      STAGE_TASK.validate,
    ]);
    expect(board.tasks[1]!.dependencies).toEqual([STAGE_TASK.requirements]);
    expect(board.tasks[2]!.dependencies).toEqual([STAGE_TASK.requirements, experimentTaskId("e1")]);
    expect(board.tasks[1]!.assignee).toBe(BOARD_ROLES.worker);
    expect(board.tasks[2]!.assignee).toBe(BOARD_ROLES.worker);

    const again = deployBoardFromPlan(store, RUN, PLAN);
    expect(again.tasks).toHaveLength(board.tasks.length);
  });

  it("真实科研成员与看板角色、任务负责人使用同一身份", () => {
    const createdAt = "2026-01-01T00:00:00.000Z";
    for (const [index, member] of [
      { id: "main", name: "队长", kind: "main" as const, parentId: null },
      { id: "explorer", name: "explorer", kind: "subagent" as const, parentId: "main" },
      { id: "worker", name: "worker", kind: "subagent" as const, parentId: "main" },
      { id: "validator", name: "validator", kind: "subagent" as const, parentId: "main" },
    ].entries()) {
      store.upsertMember({
        id: member.id,
        teamId: RUN.teamId,
        sessionId: `session-${member.id}`,
        name: member.name,
        description: member.name,
        kind: member.kind,
        parentId: member.parentId,
        resumable: true,
        status: "idle",
        createdAt,
        updatedAt: createdAt,
        vv: { [RUN.teamId]: index + 1 },
      });
    }

    const board = deployBoardFromPlan(store, RUN, PLAN);
    expect(board.members.map((member) => member.name)).toEqual(["队长", "explorer", "worker", "validator"]);
    expect(board.tasks[0]?.assignee).toBe("explorer");
    expect(board.tasks[1]?.assignee).toBe("worker");
    expect(board.tasks[2]?.assignee).toBe("worker");
    expect(board.tasks.find((task) => task.id === STAGE_TASK.figures)?.assignee).toBe("validator");
  });

  it("依赖未就绪不可领取；领取后成员在办并写入消息", () => {
    deployBoardFromPlan(store, RUN, PLAN);
    expect(claimStageTask(store, "team1", experimentTaskId("e1"), "开始基线")).toBeNull();

    const claimed = claimStageTask(store, "team1", STAGE_TASK.requirements, "开始确认口径");
    expect(claimed?.owner).toBe(BOARD_ROLES.explorer);
    expect(claimed?.attemptId).toBeTruthy();
    const board = store.readTeamBoard("team1")!;
    expect(board.tasks[0]!.status).toBe("in_progress");
    expect(board.members.find((member) => member.name === BOARD_ROLES.explorer)!.status).toBe("working");

    const notes = takePendingMessages(store, "team1", "captain", { taskId: STAGE_TASK.requirements, attemptId: claimed!.attemptId });
    expect(notes).toHaveLength(1);
    expect(takePendingMessages(store, "team1", "captain", { taskId: STAGE_TASK.requirements, attemptId: claimed!.attemptId })).toHaveLength(0);
  });

  it("完成经门禁：缺证据被拒，补证据后通过并解锁下一任务", () => {
    deployBoardFromPlan(store, RUN, PLAN);
    const claimed = claimStageTask(store, "team1", STAGE_TASK.requirements, "开始确认口径")!;
    const rejected = completeStageTask(store, "team1", STAGE_TASK.requirements, claimed.attemptId, {
      verdict: "needs_revision",
      acceptanceResults: acceptance([{ criterion: "证据可复核", passed: false }]),
    });
    expect(rejected.ok).toBe(false);
    const afterReject = store.readTeamBoard("team1")!.tasks[0]!;
    expect(afterReject.status).toBe("pending");
    expect(afterReject.findings?.length).toBe(1);

    const recovered = claimStageTask(store, "team1", STAGE_TASK.requirements, "重新确认")!;
    const passed = completeStageTask(store, "team1", STAGE_TASK.requirements, recovered.attemptId, {
      verdict: "pass",
      acceptanceResults: acceptance([{ criterion: "证据可复核", passed: true, evidence: "resources.json" }]),
      output: "资源与口径已确认",
    });
    expect(passed.ok).toBe(true);
    expect(readyTaskFor(store, "team1", BOARD_ROLES.worker)?.id).toBe(experimentTaskId("e1"));
  });

  it("改派后旧代际的结算被丢弃", () => {
    deployBoardFromPlan(store, RUN, PLAN);
    const claimed = claimStageTask(store, "team1", STAGE_TASK.requirements, "开始确认")!;
    const board = store.readTeamBoard("team1")!;
    reassignTask(board, STAGE_TASK.requirements, board.members[2]!, Date.now());
    store.upsertTeamBoard(board);

    const late = completeStageTask(store, "team1", STAGE_TASK.requirements, claimed.attemptId, {
      verdict: "pass",
      output: "旧代际结果",
    });
    expect(late.ok).toBe(false);
    expect(late.reason).toContain("迟到");
  });

  it("失败结算记录真实原因，命令与验收结果按真实值编码", () => {
    deployBoardFromPlan(store, RUN, PLAN);
    const claimed = claimStageTask(store, "team1", experimentTaskId("e1"), "先完成需求");
    expect(claimed).toBeNull();
    const req = claimStageTask(store, "team1", STAGE_TASK.requirements, "开始")!;
    completeStageTask(store, "team1", STAGE_TASK.requirements, req.attemptId, {
      verdict: "pass",
      acceptanceResults: acceptance([{ criterion: "证据可复核", passed: true }]),
    });

    const exp = claimStageTask(store, "team1", experimentTaskId("e1"), "跑基线")!;
    failStageTask(store, "team1", experimentTaskId("e1"), exp.attemptId, "退出码 1：缺依赖");
    const board = store.readTeamBoard("team1")!;
    expect(board.tasks[1]!.status).toBe("pending");
    expect(board.tasks[1]!.output).toContain("退出码 1");
    expect(claimStageTask(store, "team1", experimentTaskId("e1"), "换策略重跑")?.attemptId).toBeTruthy();
    expect(commandResult("python train.py", 0).status).toBe("passed");
    expect(commandResult("python train.py", 1).status).toBe("failed");
  });

  it("成员发出的进度消息写入邮箱并可被队长取用", () => {
    deployBoardFromPlan(store, RUN, PLAN);
    publishNote(store, "team1", BOARD_ROLES.worker, "captain", "基线已开始", { taskId: experimentTaskId("e1") });
    const injected = takePendingMessages(store, "team1", "captain", { taskId: experimentTaskId("e1") });
    expect(injected).toHaveLength(1);
    expect(injected[0]).toContain("基线已开始");
  });
});

describe("依赖映射与任务种类", () => {
  it("按标题把外部依赖对齐到看板任务，未对齐的丢弃且去重", () => {
    const source = [
      { id: "c1", subject: "需求确认" },
      { id: "c2", subject: "基线评测" },
      { id: "c3", subject: "看板没有的任务" },
    ];
    const board = [
      { id: "stage:requirements", subject: "需求确认" },
      { id: "exp:e1", subject: "基线评测" },
    ];
    expect(resolveDependenciesBySubject(source, board, ["c1", "c2", "c3", "c1"])).toEqual([
      "stage:requirements",
      "exp:e1",
    ]);
    expect(resolveDependenciesBySubject(source, board, ["missing"])).toEqual([]);
  });

  it("任务种类只接受白名单，其余按工作记账", () => {
    expect(isBoardTaskKind("implementation")).toBe(true);
    expect(isBoardTaskKind("verification")).toBe(true);
    expect(isBoardTaskKind("unknown-kind")).toBe(false);
    expect(isBoardTaskKind(undefined)).toBe(false);
  });
});

describe("权威推进与终态对齐", () => {
  it("阶段推进可强制领取，依赖未满足时记录违规", () => {
    deployBoardFromPlan(store, RUN, PLAN);
    const forced = claimStageTask(store, "team1", STAGE_TASK.figures, "运行已进入配图阶段", { force: true });
    expect(forced).not.toBeNull();
    const task = store.readTeamBoard("team1")!.tasks.find((item) => item.id === STAGE_TASK.figures)!;
    expect(task.status).toBe("in_progress");
    expect(task.findings?.some((finding) => finding.problem.includes("依赖未完成"))).toBe(true);

    const again = claimStageTask(store, "team1", STAGE_TASK.figures, "阶段重入", { force: true });
    expect(again?.attemptId).toBeTruthy();
    expect(again?.attemptId).not.toBe(forced?.attemptId);
    expect(store.readTeamBoard("team1")!.tasks.find((item) => item.id === STAGE_TASK.figures)!.attempt).toBe(2);
  });

  it("交付时把未收口任务对齐为完成", () => {
    deployBoardFromPlan(store, RUN, PLAN);
    claimStageTask(store, "team1", STAGE_TASK.requirements, "开始")!;
    const settled = settleRemainingTasks(store, "team1", "运行已交付：11 项产物");
    const board = store.readTeamBoard("team1")!;
    expect(settled).toBe(board.tasks.length);
    expect(board.tasks.every((task) => task.status === "completed")).toBe(true);
    expect(settleRemainingTasks(store, "team1", "重复对齐")).toBe(0);
  });
});
