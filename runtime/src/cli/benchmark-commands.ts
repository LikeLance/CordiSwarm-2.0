/** CLI 分组 benchmark：真实评测执行、变体对照与结果重算。 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { RuntimeRpcClient } from "../shared/rpc-client.ts";
import type { BenchmarkSummary, SamplingRecord } from "../benchmark/metrics.ts";
import { summarize } from "../benchmark/metrics.ts";
import { readSummary, readResultRows, runBenchmark, type ChatOutcome, type RunBenchmarkResult } from "../benchmark/runner.ts";
import type { BenchmarkMessage } from "../benchmark/prompt.ts";
import { countTokens, directChat, metricsUrlOf, readFinishReasons, subtractCounts, type DirectApi, type FinishReasonCounts } from "../benchmark/direct.ts";
import { runAgentTurn } from "../benchmark/agent-turn.ts";
import { loadIfevalItems, runIfeval, verifyIfeval, type IfevalRow } from "../benchmark/ifeval.ts";
import { hasClosedThink } from "../benchmark/scoring.ts";
import type { CliContext } from "./cli-context.ts";

/** 评测请求超时：真实模型作答远长于交互命令的默认 30s。 */
const CHAT_TIMEOUT_MS = 1_800_000;

/** 变体标识：b0 直连基线、b1 RPC llm.chat、b2 完整 Agent harness。 */
export type BenchmarkVariant = "b0" | "b1" | "b2";

const DEFAULT_BASE_URL = "http://127.0.0.1:30000/v1";
const DEFAULT_MODEL = "spark25";
const DEFAULT_VERIFIER_DIR = "/tmp/ifeval_verifier";
const DEFAULT_PYTHON_PATH = "/tmp/ifevalsite";
const DEFAULT_NLTK_DATA = "/tmp/nltk_data";

/** llm.chat RPC 返回体。 */
interface ChatRpcResult {
  ok?: boolean;
  content?: string;
  latencyMs?: number;
  model?: string;
  provider?: string;
  error?: string;
  finishReason?: string;
}

const RUN_USAGE =
  "用法：cordiswarm benchmark run --dataset <dir|file> --out <dir> [--limit N] [--concurrency N] [--variant b0|b1|b2] [--direct 1]" +
  " [--temperature T] [--top-p P] [--top-k K] [--max-tokens N] [--enable-thinking 1|0] [--base-url URL] [--model NAME] [--preset ID] [--json]";
const IFEVAL_USAGE =
  "用法：cordiswarm benchmark ifeval --dataset <ifeval_input_data.jsonl> --out <dir> [--limit N] [--variant b0|b1|b2]" +
  " [--api chat|responses] [--temperature T] [--top-p P] [--top-k K] [--max-tokens N] [--base-url URL] [--model NAME] [--preset ID]" +
  " [--verifier-dir DIR] [--python-path DIR] [--nltk-data DIR] [--json]";

function finiteOrUndefined(value: number | undefined): number | undefined {
  return value === undefined || !Number.isFinite(value) ? undefined : value;
}

/** --variant b0|b1|b2；--direct <任意值> 等价 b0；默认 b1（现行 llm.chat 路径）。 */
export function resolveVariant(variantFlag: string | undefined, directFlag: string | undefined): BenchmarkVariant {
  if (directFlag !== undefined) return "b0";
  if (variantFlag === "b0" || variantFlag === "b1" || variantFlag === "b2") return variantFlag;
  if (variantFlag === undefined) return "b1";
  throw new Error("未知变体：" + variantFlag + "（可选 b0 / b1 / b2）");
}

/** 该变体真实发送出去的采样参数；未发送的项如实记录服务端默认。 */
export function samplingOf(input: {
  variant: BenchmarkVariant;
  temperature: number;
  topP: number;
  topK: number;
  maxTokens: number;
  enableThinking: boolean;
  directApi?: DirectApi;
}): SamplingRecord {
  const thinking = { enable_thinking: input.enableThinking };
  if (input.variant === "b0") {
    const api = input.directApi === "responses" ? "direct POST /v1/responses" : "direct POST /v1/chat/completions";
    return { transport: api, temperature: input.temperature, top_p: input.topP, top_k: input.topK, max_tokens: input.maxTokens, ...thinking };
  }
  if (input.variant === "b1") {
    return {
      transport: "RPC llm.chat",
      temperature: input.temperature,
      max_tokens: input.maxTokens,
      top_p: "未发送，vLLM 用模型 generation_config 默认 0.95",
      top_k: "未发送，vLLM 用模型 generation_config 默认 -1",
      thinking_template_kwargs: "由 Runtime thinkingEffort 决定",
    };
  }
  return {
    transport: "RPC agent.message.send（标准预设，系统提示词 + 工具）",
    max_tokens: "未发送，vLLM 按剩余窗口补足",
    temperature: "未发送，vLLM 用模型默认 1.0",
    top_p: "未发送，vLLM 用模型 generation_config 默认 0.95",
    top_k: "未发送，vLLM 用模型 generation_config 默认 -1",
    thinking_template_kwargs: "由 Runtime thinkingEffort 决定",
  };
}

function renderSummary(summary: BenchmarkSummary, outDir: string): void {
  console.log("模型\t" + summary.model + "\t供应商 " + summary.provider + (summary.variant ? "\t变体 " + summary.variant : ""));
  console.log("正确\t" + summary.correct + "/" + summary.total + "\t准确率 " + summary.accuracy + "\t截断 " + summary.truncated);
  console.log("错误\t" + summary.errors);
  console.log("延迟\t平均 " + summary.avgLatencyMs + "ms\tp50 " + summary.p50 + "ms\tp95 " + summary.p95 + "ms");
  console.log("结果\t" + path.join(outDir, "results.jsonl") + "\t汇总 " + path.join(outDir, "summary.json"));
}

/** 变体对应的单题调用：b0 直连、b1 RPC、b2 完整 Agent 会话。 */
export interface VariantChat {
  chat(messages: BenchmarkMessage[]): Promise<ChatOutcome>;
  /** 运行前后的服务端截断计数差值，来自真实 /metrics。 */
  finishReasons?(): Promise<FinishReasonCounts>;
}

/** 组装一个变体的真实调用函数。 */
export function createVariantChat(input: {
  variant: BenchmarkVariant;
  client: RuntimeRpcClient;
  baseUrl: string;
  model: string;
  temperature: number;
  topP: number;
  topK: number;
  maxTokens: number;
  enableThinking: boolean;
  presetId: string;
  /** b0 直连协议：chat（默认）或 responses。 */
  directApi?: DirectApi;
  /** 是否用服务端 /tokenize 与 /metrics 做真实测量；未给 --base-url 时不做。 */
  measure: boolean;
  now?: () => number;
}): VariantChat {
  const now = input.now ?? ((): number => Date.now());
  const tokenOf = async (text: string, fallback: string): Promise<number> =>
    text.length === 0 ? 0 : await countTokens({ baseUrl: input.baseUrl, model: fallback.length > 0 ? fallback : input.model, text });

  if (input.variant === "b0") {
    const metricsUrl = metricsUrlOf(input.baseUrl);
    return {
      chat: async (messages) => {
        let result = await directChat({
          baseUrl: input.baseUrl,
          model: input.model,
          messages,
          temperature: input.temperature,
          topP: input.topP,
          topK: input.topK,
          maxTokens: input.maxTokens,
          enableThinking: input.enableThinking,
          ...(input.directApi === undefined ? {} : { api: input.directApi }),
          timeoutMs: CHAT_TIMEOUT_MS,
        });
        let calls = 1;
        let latencyMs = result.latencyMs;
        let promptTokens = result.promptTokens;
        let completionTokens = result.completionTokens;
        // thinking 截断且未闭合时正文不可用：回退一次非思考采样。
        if (
          result.ok &&
          input.enableThinking &&
          result.finishReason === "length" &&
          !hasClosedThink(result.content)
        ) {
          const retry = await directChat({
            baseUrl: input.baseUrl,
            model: input.model,
            messages,
            temperature: input.temperature,
            topP: input.topP,
            topK: input.topK,
            maxTokens: input.maxTokens,
            enableThinking: false,
            timeoutMs: CHAT_TIMEOUT_MS,
          });
          calls += 1;
          latencyMs += retry.latencyMs;
          if (retry.ok) {
            result = retry;
            promptTokens = retry.promptTokens;
            completionTokens = retry.completionTokens;
          }
        }
        if (!result.ok) {
          return { ok: false, content: "", latencyMs, model: result.model, provider: "vllm-direct", error: result.error ?? "直连失败" };
        }
        return {
          ok: true,
          content: result.content,
          latencyMs,
          model: result.model,
          provider: "vllm-direct",
          finishReason: result.finishReason,
          promptTokens,
          completionTokens,
          truncated: result.finishReason === "length",
          calls,
        };
      },
      ...(input.measure ? { finishReasons: () => readFinishReasons(metricsUrl) } : {}),
    };
  }

  if (input.variant === "b1") {
    const metricsUrl = metricsUrlOf(input.baseUrl);
    return {
      chat: async (messages) => {
        const started = now();
        const reply = await input.client.call<ChatRpcResult>("llm.chat", {
          messages,
          temperature: input.temperature,
          maxTokens: input.maxTokens,
        });
        const elapsed = now() - started;
        if (!reply.ok) {
          return { ok: false, content: "", latencyMs: elapsed, model: input.model, provider: "RPC llm.chat", error: reply.error ?? "RPC 调用失败" };
        }
        const body = reply.result ?? {};
        const content = body.content ?? "";
        const model = body.model ?? input.model;
        const tokens = input.measure ? await tokenOf(content, model) : 0;
        if (body.ok !== true) {
          return { ok: false, content, latencyMs: body.latencyMs ?? elapsed, model, provider: body.provider ?? "llm.chat", error: body.error ?? "模型未返回有效回答" };
        }
        return {
          ok: true,
          content,
          latencyMs: body.latencyMs ?? elapsed,
          model,
          provider: body.provider ?? "llm.chat",
          ...(body.finishReason === undefined ? {} : { finishReason: body.finishReason }),
          ...(input.measure
            ? {
                completionTokens: tokens,
                truncated: body.finishReason === "length" || (body.finishReason === undefined && tokens >= input.maxTokens),
              }
            : {}),
          calls: 1,
        };
      },
      ...(input.measure ? { finishReasons: () => readFinishReasons(metricsUrl) } : {}),
    };
  }

  return {
    chat: async (messages) => {
      const userTurn = messages.filter((message) => message.role === "user").map((message) => message.content).join("\n\n");
      const metricsUrl = metricsUrlOf(input.baseUrl);
      const before = input.measure ? await readFinishReasons(metricsUrl) : undefined;
      const turn = await runAgentTurn({
        client: input.client,
        text: userTurn,
        presetId: input.presetId,
        requestId: "bench-" + now() + "-" + Math.random().toString(36).slice(2, 8),
        timeoutMs: CHAT_TIMEOUT_MS,
      });
      const after = input.measure ? await readFinishReasons(metricsUrl) : undefined;
      const delta = before !== undefined && after !== undefined ? subtractCounts(after, before) : undefined;
      const tokens = input.measure ? await tokenOf(turn.content, input.model) : 0;
      if (!turn.ok) {
        return { ok: false, content: turn.content, latencyMs: turn.latencyMs, model: input.model, provider: "agent-harness", error: turn.error ?? "Agent 未给出回答", calls: turn.calls };
      }
      return {
        ok: true,
        content: turn.content,
        latencyMs: turn.latencyMs,
        model: input.model,
        provider: "agent-harness",
        promptTokens: turn.promptTokens,
        completionTokens: turn.completionTokens > 0 ? turn.completionTokens : tokens,
        ...(delta === undefined ? {} : { finishReason: (delta.length ?? 0) > 0 ? "length" : "stop", truncated: (delta.length ?? 0) > 0 }),
        calls: turn.calls,
      };
    },
  };
}

/** benchmark run：按变体逐题真实调用并落盘。 */
async function runCli(ctx: CliContext): Promise<number> {
  const datasetPath = ctx.flag("--dataset");
  const outDir = ctx.flag("--out");
  if (!datasetPath || !outDir) return ctx.usage(RUN_USAGE);
  let variant: BenchmarkVariant;
  try {
    variant = resolveVariant(ctx.flag("--variant"), ctx.flag("--direct"));
  } catch (error) {
    return ctx.usage("[cordiswarm] " + (error instanceof Error ? error.message : String(error)));
  }
  const client = new RuntimeRpcClient(ctx.client.url, CHAT_TIMEOUT_MS);
  const temperature = finiteOrUndefined(ctx.numberFlag("--temperature")) ?? 1.0;
  const topP = finiteOrUndefined(ctx.numberFlag("--top-p")) ?? 0.95;
  const topK = finiteOrUndefined(ctx.numberFlag("--top-k")) ?? -1;
  const maxTokens = finiteOrUndefined(ctx.numberFlag("--max-tokens")) ?? 7000;
  const enableThinking = ctx.flag("--enable-thinking") !== "0";
  const baseUrl = ctx.flag("--base-url") ?? DEFAULT_BASE_URL;
  const model = ctx.flag("--model") ?? DEFAULT_MODEL;
  const presetId = ctx.flag("--preset") ?? "standard";
  const limit = finiteOrUndefined(ctx.numberFlag("--limit"));
  const requestedConcurrency = finiteOrUndefined(ctx.numberFlag("--concurrency"));
  const concurrency = variant === "b2" ? 1 : requestedConcurrency;

  const measure = ctx.flag("--base-url") !== undefined;
  const chat = createVariantChat({ variant, client, baseUrl, model, temperature, topP, topK, maxTokens, enableThinking, presetId, measure });
  const sampling = samplingOf({ variant, temperature, topP, topK, maxTokens, enableThinking });
  const before = chat.finishReasons ? await chat.finishReasons() : undefined;

  let result: RunBenchmarkResult;
  try {
    result = await runBenchmark({
      datasetPath,
      outDir,
      ...(limit === undefined ? {} : { limit }),
      ...(concurrency === undefined ? {} : { concurrency }),
      variant,
      sampling,
      chat: (messages) => chat.chat(messages),
    });
  } catch (error) {
    console.error("[cordiswarm] 评测失败：" + (error instanceof Error ? error.message : String(error)));
    return 1;
  }

  const after = chat.finishReasons ? await chat.finishReasons() : undefined;
  if (before && after) {
    const delta = subtractCounts(after, before);
    const summaryPath = path.join(outDir, "summary.json");
    const raw = JSON.parse(readFileSync(summaryPath, "utf8")) as BenchmarkSummary;
    writeFileSync(summaryPath, JSON.stringify({ ...raw, serverFinishReasons: delta }, null, 2) + "\n", "utf8");
    console.log("服务端停止原因增量\t" + JSON.stringify(delta));
  }

  if (ctx.json) {
    ctx.emit(result.summary);
    return 0;
  }
  console.log("数据集\t" + result.summary.dataset);
  console.log("变体\t" + variant + "\t采样 " + JSON.stringify(sampling));
  console.log("文件\t" + result.files.length + " 个\t" + result.files.map((file) => path.basename(file)).join(", "));
  console.log("题目\t数据集 " + result.datasetSize + " 题\t本轮新评测 " + result.evaluated + "\t已存在跳过 " + result.skipped);
  renderSummary(result.summary, outDir);
  return 0;
}

/** benchmark ifeval：真实回答 + 官方 verifier 的 strict/loose 两个口径。 */
async function ifevalCli(ctx: CliContext): Promise<number> {
  const datasetPath = ctx.flag("--dataset");
  const outDir = ctx.flag("--out");
  if (!datasetPath || !outDir) return ctx.usage(IFEVAL_USAGE);
  let variant: BenchmarkVariant;
  try {
    variant = resolveVariant(ctx.flag("--variant"), ctx.flag("--direct"));
  } catch (error) {
    return ctx.usage("[cordiswarm] " + (error instanceof Error ? error.message : String(error)));
  }
  const client = new RuntimeRpcClient(ctx.client.url, CHAT_TIMEOUT_MS);
  const temperature = finiteOrUndefined(ctx.numberFlag("--temperature")) ?? 1.0;
  const topP = finiteOrUndefined(ctx.numberFlag("--top-p")) ?? 0.95;
  const topK = finiteOrUndefined(ctx.numberFlag("--top-k")) ?? -1;
  const maxTokens = finiteOrUndefined(ctx.numberFlag("--max-tokens")) ?? 7000;
  const enableThinking = ctx.flag("--enable-thinking") !== "0";
  const baseUrl = ctx.flag("--base-url") ?? DEFAULT_BASE_URL;
  const model = ctx.flag("--model") ?? DEFAULT_MODEL;
  const presetId = ctx.flag("--preset") ?? "standard";
  const apiFlag = ctx.flag("--api");
  if (apiFlag !== undefined && apiFlag !== "chat" && apiFlag !== "responses") {
    return ctx.usage("[cordiswarm] --api 只支持 chat | responses");
  }
  const directApi: DirectApi | undefined = apiFlag === "responses" ? "responses" : undefined;
  const limit = finiteOrUndefined(ctx.numberFlag("--limit")) ?? 20;
  const verifierDir = ctx.flag("--verifier-dir") ?? DEFAULT_VERIFIER_DIR;
  const pythonPath = ctx.flag("--python-path") ?? DEFAULT_PYTHON_PATH;
  const nltkData = ctx.flag("--nltk-data") ?? DEFAULT_NLTK_DATA;

  const chat = createVariantChat({ variant, client, baseUrl, model, temperature, topP, topK, maxTokens, enableThinking, presetId, ...(directApi === undefined ? {} : { directApi }), measure: true });
  const sampling = samplingOf({ variant, temperature, topP, topK, maxTokens, enableThinking, ...(directApi === undefined ? {} : { directApi }) });
  let items;
  try {
    items = loadIfevalItems(datasetPath, limit);
  } catch (error) {
    console.error("[cordiswarm] 数据集读取失败：" + (error instanceof Error ? error.message : String(error)));
    return 1;
  }
  const statuses: string[] = [];
  let generation;
  try {
    generation = await runIfeval({
      items,
      outDir,
      chat: async (prompt) => {
        const outcome = await chat.chat([{ role: "user", content: prompt }]);
        return {
          ok: outcome.ok,
          content: outcome.content,
          latencyMs: outcome.latencyMs,
          ...(outcome.truncated === undefined ? {} : { truncated: outcome.truncated }),
          ...(outcome.completionTokens === undefined ? {} : { completionTokens: outcome.completionTokens }),
          ...(outcome.finishReason === undefined ? {} : { finishReason: outcome.finishReason }),
          ...(outcome.error === undefined ? {} : { error: outcome.error }),
        };
      },
      onRow: (row: IfevalRow, index: number) => {
        const line = "[" + (index + 1) + "/" + items.length + "] key=" + row.key + " ok=" + row.ok + " latency=" + row.latencyMs + "ms chars=" + row.content.length + " truncated=" + (row.truncated === true);
        statuses.push(line);
        console.log(line);
      },
    });
  } catch (error) {
    console.error("[cordiswarm] IFEval 生成失败：" + (error instanceof Error ? error.message : String(error)));
    return 1;
  }

  let verification;
  try {
    verification = verifyIfeval({
      verifierDir,
      datasetPath,
      outDir,
      pythonPaths: [pythonPath],
      nltkData,
    });
  } catch (error) {
    console.error("[cordiswarm] 官方 verifier 失败：" + (error instanceof Error ? error.message : String(error)));
    return 1;
  }

  const summary = {
    dataset: datasetPath,
    limit,
    variant,
    sampling,
    model,
    temperature,
    maxTokens,
    errors: generation.rows.filter((row) => row.ok !== true).length,
    truncated: generation.rows.filter((row) => row.truncated === true).length,
    latencyMs: generation.rows.map((row) => row.latencyMs),
    verifier: verification.verifier,
    strict: verification.strict,
    loose: verification.loose,
  };
  writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
  if (ctx.json) {
    ctx.emit(summary);
    return 0;
  }
  console.log("变体\t" + variant + "\t采样 " + JSON.stringify(sampling));
  console.log("截断\t" + summary.truncated + "/" + limit + "\t错误 " + summary.errors);
  console.log("strict\t提示级 " + verification.strict.prompt_correct + "/" + verification.strict.prompts + "（" + verification.strict.prompt_accuracy + "）\t指令级 " + verification.strict.instruction_correct + "/" + verification.strict.instruction_total + "（" + verification.strict.instruction_accuracy + "）");
  console.log("loose\t提示级 " + verification.loose.prompt_correct + "/" + verification.loose.prompts + "（" + verification.loose.prompt_accuracy + "）\t指令级 " + verification.loose.instruction_correct + "/" + verification.loose.instruction_total + "（" + verification.loose.instruction_accuracy + "）");
  console.log("结果\t" + path.join(outDir, "responses.jsonl") + "\t汇总 " + path.join(outDir, "summary.json"));
  return 0;
}

/** benchmark report：从真实结果文件重新汇总，不重跑模型。 */
function reportCli(ctx: CliContext): number {
  const outDir = ctx.flag("--out");
  if (!outDir) return ctx.usage("用法：cordiswarm benchmark report --out <dir> [--json]");
  const rows = readResultRows(outDir);
  if (rows.length === 0) {
    console.error("[cordiswarm] " + outDir + " 没有可汇总的结果行");
    return 1;
  }
  const previous = readSummary(outDir);
  const fallback = new Date().toISOString();
  const summary = summarize(rows, {
    dataset: previous?.dataset ?? outDir,
    model: previous?.model ?? "unknown",
    provider: previous?.provider ?? "unknown",
    startedAt: previous?.startedAt ?? fallback,
    finishedAt: previous?.finishedAt ?? fallback,
    ...(previous?.variant === undefined ? {} : { variant: previous.variant }),
    ...(previous?.sampling === undefined ? {} : { sampling: previous.sampling }),
  });
  if (ctx.json) {
    ctx.emit(summary);
    return 0;
  }
  console.log("来源\t" + path.join(outDir, "results.jsonl") + "\t" + rows.length + " 行");
  renderSummary(summary, outDir);
  return 0;
}

/** benchmark 子命令入口。 */
export async function runBenchmarkCommand(ctx: CliContext): Promise<number> {
  const action = ctx.positional[1];
  if (action === "run") return await runCli(ctx);
  if (action === "ifeval") return await ifevalCli(ctx);
  if (action === "report") return reportCli(ctx);
  return ctx.usage(RUN_USAGE + "；" + IFEVAL_USAGE + "；cordiswarm benchmark report --out <dir> [--json]");
}
