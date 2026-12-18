/**
 * 运行摘要投影：把一次科研运行与它的团队看板折叠成界面直接可用的分组视图。
 *
 * 阶段分组以看板任务 id 前缀为准（需求 / 实验 / 配图 / 成稿 / 校验 / 其他），
 * 计量取真实累计值（未计量时由 metered 标记），不外发内部标识与原文。
 */
import { evaluateBudget, formatBudget, type BudgetState, type RunBudget } from "./run-budget.ts";
import { STAGE_TASK, experimentTaskId } from "./team-board-bridge.ts";
import type { BoardTask, TeamBoardState } from "./team-board.ts";
import type { RunUsage } from "./run-metrics.ts";
import { totalTokens } from "./run-metrics.ts";

/** 阶段在界面上的状态。 */
export type RunStageState = "done" | "active" | "pending";

export interface RunSummaryTask {
  id: string;
  subject: string;
  kind: string;
  state: string;
  assignee: string;
  dependencies: number;
  attempt: number;
  /** 未通过门禁/失败留下的一线原因，最多一条。 */
  note: string;
}

export interface RunSummaryStage {
  id: string;
  label: string;
  state: RunStageState;
  done: number;
  total: number;
  tasks: RunSummaryTask[];
}

export interface RunSummary {
  teamId: string;
  sessionId: string;
  runId: string;
  /** 运行版本：控制指令（停止/暂停）必须携带，防止覆盖他人修改。 */
  version: number;
  title: string;
  status: string;
  stage: string;
  activeOperation: string;
  submissionReady: boolean;
  progress: { completed: number; total: number; unit: string };
  usage: {
    steps: number;
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
    totalTokens: number;
    metered: boolean;
  };
  artifacts: number;
  subagents: { working: number; total: number };
  budget: BudgetState & { label: string };
  stages: RunSummaryStage[];
  updatedAt: string;
}

const STAGE_LABELS: Array<{ id: string; label: string }> = [
  { id: "requirements", label: "需求确认" },
  { id: "experiment", label: "实验" },
  { id: "figures", label: "配图" },
  { id: "write", label: "成稿" },
  { id: "validate", label: "校验" },
  { id: "other", label: "其他任务" },
];

/** 任务归属的阶段：按看板 id 前缀判定。 */
export function stageKeyOf(taskId: string): string {
  if (taskId === STAGE_TASK.requirements) return "requirements";
  if (taskId.startsWith("exp:")) return "experiment";
  if (taskId === STAGE_TASK.figures) return "figures";
  if (taskId === STAGE_TASK.write) return "write";
  if (taskId === STAGE_TASK.validate) return "validate";
  return "other";
}

function taskState(task: BoardTask): string {
  if (task.status === "completed") return "completed";
  if (task.status === "claimed" || task.status === "in_progress") return "running";
  if (task.status === "failed") return "failed";
  if (task.status === "cancelled") return "cancelled";
  return "open";
}

function stageState(tasks: readonly BoardTask[]): RunStageState {
  if (tasks.length === 0) return "pending";
  if (tasks.every((task) => task.status === "completed")) return "done";
  if (tasks.some((task) => task.status === "claimed" || task.status === "in_progress")) return "active";
  return "pending";
}

/** 把看板任务折叠成阶段分组；空阶段不出现在结果里。 */
export function groupBoardStages(board: TeamBoardState): RunSummaryStage[] {
  return STAGE_LABELS.flatMap((stage) => {
    const tasks = board.tasks.filter((task) => stageKeyOf(task.id) === stage.id);
    if (tasks.length === 0) return [];
    return [
      {
        id: stage.id,
        label: stage.label,
        state: stageState(tasks),
        done: tasks.filter((task) => task.status === "completed").length,
        total: tasks.length,
        tasks: tasks.map((task) => ({
          id: task.id,
          subject: task.subject,
          kind: task.kind ?? "work",
          state: taskState(task),
          assignee: task.assignee ?? "",
          dependencies: task.dependencies.length,
          attempt: task.attempt,
          note: (task.findings ?? []).at(-1)?.problem ?? "",
        })),
      },
    ];
  });
}

/** 组装运行摘要；board 缺失时阶段为空数组，界面按空态处理。 */
export function buildRunSummary(input: {
  teamId: string;
  sessionId: string;
  runId: string;
  version: number;
  title: string;
  status: string;
  stage: string;
  activeOperation: string;
  submissionReady: boolean;
  progress: { completed: number; total: number; unit: string };
  usage: RunUsage;
  artifacts: number;
  subagents: { working: number; total: number };
  budget?: RunBudget;
  board: TeamBoardState | null;
  updatedAt: string;
}): RunSummary {
  return {
    teamId: input.teamId,
    sessionId: input.sessionId,
    runId: input.runId,
    version: input.version,
    title: input.title,
    status: input.status,
    stage: input.stage,
    activeOperation: input.activeOperation,
    submissionReady: input.submissionReady,
    progress: input.progress,
    usage: {
      steps: input.usage.steps,
      promptTokens: input.usage.promptTokens,
      completionTokens: input.usage.completionTokens,
      cachedTokens: input.usage.cachedTokens,
      totalTokens: totalTokens(input.usage),
      metered: input.usage.metered,
    },
    artifacts: input.artifacts,
    subagents: input.subagents,
    budget: (() => {
      const state = evaluateBudget(input.usage, input.budget);
      return { ...state, label: formatBudget(state) };
    })(),
    stages: input.board === null ? [] : groupBoardStages(input.board),
    updatedAt: input.updatedAt,
  };
}

/** 实验任务的看板 id（供上层按实验定位任务）。 */
export { experimentTaskId };
