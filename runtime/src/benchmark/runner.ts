/** Benchmark 执行：逐题经 RPC 调用真实模型、判分、落盘与断点续跑。 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveWithin } from "../shared/path-containment.ts";
import { loadDataset, type BenchmarkItem } from "./dataset.ts";
import { buildMessages, type BenchmarkMessage } from "./prompt.ts";
import { scoreItem } from "./scoring.ts";
import { summarize, type BenchmarkRow, type BenchmarkSummary, type SamplingRecord } from "./metrics.ts";

/** 一次模型调用的真实结果，由调用方经 RPC 适配。 */
export interface ChatOutcome {
  ok: boolean;
  content: string;
  /** RPC 返回的真实延迟（毫秒）。 */
  latencyMs: number;
  model: string;
  provider: string;
  error?: string;
  /** 服务端返回的停止原因；拿不到时不存在。 */
  finishReason?: string;
  /** 真实用量：提示与生成 token 数。 */
  promptTokens?: number;
  completionTokens?: number;
  /** 本次回答是否触顶截断。 */
  truncated?: boolean;
  /** 本轮真实模型调用次数。 */
  calls?: number;
}

/** 跑一轮评测的入参。 */
export interface RunBenchmarkInput {
  datasetPath: string;
  outDir: string;
  /** 只评测数据集前 N 题；断点续跑时该窗口内已完成的题跳过。 */
  limit?: number;
  concurrency?: number;
  /** 真实模型调用：CLI 传 llm.chat RPC，测试传假 RPC。 */
  chat(messages: BenchmarkMessage[]): Promise<ChatOutcome>;
  /** 变体标识与真实采样参数；写入每行与汇总。 */
  variant?: string;
  sampling?: SamplingRecord;
  now?: () => number;
}

/** 跑一轮评测的结果。 */
export interface RunBenchmarkResult {
  summary: BenchmarkSummary;
  /** results.jsonl 的全量行。 */
  rows: BenchmarkRow[];
  /** 本轮新评测题数。 */
  evaluated: number;
  /** 断点续跑跳过的题数。 */
  skipped: number;
  /** 数据集题目总数（截断前）。 */
  datasetSize: number;
  files: string[];
}

export const RESULTS_FILE = "results.jsonl";
export const SUMMARY_FILE = "summary.json";

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** 读取已有结果行；崩溃残留的半行忽略，同 id 以最后一次为准。 */
export function readResultRows(outDir: string): BenchmarkRow[] {
  const file = resolveWithin(outDir, RESULTS_FILE);
  if (!existsSync(file)) return [];
  const byId = new Map<string, BenchmarkRow>();
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
    const row = parsed as BenchmarkRow;
    if (typeof row.id !== "string" || row.id.length === 0) continue;
    byId.set(row.id, row);
  }
  return [...byId.values()];
}

/** 读取已有 summary.json；不存在或损坏返回 undefined。 */
export function readSummary(outDir: string): BenchmarkSummary | undefined {
  const file = resolveWithin(outDir, SUMMARY_FILE);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as BenchmarkSummary;
    return typeof parsed === "object" && parsed !== null ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 跑一轮评测：已存在于 results.jsonl 的 id 不重复请求，
 * 每题成功或失败都立即追加一行，中途失败保留已完成部分。
 */
export async function runBenchmark(input: RunBenchmarkInput): Promise<RunBenchmarkResult> {
  const now = input.now ?? ((): number => Date.now());
  const startedAt = new Date(now()).toISOString();
  const dataset = loadDataset(input.datasetPath);
  const limit = input.limit === undefined ? dataset.items.length : Math.max(0, Math.floor(input.limit));
  const window = dataset.items.slice(0, limit);
  mkdirSync(input.outDir, { recursive: true });
  const resultsPath = resolveWithin(input.outDir, RESULTS_FILE);
  const previous = readSummary(input.outDir);
  const seen = new Set(readResultRows(input.outDir).map((row) => row.id));
  const pending = window.filter((item) => !seen.has(item.id));
  let model = previous?.model ?? "unknown";
  let provider = previous?.provider ?? "unknown";

  const evaluate = async (item: BenchmarkItem): Promise<void> => {
    const start = now();
    let outcome: ChatOutcome;
    try {
      outcome = await input.chat(buildMessages(item));
    } catch (error) {
      outcome = {
        ok: false,
        content: "",
        latencyMs: 0,
        model: "",
        provider: "",
        error: error instanceof Error ? error.message : String(error),
      };
    }
    const elapsed = now() - start;
    const latencyMs = Number.isFinite(outcome.latencyMs) && outcome.latencyMs > 0 ? outcome.latencyMs : elapsed;
    if (outcome.model.length > 0) model = outcome.model;
    if (outcome.provider.length > 0) provider = outcome.provider;
    const scored = scoreItem(item, outcome.content);
    const row: BenchmarkRow = {
      id: item.id,
      question: item.question,
      expected: scored.expected,
      predicted: scored.predicted,
      correct: outcome.ok === true && scored.correct,
      latencyMs: round1(latencyMs),
      rawResponse: outcome.content,
      ...(outcome.ok === true ? {} : { error: outcome.error ?? "模型调用失败" }),
      ...(input.variant === undefined ? {} : { variant: input.variant }),
      ...(input.sampling === undefined ? {} : { sampling: input.sampling }),
      ...(outcome.truncated === undefined ? {} : { truncated: outcome.truncated }),
      ...(outcome.finishReason === undefined || outcome.finishReason === "" ? {} : { finishReason: outcome.finishReason }),
      ...(outcome.promptTokens === undefined ? {} : { promptTokens: outcome.promptTokens }),
      ...(outcome.completionTokens === undefined ? {} : { completionTokens: outcome.completionTokens }),
      ...(outcome.calls === undefined ? {} : { calls: outcome.calls }),
    };
    appendFileSync(resultsPath, JSON.stringify(row) + "\n", "utf8");
  };

  const concurrency = Math.max(1, Math.floor(input.concurrency ?? 1) || 1);
  const workers = Math.max(1, Math.min(concurrency, pending.length));
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= pending.length) return;
      await evaluate(pending[index] as BenchmarkItem);
    }
  };
  await Promise.all(Array.from({ length: workers }, () => worker()));

  const rows = readResultRows(input.outDir);
  const summary = summarize(rows, {
    dataset: input.datasetPath,
    model,
    provider,
    startedAt,
    finishedAt: new Date(now()).toISOString(),
    ...(input.variant === undefined ? {} : { variant: input.variant }),
    ...(input.sampling === undefined ? {} : { sampling: input.sampling }),
  });
  writeFileSync(path.join(input.outDir, SUMMARY_FILE), JSON.stringify(summary, null, 2) + "\n", "utf8");
  return {
    summary,
    rows,
    evaluated: pending.length,
    skipped: window.length - pending.length,
    datasetSize: dataset.items.length,
    files: dataset.files,
  };
}
