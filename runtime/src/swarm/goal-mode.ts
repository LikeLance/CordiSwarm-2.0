import type { GoalModeDecision, TaskStatus } from "./types.ts";

/**
 * 目标模式：区分「语义完成」与「资源硬限」两种停止。
 *
 * 现有状态机已经通过 validator 的 approve / invalidate 判定了任务终态，
 * 但缺一个显式判定：**为什么停止**。Goal Mode 把「质量门通过（semanticCompletion）」
 * 与「轮次耗尽/无效化（hardLimitReached）」拆开，供协调层与外部审计使用。
 */

export interface GoalModeInput {
  status: TaskStatus;
  score: number;
  rounds: number;
  roundsMax: number;
  scoreThreshold: number;
}

/** 判定目标模式：continue / complete / blocked */
export function evaluateGoalMode(input: GoalModeInput): GoalModeDecision {
  const semanticCompletion = input.status === "approved";
  const hardByInvalidated = input.status === "invalidated";
  const hardByRounds = input.rounds >= input.roundsMax;
  const hardLimitReached = hardByInvalidated || hardByRounds;

  if (semanticCompletion) {
    return {
      kind: "complete",
      reason: `语义完成：质量门通过（得分 ${input.score.toFixed(2)}，阈值 ${input.scoreThreshold}）`,
      semanticCompletion: true,
      hardLimitReached: false,
    };
  }

  if (hardLimitReached) {
    const kind = hardByInvalidated ? "invalidated" : "rounds";
    return {
      kind: "blocked",
      reason:
        kind === "invalidated"
          ? `资源硬限：任务被无效化（rounds=${input.rounds}/${input.roundsMax}）`
          : `资源硬限：轮次耗尽（rounds=${input.rounds}/${input.roundsMax}）`,
      semanticCompletion: false,
      hardLimitReached: true,
      hardLimitKind: kind,
    };
  }

  return {
    kind: "continue",
    reason: `继续：质量门未通过且未达硬限（rounds=${input.rounds}/${input.roundsMax}）`,
    semanticCompletion: false,
    hardLimitReached: false,
  };
}

export default evaluateGoalMode;
