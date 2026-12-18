/**
 * 运行预算：显式限制单次运行的模型调用步数与 token，超限即暂停并把决定权交回队长。
 *
 * 计量沿用 `run-usage.json`（按团队累计），因此预算对「会话轮次 + 运行内代码生成」同时生效。
 */
import type { RunUsage } from "./run-metrics.ts";

/** 运行预算上限；缺省字段表示该维度不限制。 */
export interface RunBudget {
  maxSteps?: number;
  maxTokens?: number;
}

/** 保护性默认预算：足够完成常规科研运行，同时拦住失控循环。 */
export const DEFAULT_BUDGET: RunBudget = { maxSteps: 240, maxTokens: 4_000_000 };

export interface BudgetState {
  /** 生效上限（含默认值）。 */
  budget: RunBudget;
  spentSteps: number;
  spentTokens: number;
  maxSteps: number;
  maxTokens: number;
  exceeded: boolean;
  /** 超限原因；未超限时为空串。 */
  reason: string;
}

/** 解析生效预算：运行上的显式设置优先，缺省维度回落到保护性默认值。 */
export function resolveBudget(budget: RunBudget | undefined): RunBudget {
  return {
    maxSteps: budget?.maxSteps ?? DEFAULT_BUDGET.maxSteps,
    maxTokens: budget?.maxTokens ?? DEFAULT_BUDGET.maxTokens,
  };
}

/** 计算预算状态：任一维度超限即视为超限，并给出可读原因。 */
export function evaluateBudget(
  usage: Pick<RunUsage, "steps" | "promptTokens" | "completionTokens"> | undefined,
  budget: RunBudget | undefined,
): BudgetState {
  const effective = resolveBudget(budget);
  const spentSteps = usage?.steps ?? 0;
  const spentTokens = (usage?.promptTokens ?? 0) + (usage?.completionTokens ?? 0);
  const maxSteps = effective.maxSteps ?? Number.POSITIVE_INFINITY;
  const maxTokens = effective.maxTokens ?? Number.POSITIVE_INFINITY;

  const stepExceeded = spentSteps >= maxSteps;
  const tokenExceeded = spentTokens >= maxTokens;
  const reason = stepExceeded
    ? `模型调用步数已达上限（${spentSteps}/${maxSteps}）`
    : tokenExceeded
      ? `token 用量已达上限（${spentTokens}/${maxTokens}）`
      : "";

  return {
    budget: effective,
    spentSteps,
    spentTokens,
    maxSteps: effective.maxSteps ?? 0,
    maxTokens: effective.maxTokens ?? 0,
    exceeded: stepExceeded || tokenExceeded,
    reason,
  };
}

/** 预算一句话文案：`9/240 步 · 12000/4000000 tokens`。 */
export function formatBudget(state: BudgetState): string {
  return `${state.spentSteps}/${state.maxSteps} 步 · ${state.spentTokens}/${state.maxTokens} tokens`;
}
