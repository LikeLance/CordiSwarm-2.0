/** LLM provider manager: protocol selection, batch chat, streaming chat and Ollama lifecycle. */

import { randomUUID } from "node:crypto";
import path from "node:path";
import type { RuntimeConfig } from "../config.ts";
import { chatCompletion, chatCompletionWithTools, probeModels, streamChat, streamChatWithTools } from "./client.ts";
import { credentialRef } from "./credentials.ts";
import { applyKnownDefaults } from "./model-catalog.ts";
import { OllamaService } from "./ollama.ts";
import { DEFAULT_PROVIDER, providerPresetsFor } from "./presets.ts";
import type {
  ChatMessage,
  ChatResult,
  ChatStreamEvent,
  LlmProtocol,
  LlmProvidersPayload,
  LlmStatus,
  OllamaStatus,
  ProviderModel,
  ProviderPreset,
  ProviderRuntimeConfig,
  StoredProvider,
  ThinkingEffort,
  TokenUsage,
  ToolDefinition,
} from "./types.ts";
import { readJsonFile, writeJsonAtomic } from "../shared/json-store.ts";
import { redactText, registerSecrets } from "../swarm/approval.ts";
import { Semaphore } from "../swarm/semaphore.ts";
import { RuntimeError } from "../swarm/types.ts";

interface PersistedLlmConfig {
  provider: string;
  model: string;
  protocol?: LlmProtocol;
  thinkingEffort?: ThinkingEffort;
  customProviders?: StoredProvider[];
}

const PROVIDER_ID_PATTERN = /^[a-z0-9-_]+$/;
const PROVIDER_PROTOCOLS: readonly LlmProtocol[] = ["openai-chat", "openai-responses", "anthropic-messages", "gemini-generate"];

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringMap(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const output: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === "string") output[key] = item;
  }
  return Object.keys(output).length > 0 ? output : undefined;
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

/** 持久化的自定义供应商：字段非法或缺失关键项时丢弃该条，不写入半成品。 */
function parseStoredProvider(value: unknown): StoredProvider | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = optionalString(raw.id);
  const baseUrl = optionalString(raw.baseUrl);
  const defaultModel = optionalString(raw.defaultModel);
  if (!id || !PROVIDER_ID_PATTERN.test(id) || !baseUrl || !isHttpUrl(baseUrl) || !defaultModel) return null;
  const protocol = optionalString(raw.protocol) as LlmProtocol | undefined;
  const kind = raw.kind === "local" ? "local" : "remote";
  // 与 config-file 的自动规则一致：opencode 网关需要 x-opencode-session 路由头
  const sessionHeader = optionalString(raw.sessionHeader) ?? (/opencode/i.test(baseUrl) ? "x-opencode-session" : undefined);
  const models = Array.isArray(raw.models) ? raw.models.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim()) : [];
  const retryPolicy = raw.retryPolicy !== null && typeof raw.retryPolicy === "object" && !Array.isArray(raw.retryPolicy)
    ? (raw.retryPolicy as { mode?: unknown; maxRetries?: unknown })
    : undefined;
  const maxRetries = optionalNumber(retryPolicy?.maxRetries);
  const modelDetails = Array.isArray(raw.modelDetails)
    ? raw.modelDetails.flatMap((item): ProviderModel[] => {
      if (item === null || typeof item !== "object" || Array.isArray(item)) return [];
      const model = item as Record<string, unknown>;
      const modelId = optionalString(model.id);
      if (!modelId) return [];
      // 未声明或空声明的参数按模型 id 自动匹配补齐（别名、上下文、输入模态、思考档位）
      return [applyKnownDefaults({
        id: modelId,
        name: optionalString(model.name) ?? modelId,
        ...(optionalNumber(model.contextWindow) === undefined ? {} : { contextWindow: optionalNumber(model.contextWindow)! }),
        ...(optionalNumber(model.maxTokens) === undefined ? {} : { maxTokens: optionalNumber(model.maxTokens)! }),
        ...(Array.isArray(model.input) ? { input: model.input.filter((tag): tag is string => typeof tag === "string" && tag.trim() !== "") } : {}),
        ...(model.reasoningEfforts !== null && typeof model.reasoningEfforts === "object" && !Array.isArray(model.reasoningEfforts)
          ? { reasoningEfforts: Object.fromEntries(Object.entries(model.reasoningEfforts as Record<string, unknown>).map(([key, budget]) => [key, optionalString(budget) ?? null])) }
          : {}),
      })];
    })
    : undefined;
  const enabledModels = Array.isArray(raw.enabledModels)
    ? raw.enabledModels.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim())
    : undefined;
  return {
    id,
    name: optionalString(raw.name) ?? id,
    kind,
    protocol: protocol && PROVIDER_PROTOCOLS.includes(protocol) ? protocol : "openai-chat",
    ...(sessionHeader === undefined ? {} : { sessionHeader }),
    baseUrl,
    defaultModel,
    models,
    ...(modelDetails && modelDetails.length > 0 ? { modelDetails } : {}),
    ...(enabledModels && enabledModels.length > 0 ? { enabledModels } : {}),
    ...(optionalString(raw.apiKey) === undefined ? {} : { apiKey: optionalString(raw.apiKey)! }),
    ...(optionalString(raw.apiKeyEnv) === undefined ? {} : { apiKeyEnv: optionalString(raw.apiKeyEnv)! }),
    ...(typeof raw.requiresKey === "boolean" ? { requiresKey: raw.requiresKey } : {}),
    ...(optionalNumber(raw.timeoutMs) === undefined ? {} : { timeoutMs: optionalNumber(raw.timeoutMs)! }),
    ...(stringMap(raw.headers) === undefined ? {} : { headers: stringMap(raw.headers)! }),
    ...(optionalNumber(raw.contextWindow) === undefined ? {} : { contextWindow: optionalNumber(raw.contextWindow)! }),
    ...(optionalNumber(raw.defaultMaxTokens) === undefined ? {} : { defaultMaxTokens: optionalNumber(raw.defaultMaxTokens)! }),
    ...(retryPolicy === undefined ? {} : { retryPolicy: { ...(optionalString(retryPolicy.mode) === undefined ? {} : { mode: optionalString(retryPolicy.mode)! }), ...(maxRetries === undefined ? {} : { maxRetries }) } }),
  };
}

/** RPC 入参校验：id 只允许 [a-z0-9-_]，baseUrl 与 defaultModel 必填。 */
export function requireStoredProvider(input: unknown): StoredProvider {
  const raw = input !== null && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const id = optionalString(raw.id) ?? "";
  if (!id) throw new RuntimeError("INVALID_INPUT", "llm.provider.upsert 需要 params.id 为非空字符串");
  if (!PROVIDER_ID_PATTERN.test(id)) throw new RuntimeError("INVALID_INPUT", `供应商标识 ${id} 只允许小写字母、数字、- 与 _`);
  const baseUrl = optionalString(raw.baseUrl);
  if (!baseUrl) throw new RuntimeError("INVALID_INPUT", "llm.provider.upsert 需要 params.baseUrl 为非空字符串");
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    throw new RuntimeError("INVALID_INPUT", "llm.provider.upsert 需要 params.baseUrl 为合法 URL");
  }
  if (!["http:", "https:"].includes(parsedUrl.protocol) || !parsedUrl.hostname) {
    throw new RuntimeError("INVALID_INPUT", "llm.provider.upsert 仅支持带主机名的 http/https Base URL");
  }
  if (!optionalString(raw.defaultModel)) throw new RuntimeError("INVALID_INPUT", "llm.provider.upsert 需要 params.defaultModel 为非空字符串");
  const parsed = parseStoredProvider({ ...raw, id });
  if (!parsed) throw new RuntimeError("INVALID_INPUT", `供应商标识 ${id} 不合法`);
  return parsed;
}

/** 自定义供应商转成与预设同形的运行条目；apiKey 不进入该结构。协议固定开放四种可选。 */
function storedPreset(stored: StoredProvider): ProviderPreset {
  return {
    id: stored.id,
    name: stored.name,
    kind: stored.kind,
    protocol: stored.protocol,
    protocols: [...PROVIDER_PROTOCOLS],
    baseUrl: stored.baseUrl,
    defaultModel: stored.defaultModel,
    models: [...stored.models],
    ...(stored.modelDetails && stored.modelDetails.length > 0 ? { modelDetails: stored.modelDetails.map((model) => ({ ...model })) } : {}),
    ...(stored.enabledModels && stored.enabledModels.length > 0 ? { enabledModels: [...stored.enabledModels] } : {}),
    ...(stored.apiKeyEnv === undefined ? {} : { apiKeyEnv: stored.apiKeyEnv }),
    requiresKey: stored.requiresKey ?? stored.kind === "remote",
    ...(stored.timeoutMs === undefined ? {} : { timeoutMs: stored.timeoutMs }),
    ...(stored.headers === undefined ? {} : { headers: { ...stored.headers } }),
    ...(stored.sessionHeader === undefined ? {} : { sessionHeader: stored.sessionHeader }),
    ...(stored.contextWindow === undefined ? {} : { contextWindow: stored.contextWindow }),
    ...(stored.defaultMaxTokens === undefined ? {} : { defaultMaxTokens: stored.defaultMaxTokens }),
    ...(stored.retryPolicy === undefined ? {} : { retryPolicy: { ...stored.retryPolicy } }),
  };
}

/** 唯一的后端密钥解析入口：解析结果同时登记给统一脱敏。 */
function resolveApiKey(cfg: RuntimeConfig, preset: ProviderPreset, runtimeKeys: Map<string, string>, storedKey?: string): string {
  const runtime = runtimeKeys.get(preset.id);
  if (runtime !== undefined) {
    registerSecrets([runtime]);
    return runtime;
  }
  const fromEnv = preset.apiKeyEnv ? process.env[preset.apiKeyEnv] ?? "" : "";
  // 环境变量缺失时按 apiKeyEnv 名读取 DSH 凭据文件的 refs 段，密钥不落盘、不打印。
  const fromCredentials = !fromEnv && preset.apiKeyEnv ? credentialRef(preset.apiKeyEnv) : "";
  const fromCfg = preset.id === "deepseek" ? cfg.deepseekApiKey : "";
  const key = storedKey || fromCfg || fromEnv || fromCredentials;
  registerSecrets([key]);
  return key;
}

/** 思考强度档位集合：llm.select 与持久化读取共用同一白名单。 */
const THINKING_EFFORTS: readonly ThinkingEffort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function isThinkingEffort(value: unknown): value is ThinkingEffort {
  return typeof value === "string" && (THINKING_EFFORTS as readonly string[]).includes(value);
}

export function normalizeThinkingEffort(value: unknown): ThinkingEffort {
  return isThinkingEffort(value) ? value : "off";
}

const THINKING_EFFORT_ORDER: ThinkingEffort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** 模型声明能力时拒绝沿用旧模型不支持的档位；有模型条目但无能力声明时关闭思考。 */
function effortForModel(value: ThinkingEffort, model: ProviderModel | undefined, provider: ProviderPreset, clampUnknown = true): ThinkingEffort {
  const declared = model?.reasoningEfforts;
  // Ollama exposes arbitrary local model ids and is intentionally dynamic; for
  // other providers, missing capability metadata means the client cannot emit
  // a reasoning parameter safely, so status must report thinking as disabled.
  if (!model) {
    // Built-in providers historically accepted the full effort enum even
    // before per-model metadata existed; keep that compatibility. Dynamic
    // custom models still pass through the model branch below and clamp safely.
    return value;
  }
  if (!declared || Object.keys(declared).length === 0) {
    if (model.compat?.supportsReasoningEffort === true || provider.compat?.supportsReasoningEffort === true) return value;
    return clampUnknown ? "off" : value;
  }
  if (Object.prototype.hasOwnProperty.call(declared, value)) return value;
  const fallback = THINKING_EFFORT_ORDER.find((effort) => Object.prototype.hasOwnProperty.call(declared, effort));
  return fallback ?? "off";
}

function modelIsValid(model: string, provider: ProviderPreset): boolean {
  if (!model) return false;
  if (provider.id === "ollama") return true;
  if (provider.enabledModels?.length && !provider.enabledModels.includes(model)) return false;
  const declared = new Set([
    ...provider.models,
    ...(provider.modelDetails ?? []).map((detail) => detail.id),
  ]);
  if (declared.size > 0) return declared.has(model);
  return true;
}

export interface ProviderKeyStore {
  load(): Map<string, string>;
  save(keys: ReadonlyMap<string, string>): void;
}

export class LlmProviderManager {
  private readonly cfg: RuntimeConfig;
  private catalog: readonly ProviderPreset[];
  /** 用户自定义供应商（含后端密钥），合并进 catalog 并持久化到 store。 */
  private customProviders: StoredProvider[] = [];
  private runtimeKeys: Map<string, string>;
  private readonly keyStore?: ProviderKeyStore;
  /** 会话标识：opencode 中转要求每次请求携带，进程内稳定以保持缓存亲和。 */
  private readonly callSessionId = randomUUID();
  private readonly ollama: OllamaService;
  private selectedId: string;
  private selectedModel: string;
  private selectedProtocol: LlmProtocol;
  private selectedThinkingEffort: ThinkingEffort;
  private readonly persistFile: string;
  /** 全局并发闸门：限制同时在飞的模型请求数，多团队并发时按先到先得排队。 */
  private readonly gate: Semaphore;

  constructor(cfg: RuntimeConfig, keyStore?: ProviderKeyStore) {
    this.cfg = cfg;
    this.keyStore = keyStore;
    this.runtimeKeys = keyStore?.load() ?? new Map();
    this.persistFile = path.join(cfg.storeDir, "llm-config.json");
    const saved = this.readPersisted();
    this.customProviders = saved?.customProviders ?? [];
    this.catalog = this.mergedCatalog();
    const projectDefault = cfg.project.agentDefaultModel;
    const migrateLegacyDeepseek =
      saved?.provider === "deepseek" &&
      projectDefault?.provider === "opencode-go-dsh" &&
      (saved.model === "" || /^deepseek(?:-|$)/i.test(saved.model));
    const first = migrateLegacyDeepseek
      ? projectDefault.provider
      : saved?.provider ?? cfg.llmProvider ?? DEFAULT_PROVIDER;
    this.selectedId = this.catalog.some((provider) => provider.id === first) ? first : this.catalog[0]?.id ?? DEFAULT_PROVIDER;
    const preset = this.preset();
    this.selectedModel = migrateLegacyDeepseek
      ? projectDefault.model
      : saved?.model ?? "";
    const savedModelWasInvalid = !migrateLegacyDeepseek && Boolean(saved?.model && !modelIsValid(saved.model, preset));
    if (savedModelWasInvalid) this.selectedModel = preset.defaultModel;
    this.selectedProtocol = migrateLegacyDeepseek
      ? preset.protocol
      : saved?.protocol ?? (cfg.llmProtocol as LlmProtocol || preset.protocol);
    if (!(preset.protocols ?? [preset.protocol]).includes(this.selectedProtocol)) this.selectedProtocol = preset.protocol;
    const configuredEffort = normalizeThinkingEffort(projectDefault?.reasoningEffort);
    const configuredThinkingEffort = migrateLegacyDeepseek
      ? configuredEffort
      : saved?.thinkingEffort
        ?? (projectDefault?.reasoningEffort ? configuredEffort : normalizeThinkingEffort(process.env.LLM_THINKING_EFFORT));
    this.selectedThinkingEffort = effortForModel(
      configuredThinkingEffort,
      this.model(),
      preset,
    );
    if (migrateLegacyDeepseek || savedModelWasInvalid || (saved?.thinkingEffort !== undefined && this.selectedThinkingEffort !== configuredThinkingEffort)) this.writePersisted();
    this.gate = new Semaphore(cfg.llmConcurrency);
    this.ollama = new OllamaService({ baseUrl: cfg.ollamaBaseUrl, bin: cfg.ollamaBin });
  }

  /** 合并顺序：出厂 → 项目 → 自定义（同 id 覆盖）。 */
  private mergedCatalog(): readonly ProviderPreset[] {
    const base = providerPresetsFor(this.cfg).filter((p) => !this.customProviders.some((c) => c.id === p.id));
    return [...base, ...this.customProviders.map(storedPreset)];
  }

  private readPersisted(): PersistedLlmConfig | null {
    const raw = readJsonFile<Partial<PersistedLlmConfig> | null>(this.persistFile, null);
    if (!raw) return null;
    return {
      provider: typeof raw.provider === "string" ? raw.provider : "",
      model: typeof raw.model === "string" ? raw.model : "",
      protocol: typeof raw.protocol === "string" ? raw.protocol as LlmProtocol : undefined,
      ...(typeof raw.thinkingEffort === "string" ? { thinkingEffort: normalizeThinkingEffort(raw.thinkingEffort) } : {}),
      ...(Array.isArray(raw.customProviders)
        ? { customProviders: raw.customProviders.map(parseStoredProvider).filter((p): p is StoredProvider => p !== null) }
        : {}),
    };
  }

  private writePersisted(): void {
    writeJsonAtomic(this.persistFile, {
      provider: this.selectedId,
      model: this.selectedModel,
      protocol: this.selectedProtocol,
      thinkingEffort: this.selectedThinkingEffort,
      ...(this.customProviders.length === 0 ? {} : { customProviders: this.customProviders }),
    });
  }

  /** 自定义供应商的后端密钥：只用于请求，不进入任何回包。 */
  private storedKeyOf(id: string): string | undefined {
    return this.customProviders.find((provider) => provider.id === id)?.apiKey;
  }

  private preset(id = this.selectedId): ProviderPreset {
    return this.catalog.find((provider) => provider.id === id) ?? this.catalog[0]!;
  }

  /** 新增或更新自定义供应商；同 id 覆盖。 */
  upsertProvider(input: StoredProvider): { provider: ProviderPreset; providers: ProviderPreset[]; availablePresets: ProviderPreset[] } {
    if (this.keyStore) {
      const previous = this.catalog.find((p) => p.id === input.id);
      if (input.apiKey || (previous && previous.baseUrl !== input.baseUrl)) {
        this.updateKey(input.id, input.apiKey);
      }
      input = { ...input, apiKey: undefined };
    }
    const index = this.customProviders.findIndex((provider) => provider.id === input.id);
    if (index >= 0) this.customProviders[index] = input;
    else this.customProviders.push(input);
    this.catalog = this.mergedCatalog();
    this.writePersisted();
    const payload = this.list();
    return { provider: this.preset(input.id), providers: payload.providers, availablePresets: payload.availablePresets };
  }

  /** 删除自定义供应商；出厂与项目预设不可删除。 */
  removeProvider(id: string): { providers: ProviderPreset[]; availablePresets: ProviderPreset[] } {
    const index = this.customProviders.findIndex((provider) => provider.id === id);
    if (index < 0) throw new RuntimeError("INVALID_INPUT", `供应商 ${id} 不是自定义供应商，无法删除`);
    this.updateKey(id);
    this.customProviders.splice(index, 1);
    this.catalog = this.mergedCatalog();
    if (!this.catalog.some((provider) => provider.id === this.selectedId)) {
      this.selectedId = this.catalog[0]?.id ?? DEFAULT_PROVIDER;
      this.selectedModel = "";
    }
    this.writePersisted();
    const payload = this.list();
    return { providers: payload.providers, availablePresets: payload.availablePresets };
  }

  private updateKey(id: string, key?: string): void {
    const next = new Map(this.runtimeKeys);
    if (key) next.set(id, key);
    else if (!next.delete(id)) return;
    this.keyStore?.save(next);
    this.runtimeKeys = next;
  }

  /** 首次设置时只探测用户填写的地址，不改变当前供应商。 */
  async previewModels(input: unknown): Promise<{ models: string[]; error?: string }> {
    const fields = (input ?? {}) as Record<string, unknown>;
    const baseUrl = optionalString(fields.baseUrl);
    const apiKey = optionalString(fields.apiKey);
    const protocol = optionalString(fields.protocol) as LlmProtocol;
    if (!baseUrl || !isHttpUrl(baseUrl)) return { models: [], error: "请填写完整的 http 或 https 服务地址" };
    if (!PROVIDER_PROTOCOLS.includes(protocol)) return { models: [], error: "请选择接口协议" };
    const result = await probeModels({ baseUrl, protocol, apiKey });
    if (result.ok) return { models: result.models };
    // 部分兼容服务会在错误正文回显请求内容。
    return { models: [], error: result.status ? `HTTP ${result.status}，请核对服务地址和 API Key` : "无法连接，请检查服务地址与网络" };
  }

  /** 探测供应商 /models：真实请求，返回状态、延迟与模型数。 */
  async testProvider(id: string): Promise<{ ok: boolean; status?: number; latencyMs: number; modelCount?: number; error?: string }> {
    const preset = this.catalog.find((provider) => provider.id === id);
    if (!preset) throw new RuntimeError("INVALID_INPUT", `未知供应商 "${id}"`);
    const result = await probeModels({
      baseUrl: preset.baseUrl,
      apiKey: resolveApiKey(this.cfg, preset, this.runtimeKeys, this.storedKeyOf(id)),
      protocol: preset.protocol,
      timeoutMs: preset.timeoutMs ?? 10_000,
      ...(preset.headers === undefined ? {} : { headers: preset.headers }),
    });
    return {
      ok: result.ok,
      ...(result.status === undefined ? {} : { status: result.status }),
      latencyMs: result.latencyMs,
      ...(result.ok ? { modelCount: result.models.length } : {}),
      ...(result.error === undefined ? {} : { error: redactText(result.error) }),
    };
  }

  /** 拉取供应商真实模型列表；失败返回空列表与脱敏错误。 */
  async providerModels(id: string): Promise<{ models: string[]; error?: string }> {
    const preset = this.catalog.find((provider) => provider.id === id);
    if (!preset) throw new RuntimeError("INVALID_INPUT", `未知供应商 "${id}"`);
    const result = await probeModels({
      baseUrl: preset.baseUrl,
      apiKey: resolveApiKey(this.cfg, preset, this.runtimeKeys, this.storedKeyOf(id)),
      protocol: preset.protocol,
      timeoutMs: preset.timeoutMs ?? 10_000,
      ...(preset.headers === undefined ? {} : { headers: preset.headers }),
    });
    return { models: result.models, ...(result.error === undefined ? {} : { error: redactText(result.error) }) };
  }

  private model(): ProviderModel | undefined {
    return this.preset().modelDetails?.find((model) => model.id === this.resolveModel());
  }

  private effectiveThinkingEffort(): ThinkingEffort {
    return effortForModel(this.selectedThinkingEffort, this.model(), this.preset());
  }

  private hasApiKey(preset: ProviderPreset): boolean {
    return resolveApiKey(this.cfg, preset, this.runtimeKeys, this.storedKeyOf(preset.id)) !== "";
  }

  /** 已安装：自定义条目、已有密钥、本地供应商，或当前选中项。 */
  private isInstalled(preset: ProviderPreset): boolean {
    if (this.customProviders.some((provider) => provider.id === preset.id)) return true;
    if (preset.kind === "local") return true;
    if (this.hasApiKey(preset)) return true;
    return preset.id === this.selectedId;
  }

  /** 从目录预设安装为可编辑供应商（写入 customProviders，预置 Base URL 与协议）。 */
  installFromPreset(id: string): { provider: ProviderPreset; providers: ProviderPreset[]; availablePresets: ProviderPreset[] } {
    const preset = this.catalog.find((provider) => provider.id === id);
    if (!preset) throw new RuntimeError("INVALID_INPUT", `未知供应商预设 "${id}"`);
    return this.upsertProvider({
      id: preset.id,
      name: preset.name,
      kind: preset.kind,
      protocol: preset.protocol,
      baseUrl: preset.baseUrl,
      defaultModel: preset.defaultModel,
      models: [...preset.models],
      ...(preset.apiKeyEnv === undefined ? {} : { apiKeyEnv: preset.apiKeyEnv }),
      requiresKey: preset.requiresKey,
      ...(preset.contextWindow === undefined ? {} : { contextWindow: preset.contextWindow }),
      ...(preset.defaultMaxTokens === undefined ? {} : { defaultMaxTokens: preset.defaultMaxTokens }),
      ...(preset.timeoutMs === undefined ? {} : { timeoutMs: preset.timeoutMs }),
      ...(preset.modelDetails === undefined ? {} : { modelDetails: preset.modelDetails }),
    });
  }

  list(): LlmProvidersPayload {
    const installed = this.catalog
      .filter((preset) => this.isInstalled(preset))
      .map((preset) => ({ ...preset, apiKeySet: this.hasApiKey(preset) }));
    const availablePresets = this.catalog
      .filter((preset) => !this.isInstalled(preset) && preset.kind === "remote")
      .map((preset) => ({
        id: preset.id,
        name: preset.name,
        kind: preset.kind,
        protocol: preset.protocol,
        ...(preset.protocols === undefined ? {} : { protocols: preset.protocols }),
        baseUrl: preset.baseUrl,
        defaultModel: preset.defaultModel,
        models: [],
        ...(preset.apiKeyEnv === undefined ? {} : { apiKeyEnv: preset.apiKeyEnv }),
        requiresKey: preset.requiresKey,
        apiKeySet: false,
      }));
    return {
      providers: installed,
      availablePresets,
      selected: this.selectedId,
      defaultProvider: this.cfg.project.agentDefaultModel?.provider ?? this.cfg.llmProvider ?? DEFAULT_PROVIDER,
      protocols: ["openai-chat", "openai-responses", "anthropic-messages", "gemini-generate"],
    };
  }

  async status(): Promise<LlmStatus> {
    const preset = this.preset();
    return {
      provider: this.selectedId,
      providerName: preset.name,
      kind: preset.kind,
      protocol: this.selectedProtocol,
      model: this.resolveModel(),
      baseUrl: this.cfg.llmBaseUrl || preset.baseUrl,
      apiKeySet: resolveApiKey(this.cfg, preset, this.runtimeKeys, this.storedKeyOf(preset.id)) !== "",
      thinkingEffort: this.effectiveThinkingEffort(),
      ...(this.model()?.contextWindow === undefined ? {} : { contextWindow: this.model()?.contextWindow }),
      ...(this.model()?.maxTokens === undefined ? {} : { maxTokens: this.model()?.maxTokens }),
      ...(this.model()?.input === undefined ? {} : { input: this.model()?.input }),
      ...(this.model()?.reasoningEfforts === undefined ? {} : { reasoningEfforts: this.model()?.reasoningEfforts }),
      ...(this.model()?.compat === undefined ? {} : { compat: this.model()?.compat }),
      ollama: await this.ollama.status(),
    };
  }

  async select(opts: { provider: string; model?: string; apiKey?: string; protocol?: LlmProtocol; thinkingEffort?: ThinkingEffort }): Promise<LlmStatus> {
    const preset = this.catalog.find((provider) => provider.id === opts.provider);
    if (!preset) throw new Error(`未知供应商 "${opts.provider}"，可选：${this.catalog.map((p) => p.id).join(", ")}`);
    const protocols = preset.protocols ?? [preset.protocol];
    if (opts.protocol && !protocols.includes(opts.protocol)) throw new Error(`供应商 ${preset.name} 不支持协议 ${opts.protocol}`);
    const providerChanged = opts.provider !== this.selectedId;
    this.selectedId = opts.provider;
    this.selectedProtocol = opts.protocol ?? (providerChanged ? ((this.cfg.llmProtocol as LlmProtocol) || preset.protocol) : this.selectedProtocol);
    if (!protocols.includes(this.selectedProtocol)) this.selectedProtocol = preset.protocol;
    if (typeof opts.model === "string" && opts.model.trim()) this.selectedModel = opts.model.trim();
    else if (providerChanged) this.selectedModel = "";
    if (typeof opts.apiKey === "string" && opts.apiKey.trim()) this.updateKey(opts.provider, opts.apiKey.trim());
    if (opts.thinkingEffort !== undefined) this.selectedThinkingEffort = normalizeThinkingEffort(opts.thinkingEffort);
    this.selectedThinkingEffort = effortForModel(this.selectedThinkingEffort, this.model(), preset);
    this.writePersisted();
    return await this.status();
  }

  resolveRuntime(): ProviderRuntimeConfig {
    const preset = this.preset();
    return {
      provider: this.selectedId,
      providerName: preset.name,
      kind: preset.kind,
      protocol: this.selectedProtocol,
      baseUrl: this.cfg.llmBaseUrl || preset.baseUrl,
      model: this.resolveModel(),
      apiKey: resolveApiKey(this.cfg, preset, this.runtimeKeys, this.storedKeyOf(preset.id)),
      requiresKey: preset.requiresKey,
      thinkingEffort: this.effectiveThinkingEffort(),
      ...(this.model()?.contextWindow === undefined ? {} : { contextWindow: this.model()?.contextWindow }),
      ...(this.model()?.maxTokens === undefined ? {} : { maxTokens: this.model()?.maxTokens }),
      ...(this.model()?.input === undefined ? {} : { input: this.model()?.input }),
      ...(this.model()?.reasoningEfforts === undefined ? {} : { reasoningEfforts: this.model()?.reasoningEfforts }),
      ...(this.model()?.compat === undefined ? {} : { compat: this.model()?.compat }),
      providerConfig: preset.metadata ?? {},
      ...(preset.timeoutMs === undefined ? {} : { timeoutMs: preset.timeoutMs }),
      ...(preset.retryPolicy === undefined ? {} : { retryPolicy: preset.retryPolicy }),
      ...(preset.headers === undefined ? {} : { headers: preset.headers }),
      ...(preset.sessionHeader === undefined ? {} : { sessionHeader: preset.sessionHeader }),
      sessionId: this.callSessionId,
    };
  }

  async transcribe(input: { provider?: string; model: string; audio: string; mime: string; language?: string; endpointPath?: string }): Promise<{ text: string }> {
    const preset = input.provider ? this.catalog.find(p => p.id === input.provider) : this.preset();
    if (!preset) throw new Error("语音转写供应商不存在，请在设置中重新选择");
    const apiKey = resolveApiKey(this.cfg, preset, this.runtimeKeys, this.storedKeyOf(preset.id));
    if (preset.requiresKey && !apiKey) throw new Error("语音转写供应商尚未配置 API Key");
    const bytes = Buffer.from(input.audio, "base64");
    if (!bytes.length || bytes.length > 25 * 1024 * 1024) throw new Error("录音为空或超过 25 MB");
    const extension = input.mime.includes("mp4") ? "m4a" : input.mime.includes("ogg") ? "ogg" : "webm";
    const base = (input.provider ? preset.baseUrl : this.cfg.llmBaseUrl || preset.baseUrl).replace(/\/+$/, "");
    const customPath = input.endpointPath?.trim();
    const candidates = customPath
      ? [`${base}/${customPath.replace(/^\/+/, "")}`]
      : [...new Set([
          `${base}/audio/transcriptions`,
          base.endsWith("/v1") ? `${base}/audio/transcriptions` : `${base}/v1/audio/transcriptions`,
        ])];
    let lastError = "";
    for (const endpoint of candidates) {
      const form = new FormData();
      form.append("file", new Blob([bytes], { type: input.mime }), "recording." + extension);
      form.append("model", input.model);
      if (input.language && input.language !== "auto") form.append("language", input.language);
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { ...(preset.headers ?? {}), ...(apiKey ? { Authorization: "Bearer " + apiKey } : {}) },
        body: form,
        signal: AbortSignal.timeout(120000),
      });
      if (response.ok) {
        const result = await response.json() as { text?: string };
        if (typeof result.text !== "string") throw new Error(`语音转写接口 ${endpoint} 没有返回 text 字段`);
        return { text: result.text };
      }
      const detail = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 240);
      lastError = `HTTP ${response.status}${detail ? `：${detail}` : ""}`;
      if (response.status !== 404 && response.status !== 405) break;
    }
    throw new Error(`语音转写失败（${lastError || "接口不可用"}）。已尝试 OpenAI 风格路径，请检查供应商 Base URL、/v1 路径、模型和权限`);
  }

  private resolveModel(): string {
    return this.selectedModel || this.cfg.llmModel || this.preset().defaultModel;
  }

  /** 最终请求头：供应商声明的附加头 + 会话标识头（会话可按调用覆盖）。 */
  private headersFor(rt: ProviderRuntimeConfig, sessionId?: string): Record<string, string> {
    const headers = { ...(rt.headers ?? {}) };
    if (rt.sessionHeader) headers[rt.sessionHeader] = sessionId ?? rt.sessionId ?? this.callSessionId;
    return headers;
  }

  async chat(messages: ChatMessage[], opts: { temperature?: number; maxTokens?: number; signal?: AbortSignal; sessionId?: string } = {}): Promise<ChatResult> {
    const rt = this.resolveRuntime();
    const started = Date.now();
    if (rt.requiresKey && !rt.apiKey) return { ok: false, content: "", provider: rt.provider, providerName: rt.providerName, model: rt.model, latencyMs: Date.now() - started, error: `供应商 ${rt.providerName} 未配置 API Key` };
    try {
      const result = await this.gate.run(() => chatCompletion({ baseUrl: rt.baseUrl, apiKey: rt.apiKey, model: rt.model, messages, temperature: opts.temperature, maxTokens: opts.maxTokens ?? rt.maxTokens, signal: opts.signal, protocol: rt.protocol, kind: rt.kind, thinking: rt.thinkingEffort ?? "off", thinkingBudgets: this.preset().thinkingBudgets, reasoningEfforts: rt.reasoningEfforts, compat: rt.compat, headers: this.headersFor(rt, opts.sessionId), retryPolicy: rt.retryPolicy, timeoutMs: rt.timeoutMs ?? (rt.kind === "local" ? 600_000 : undefined) }));
      return {
        ok: true,
        content: result.content,
        provider: rt.provider,
        providerName: rt.providerName,
        model: result.model,
        latencyMs: Date.now() - started,
        ...(result.finishReason === undefined ? {} : { finishReason: result.finishReason }),
      };
    } catch (err) {
      return { ok: false, content: "", provider: rt.provider, providerName: rt.providerName, model: rt.model, latencyMs: Date.now() - started, error: redactText((err as Error).message) };
    }
  }

  /**
   * 工具轮次调用：把工具定义交给当前协议的供应商，返回正文与工具调用。
   * 失败时按 chat 的约定返回结构化错误，不伪造结果。
   */
  async chatWithTools(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    opts: { temperature?: number; maxTokens?: number; signal?: AbortSignal; sessionId?: string } = {},
  ): Promise<ChatResult> {
    const rt = this.resolveRuntime();
    const started = Date.now();
    if (rt.requiresKey && !rt.apiKey) {
      return { ok: false, content: "", toolCalls: [], toolProtocol: "native", provider: rt.provider, providerName: rt.providerName, model: rt.model, latencyMs: Date.now() - started, error: `供应商 ${rt.providerName} 未配置 API Key` };
    }
    try {
      const result = await this.gate.run(() => chatCompletionWithTools({
        baseUrl: rt.baseUrl,
        apiKey: rt.apiKey,
        model: rt.model,
        messages,
        tools,
        temperature: opts.temperature,
        maxTokens: opts.maxTokens ?? rt.maxTokens,
        signal: opts.signal,
        protocol: rt.protocol,
        kind: rt.kind,
        thinking: rt.thinkingEffort ?? "off",
        thinkingBudgets: this.preset().thinkingBudgets,
        reasoningEfforts: rt.reasoningEfforts,
        compat: rt.compat,
        headers: this.headersFor(rt, opts.sessionId),
        retryPolicy: rt.retryPolicy,
        timeoutMs: rt.timeoutMs ?? (rt.kind === "local" ? 600_000 : undefined),
      }));
      return {
        ok: true,
        content: result.content,
        toolCalls: result.toolCalls,
        toolProtocol: result.toolProtocol,
        ...(result.usage ? { usage: result.usage } : {}),
        provider: rt.provider,
        providerName: rt.providerName,
        model: result.model,
        latencyMs: Date.now() - started,
      };
    } catch (err) {
      return { ok: false, content: "", toolCalls: [], toolProtocol: "native", provider: rt.provider, providerName: rt.providerName, model: rt.model, latencyMs: Date.now() - started, error: redactText((err as Error).message) };
    }
  }

  async chatStream(messages: ChatMessage[], opts: { temperature?: number; maxTokens?: number; signal?: AbortSignal; sessionId?: string } = {}, onEvent: (event: ChatStreamEvent) => void): Promise<ChatResult> {
    const rt = this.resolveRuntime();
    const started = Date.now();
    if (rt.requiresKey && !rt.apiKey) {
      const error = `供应商 ${rt.providerName} 未配置 API Key`;
      onEvent({ type: "error", error });
      return { ok: false, content: "", provider: rt.provider, providerName: rt.providerName, model: rt.model, latencyMs: Date.now() - started, error };
    }
    let content = "";
    let streamError = "";
    try {
      await this.gate.run(() => streamChat({ baseUrl: rt.baseUrl, apiKey: rt.apiKey, model: rt.model, messages, temperature: opts.temperature, maxTokens: opts.maxTokens ?? rt.maxTokens, signal: opts.signal, protocol: rt.protocol, kind: rt.kind, thinking: rt.thinkingEffort ?? "off", thinkingBudgets: this.preset().thinkingBudgets, reasoningEfforts: rt.reasoningEfforts, compat: rt.compat, headers: this.headersFor(rt, opts.sessionId), retryPolicy: rt.retryPolicy, timeoutMs: rt.timeoutMs ?? (rt.kind === "local" ? 600_000 : undefined) }, (event) => { if (event.type === "content_delta") content += event.delta; if (event.type === "error") streamError = event.error; onEvent(event); }));
      if (streamError) return { ok: false, content, provider: rt.provider, providerName: rt.providerName, model: rt.model, latencyMs: Date.now() - started, error: streamError };
      return { ok: true, content, provider: rt.provider, providerName: rt.providerName, model: rt.model, latencyMs: Date.now() - started };
    } catch (err) {
      const error = redactText((err as Error).message);
      onEvent({ type: "error", error });
      return { ok: false, content, provider: rt.provider, providerName: rt.providerName, model: rt.model, latencyMs: Date.now() - started, error };
    }
  }

  /**
   * 流式工具轮次：增量事件按原样推送（content_delta / reasoning_delta / tool_call_delta / usage），
   * 结束时返回完整正文与工具调用，供会话工具循环边推边用。
   */
  async chatStreamWithTools(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    opts: { temperature?: number; maxTokens?: number; signal?: AbortSignal; sessionId?: string } = {},
    onEvent: (event: ChatStreamEvent) => void,
  ): Promise<ChatResult> {
    const rt = this.resolveRuntime();
    const started = Date.now();
    if (rt.requiresKey && !rt.apiKey) {
      const error = `供应商 ${rt.providerName} 未配置 API Key`;
      onEvent({ type: "error", error });
      return { ok: false, content: "", toolCalls: [], toolProtocol: "native", provider: rt.provider, providerName: rt.providerName, model: rt.model, latencyMs: Date.now() - started, error };
    }
    let content = "";
    let streamError = "";
    let usage: TokenUsage | undefined;
    try {
      const result = await this.gate.run(() =>
        streamChatWithTools(
          {
            baseUrl: rt.baseUrl,
            apiKey: rt.apiKey,
            model: rt.model,
            messages,
            tools,
            temperature: opts.temperature,
            maxTokens: opts.maxTokens ?? rt.maxTokens,
            signal: opts.signal,
            protocol: rt.protocol,
            kind: rt.kind,
            thinking: rt.thinkingEffort ?? "off",
            thinkingBudgets: this.preset().thinkingBudgets,
            reasoningEfforts: rt.reasoningEfforts,
            compat: rt.compat,
            headers: this.headersFor(rt, opts.sessionId),
            retryPolicy: rt.retryPolicy,
            timeoutMs: rt.timeoutMs ?? (rt.kind === "local" ? 600_000 : undefined),
          },
          (event) => {
            if (event.type === "content_delta") content += event.delta;
            if (event.type === "error") streamError = event.error;
            if (event.type === "usage") usage = event.usage;
            onEvent(event);
          },
        ),
      );
      if (streamError) {
        return { ok: false, content, toolCalls: [], toolProtocol: "native", provider: rt.provider, providerName: rt.providerName, model: rt.model, latencyMs: Date.now() - started, ...(usage ? { usage } : {}), error: streamError };
      }
      return {
        ok: true,
        content: result.content,
        toolCalls: result.toolCalls,
        toolProtocol: result.toolProtocol,
        provider: rt.provider,
        providerName: rt.providerName,
        model: result.model || rt.model,
        latencyMs: Date.now() - started,
        ...(result.usage ?? usage ? { usage: result.usage ?? usage } : {}),
      };
    } catch (err) {
      const error = redactText((err as Error).message);
      onEvent({ type: "error", error });
      return { ok: false, content, toolCalls: [], toolProtocol: "native", provider: rt.provider, providerName: rt.providerName, model: rt.model, latencyMs: Date.now() - started, error };
    }
  }

  ollamaStatus(): Promise<OllamaStatus> { return this.ollama.status(); }
  ollamaStart(): Promise<OllamaStatus> { return this.ollama.start(); }
  ollamaStop(): Promise<OllamaStatus> { return this.ollama.stop(); }
}
