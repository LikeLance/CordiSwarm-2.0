/** 直连 vLLM：官方采样的一次真实请求、真实用量、分词计数与服务端截断计数。 */

import type { BenchmarkMessage } from "./prompt.ts";

/** 直连一次 chat 的真实结果。 */
export interface DirectChatResult {
  ok: boolean;
  content: string;
  model: string;
  latencyMs: number;
  /** 服务端返回的停止原因：stop 正常结束，length 触顶截断。 */
  finishReason: string;
  promptTokens: number;
  completionTokens: number;
  error?: string;
}

/** 直连请求参数：全部按官方口径显式发送。 */
export interface DirectChatOptions {
  /** OpenAI 兼容根地址，如 http://127.0.0.1:30000/v1。 */
  baseUrl: string;
  model: string;
  messages: BenchmarkMessage[];
  temperature: number;
  topP: number;
  topK: number;
  maxTokens: number;
  /** chat 模板是否开启思考；官方口径为 thinking 模式。 */
  enableThinking: boolean;
  timeoutMs?: number;
}

/** 从 /v1 根地址还原服务根地址。 */
export function serviceRootOf(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
}

export function tokenizeUrlOf(baseUrl: string): string {
  return serviceRootOf(baseUrl) + "/tokenize";
}

export function metricsUrlOf(baseUrl: string): string {
  return serviceRootOf(baseUrl) + "/metrics";
}

interface OpenAiBody {
  model?: unknown;
  choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }>;
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
}

/** 直连 /chat/completions 或 /responses：采样参数与思考开关原样发送。 */
export type DirectApi = "chat" | "responses";

export async function directChat(opts: DirectChatOptions & { api?: DirectApi }): Promise<DirectChatResult> {
  if (opts.api === "responses") return directResponses(opts);
  return directChatCompletions(opts);
}

/** 直连 OpenAI Responses（vLLM /v1/responses）：结构化 output item。 */
async function directResponses(opts: DirectChatOptions): Promise<DirectChatResult> {
  const started = Date.now();
  const empty = (error: string): DirectChatResult => ({
    ok: false,
    content: "",
    model: opts.model,
    latencyMs: Date.now() - started,
    finishReason: "",
    promptTokens: 0,
    completionTokens: 0,
    error,
  });
  try {
    const response = await fetch(opts.baseUrl.replace(/\/+$/, "") + "/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: opts.model,
        input: opts.messages,
        temperature: opts.temperature,
        top_p: opts.topP,
        max_output_tokens: opts.maxTokens,
        chat_template_kwargs: { enable_thinking: opts.enableThinking },
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 1_800_000),
    });
    const text = await response.text();
    if (!response.ok) return empty("HTTP " + response.status + " " + text.slice(0, 300));
    const body = JSON.parse(text) as ResponsesBody;
    const content = extractResponsesText(body);
    const number = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
    const incomplete = body.incomplete_details as { reason?: unknown } | null | undefined;
    const rawReason =
      body.status === "completed" ? "stop"
      : typeof incomplete?.reason === "string" && incomplete.reason.length > 0 ? incomplete.reason
      : typeof body.status === "string" ? body.status
      : "";
    const finishReason = rawReason === "max_output_tokens" ? "length" : rawReason;
    return {
      ok: true,
      content,
      model: typeof body.model === "string" ? body.model : opts.model,
      latencyMs: Date.now() - started,
      finishReason,
      promptTokens: number(body.usage?.input_tokens),
      completionTokens: number(body.usage?.output_tokens),
    };
  } catch (error) {
    return empty(error instanceof Error ? error.message : String(error));
  }
}

interface ResponsesBody {
  status?: unknown;
  model?: unknown;
  incomplete_details?: unknown;
  output?: unknown;
  usage?: { input_tokens?: unknown; output_tokens?: unknown };
}

/** Responses output 里的 output_text / message text。 */
function extractResponsesText(body: ResponsesBody): string {
  if (typeof (body as { output_text?: unknown }).output_text === "string") {
    return (body as { output_text: string }).output_text;
  }
  const output = Array.isArray(body.output) ? body.output : [];
  return output
    .flatMap((item) => {
      if (typeof item !== "object" || item === null) return [];
      const record = item as { content?: unknown };
      return Array.isArray(record.content) ? record.content : [];
    })
    .map((part) => {
      if (typeof part !== "object" || part === null) return "";
      const record = part as { text?: unknown };
      return typeof record.text === "string" ? record.text : "";
    })
    .join("");
}

async function directChatCompletions(opts: DirectChatOptions): Promise<DirectChatResult> {
  const started = Date.now();
  const empty = (error: string): DirectChatResult => ({
    ok: false,
    content: "",
    model: opts.model,
    latencyMs: Date.now() - started,
    finishReason: "",
    promptTokens: 0,
    completionTokens: 0,
    error,
  });
  try {
    const response = await fetch(opts.baseUrl.replace(/\/+$/, "") + "/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: opts.model,
        messages: opts.messages,
        temperature: opts.temperature,
        top_p: opts.topP,
        top_k: opts.topK,
        max_tokens: opts.maxTokens,
        chat_template_kwargs: { enable_thinking: opts.enableThinking },
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 1_800_000),
    });
    const text = await response.text();
    if (!response.ok) return empty("HTTP " + response.status + " " + text.slice(0, 300));
    const body = JSON.parse(text) as OpenAiBody;
    const choice = body.choices?.[0];
    const content = typeof choice?.message?.content === "string" ? choice.message.content : "";
    const number = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
    return {
      ok: true,
      content,
      model: typeof body.model === "string" ? body.model : opts.model,
      latencyMs: Date.now() - started,
      finishReason: typeof choice?.finish_reason === "string" ? choice.finish_reason : "",
      promptTokens: number(body.usage?.prompt_tokens),
      completionTokens: number(body.usage?.completion_tokens),
    };
  } catch (error) {
    return empty(error instanceof Error ? error.message : String(error));
  }
}

/** 服务端分词计数：给出文本在当前模型下的 token 数，用于跨变体比较截断。 */
export async function countTokens(opts: {
  baseUrl: string;
  model: string;
  text: string;
  timeoutMs?: number;
}): Promise<number> {
  try {
    const response = await fetch(tokenizeUrlOf(opts.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: opts.model, prompt: opts.text }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
    });
    if (!response.ok) return 0;
    const body = (await response.json()) as { count?: unknown };
    return typeof body.count === "number" && Number.isFinite(body.count) ? body.count : 0;
  } catch {
    return 0;
  }
}

/** vLLM 按停止原因累计的成功请求数。 */
export type FinishReasonCounts = Record<string, number>;

/** 读取 /metrics 的 vllm:request_success_total，按 finished_reason 聚合。 */
export async function readFinishReasons(metricsUrl: string, timeoutMs = 15_000): Promise<FinishReasonCounts> {
  const counts: FinishReasonCounts = {};
  try {
    const response = await fetch(metricsUrl, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return counts;
    const text = await response.text();
    for (const line of text.split("\n")) {
      if (!line.startsWith("vllm:request_success_total")) continue;
      const reason = /finished_reason="([^"]+)"/.exec(line)?.[1];
      const value = Number(line.trim().split(/\s+/).at(-1));
      if (reason === undefined || !Number.isFinite(value)) continue;
      counts[reason] = (counts[reason] ?? 0) + value;
    }
  } catch {
    return counts;
  }
  return counts;
}

/** 两次指标快照的差值；服务不返回该原因时计 0。 */
export function subtractCounts(after: FinishReasonCounts, before: FinishReasonCounts): FinishReasonCounts {
  const out: FinishReasonCounts = {};
  for (const [reason, value] of Object.entries(after)) {
    const delta = value - (before[reason] ?? 0);
    if (delta !== 0) out[reason] = delta;
  }
  return out;
}
