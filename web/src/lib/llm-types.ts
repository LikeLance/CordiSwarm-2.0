/**
 * LLM 多供应商前端数据模型：与后端 `runtime/src/providers/*` 返回字段一一对应。
 */

export type ProviderKind = 'remote' | 'local';
export type LlmProtocol = 'openai-chat' | 'openai-responses' | 'anthropic-messages' | 'gemini-generate';
export type ThinkingEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ProviderModel {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: string[];
  reasoningEfforts?: Record<string, string | null>;
  compat?: Record<string, unknown>;
}

export interface ProviderPreset {
  id: string;
  name: string;
  kind: ProviderKind;
  protocol: LlmProtocol;
  protocols?: LlmProtocol[];
  baseUrl: string;
  defaultModel: string;
  models: string[];
  apiKeyEnv?: string;
  requiresKey: boolean;
  contextWindow?: number;
  defaultMaxTokens?: number;
  defaultInput?: string[];
  reasoning?: string;
  thinkingBudgets?: Record<string, number>;
  timeoutMs?: number;
  compat?: Record<string, unknown>;
  retryPolicy?: { mode?: string; maxRetries?: number };
  modelDetails?: ProviderModel[];
  /** 启用中的模型 id；缺省视为 models 全部启用。 */
  enabledModels?: string[];
  /** 运行时是否已解析到 API Key。 */
  apiKeySet?: boolean;
}

export interface OllamaStatus {
  running: boolean;
  managed: boolean;
  baseUrl: string;
  version?: string;
  models: string[];
  error?: string;
}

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

export interface LlmProvidersPayload {
  providers: ProviderPreset[];
  availablePresets: ProviderPreset[];
  selected: string;
  defaultProvider: string;
  protocols: LlmProtocol[];
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatResult {
  ok: boolean;
  content: string;
  provider: string;
  providerName: string;
  model: string;
  latencyMs: number;
  error?: string;
}

export type ChatStreamEvent =
  | { type: 'content_delta'; delta: string }
  | { type: 'reasoning_delta'; delta: string }
  | { type: 'done'; model: string; protocol: LlmProtocol }
  | { type: 'error'; error: string };
