import type { Attempt, BlackboardSnapshot } from "./types.ts";

/**
 * 上下文管理：对黑板快照做渐进式压缩。
 *
 * 问题：未压缩的黑板会把全部 tasks / attempts / events 塞进大脑输入，任务一多
 * 就造成上下文压力。本模块提供上下文预算，把「最新 K 条」保留为细节视图，
 * 把更早的 attempts 折叠成结构化摘要（按 role:action 分组计数），把超出的
 * tasks/events 从视图裁剪但仍计入统计，从而既控制 token 又保留关键历史。
 */

export interface ContextBudget {
  /** 保留多少条任务细节 */
  maxTasks: number;
  /** 保留多少条行动细节 */
  maxAttempts: number;
  /** 保留多少条最近事件 */
  maxEvents: number;
  /** 紧凑摘要的最大字符数 */
  maxSummaryChars: number;
}

export const DEFAULT_CONTEXT_BUDGET: ContextBudget = {
  maxTasks: 20,
  maxAttempts: 30,
  maxEvents: 20,
  maxSummaryChars: 1200,
};

/** 把部分预算合并到默认值（缺省字段用默认） */
export function resolveBudget(b?: Partial<ContextBudget>): ContextBudget {
  return {
    maxTasks: b?.maxTasks ?? DEFAULT_CONTEXT_BUDGET.maxTasks,
    maxAttempts: b?.maxAttempts ?? DEFAULT_CONTEXT_BUDGET.maxAttempts,
    maxEvents: b?.maxEvents ?? DEFAULT_CONTEXT_BUDGET.maxEvents,
    maxSummaryChars: b?.maxSummaryChars ?? DEFAULT_CONTEXT_BUDGET.maxSummaryChars,
  };
}

/** 行动压缩结果 */
export interface AttemptCompression {
  /** 保留的最近行动 */
  kept: Attempt[];
  /** 被折叠的旧行动数 */
  retired: number;
  /** 折叠后的一行结构化摘要（如 "explorer:advance×2; worker:submit×3"） */
  compact: string;
}

/**
 * 对行动列表做「保新折叠旧」压缩：
 * 只保留最近 keep 条，把更早的按 role:action 分组计数，输出紧凑字符串。
 */
export function compressAttempts(attempts: Attempt[], keep: number): AttemptCompression {
  if (attempts.length <= keep) {
    return { kept: attempts, retired: 0, compact: "" };
  }
  const kept = attempts.slice(-keep);
  const retired = attempts.slice(0, attempts.length - keep);
  const counts = new Map<string, number>();
  for (const a of retired) {
    const key = `${a.role}:${a.action}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const compact = [...counts.entries()]
    .map(([key, n]) => (n > 1 ? `${key}×${n}` : key))
    .join("; ");
  return { kept, retired: retired.length, compact };
}

/** 上下文摘要（供 stageContext / 展示） */
export interface ContextSummary {
  taskCount: number;
  attemptCount: number;
  eventCount: number;
  retainedTasks: number;
  retainedAttempts: number;
  retainedEvents: number;
  retiredTasks: number;
  retiredAttempts: number;
  retiredEvents: number;
  compressedAttempts: number;
  compact: string;
}

/** 压缩后的上下文：视图（bounded）+ 摘要 */
export interface PreparedContext {
  view: BlackboardSnapshot;
  summary: ContextSummary;
}

function truncateText(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) : s;
}

/**
 * 准备供大脑使用的前置上下文：
 * 对快照应用预算，返回裁剪后的视图 + 渐进压缩摘要。
 */
export function prepareContext(
  snapshot: BlackboardSnapshot,
  budget?: Partial<ContextBudget>,
): PreparedContext {
  const b = resolveBudget(budget);

  const tasks = snapshot.tasks.slice(-b.maxTasks);
  const retiredTasks = snapshot.tasks.length - tasks.length;

  const attemptComp = compressAttempts(snapshot.attempts, b.maxAttempts);

  const events = snapshot.recentEvents.slice(-b.maxEvents);
  const retiredEvents = snapshot.recentEvents.length - events.length;

  const view: BlackboardSnapshot = {
    knowledge: snapshot.knowledge,
    tasks,
    attempts: attemptComp.kept,
    recentEvents: events,
  };

  const compact = truncateText(
    [
      `tasks=${tasks.length}${retiredTasks > 0 ? `(+${retiredTasks} retired)` : ""}`,
      `attempts=${attemptComp.kept.length}${attemptComp.retired > 0 ? `(+${attemptComp.retired} retired)` : ""}`,
      ...(attemptComp.compact ? [`old ${attemptComp.compact}`] : []),
      `events=${events.length}${retiredEvents > 0 ? `(+${retiredEvents} retired)` : ""}`,
    ].join("; "),
    b.maxSummaryChars,
  );

  const summary: ContextSummary = {
    taskCount: snapshot.tasks.length,
    attemptCount: snapshot.attempts.length,
    eventCount: snapshot.recentEvents.length,
    retainedTasks: tasks.length,
    retainedAttempts: attemptComp.kept.length,
    retainedEvents: events.length,
    retiredTasks,
    retiredAttempts: attemptComp.retired,
    retiredEvents,
    compressedAttempts: attemptComp.retired,
    compact,
  };

  return { view, summary };
}

export default prepareContext;
