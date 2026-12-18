/** Unified native adapter for OpenAI Chat, OpenAI Responses, Anthropic Messages and Gemini. */

import type { ChatMessage, ChatStreamEvent, LlmProtocol, ProviderKind, ThinkingEffort, TokenUsage, ToolCall, ToolDefinition } from "./types.ts";

export function chatCompletionUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
}

export function modelsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/models`;
}

export interface ChatCompletionOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  protocol?: LlmProtocol;
  kind?: ProviderKind;
  thinking?: ThinkingEffort;
  /** 可用工具；给出后请求按协议携带工具定义。 */
  tools?: ToolDefinition[];
  /** 调用方的中止信号：中止时本次请求立即失败。 */
  signal?: AbortSignal;
  /** 项目配置传入的非敏感请求默认值。 */
  requestDefaults?: JsonRecord;
  /** DSH 逻辑思考档位到供应商值的映射。 */
  reasoningEfforts?: Record<string, string | null>;
  /** 供应商思考预算表。 */
  thinkingBudgets?: Record<string, number>;
  /** 供应商兼容参数。 */
  compat?: JsonRecord;
  /** 供应商级附加请求头（含会话标识等）。 */
  headers?: Record<string, string>;
  /** 供应商重试策略：maxRetries 缺省 0 表示不重试。 */
  retryPolicy?: { mode?: string; maxRetries?: number };
}

export interface ChatCompletionResult {
  content: string;
  model: string;
  finishReason?: string;
  raw: unknown;
}

/** 工具轮次的协议来源：原生 tool_calls 或服务不支持时的文本 JSON 回退。 */
export type ToolProtocol = "native" | "text-json";

export interface ChatToolCompletionResult {
  content: string;
  model: string;
  /** 本轮模型请求的工具调用，按协议解析。 */
  toolCalls: ToolCall[];
  /** 实际使用的工具协议；text-json 表示服务未开启原生工具调用。 */
  toolProtocol: ToolProtocol;
  /** 供应商返回的真实用量。 */
  usage?: TokenUsage;
  raw: unknown;
}

/**
 * 从协议响应里解析真实用量。
 *
 * 覆盖四类真实字段名：OpenAI Chat（prompt_tokens/completion_tokens + prompt_tokens_details.cached_tokens）、
 * OpenAI Responses（input_tokens/output_tokens + input_tokens_details.cached_tokens）、
 * Anthropic（input_tokens/output_tokens + cache_read_input_tokens）、
 * Gemini（usageMetadata 的 promptTokenCount/candidatesTokenCount/cachedContentTokenCount）；
 * DeepSeek 缓存在顶层 prompt_cache_hit_tokens。
 */
export function parseTokenUsage(raw: JsonRecord): TokenUsage | undefined {
  const usage = (raw.usage ?? raw.usageMetadata) as JsonRecord | undefined;
  if (!usage || typeof usage !== "object") return undefined;
  const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);
  const details = (usage.prompt_tokens_details ?? usage.input_tokens_details) as JsonRecord | undefined;
  const promptTokens = num(usage.prompt_tokens) || num(usage.input_tokens) || num(usage.promptTokenCount);
  const completionTokens = num(usage.completion_tokens) || num(usage.output_tokens) || num(usage.candidatesTokenCount);
  const cachedTokens = num(details?.cached_tokens)
    || num(usage.prompt_cache_hit_tokens)
    || num(usage.cache_read_input_tokens)
    || num(usage.cachedContentTokenCount);
  if (promptTokens === 0 && completionTokens === 0 && cachedTokens === 0) return undefined;
  return { promptTokens, completionTokens, cachedTokens };
}

/** 服务端未开启原生工具调用时的可识别信号。 */
const TOOL_CAPABILITY_ERROR = /enable-auto-tool-choice|tool-call-parser/i;

/** 文本 JSON 工具协议说明：需要调用时只输出一个 JSON 对象。 */
export function textToolInstruction(tools: ToolDefinition[]): string {
  const example = tools[0];
  return [
    "工具调用协议（服务未开启原生 tool_calls，因此必须用文本 JSON 表达调用）：",
    "需要读取工作区、写入文件、执行命令或检索知识库时，必须直接输出且只输出一个 JSON 对象，不要输出解释、思考过程或 Markdown 代码围栏。",
    `示例：{"tool":"${example.name}","arguments":{...}}`,
    "只有完全不需要工具时，才用自然语言回答。",
    "可用工具：",
    ...tools.map((tool) => `- ${tool.name}: ${tool.description}；参数 schema ${JSON.stringify(tool.parameters)}`),
  ].join("\n");
}

/** 从文本回复中解析一次工具调用；没有结构化请求时返回 null。 */
export function parseTextToolCall(content: string): ToolCall | null {
  const cleaned = content.replace(/```[a-zA-Z]*\n?/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as { tool?: unknown; name?: unknown; arguments?: unknown };
    const name = typeof parsed.tool === "string" ? parsed.tool : typeof parsed.name === "string" ? parsed.name : "";
    if (!name) return null;
    return { id: `text-${name}`, name, arguments: JSON.stringify(parsed.arguments ?? {}) };
  } catch {
    return null;
  }
}

export interface ChatStreamResult {
  model: string;
  protocol: LlmProtocol;
}

type JsonRecord = Record<string, unknown>;

function protocolOf(value?: LlmProtocol): LlmProtocol {
  return value ?? "openai-chat";
}

function baseRoot(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function endpoint(opts: Pick<ChatCompletionOptions, "baseUrl" | "apiKey" | "model" | "protocol">, stream: boolean): string {
  const protocol = protocolOf(opts.protocol);
  const root = baseRoot(opts.baseUrl);
  if (protocol === "openai-chat") return `${root}/chat/completions`;
  if (protocol === "openai-responses") return `${root}/responses`;
  if (protocol === "anthropic-messages") return `${root}/messages`;
  const action = stream ? "streamGenerateContent?alt=sse" : "generateContent";
  return `${root}/models/${encodeURIComponent(opts.model)}:${action}`;
}

function headers(opts: Pick<ChatCompletionOptions, "apiKey" | "protocol" | "headers">): Record<string, string> {
  const extra = opts.headers ?? {};
  const protocol = protocolOf(opts.protocol);
  if (protocol === "anthropic-messages") {
    return {
      "Content-Type": "application/json",
      ...(opts.apiKey ? { "x-api-key": opts.apiKey } : {}),
      "anthropic-version": "2023-06-01",
      ...extra,
    };
  }
  if (protocol === "gemini-generate") {
    return {
      "Content-Type": "application/json",
      ...(opts.apiKey ? { "x-goog-api-key": opts.apiKey } : {}),
      ...extra,
    };
  }
  return {
    ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
    "Content-Type": "application/json",
    ...extra,
  };
}

function splitMessages(messages: ChatMessage[]): { system?: string; messages: ChatMessage[] } {
  const system = messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n");
  return { system: system || undefined, messages: messages.filter((message) => message.role !== "system") };
}

/** 消息是否包含工具轮次（工具结果或 assistant 的工具调用）。 */
function hasToolTurns(messages: ChatMessage[]): boolean {
  return messages.some((message) => message.role === "tool" || (message.toolCalls?.length ?? 0) > 0);
}

function openAiTurns(messages: ChatMessage[]): JsonRecord[] {
  return messages.map((message) => {
    if (message.role === "tool") {
      return { role: "tool", tool_call_id: message.toolCallId ?? "", content: message.content };
    }
    if (message.toolCalls?.length) {
      return {
        role: "assistant",
        content: message.content,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments },
        })),
      };
    }
    return { role: message.role, content: message.content };
  });
}

function responsesTurns(messages: ChatMessage[]): JsonRecord[] {
  const items: JsonRecord[] = [];
  for (const message of messages) {
    if (message.toolCalls?.length) {
      if (message.content) items.push({ role: "assistant", content: message.content });
      for (const call of message.toolCalls) {
        items.push({ type: "function_call", call_id: call.id, name: call.name, arguments: call.arguments });
      }
      continue;
    }
    if (message.role === "tool") {
      items.push({ type: "function_call_output", call_id: message.toolCallId ?? "", output: message.content });
      continue;
    }
    items.push({ role: message.role, content: message.content });
  }
  return items;
}

function anthropicTurns(messages: ChatMessage[]): JsonRecord[] {
  const turns: JsonRecord[] = [];
  for (const message of messages) {
    if (message.toolCalls?.length) {
      turns.push({
        role: "assistant",
        content: [
          ...(message.content ? [{ type: "text", text: message.content }] : []),
          ...message.toolCalls.map((call) => ({
            type: "tool_use",
            id: call.id,
            name: call.name,
            input: safeParseJson(call.arguments),
          })),
        ],
      });
      continue;
    }
    if (message.role === "tool") {
      turns.push({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: message.toolCallId ?? "", content: message.content }],
      });
      continue;
    }
    turns.push({ role: message.role, content: message.content });
  }
  return turns;
}

function geminiTurns(messages: ChatMessage[]): JsonRecord[] {
  const contents: JsonRecord[] = [];
  for (const message of messages) {
    if (message.toolCalls?.length) {
      contents.push({
        role: "model",
        parts: [
          ...(message.content ? [{ text: message.content }] : []),
          ...message.toolCalls.map((call) => ({
            functionCall: { name: call.name, args: safeParseJson(call.arguments) },
          })),
        ],
      });
      continue;
    }
    if (message.role === "tool") {
      contents.push({
        role: "user",
        parts: [{ functionResponse: { name: message.name ?? "", response: { output: message.content } } }],
      });
      continue;
    }
    contents.push({ role: message.role === "assistant" ? "model" : "user", parts: [{ text: message.content }] });
  }
  return contents;
}

function safeParseJson(value: string): JsonRecord {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as JsonRecord) : { value: parsed };
  } catch {
    return { raw: value };
  }
}

/** 工具定义按协议转换。 */
function toolSchema(protocol: LlmProtocol, tools: ToolDefinition[]): JsonRecord {
  if (protocol === "openai-chat") {
    return {
      tools: tools.map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      })),
      tool_choice: "auto",
    };
  }
  if (protocol === "openai-responses") {
    return {
      tools: tools.map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
      tool_choice: "auto",
    };
  }
  if (protocol === "anthropic-messages") {
    return {
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      })),
    };
  }
  return {
    tools: [{
      functionDeclarations: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
    }],
  };
}

/** 按协议解析模型请求的工具调用。 */
function responseToolCalls(raw: JsonRecord, protocol: LlmProtocol): ToolCall[] {
  const asArguments = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value ?? {}));
  if (protocol === "openai-chat") {
    const calls = ((raw.choices as Array<JsonRecord> | undefined)?.[0]?.message as JsonRecord | undefined)?.tool_calls;
    if (!Array.isArray(calls)) return [];
    return calls.map((call) => {
      const record = call as JsonRecord;
      const fn = (record.function ?? {}) as JsonRecord;
      return {
        id: String(record.id ?? ""),
        name: String(fn.name ?? ""),
        arguments: asArguments(fn.arguments),
      };
    });
  }
  if (protocol === "openai-responses") {
    const output = Array.isArray(raw.output) ? raw.output : [];
    return output
      .map((item) => item as JsonRecord)
      .filter((item) => item.type === "function_call")
      .map((item) => ({
        id: String(item.call_id ?? item.id ?? ""),
        name: String(item.name ?? ""),
        arguments: asArguments(item.arguments),
      }));
  }
  if (protocol === "anthropic-messages") {
    return (Array.isArray(raw.content) ? raw.content : [])
      .map((item) => item as JsonRecord)
      .filter((item) => item.type === "tool_use")
      .map((item) => ({ id: String(item.id ?? ""), name: String(item.name ?? ""), arguments: asArguments(item.input) }));
  }
  const parts = (((raw.candidates as Array<JsonRecord> | undefined)?.[0]?.content as JsonRecord | undefined)?.parts ?? []) as JsonRecord[];
  return parts
    .filter((part) => part.functionCall !== undefined)
    .map((part, index) => {
      const call = part.functionCall as JsonRecord;
      return { id: String(call.id ?? `gemini-call-${index}`), name: String(call.name ?? ""), arguments: asArguments(call.args) };
    });
}

function requestBody(opts: ChatCompletionOptions, stream: boolean): JsonRecord {
  const protocol = protocolOf(opts.protocol);
  const { system, messages } = splitMessages(opts.messages);
  const toolTurns = hasToolTurns(opts.messages);
  const schema = opts.tools?.length ? toolSchema(protocol, opts.tools) : {};
  const effort = opts.thinking ?? "off";
  const mappedEffort = opts.reasoningEfforts?.[effort] ?? effort;
  const thinkingEnabled = mappedEffort !== undefined && mappedEffort !== null && mappedEffort !== "off" && mappedEffort !== "none";
  const supportsReasoning = opts.compat?.supportsReasoningEffort !== false
    && (opts.compat?.supportsReasoningEffort === true || opts.reasoningEfforts !== undefined);
  const thinkingBudget = opts.thinkingBudgets?.[effort];
  const maxTokensField = typeof opts.compat?.maxTokensField === "string" ? opts.compat.maxTokensField : undefined;
  const maxTokens = opts.maxTokens;
  const tokenFields = maxTokens === undefined
    ? {}
    : maxTokensField === "max_output_tokens"
      ? { max_output_tokens: maxTokens }
      : { max_tokens: maxTokens };
  if (protocol === "openai-chat") {
    return {
      model: opts.model,
      messages: toolTurns ? openAiTurns(opts.messages) : opts.messages,
      ...schema,
      ...tokenFields,
      ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
      ...(stream ? { stream: true } : {}),
      ...(thinkingEnabled && supportsReasoning ? { reasoning_effort: mappedEffort } : {}),
      ...(opts.kind === "local" && opts.thinking !== undefined ? { chat_template_kwargs: { enable_thinking: thinkingEnabled } } : {}),
      ...(thinkingEnabled && supportsReasoning && thinkingBudget !== undefined ? { thinking_budget: thinkingBudget } : {}),
    };
  }
  if (protocol === "openai-responses") {
    return {
      model: opts.model,
      input: toolTurns ? responsesTurns(opts.messages) : opts.messages,
      ...schema,
      ...tokenFields,
      ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
      ...(stream ? { stream: true } : {}),
      ...(thinkingEnabled && supportsReasoning ? { reasoning: { effort: mappedEffort, summary: "auto", ...(thinkingBudget === undefined ? {} : { budget_tokens: thinkingBudget }) } } : {}),
    };
  }
  if (protocol === "anthropic-messages") {
    return {
      model: opts.model,
      messages: toolTurns ? anthropicTurns(messages) : messages,
      ...schema,
      ...(system ? { system } : {}),
      max_tokens: opts.thinking && thinkingEnabled ? Math.max(opts.maxTokens ?? 2048, 2048) : opts.maxTokens ?? 1024,
      ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
      ...(stream ? { stream: true } : {}),
      ...(thinkingEnabled && supportsReasoning ? {
        thinking: {
          type: "enabled",
          budget_tokens: Math.min(
            thinkingBudget ?? Math.max(1024, Math.floor(Math.max(opts.maxTokens ?? 2048, 2048) * 0.5)),
            Math.max(opts.maxTokens ?? 2048, 2048) - 1,
          ),
        },
      } : {}),
    };
  }
  return {
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    contents: toolTurns
      ? geminiTurns(opts.messages)
      : messages.map((message) => ({
          role: message.role === "assistant" ? "model" : "user",
          parts: [{ text: message.content }],
        })),
    ...(opts.tools?.length ? toolSchema("gemini-generate", opts.tools) : {}),
    generationConfig: {
      ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
      ...(opts.maxTokens !== undefined ? { maxOutputTokens: opts.maxTokens } : {}),
      ...(thinkingEnabled && supportsReasoning ? { thinkingConfig: { includeThoughts: true, ...(thinkingBudget === undefined ? {} : { thinkingBudget }) } } : {}),
    },
  };
}

/** 重试退避：优先响应 Retry-After，否则 2^n*500ms，两者上限分别为 30s / 5s。 */
function retryDelayMs(retryIndex: number, retryAfter: string | null): number {
  const header = retryAfter?.trim();
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30_000);
    const at = Date.parse(header);
    if (!Number.isNaN(at)) return Math.min(Math.max(at - Date.now(), 0), 30_000);
  }
  return Math.min(2 ** retryIndex * 500, 5_000);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function httpFailure(protocol: LlmProtocol, status: number, detail: string): Error {
  return new Error(`LLM ${protocol} HTTP ${status}${detail ? `: ${detail.slice(0, 500)}` : ""}`);
}

/** 仅 429（限流）与 5xx（服务端故障）可重试；其余 4xx 立即失败。 */
function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

async function fetchResponse(opts: ChatCompletionOptions, stream: boolean): Promise<Response> {
  const protocol = protocolOf(opts.protocol);
  const maxRetries = Math.max(0, Math.floor(opts.retryPolicy?.maxRetries ?? 0));
  for (let attempt = 0; ; attempt += 1) {
    let response: Response;
    try {
      const timeout = AbortSignal.timeout(opts.timeoutMs ?? 120_000);
      response = await fetch(endpoint(opts, stream), {
        method: "POST",
        headers: headers(opts),
        body: JSON.stringify(requestBody(opts, stream)),
        signal: opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout,
      });
    } catch (err) {
      if (attempt >= maxRetries || opts.signal?.aborted) throw err;
      await delay(retryDelayMs(attempt, null));
      continue;
    }
    if (response.ok) return response;
    const detail = await response.text().catch(() => "");
    if (attempt >= maxRetries || !isRetryableStatus(response.status)) throw httpFailure(protocol, response.status, detail);
    await delay(retryDelayMs(attempt, response.headers.get("retry-after")));
  }
}

function textContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((item) => {
      if (typeof item === "string") return item;
      if (typeof item !== "object" || item === null) return "";
      const record = item as JsonRecord;
      return typeof record.text === "string" ? record.text : typeof record.value === "string" ? record.value : "";
    })
    .join("");
}

function responseContent(raw: JsonRecord, protocol: LlmProtocol): string {
  if (protocol === "openai-chat") {
    const content = (raw.choices as Array<JsonRecord> | undefined)?.[0]?.message as JsonRecord | undefined;
    return textContent(content?.content);
  }
  if (protocol === "openai-responses") {
    if (typeof raw.output_text === "string") return raw.output_text;
    const output = Array.isArray(raw.output) ? raw.output : [];
    return output
      .flatMap((item) => (typeof item === "object" && item !== null && Array.isArray((item as JsonRecord).content) ? (item as JsonRecord).content : []))
      .map((item) => typeof item === "object" && item !== null ? textContent((item as JsonRecord).text ?? (item as JsonRecord).content) : "")
      .join("");
  }
  if (protocol === "anthropic-messages") {
    return (Array.isArray(raw.content) ? raw.content : [])
      .map((item) => (typeof item === "object" && item !== null && (item as JsonRecord).type === "text" ? String((item as JsonRecord).text ?? "") : ""))
      .join("");
  }
  return (raw.candidates as Array<JsonRecord> | undefined)?.[0]?.content && typeof (raw.candidates as Array<JsonRecord>)[0].content === "object"
    ? (((raw.candidates as Array<JsonRecord>)[0].content as JsonRecord).parts as Array<JsonRecord> | undefined ?? [])
        .filter((part) => part.thought !== true)
        .map((part) => typeof part.text === "string" ? part.text : "")
        .join("")
    : "";
}

/** Non-streaming call preserved for batch jobs and structured agent decisions. */
export async function chatCompletion(opts: ChatCompletionOptions): Promise<ChatCompletionResult> {
  const protocol = protocolOf(opts.protocol);
  const raw = (await (await fetchResponse(opts, false)).json()) as JsonRecord;
  const content = responseContent(raw, protocol);
  if (!content) throw new Error(`LLM ${protocol} response did not contain text content`);
  const finishReason = parseFinishReason(raw, protocol);
  return {
    content,
    model: typeof raw.model === "string" ? raw.model : opts.model,
    ...(finishReason === undefined ? {} : { finishReason }),
    raw,
  };
}

/** OpenAI Chat / Responses 的停止原因；其他协议缺省不返回。 */
function parseFinishReason(raw: JsonRecord, protocol: LlmProtocol): string | undefined {
  if (protocol === "openai-chat") {
    const reason = (raw.choices as Array<JsonRecord> | undefined)?.[0]?.finish_reason;
    return typeof reason === "string" && reason.length > 0 ? reason : undefined;
  }
  if (protocol === "openai-responses") {
    const reason = raw.status;
    return typeof reason === "string" && reason.length > 0 ? reason : undefined;
  }
  return undefined;
}

/**
 * 工具轮次调用：优先使用协议原生工具调用；服务端明确未开启工具能力时，
 * 回退到文本 JSON 协议并在结果中标注 toolProtocol。
 */
export async function chatCompletionWithTools(opts: ChatCompletionOptions): Promise<ChatToolCompletionResult> {
  const protocol = protocolOf(opts.protocol);
  let raw: JsonRecord;
  try {
    raw = (await (await fetchResponse(opts, false)).json()) as JsonRecord;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!opts.tools?.length || !TOOL_CAPABILITY_ERROR.test(message)) throw error;
    const plain = await chatCompletion({
      ...opts,
      tools: undefined,
      messages: [{ role: "system", content: textToolInstruction(opts.tools) }, ...opts.messages],
    });
    const call = parseTextToolCall(plain.content);
    return {
      content: call ? "" : plain.content,
      model: plain.model,
      toolCalls: call ? [call] : [],
      toolProtocol: "text-json",
      raw: plain.raw,
    };
  }
  const content = responseContent(raw, protocol);
  const toolCalls = responseToolCalls(raw, protocol);
  if (!content && toolCalls.length === 0) throw new Error(`LLM ${protocol} response did not contain text content or tool calls`);
  const usage = parseTokenUsage(raw);
  return {
    content,
    model: typeof raw.model === "string" ? raw.model : opts.model,
    toolCalls,
    toolProtocol: "native",
    ...(usage ? { usage } : {}),
    raw,
  };
}

function parseStreamEvents(raw: JsonRecord, protocol: LlmProtocol, eventName?: string): ChatStreamEvent[] {
  if (protocol === "openai-chat") {
    const choice = (raw.choices as Array<JsonRecord> | undefined)?.[0];
    const delta = choice?.delta as JsonRecord | undefined;
    const events: ChatStreamEvent[] = [];
    const content = textContent(delta?.content);
    if (content) events.push({ type: "content_delta", delta: content });
    const reasoning = delta?.reasoning_content ?? delta?.reasoning ?? delta?.reasoning_text;
    if (typeof reasoning === "string" && reasoning) events.push({ type: "reasoning_delta", delta: reasoning });
    // 原生流式工具调用：按 index 分片到达，参数为增量 JSON 片段。
    const toolDeltas = delta?.tool_calls;
    if (Array.isArray(toolDeltas)) {
      for (const item of toolDeltas) {
        if (typeof item !== "object" || item === null) continue;
        const record = item as JsonRecord;
        const call = record.function as JsonRecord | undefined;
        const index = typeof record.index === "number" ? record.index : 0;
        const id = typeof record.id === "string" && record.id ? record.id : undefined;
        const name = typeof call?.name === "string" && call.name ? call.name : undefined;
        const argumentsDelta = typeof call?.arguments === "string" && call.arguments ? call.arguments : undefined;
        events.push({
          type: "tool_call_delta",
          index,
          ...(id ? { id } : {}),
          ...(name ? { name } : {}),
          ...(argumentsDelta ? { argumentsDelta } : {}),
        });
      }
    }
    // 部分供应商在流末尾（或末块）回报真实用量
    const usage = parseTokenUsage(raw);
    if (usage) events.push({ type: "usage", usage });
    if (raw.error) events.push({ type: "error", error: JSON.stringify(raw.error) });
    return events;
  }
  if (protocol === "openai-responses") {
    const type = typeof raw.type === "string" ? raw.type : eventName;
    if (type === "response.output_text.delta") return typeof raw.delta === "string" ? [{ type: "content_delta", delta: raw.delta }] : [];
    if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") return typeof raw.delta === "string" ? [{ type: "reasoning_delta", delta: raw.delta }] : [];
    if (type === "response.failed" || type === "error") return [{ type: "error", error: JSON.stringify(raw.error ?? raw) }];
    return [];
  }
  if (protocol === "anthropic-messages") {
    const delta = raw.delta as JsonRecord | undefined;
    if (raw.type === "error") return [{ type: "error", error: JSON.stringify(raw.error ?? raw) }];
    if (raw.type !== "content_block_delta") return [];
    if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") return [{ type: "reasoning_delta", delta: delta.thinking }];
    if (delta?.type === "text_delta" && typeof delta.text === "string") return [{ type: "content_delta", delta: delta.text }];
    if (typeof delta?.thinking === "string") return [{ type: "reasoning_delta", delta: delta.thinking }];
    if (typeof delta?.text === "string") return [{ type: "content_delta", delta: delta.text }];
    return [];
  }
  const candidate = (raw.candidates as Array<JsonRecord> | undefined)?.[0];
  const content = candidate?.content as JsonRecord | undefined;
  const parts = Array.isArray(content?.parts) ? content.parts : [];
  const events: ChatStreamEvent[] = [];
  for (const part of parts) {
    if (typeof part !== "object" || part === null || typeof part.text !== "string") continue;
    events.push(part.thought ? { type: "reasoning_delta", delta: part.text } : { type: "content_delta", delta: part.text });
  }
  if (candidate?.finishReason === "SAFETY" || candidate?.finishReason === "BLOCKLIST") {
    events.push({ type: "error", error: `Gemini finishReason=${String(candidate.finishReason)}` });
  }
  return events;
}

async function consumeSse(response: Response, protocol: LlmProtocol, opts: ChatStreamOptions, onEvent: (event: ChatStreamEvent) => void): Promise<void> {
  if (!response.body) throw new Error("LLM stream response has no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent = "";
  const consumeBlock = (block: string): boolean => {
    const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
    const eventName = block.split(/\r?\n/).find((line) => line.startsWith("event:"))?.slice(6).trim() || currentEvent;
    currentEvent = "";
    if (!data || data === "[DONE]") return false;
    let raw: JsonRecord;
    try { raw = JSON.parse(data) as JsonRecord; } catch { return false; }
    for (const event of parseStreamEvents(raw, protocol, eventName)) onEvent(event);
    if (protocol === "openai-responses" && raw.type === "response.completed") return true;
    if (protocol === "anthropic-messages" && raw.type === "message_stop") return true;
    return false;
  };
  for (;;) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop() ?? "";
    if (blocks.some(consumeBlock)) break;
    if (done) {
      if (buffer.trim()) consumeBlock(buffer);
      break;
    }
  }
  onEvent({ type: "done", model: opts.model, protocol });
}

export interface ChatStreamOptions extends ChatCompletionOptions {}

/** 流式工具调用分片按 index 合并为完整调用；参数为增量片段时按序拼接。 */
export function accumulateToolCallDeltas(
  deltas: Array<{ index: number; id?: string; name?: string; argumentsDelta?: string }>,
): ToolCall[] {
  const byIndex = new Map<number, ToolCall>();
  for (const delta of deltas) {
    const current = byIndex.get(delta.index) ?? { id: "", name: "", arguments: "" };
    byIndex.set(delta.index, {
      id: current.id || delta.id || `call_${delta.index}`,
      name: delta.name ? `${current.name}${delta.name}`.trim() : current.name,
      arguments: `${current.arguments}${delta.argumentsDelta ?? ""}`,
    });
  }
  return [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => call);
}

/** 流式工具轮次：边推送增量边累积正文与工具调用；服务不支持工具时回退文本 JSON 协议。 */
export async function streamChatWithTools(
  opts: ChatStreamOptions,
  onEvent: (event: ChatStreamEvent) => void,
): Promise<ChatToolCompletionResult> {
  const protocol = protocolOf(opts.protocol);
  try {
    let content = "";
    let usage: TokenUsage | undefined;
    const toolDeltas: Array<{ index: number; id?: string; name?: string; argumentsDelta?: string }> = [];
    const response = await fetchResponse(opts, true);
    await consumeSse(response, protocol, opts, (event) => {
      if (event.type === "content_delta") content += event.delta;
      if (event.type === "tool_call_delta") toolDeltas.push(event);
      if (event.type === "usage") usage = event.usage;
      onEvent(event);
    });
    const toolCalls = accumulateToolCallDeltas(toolDeltas);
    if (!content && toolCalls.length === 0) throw new Error(`LLM ${protocol} stream response did not contain text content or tool calls`);
    return { content, model: opts.model, toolCalls, toolProtocol: "native", raw: undefined, ...(usage ? { usage } : {}) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!opts.tools?.length || !TOOL_CAPABILITY_ERROR.test(message)) throw error;
    const plain = await chatCompletion({
      ...opts,
      tools: undefined,
      messages: [{ role: "system", content: textToolInstruction(opts.tools) }, ...opts.messages],
    });
    const call = parseTextToolCall(plain.content);
    return {
      content: call ? "" : plain.content,
      model: plain.model,
      toolCalls: call ? [call] : [],
      toolProtocol: "text-json",
      raw: plain.raw,
    };
  }
}

export async function streamChat(
  opts: ChatStreamOptions,
  onEvent: (event: ChatStreamEvent) => void,
): Promise<ChatStreamResult> {
  const protocol = protocolOf(opts.protocol);
  const response = await fetchResponse(opts, true);
  await consumeSse(response, protocol, opts, onEvent);
  return { model: opts.model, protocol };
}

export async function listModels(baseUrl: string, apiKey?: string, timeoutMs = 10_000): Promise<string[]> {
  const resp = await fetch(modelsUrl(baseUrl), {
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) return [];
  const raw = (await resp.json()) as { data?: Array<{ id?: string }> };
  return (raw.data ?? []).map((m) => m.id).filter((v): v is string => typeof v === "string" && v.length > 0);
}
export interface ProviderProbeResult {
  ok: boolean;
  status?: number;
  latencyMs: number;
  models: string[];
  error?: string;
}

/** 供应商连接探测：按协议携带密钥访问 /models，失败时回传真实状态与错误。 */
export async function probeModels(opts: {
  baseUrl: string;
  apiKey?: string;
  protocol?: LlmProtocol;
  headers?: Record<string, string>;
  timeoutMs?: number;
}): Promise<ProviderProbeResult> {
  const started = Date.now();
  let response: Response;
  try {
    response = await fetch(modelsUrl(opts.baseUrl), {
      method: "GET",
      headers: headers({ apiKey: opts.apiKey, protocol: opts.protocol, headers: opts.headers }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - started, models: [], error: err instanceof Error ? err.message : String(err) };
  }
  const latencyMs = Date.now() - started;
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    return { ok: false, status: response.status, latencyMs, models: [], error: httpFailure(protocolOf(opts.protocol), response.status, detail).message };
  }
  let raw: { data?: Array<{ id?: unknown }>; models?: Array<{ name?: unknown }> };
  try {
    raw = (await response.json()) as { data?: Array<{ id?: unknown }>; models?: Array<{ name?: unknown }> };
  } catch {
    return { ok: false, status: response.status, latencyMs, models: [], error: `HTTP ${response.status}: 响应不是合法 JSON` };
  }
  const models = [
    ...(raw.data ?? []).map((model) => model.id),
    // Gemini 的 /models 返回 name="models/xxx"
    ...(raw.models ?? []).map((model) => typeof model.name === "string" ? model.name.replace(/^models\//, "") : undefined),
  ].filter((model): model is string => typeof model === "string" && model.length > 0);
  return { ok: true, status: response.status, latencyMs, models: [...new Set(models)] };
}
