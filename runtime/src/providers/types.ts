/** LLM 供应商抽象：预设 / 运行时配置 / 状态 / 对话消息。 */

/** 供应商类型：remote = 远程 API；local = 本地推理服务 */
export type ProviderKind = "remote" | "local";

/** Native wire protocols supported by the provider adapter layer. */
export type LlmProtocol =
  | "openai-chat"
  | "openai-responses"
  | "anthropic-messages"
  | "gemini-generate";

/** Runtime reasoning budget exposed to the workbench. */
export type ThinkingEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** DSH/CordiSwarm 模型条目：保留模型级能力与兼容参数。 */
export interface ProviderModel {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: string[];
  reasoningEfforts?: Record<string, string | null>;
  compat?: Record<string, unknown>;
  [key: string]: unknown;
}

/** 供应商预设（出厂内置，与具体密钥无关） */
export interface ProviderPreset {
  /** 稳定 id，如 deepseek / openai / ollama */
  id: string;
  /** 显示名 */
  name: string;
  kind: ProviderKind;
  /** Protocol used by the provider by default. */
  protocol: LlmProtocol;
  /** Optional protocol choices, used by providers exposing both OpenAI APIs. */
  protocols?: LlmProtocol[];
  /** Provider base URL. */
  baseUrl: string;
  defaultModel: string;
  /** 可选模型列表（ollama 从本地服务动态读取） */
  models: string[];
  /** 环境变量名（远程供应商 API Key） */
  apiKeyEnv?: string;
  /** 是否必须配置 API Key */
  requiresKey: boolean;
  /** DSH provider 默认能力元数据。 */
  contextWindow?: number;
  defaultMaxTokens?: number;
  defaultInput?: string[];
  reasoning?: string;
  thinkingBudgets?: Record<string, number>;
  cacheRetention?: string;
  transport?: string;
  timeoutMs?: number;
  websocketConnectTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  maxRequestImageBytes?: number;
  requestImagePixelBudget?: number;
  requestImageMaxBytes?: number;
  compat?: Record<string, unknown>;
  retryPolicy?: { mode?: string; maxRetries?: number };
  /** 供应商级附加请求头（非敏感）。 */
  headers?: Record<string, string>;
  /** 需要在请求上携带会话标识的头名（如 x-opencode-session）。 */
  sessionHeader?: string;
  modelDetails?: ProviderModel[];
  /** 启用中的模型 id；缺省视为 models 全部启用。 */
  enabledModels?: string[];
  metadata?: Record<string, unknown>;
  /** 列表回包补充：是否已解析到 API Key。 */
  apiKeySet?: boolean;
}

/** 用户在设置页新增的供应商：与预设同形，额外字段只存后端文件。 */
export interface StoredProvider {
  id: string;
  name: string;
  kind: ProviderKind;
  protocol: LlmProtocol;
  baseUrl: string;
  defaultModel: string;
  models: string[];
  /** 每模型参数：上下文、最大输出、模态、思考档位。 */
  modelDetails?: ProviderModel[];
  /** 启用中的模型 id；缺省视为 models 全部启用。 */
  enabledModels?: string[];
  /** 后端文件内的密钥，任何 RPC 回包都不携带。 */
  apiKey?: string;
  apiKeyEnv?: string;
  requiresKey?: boolean;
  timeoutMs?: number;
  headers?: Record<string, string>;
  /** 动态会话头：把 sessionId 注入该请求头（如 opencode 网关的 x-opencode-session）。 */
  sessionHeader?: string;
  contextWindow?: number;
  defaultMaxTokens?: number;
  retryPolicy?: { mode?: string; maxRetries?: number };
}

/** 供应商运行时配置：由 ProviderManager 解析出的当前生效参数 */
export interface ProviderRuntimeConfig {
  provider: string;
  providerName: string;
  kind: ProviderKind;
  protocol?: LlmProtocol;
  baseUrl: string;
  model: string;
  apiKey: string;
  requiresKey: boolean;
  thinkingEffort?: ThinkingEffort;
  contextWindow?: number;
  maxTokens?: number;
  input?: string[];
  reasoningEfforts?: Record<string, string | null>;
  compat?: Record<string, unknown>;
  providerConfig?: Record<string, unknown>;
  timeoutMs?: number;
  retryPolicy?: { mode?: string; maxRetries?: number };
  headers?: Record<string, string>;
  sessionHeader?: string;
  sessionId?: string;
}

/** Ollama 本地服务状态 */
export interface OllamaStatus {
  running: boolean;
  /** 是否由本运行时进程启动（managed=true 时才允许停止） */
  managed: boolean;
  baseUrl: string;
  version?: string;
  models: string[];
  error?: string;
}

/** llm.status 返回：当前供应商 + Ollama 状态 */
export interface LlmStatus {
  provider: string;
  providerName: string;
  kind: ProviderKind;
  protocol: LlmProtocol;
  model: string;
  baseUrl: string;
  apiKeySet: boolean;
  thinkingEffort: ThinkingEffort;
  contextWindow?: number;
  maxTokens?: number;
  input?: string[];
  reasoningEfforts?: Record<string, string | null>;
  compat?: Record<string, unknown>;
  ollama: OllamaStatus;
}

/** llm.providers 返回：providers 仅为已安装条目；availablePresets 供新增选择。 */
export interface LlmProvidersPayload {
  providers: ProviderPreset[];
  /** 可新增的预设（带 Base URL），尚未安装或无密钥。 */
  availablePresets: ProviderPreset[];
  selected: string;
  defaultProvider: string;
  protocols: LlmProtocol[];
}

/** 一次工具调用请求：id 用于把结果按协议回传。 */
export interface ToolCall {
  id: string;
  name: string;
  /** 原始 JSON 参数文本，由调用方解析校验。 */
  arguments: string;
}

/** 工具定义：JSON Schema 参数。 */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** 对话消息（OpenAI 兼容子集）；role=tool 表示一次工具执行结果。 */
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** assistant 消息携带的工具调用请求。 */
  toolCalls?: ToolCall[];
  /** role=tool 时对应的调用 id。 */
  toolCallId?: string;
  /** role=tool 时对应的工具名。 */
  name?: string;
}

/** 一次模型调用的真实用量（供应商返回 usage 时才有）。 */
export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
}

/** llm.chat 返回 */
export interface ChatResult {
  ok: boolean;
  content: string;
  provider: string;
  providerName: string;
  model: string;
  latencyMs: number;
  error?: string;
  /** 本轮模型请求的工具调用。 */
  toolCalls?: ToolCall[];
  /** 工具协议来源：native 为协议原生，text-json 为服务不支持时的文本回退。 */
  toolProtocol?: "native" | "text-json";
  /** 本轮调用的真实用量。 */
  usage?: TokenUsage;
  /** 服务端停止原因：stop / length 等。 */
  finishReason?: string;
}

export type ChatStreamEvent =
  | { type: "content_delta"; delta: string }
  | { type: "reasoning_delta"; delta: string }
  | { type: "tool_call_delta"; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: "usage"; usage: TokenUsage }
  | { type: "done"; model: string; protocol: LlmProtocol }
  | { type: "error"; error: string };
