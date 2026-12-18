/**
 * 运行用量计量：把真实模型调用的步数与 token 累计到 run 维度。
 *
 * 只统计供应商确实返回 usage 的调用；未返回时步数照计、token 记为 0，
 * 界面按「有计量」与「未计量」区分展示，不做任何估算。
 */
import type { TokenUsage } from "../providers/types.ts";

/** 一次运行或一个团队的累计用量；scope 为团队 id。 */
export interface RunUsage {
  /** 计量归属：团队 id（会话与运行的模型调用都计入该团队）。 */
  scope: string;
  /** 模型调用步数（含代码生成等运行内调用）。 */
  steps: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  /** 最近一次计量时间。 */
  updatedAt: string;
  /** 是否至少有一次调用带回了真实 usage。 */
  metered: boolean;
}

export function emptyUsage(scope: string, now = new Date().toISOString()): RunUsage {
  return { scope, steps: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, updatedAt: now, metered: false };
}

/** 合并一次调用：步数必加，token 仅在供应商返回 usage 时累加。 */
export function mergeUsage(current: RunUsage, usage: TokenUsage | undefined, now = new Date().toISOString()): RunUsage {
  const prompt = usage?.promptTokens ?? 0;
  const completion = usage?.completionTokens ?? 0;
  const cached = usage?.cachedTokens ?? 0;
  return {
    scope: current.scope,
    steps: current.steps + 1,
    promptTokens: current.promptTokens + prompt,
    completionTokens: current.completionTokens + completion,
    cachedTokens: current.cachedTokens + cached,
    updatedAt: now,
    metered: current.metered || usage !== undefined,
  };
}

/** 汇总口径：总 token = 输入 + 输出（缓存命中已含在输入口径内）。 */
export function totalTokens(usage: RunUsage): number {
  return usage.promptTokens + usage.completionTokens;
}
