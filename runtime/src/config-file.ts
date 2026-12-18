import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { applyKnownDefaults } from "./providers/model-catalog.ts";
import type { LlmProtocol, ProviderKind, ProviderModel, ProviderPreset } from "./providers/types.ts";

export interface ProjectConfig {
  configDir: string;
  configFile: string;
  llmPiAi: { providers: Record<string, unknown> };
  agentDefaultModel?: { provider: string; model: string; reasoningEffort?: string };
  runtime: Record<string, unknown>;
  storage: Record<string, unknown>;
  research: Record<string, unknown>;
  ui: Record<string, unknown>;
  error?: string;
}

const SENSITIVE_KEYS = new Set(["apikey", "secret", "token", "password", "authorization", "credentials"]);

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const values = value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
  return values.length > 0 ? values : undefined;
}

function stringMap(value: unknown): Record<string, string> | undefined {
  const raw = record(value);
  const output: Record<string, string> = {};
  for (const [key, item] of Object.entries(raw)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) continue;
    const text = stringValue(item);
    if (text !== undefined) output[key] = text;
  }
  return Object.keys(output).length > 0 ? output : undefined;
}

function publicValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicValue);
  if (value !== null && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEYS.has(key.toLowerCase())) continue;
      output[key] = publicValue(item);
    }
    return output;
  }
  return value;
}

function protocolOf(value: unknown): LlmProtocol {
  const protocol = stringValue(value)?.toLowerCase();
  if (protocol === "openai-responses") return "openai-responses";
  if (protocol === "anthropic-messages") return "anthropic-messages";
  if (protocol === "gemini-generate") return "gemini-generate";
  return "openai-chat";
}

function protocolList(value: unknown, fallback: LlmProtocol): LlmProtocol[] {
  const values = Array.isArray(value) ? value.map((item) => protocolOf(item)) : [fallback];
  return [...new Set(values)];
}

function modelOf(value: unknown, providerDefaults: Record<string, unknown>): ProviderModel | null {
  if (typeof value === "string") {
    const id = value.trim();
    return id ? applyKnownDefaults({ id, name: id }) : null;
  }
  const raw = record(value);
  const id = stringValue(raw.id);
  if (!id) return null;
  const model: ProviderModel = { id };
  const name = stringValue(raw.name);
  const contextWindow = finiteNumber(raw.contextWindow);
  const maxTokens = finiteNumber(raw.maxTokens);
  const input = stringList(raw.input);
  const reasoningEfforts = record(raw.reasoningEfforts);
  const compat = record(raw.compat);
  if (name) model.name = name;
  if (contextWindow !== undefined) model.contextWindow = contextWindow;
  if (maxTokens !== undefined) model.maxTokens = maxTokens;
  if (input !== undefined) model.input = input;
  if (Object.keys(reasoningEfforts).length > 0) model.reasoningEfforts = publicValue(reasoningEfforts) as Record<string, string>;
  if (Object.keys(compat).length > 0) model.compat = publicValue(compat) as Record<string, unknown>;
  for (const [key, item] of Object.entries(raw)) {
    if (["id", "name", "contextWindow", "maxTokens", "input", "reasoningEfforts", "compat"].includes(key)) continue;
    if (SENSITIVE_KEYS.has(key.toLowerCase())) continue;
    model[key] = publicValue(item);
  }
  // 优先级：模型自身配置 > 已知模型公开参数 > 供应商默认值
  const resolved = applyKnownDefaults(model);
  if (resolved.contextWindow === undefined) resolved.contextWindow = finiteNumber(providerDefaults.defaultContextWindow);
  if (resolved.maxTokens === undefined) resolved.maxTokens = finiteNumber(providerDefaults.defaultMaxTokens);
  if (resolved.input === undefined) resolved.input = stringList(providerDefaults.defaultInput);
  return resolved;
}

function providerOf(id: string, value: unknown): ProviderPreset | null {
  const raw = record(value);
  const protocol = protocolOf(raw.api ?? raw.protocol);
  const baseUrl = stringValue(raw.baseURL ?? raw.baseUrl);
  if (!baseUrl) return null;
  const modelValues = Array.isArray(raw.models) ? raw.models : [];
  const modelDetails = modelValues.map((item) => modelOf(item, raw)).filter((item): item is ProviderModel => item !== null);
  const defaultModel = stringValue(raw.defaultModel) ?? modelDetails[0]?.id;
  if (!defaultModel) return null;
  const kindValue = stringValue(raw.kind)?.toLowerCase();
  const kind: ProviderKind = kindValue === "local" || /(^|[-_])local($|[-_])|ollama/i.test(id) ? "local" : "remote";
  const apiKeyEnv = stringValue(raw.apiKeyEnv);
  const contextWindow = finiteNumber(raw.defaultContextWindow);
  const defaultMaxTokens = finiteNumber(raw.defaultMaxTokens);
  const defaultInput = stringList(raw.defaultInput);
  const reasoning = stringValue(raw.reasoning);
  const headers = stringMap(raw.headers);
  // opencode 中转自 2026-09-05 起要求 x-opencode-session；未显式声明时按端点推导。
  const sessionHeader = stringValue(raw.sessionHeader) ?? (/opencode/i.test(baseUrl) ? "x-opencode-session" : undefined);
  const provider: ProviderPreset = {
    id,
    name: stringValue(raw.displayName ?? raw.name) ?? id,
    kind,
    protocol,
    protocols: protocolList(raw.protocols, protocol),
    baseUrl,
    defaultModel,
    models: modelDetails.map((model) => model.id),
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    requiresKey: kind === "remote" && apiKeyEnv !== undefined,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(defaultMaxTokens === undefined ? {} : { defaultMaxTokens }),
    ...(defaultInput === undefined ? {} : { defaultInput }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(Object.keys(record(raw.thinkingBudgets)).length === 0 ? {} : { thinkingBudgets: publicValue(raw.thinkingBudgets) as Record<string, number> }),
    ...(stringValue(raw.cacheRetention) === undefined ? {} : { cacheRetention: stringValue(raw.cacheRetention) }),
    ...(stringValue(raw.transport) === undefined ? {} : { transport: stringValue(raw.transport) }),
    ...(finiteNumber(raw.timeoutMs) === undefined ? {} : { timeoutMs: finiteNumber(raw.timeoutMs) }),
    ...(finiteNumber(raw.websocketConnectTimeoutMs) === undefined ? {} : { websocketConnectTimeoutMs: finiteNumber(raw.websocketConnectTimeoutMs) }),
    ...(finiteNumber(raw.streamIdleTimeoutMs) === undefined ? {} : { streamIdleTimeoutMs: finiteNumber(raw.streamIdleTimeoutMs) }),
    ...(finiteNumber(raw.maxRequestImageBytes) === undefined ? {} : { maxRequestImageBytes: finiteNumber(raw.maxRequestImageBytes) }),
    ...(finiteNumber(raw.requestImagePixelBudget) === undefined ? {} : { requestImagePixelBudget: finiteNumber(raw.requestImagePixelBudget) }),
    ...(finiteNumber(raw.requestImageMaxBytes) === undefined ? {} : { requestImageMaxBytes: finiteNumber(raw.requestImageMaxBytes) }),
    ...(Object.keys(record(raw.compat)).length === 0 ? {} : { compat: publicValue(raw.compat) as Record<string, unknown> }),
    ...(Object.keys(record(raw.retryPolicy)).length === 0 ? {} : { retryPolicy: publicValue(raw.retryPolicy) as { mode?: string; maxRetries?: number } }),
    ...(headers === undefined ? {} : { headers }),
    ...(sessionHeader === undefined ? {} : { sessionHeader }),
    ...(modelDetails.length > 0 ? { modelDetails } : {}),
    metadata: publicValue(raw) as Record<string, unknown>,
  };
  return provider;
}

export function configDirOf(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CORDISWARM_CONFIG_DIR?.trim();
  return path.resolve(configured || path.join(repoRoot, ".cordiswarm"));
}

export function configFileOf(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(configDirOf(repoRoot, env), "settings.yaml");
}

export function readProjectConfig(repoRoot: string, env: NodeJS.ProcessEnv = process.env): ProjectConfig {
  const configDir = configDirOf(repoRoot, env);
  const configFile = path.join(configDir, "settings.yaml");
  const base: ProjectConfig = {
    configDir,
    configFile,
    llmPiAi: { providers: {} },
    runtime: {},
    storage: {},
    research: {},
    ui: {},
  };
  if (!existsSync(configFile)) return base;
  try {
    const parsed = record(parse(readFileSync(configFile, "utf8")));
    const llm = record(parsed["llm-pi-ai"] ?? parsed.llmPiAi);
    const providers = record(llm.providers);
    const defaultModel = record(parsed["agent-default-model"] ?? parsed.agentDefaultModel);
    return {
      ...base,
      llmPiAi: { providers },
      ...(stringValue(defaultModel.provider) && stringValue(defaultModel.model) ? {
        agentDefaultModel: {
          provider: stringValue(defaultModel.provider)!,
          model: stringValue(defaultModel.model)!,
          ...(stringValue(defaultModel.reasoningEffort) ? { reasoningEffort: stringValue(defaultModel.reasoningEffort) } : {}),
        },
      } : {}),
      runtime: record(parsed.runtime),
      storage: record(parsed.storage),
      research: record(parsed.research),
      ui: record(parsed.ui),
    };
  } catch (error) {
    return { ...base, error: "无法读取 " + configFile + "：" + (error instanceof Error ? error.message : String(error)) };
  }
}

export function providerCatalogOf(project: ProjectConfig): ProviderPreset[] {
  return Object.entries(project.llmPiAi.providers)
    .map(([id, value]) => providerOf(id, value))
    .filter((provider): provider is ProviderPreset => provider !== null);
}
