import { describe, expect, it } from "vitest";
import {
  auditPaths,
  deriveRepairScope,
  evaluateCompletion,
  haltBoard,
  isQualityKind,
  planFollowUp,
  resolveReviewPolicy,
  resumeBoard,
  validateTaskContract,
  DEFAULT_REVIEW_POLICY,
} from "../src/swarm/team-gates.ts";
import { addTask, claimTask, settleTask, type TeamBoardState } from "../src/swarm/team-board.ts";

const AT = Date.UTC(2026, 8, 21, 6, 0, 0);

describe("质量门禁", () => {
  it("契约校验：需求与审查要目标与验收，验证要可核对的命令，修复要来源任务", () => {
    expect(validateTaskContract({ kind: "requirements" }).missing).toEqual(["objective", "acceptance"]);
    expect(validateTaskContract({ kind: "requirements", objective: "目标", acceptance: ["可复跑"] }).ok).toBe(true);
    expect(validateTaskContract({ kind: "verification" }).missing).toEqual(["verify"]);
    expect(validateTaskContract({ kind: "repair" }).missing).toEqual(["sourceTaskId"]);
    expect(validateTaskContract({ kind: "work" }).ok).toBe(true);
    expect(isQualityKind("review")).toBe(true);
    expect(isQualityKind(undefined)).toBe(false);
  });

  it("完成判定：审查必须 pass，验收与命令必须全部通过，实现要有变更或说明", () => {
    expect(evaluateCompletion({ kind: "review" }, { verdict: "needs_revision" }).ok).toBe(false);
    expect(evaluateCompletion({ kind: "review" }, { verdict: "pass" }).ok).toBe(true);
    expect(
      evaluateCompletion({ kind: "verification" }, { acceptanceResults: [{ criterion: "Dice≥0.85", status: "failed" }] }).reason,
    ).toContain("验收未全部通过");
    expect(evaluateCompletion({ kind: "verification" }, { commandsRun: [{ command: "pytest", status: "failed", exitCode: 1 }] }).ok).toBe(false);
    expect(evaluateCompletion({ kind: "implementation" }, {}).ok).toBe(false);
    expect(evaluateCompletion({ kind: "implementation" }, { changedPaths: ["runtime/src/a.ts"] }).ok).toBe(true);
  });

  it("修复范围从发现问题与要求修复的位置一起推导", () => {
    const scope = deriveRepairScope([
      { id: "SEC-001", severity: "high", file: "src/parser.ts:42", problem: "越界", requiredFix: "修正 runtime/src/parser.ts 与 docs/guide.md" },
      { id: "SEC-002", severity: "low", problem: "无路径", requiredFix: "调整 v0.1.17 版本号" },
    ]);
    expect(scope).toContain("src/parser.ts");
    expect(scope).toContain("runtime/src/parser.ts");
    expect(scope).toContain("docs/guide.md");
    expect(scope.some((item) => item.includes("v0.1.17"))).toBe(false);
  });

  it("路径审计按前缀归类，范围外与未归类分开报", () => {
    const audit = auditPaths(
      ["src/a.ts", "docs/b.md", "runtime/src/c.ts"],
      { inScope: ["src"], outOfScope: ["docs"] },
    );
    expect(audit.inScope).toEqual(["src/a.ts"]);
    expect(audit.outOfScope).toEqual(["docs/b.md"]);
    expect(audit.unclassified).toEqual(["runtime/src/c.ts"]);
  });

  it("循环下一步：高危或 needs_revision 进修复轮，轮次用尽升级人工", () => {
    const repair = planFollowUp({
      id: "t1",
      kind: "review",
      round: 1,
      verdict: "needs_revision",
      findings: [{ id: "F1", severity: "high", problem: "边界", requiredFix: "补边界检查" }],
    });
    expect(repair.action).toBe("repair");
    expect(repair.round).toBe(2);
    expect(repair.sourceFindingIds).toEqual(["F1"]);

    const escalate = planFollowUp({
      id: "t1",
      kind: "review",
      round: DEFAULT_REVIEW_POLICY.codeMaxRounds,
      verdict: "needs_revision",
      findings: [{ id: "F1", severity: "blocker", problem: "崩溃", requiredFix: "修正空指针" }],
    });
    expect(escalate.action).toBe("escalate");

    expect(planFollowUp({ id: "t1", kind: "review", round: 1, verdict: "pass", findings: [] }).action).toBe("done");
    expect(planFollowUp({ id: "t1", kind: "review", round: 1, verdict: "reject" }).action).toBe("escalate");
  });

  it("策略归一化：非法值落回默认", () => {
    const policy = resolveReviewPolicy({ codeMaxRounds: -3, maxRepairAttempts: undefined });
    expect(policy.codeMaxRounds).toBe(DEFAULT_REVIEW_POLICY.codeMaxRounds);
    expect(policy.maxRepairAttempts).toBe(DEFAULT_REVIEW_POLICY.maxRepairAttempts);
  });

  it("暂停把在办任务退回待领取，恢复后重新可领", () => {
    const state: TeamBoardState = {
      teamId: "t",
      name: "t",
      captainSessionId: "s",
      phase: "running",
      taskSeq: 0,
      tasks: [],
      members: [{ id: "m1", name: "阿一", status: "idle", joinedAt: AT }],
      createdAt: AT,
      updatedAt: AT,
    };
    const task = addTask(state, { subject: "实现" }, AT);
    claimTask(state, task.id, state.members[0]!, AT);
    haltBoard(state, AT);
    expect(state.halted).toBe(true);
    expect(state.tasks[0]!.status).toBe("pending");
    expect(state.tasks[0]!.attemptId).toBeUndefined();
    expect(state.tasks[0]!.attempt).toBe(1);

    resumeBoard(state, AT);
    expect(state.halted).toBe(false);
    const again = claimTask(state, task.id, state.members[0]!, AT);
    expect(again.task.attempt).toBe(2);
    settleTask(state, task.id, again.attemptId, { status: "completed" }, AT);
    resumeBoard(state, AT);
    expect(state.tasks[0]!.status).toBe("completed");
  });
});
