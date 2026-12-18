/** Benchmark 指标汇总：准确率与延迟分位。 */

import { SCORING_RULE } from "./scoring.ts";

/** 一次评测实际使用的采样参数。 */
export type SamplingRecord = Record<string, number | string | boolean>;

/** results.jsonl 的一行：一次真实模型评测。 */
export interface BenchmarkRow {
  id: string;
  question: string;
  expected: string;
  predicted: string;
  correct: boolean;
  /** 该次请求的真实延迟（毫秒）。 */
  latencyMs: number;
  /** 模型原始输出。 */
  rawResponse: string;
  /** 失败原因；成功时不存在。 */
  error?: string;
  /** 变体标识：b0 直连 / b1 RPC / b2 Agent harness。 */
  variant?: string;
  /** 该变体实际发送的采样参数。 */
  sampling?: SamplingRecord;
  /** 本次回答是否触顶截断。 */
  truncated?: boolean;
  /** 服务端返回的停止原因。 */
  finishReason?: string;
  /** 真实用量：提示与生成 token 数。 */
  promptTokens?: number;
  completionTokens?: number;
  /** 本轮真实模型调用次数。 */
  calls?: number;
}

/** summary.json：一次评测的汇总。 */
export interface BenchmarkSummary {
  dataset: string;
  model: string;
  provider: string;
  total: number;
  correct: number;
  accuracy: number;
  errors: number;
  /** 触顶截断的题数。 */
  truncated: number;
  avgLatencyMs: number;
  p50: number;
  p95: number;
  startedAt: string;
  finishedAt: string;
  scoring: string;
  /** 变体标识。 */
  variant?: string;
  /** 该变体实际发送的采样参数。 */
  sampling?: SamplingRecord;
}

/** 汇总输入：不随结果行变化的部分。 */
export interface SummaryMeta {
  dataset: string;
  model: string;
  provider: string;
  startedAt: string;
  finishedAt: string;
  variant?: string;
  sampling?: SamplingRecord;
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** 线性插值分位；空数组返回 0。 */
export function percentile(sortedValues: number[], p: number): number {
  const count = sortedValues.length;
  if (count === 0) return 0;
  if (count === 1) return round(sortedValues[0] ?? 0, 1);
  const position = (count - 1) * Math.min(1, Math.max(0, p));
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const low = sortedValues[lower] ?? 0;
  const high = sortedValues[upper] ?? low;
  return round(lower === upper ? low : low + (high - low) * (position - lower), 1);
}

/** 延迟统计口径：成功的模型请求。 */
function successfulLatencies(rows: BenchmarkRow[]): number[] {
  return rows
    .filter((row) => row.error === undefined && Number.isFinite(row.latencyMs) && row.latencyMs > 0)
    .map((row) => row.latencyMs)
    .sort((a, b) => a - b);
}

/** 由结果行重新汇总；失败题计入 total 与 errors，不计为正确。 */
export function summarize(rows: BenchmarkRow[], meta: SummaryMeta): BenchmarkSummary {
  const total = rows.length;
  const correct = rows.filter((row) => row.correct === true).length;
  const latencies = successfulLatencies(rows);
  const sum = latencies.reduce((acc, value) => acc + value, 0);
  return {
    dataset: meta.dataset,
    model: meta.model,
    provider: meta.provider,
    total,
    correct,
    accuracy: total === 0 ? 0 : round(correct / total, 4),
    errors: rows.filter((row) => row.error !== undefined).length,
    truncated: rows.filter((row) => row.truncated === true).length,
    avgLatencyMs: latencies.length === 0 ? 0 : round(sum / latencies.length, 1),
    p50: percentile(latencies, 0.5),
    p95: percentile(latencies, 0.95),
    startedAt: meta.startedAt,
    finishedAt: meta.finishedAt,
    scoring: SCORING_RULE,
    ...(meta.variant === undefined ? {} : { variant: meta.variant }),
    ...(meta.sampling === undefined ? {} : { sampling: meta.sampling }),
  };
}
