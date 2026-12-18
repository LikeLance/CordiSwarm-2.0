/** 出厂供应商预设：全部走 OpenAI 兼容 /chat/completions，便于统一客户端复用。 */

import type { RuntimeConfig } from "../config.ts";
import { providerCatalogOf, readProjectConfig } from "../config-file.ts";
import type { ProviderPreset } from "./types.ts";

export const DEFAULT_PROVIDER = "deepseek";

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "deepseek",
    name: "DeepSeek 官方",
    kind: "remote",
    protocol: "openai-chat",
    baseUrl: "https://api.deepseek.com",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
    apiKeyEnv: "DEEPSEEK_API_KEY",
    requiresKey: true,
  },
  {
    id: "openai",
    name: "OpenAI",
    kind: "remote",
    protocol: "openai-chat",
    protocols: ["openai-chat", "openai-responses"],
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    models: ["gpt-4o-mini", "gpt-4o", "o3-mini"],
    apiKeyEnv: "OPENAI_API_KEY",
    requiresKey: true,
  },
  {
    id: "anthropic",
    name: "Anthropic Claude",
    kind: "remote",
    protocol: "anthropic-messages",
    baseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-4-20250514",
    models: ["claude-sonnet-4-20250514", "claude-3-5-haiku-20241022", "claude-opus-4-20250514"],
    apiKeyEnv: "ANTHROPIC_API_KEY",
    requiresKey: true,
  },
  {
    id: "gemini",
    name: "Google Gemini",
    kind: "remote",
    protocol: "gemini-generate",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.0-flash",
    models: ["gemini-2.0-flash", "gemini-2.5-flash", "gemini-2.5-pro"],
    apiKeyEnv: "GEMINI_API_KEY",
    requiresKey: true,
  },
  {
    id: "moonshot",
    name: "Moonshot Kimi",
    kind: "remote",
    protocol: "openai-chat",
    baseUrl: "https://api.moonshot.cn/v1",
    defaultModel: "moonshot-v1-8k",
    models: ["moonshot-v1-8k", "moonshot-v1-32k", "moonshot-v1-128k", "kimi-k2-0711-preview"],
    apiKeyEnv: "MOONSHOT_API_KEY",
    requiresKey: true,
  },
  {
    id: "zhipu",
    name: "智谱 GLM",
    kind: "remote",
    protocol: "openai-chat",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "glm-4-flash",
    models: ["glm-4-flash", "glm-4-plus", "glm-4-air", "glm-4.5", "glm-4.6"],
    apiKeyEnv: "ZHIPU_API_KEY",
    requiresKey: true,
  },
  {
    id: "qwen",
    name: "阿里百炼 Qwen",
    kind: "remote",
    protocol: "openai-chat",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen-plus",
    models: ["qwen-plus", "qwen-turbo", "qwen-max", "qwen3-235b-a22b-instruct"],
    apiKeyEnv: "DASHSCOPE_API_KEY",
    requiresKey: true,
  },
  {
    id: "siliconflow",
    name: "SiliconFlow",
    kind: "remote",
    protocol: "openai-chat",
    baseUrl: "https://api.siliconflow.cn/v1",
    defaultModel: "Qwen/Qwen3-8B",
    models: ["Qwen/Qwen3-8B", "Qwen/Qwen3-32B", "deepseek-ai/DeepSeek-V3", "deepseek-ai/DeepSeek-V3.1"],
    apiKeyEnv: "SILICONFLOW_API_KEY",
    requiresKey: true,
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    kind: "remote",
    protocol: "openai-chat",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "deepseek/deepseek-chat",
    models: ["deepseek/deepseek-chat", "anthropic/claude-sonnet-4", "google/gemini-2.5-flash", "openai/gpt-4o-mini"],
    apiKeyEnv: "OPENROUTER_API_KEY",
    requiresKey: true,
  },
  {
    id: "ollama",
    name: "Ollama 本地",
    kind: "local",
    protocol: "openai-chat",
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultModel: "qwen3.5:4b",
    models: [],
    requiresKey: false,
  },
  {
    id: "local-llm",
    name: "local-llm 本地（ModelScope 权重）",
    kind: "local",
    protocol: "openai-chat",
    baseUrl: "http://127.0.0.1:30000/v1",
    defaultModel: "spark25",
    models: ["spark25", "Spark-X2.5-1.7B", "Spark-X2.5-4B", "Qwen3.5-9B", "Qwen3.5-4B", "Nanbeige4.2-3B"],
    requiresKey: false,
  },
];

export function getProviderPreset(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((p) => p.id === id);
}

/** 项目级配置优先，内置预设作为未覆盖供应商的兼容回退。 */
export function providerPresetsFor(cfg: RuntimeConfig): readonly ProviderPreset[] {
  const project = cfg.project ?? readProjectConfig(cfg.repoRoot, { ...process.env, CORDISWARM_CONFIG_DIR: cfg.configDir });
  const configured = providerCatalogOf(project);
  const known = new Set(configured.map((provider) => provider.id));
  return [...configured, ...PROVIDER_PRESETS.filter((provider) => !known.has(provider.id))];
}

export function getProviderPresetFor(cfg: RuntimeConfig, id: string): ProviderPreset | undefined {
  return providerPresetsFor(cfg).find((provider) => provider.id === id);
}

export function isKnownProvider(id: string): boolean {
  return getProviderPreset(id) !== undefined;
}
