/**
 * 质量门禁规则（纯函数，不做 I/O）。
 *
 * 复刻 dsh-agent-teams 的门禁语义：任务契约校验、完成判定（结论与证据）、
 * 变更路径与范围的审计、修复轮的范围推导、循环轮次上限与人工接管。
 */
import {
  isTerminal,
  taskKindOf,
  type BoardAcceptanceResult,
  type BoardCommandResult,
  type BoardFinding,
  type BoardTask,
  type BoardTaskKind,
  type TeamBoardState,
} from "./team-board.ts";

export const TASK_KINDS: readonly BoardTaskKind[] = [
  "requirements",
  "implementation",
  "verification",
  "review",
  "repair",
  "integration",
  "work",
];

/** 需要结构化结论与证据的质检类任务。 */
const QUALITY_KINDS: readonly BoardTaskKind[] = ["requirements", "verification", "review", "repair"];

/** 修复/审查循环的策略上限。 */
export interface ReviewPolicy {
  requirementsMinRounds: number;
  requirementsMaxRounds: number;
  codeMaxRounds: number;
  maxRepairAttempts: number;
}

export const DEFAULT_REVIEW_POLICY: ReviewPolicy = {
  requirementsMinRounds: 1,
  requirementsMaxRounds: 3,
  codeMaxRounds: 3,
  maxRepairAttempts: 2,
};

/** 归一化策略：缺省值与非法值都落回默认。 */
export function resolveReviewPolicy(policy: Partial<ReviewPolicy> | undefined): ReviewPolicy {
  const pick = (value: number | undefined, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
  return {
    requirementsMinRounds: pick(policy?.requirementsMinRounds, DEFAULT_REVIEW_POLICY.requirementsMinRounds),
    requirementsMaxRounds: pick(policy?.requirementsMaxRounds, DEFAULT_REVIEW_POLICY.requirementsMaxRounds),
    codeMaxRounds: pick(policy?.codeMaxRounds, DEFAULT_REVIEW_POLICY.codeMaxRounds),
    maxRepairAttempts: pick(policy?.maxRepairAttempts, DEFAULT_REVIEW_POLICY.maxRepairAttempts),
  };
}

/** 是否质检类任务。 */
export function isQualityKind(kind: BoardTaskKind | undefined): boolean {
  return QUALITY_KINDS.includes(taskKindOf(kind));
}

/** 建任务时的契约校验：缺什么就报什么。 */
export function validateTaskContract(task: Pick<BoardTask, "kind" | "objective" | "acceptance" | "verify" | "sourceTaskId">): {
  ok: boolean;
  missing: string[];
} {
  const kind = taskKindOf(task.kind);
  const missing: string[] = [];
  const has = (value: string[] | undefined): boolean => Array.isArray(value) && value.filter((item) => item.trim() !== "").length > 0;
  if (kind === "requirements" || kind === "review") {
    if (typeof task.objective !== "string" || task.objective.trim() === "") missing.push("objective");
    if (!has(task.acceptance)) missing.push("acceptance");
  }
  if (kind === "verification" && !has(task.verify) && !has(task.acceptance)) missing.push("verify");
  if (kind === "repair" && (typeof task.sourceTaskId !== "string" || task.sourceTaskId.trim() === "")) missing.push("sourceTaskId");
  return { ok: missing.length === 0, missing };
}

/** 完成时提交的证据。 */
export interface CompletionUpdate {
  verdict?: BoardTask["verdict"];
  acceptanceResults?: BoardAcceptanceResult[];
  commandsRun?: BoardCommandResult[];
  findings?: BoardFinding[];
  changedPaths?: string[];
  output?: string;
}

/**
 * 完成判定：
 * - 需求与审查类必须给出 pass 结论；
 * - 验收结果必须逐条通过；命令结果不得有失败；
 * - 实现/集成类必须给出变更或交付物说明。
 */
export function evaluateCompletion(
  task: Pick<BoardTask, "kind" | "round">,
  update: CompletionUpdate,
): { ok: boolean; reason?: string } {
  const kind = taskKindOf(task.kind);
  if (kind === "requirements" || kind === "review") {
    if (update.verdict !== "pass") {
      return { ok: false, reason: `${kind} 任务只有结论为 pass 才能完成（当前 ${update.verdict ?? "未给出"}）` };
    }
  }
  const failedAcceptance = (update.acceptanceResults ?? []).filter((item) => item.status !== "passed");
  if (failedAcceptance.length > 0) {
    return { ok: false, reason: `验收未全部通过：${failedAcceptance.map((item) => item.criterion).join("、")}` };
  }
  const failedCommands = (update.commandsRun ?? []).filter((item) => item.status !== "passed");
  if (failedCommands.length > 0) {
    return { ok: false, reason: `命令未全部通过：${failedCommands.map((item) => item.command).join("、")}` };
  }
  if (kind === "implementation" || kind === "integration") {
    const changed = (update.changedPaths ?? []).filter((item) => item.trim() !== "");
    if (changed.length === 0 && (update.output ?? "").trim() === "") {
      return { ok: false, reason: `${kind} 任务需要给出变更路径或交付说明` };
    }
  }
  return { ok: true };
}

/** 可参与修复范围推导的路径形态：斜杠路径与常见代码/文档扩展名，容忍 `:line` 后缀。 */
const REPAIR_PATH_PATTERN = /(?:[\w./-]*\/[\w.-]+|\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|vue|md|json|ya?ml|toml|ini|cfg|txt|csv))\b(?::\d+)?/g;

/** 从发现项推导修复轮范围：观察位置与要求修复的位置都要覆盖。 */
export function deriveRepairScope(findings: readonly BoardFinding[] | undefined): string[] {
  const paths = new Set<string>();
  for (const finding of findings ?? []) {
    for (const source of [finding.file, finding.requiredFix]) {
      if (typeof source !== "string" || source === "") continue;
      for (const match of source.match(REPAIR_PATH_PATTERN) ?? []) {
        paths.add(match.replace(/:\d+$/, "").replace(/^\.\//, ""));
      }
    }
  }
  return [...paths];
}

/** 变更路径与任务范围的比对：范围内、范围外、以及越界项。 */
export function auditPaths(
  changedPaths: readonly string[],
  scope: { inScope?: readonly string[]; outOfScope?: readonly string[] } = {},
): { inScope: string[]; outOfScope: string[]; unclassified: string[] } {
  const normalize = (value: string): string => value.trim().replace(/^\.\//, "").replace(/\\/g, "/");
  const inScope = (scope.inScope ?? []).map(normalize).filter(Boolean);
  const outOfScope = (scope.outOfScope ?? []).map(normalize).filter(Boolean);
  const inside: string[] = [];
  const outside: string[] = [];
  const unclassified: string[] = [];
  for (const raw of changedPaths) {
    const path = normalize(raw);
    if (path === "") continue;
    if (outOfScope.some((pattern) => path === pattern || path.startsWith(`${pattern.replace(/\/$/, "")}/`))) {
      outside.push(path);
      continue;
    }
    if (inScope.some((pattern) => path === pattern || path.startsWith(`${pattern.replace(/\/$/, "")}/`))) inside.push(path);
    else unclassified.push(path);
  }
  return { inScope: inside, outOfScope: outside, unclassified };
}

/** 修复后的下一步动作。 */
export interface FollowUpDecision {
  action: "done" | "repair" | "review" | "escalate";
  round: number;
  reason: string;
  sourceFindingIds: string[];
}

/**
 * 决定循环下一步：
 * - 结论 pass 且无未解决的高危发现 → done；
 * - 有 blocker/high 或 needs_revision → 修复轮（轮次用尽则升级人工）；
 * - reject → 直接升级人工。
 */
export function planFollowUp(
  task: Pick<BoardTask, "kind" | "round" | "verdict" | "findings" | "id">,
  policy: ReviewPolicy = DEFAULT_REVIEW_POLICY,
): FollowUpDecision {
  const kind = taskKindOf(task.kind);
  const round = task.round ?? 1;
  const open = (task.findings ?? []).filter((finding) => finding.resolved !== true);
  const severe = open.filter((finding) => finding.severity === "blocker" || finding.severity === "high");
  const limit = kind === "requirements" ? policy.requirementsMaxRounds : policy.codeMaxRounds;
  if (task.verdict === "reject") {
    return { action: "escalate", round, reason: "结论为 reject，交人工处理", sourceFindingIds: open.map((item) => item.id) };
  }
  if (severe.length > 0 || task.verdict === "needs_revision") {
    if (round >= limit) {
      return {
        action: "escalate",
        round,
        reason: `第 ${round} 轮仍有 ${severe.length} 条未解决的高危发现，已达轮次上限 ${limit}`,
        sourceFindingIds: severe.map((item) => item.id),
      };
    }
    return {
      action: "repair",
      round: round + 1,
      reason: `${severe.length > 0 ? `${severe.length} 条高危发现` : "结论为 needs_revision"}，进入第 ${round + 1} 轮修复`,
      sourceFindingIds: severe.map((item) => item.id),
    };
  }
  if (open.length > 0) {
    if (round >= limit) {
      return { action: "escalate", round, reason: `第 ${round} 轮仍有 ${open.length} 条未解决发现，已达上限`, sourceFindingIds: open.map((item) => item.id) };
    }
    return { action: "review", round: round + 1, reason: `${open.length} 条未解决发现，进入复审`, sourceFindingIds: open.map((item) => item.id) };
  }
  return { action: "done", round, reason: "无未解决发现", sourceFindingIds: [] };
}

/** 暂停：把在办任务退回待领取，保留代际计数；成员保持可用。 */
export function haltBoard(board: TeamBoardState, now = Date.now()): TeamBoardState {
  board.halted = true;
  board.haltedAt = now;
  for (const task of board.tasks) {
    if (task.status === "claimed" || task.status === "in_progress") {
      task.status = "pending";
      task.attemptId = undefined;
      task.updatedAt = now;
    }
  }
  board.updatedAt = now;
  return board;
}

/** 恢复：解除暂停，未完成且未终态的任务回到可领取状态。 */
export function resumeBoard(board: TeamBoardState, now = Date.now()): TeamBoardState {
  board.halted = false;
  board.haltedAt = undefined;
  for (const task of board.tasks) {
    if (isTerminal(task.status)) continue;
    if (task.status !== "pending") {
      task.status = "pending";
      task.attemptId = undefined;
      task.updatedAt = now;
    }
  }
  board.updatedAt = now;
  return board;
}
