/** 已知模型参数匹配：按公开规格为常见模型族补齐上下文窗口、最大输出、输入模态与思考档位。 */
import { MODEL_REGISTRY_ROWS } from "./model-registry.ts";
import type { ProviderModel } from "./types.ts";

export interface KnownModelSpec {
  /** 别名（界面显示名），未声明时由 id 自动生成。 */
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: string[];
  reasoningEfforts?: Record<string, string | null>;
}

const KNOWN_MODELS: Array<{ id: string; spec: KnownModelSpec }> = [
  { id: "gpt-4o", spec: { contextWindow: 128000, maxTokens: 16384, input: ["text", "image"] } },
  { id: "gpt-4.1", spec: { contextWindow: 1047576, maxTokens: 32768, input: ["text", "image"] } },
  { id: "gpt-5", spec: { contextWindow: 400000, maxTokens: 128000, input: ["text", "image"], reasoningEfforts: { minimal: "minimal", low: "low", medium: "medium", high: "high" } } },
  { id: "o3", spec: { contextWindow: 200000, maxTokens: 100000, input: ["text", "image"], reasoningEfforts: { low: "low", medium: "medium", high: "high" } } },
  { id: "o4-mini", spec: { contextWindow: 200000, maxTokens: 100000, input: ["text", "image"], reasoningEfforts: { low: "low", medium: "medium", high: "high" } } },
  { id: "deepseek-chat", spec: { contextWindow: 65536, maxTokens: 8192, input: ["text"] } },
  { id: "deepseek-reasoner", spec: { contextWindow: 65536, maxTokens: 65536, input: ["text"], reasoningEfforts: { off: null, low: "low", medium: "medium", high: "high" } } },
  { id: "deepseek-v3", spec: { contextWindow: 65536, maxTokens: 8192, input: ["text"] } },
  { id: "deepseek-v4-flash", spec: { contextWindow: 1000000, maxTokens: 384000, input: ["text", "image"], reasoningEfforts: { off: null, low: "low", high: "high", max: "max" } } },
  { id: "deepseek-v4-pro", spec: { contextWindow: 1000000, maxTokens: 384000, input: ["text", "image"], reasoningEfforts: { off: null, low: "low", high: "high", max: "max" } } },
  { id: "claude-sonnet-4", spec: { contextWindow: 200000, maxTokens: 64000, input: ["text", "image"], reasoningEfforts: { off: null, low: "low", medium: "medium", high: "high" } } },
  { id: "claude-opus-4", spec: { contextWindow: 200000, maxTokens: 32000, input: ["text", "image"], reasoningEfforts: { off: null, low: "low", medium: "medium", high: "high" } } },
  { id: "claude-3-5-haiku", spec: { contextWindow: 200000, maxTokens: 8192, input: ["text", "image"] } },
  { id: "gemini-2.5-flash", spec: { contextWindow: 1048576, maxTokens: 65536, input: ["text", "image"], reasoningEfforts: { off: null, low: "low", medium: "medium", high: "high" } } },
  { id: "gemini-2.5-pro", spec: { contextWindow: 1048576, maxTokens: 65536, input: ["text", "image"], reasoningEfforts: { off: null, low: "low", medium: "medium", high: "high" } } },
  { id: "gemini-2.0-flash", spec: { contextWindow: 1048576, maxTokens: 8192, input: ["text", "image"] } },
  { id: "qwen-plus", spec: { contextWindow: 131072, maxTokens: 8192, input: ["text"] } },
  { id: "qwen-turbo", spec: { contextWindow: 1000000, maxTokens: 8192, input: ["text"] } },
  { id: "qwen-max", spec: { contextWindow: 32768, maxTokens: 8192, input: ["text"] } },
  { id: "glm-4", spec: { contextWindow: 128000, maxTokens: 4096, input: ["text"] } },
  { id: "glm-4.5", spec: { contextWindow: 128000, maxTokens: 98304, input: ["text"], reasoningEfforts: { off: null, low: "low", high: "high" } } },
  { id: "moonshot-v1", spec: { contextWindow: 131072, maxTokens: 4096, input: ["text"] } },
  { id: "gpt-5.2", spec: { contextWindow: 400000, maxTokens: 128000, input: ["text", "image"], reasoningEfforts: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } } },
  { id: "gpt-5.2-pro", spec: { contextWindow: 400000, maxTokens: 128000, input: ["text", "image"], reasoningEfforts: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } } },
  { id: "gpt-5.4", spec: { contextWindow: 1050000, maxTokens: 128000, input: ["text", "image"], reasoningEfforts: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } } },
  { id: "gpt-5.4-mini", spec: { contextWindow: 400000, maxTokens: 128000, input: ["text", "image"], reasoningEfforts: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } } },
  { id: "gpt-5.5", spec: { contextWindow: 1050000, maxTokens: 128000, input: ["text", "image"], reasoningEfforts: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } } },
  { id: "gpt-5.6", spec: { contextWindow: 1050000, maxTokens: 128000, input: ["text", "image"], reasoningEfforts: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } } },
  { id: "gpt-6", spec: { contextWindow: 1050000, maxTokens: 128000, input: ["text", "image"], reasoningEfforts: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } } },
  { id: "grok-4.6", spec: { contextWindow: 500000, maxTokens: 500000, input: ["text", "image"], reasoningEfforts: { off: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh" } } },
  { id: "glm-5.1", spec: { contextWindow: 200000, maxTokens: 128000, input: ["text"], reasoningEfforts: { off: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } } },
  { id: "glm-5.2", spec: { contextWindow: 1000000, maxTokens: 128000, input: ["text"], reasoningEfforts: { off: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } } },
  { id: "glm-5.3", spec: { contextWindow: 1048576, maxTokens: 131072, input: ["text"], reasoningEfforts: { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } } },
  { id: "qwen3.7-max", spec: { contextWindow: 1000000, maxTokens: 131072, input: ["text"], reasoningEfforts: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } } },
  { id: "qwen3.7-flash", spec: { contextWindow: 1000000, maxTokens: 131072, input: ["text", "image"], reasoningEfforts: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } } },
  { id: "qwen3.8-max", spec: { contextWindow: 1000000, maxTokens: 131072, input: ["text", "image"], reasoningEfforts: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } } },
  { id: "kimi-k2.6", spec: { contextWindow: 256000, maxTokens: 128000, input: ["text", "image"], reasoningEfforts: { off: null, low: "low", medium: "medium", high: "high", max: "max" } } },
  { id: "kimi-k2.7-code", spec: { contextWindow: 256000, maxTokens: 16000, input: ["text", "image"], reasoningEfforts: { off: null, low: "low", medium: "medium", high: "high", max: "max" } } },
  { id: "minimax-m2.7", spec: { contextWindow: 200000, maxTokens: 192000, input: ["text"], reasoningEfforts: { off: null, low: "low", medium: "medium", high: "high", max: "max" } } },
  { id: "mimo-v2.5-pro", spec: { contextWindow: 256000, maxTokens: 256000, input: ["text"], reasoningEfforts: { off: null, low: "low", medium: "medium", high: "high", max: "max" } } },
  { id: "longcat-2.0", spec: { contextWindow: 1000000, maxTokens: 128000, input: ["text"], reasoningEfforts: { off: null, low: "low", medium: "medium", high: "high", max: "max" } } },
  { id: "seed-2.1-turbo", spec: { contextWindow: 262144, maxTokens: 131072, input: ["text", "image"], reasoningEfforts: { off: null, low: "low", medium: "medium", high: "high", max: "max" } } },
  { id: "seed-2.1-pro", spec: { contextWindow: 262144, maxTokens: 131072, input: ["text", "image"], reasoningEfforts: { off: null, low: "low", medium: "medium", high: "high", max: "max" } } },
  { id: "deepseek-flash", spec: { contextWindow: 1000000, maxTokens: 384000, input: ["text", "image"], reasoningEfforts: { off: null, low: "low", high: "high", max: "max" } } },
];

/** 推理档位预设：满档（可关）与只增档。 */
const EFFORTS_FULL: Record<string, string | null> = {
  off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max",
};
const EFFORTS_STD: Record<string, string | null> = { off: null, low: "low", medium: "medium", high: "high" };
/** 图像生成模型：文本输入 + 无推理档位。 */
const NO_REASONING: Record<string, string | null> = {};

/** 家族规则：前缀未命中时按 id 模式匹配参数（顺序即优先级）。 */
const FAMILY_RULES: Array<{ match: RegExp; spec: KnownModelSpec }> = [
  { match: /^(gpt-image|dall-e|image-\d|flux|sd[xl]?[-.]?|stable-diffusion)/i, spec: { contextWindow: 128000, maxTokens: 16384, input: ["text", "image"], reasoningEfforts: NO_REASONING } },
  { match: /^(gpt-(7|6|5)([.\-]|$)|o[3-9]([.\-]|$))/i, spec: { contextWindow: 1048576, maxTokens: 262144, input: ["text", "image"], reasoningEfforts: EFFORTS_FULL } },
  { match: /^gpt-/i, spec: { contextWindow: 1048576, maxTokens: 262144, input: ["text", "image"], reasoningEfforts: EFFORTS_FULL } },
  { match: /codex/i, spec: { contextWindow: 400000, maxTokens: 128000, input: ["text"], reasoningEfforts: EFFORTS_STD } },
  { match: /^(claude|anthropic)/i, spec: { contextWindow: 200000, maxTokens: 64000, input: ["text", "image"], reasoningEfforts: EFFORTS_STD } },
  { match: /^gemini/i, spec: { contextWindow: 1048576, maxTokens: 65536, input: ["text", "image"], reasoningEfforts: EFFORTS_STD } },
  { match: /^(qwen|qwq)/i, spec: { contextWindow: 1000000, maxTokens: 131072, input: ["text"], reasoningEfforts: EFFORTS_FULL } },
  { match: /^glm/i, spec: { contextWindow: 200000, maxTokens: 128000, input: ["text"], reasoningEfforts: EFFORTS_FULL } },
  { match: /^(kimi|moonshot)/i, spec: { contextWindow: 256000, maxTokens: 128000, input: ["text", "image"], reasoningEfforts: EFFORTS_FULL } },
  { match: /^(minimax|mimo|longcat|seed|hy\d|spark)/i, spec: { contextWindow: 200000, maxTokens: 128000, input: ["text"], reasoningEfforts: EFFORTS_FULL } },
  { match: /^deepseek/i, spec: { contextWindow: 1000000, maxTokens: 384000, input: ["text", "image"], reasoningEfforts: EFFORTS_FULL } },
  { match: /^grok/i, spec: { contextWindow: 500000, maxTokens: 500000, input: ["text", "image"], reasoningEfforts: EFFORTS_FULL } },
  { match: /^(llama|mistral|mixtral|phi|yi|internlm|baichuan)/i, spec: { contextWindow: 131072, maxTokens: 16384, input: ["text"] } },
];

/** 由模型 id 生成可读别名：gpt-6-luna → GPT-6 Luna；deepseek-v4-flash → DeepSeek V4 Flash。 */
/** 品牌显示名：避免按英文词首字母大写时出现 Deepseek / MinimaX 这类写法。 */
const BRAND_LABELS: Record<string, string> = {
  gpt: "GPT", glm: "GLM", kimi: "Kimi", grok: "Grok", qwen: "Qwen", qwq: "QwQ",
  deepseek: "DeepSeek", claude: "Claude", anthropic: "Anthropic", gemini: "Gemini",
  llama: "Llama", mistral: "Mistral", mixtral: "Mixtral", phi: "Phi", yi: "Yi",
  minimax: "MiniMax", mimo: "MiMo", longcat: "LongCat", seed: "Seed", spark: "Spark",
  codex: "Codex", ollama: "Ollama", moonshot: "Moonshot", hy: "HY", sd: "SD",
};

/** 品牌后紧跟数字且需要空格分隔的品牌（qwen3.8 → Qwen 3.8）；其余保持一体（hy3 → HY3）。 */
const SPLIT_BRAND_DIGITS = new Set(["qwen", "glm", "kimi", "deepseek", "claude", "gemini", "grok"]);

export function autoModelLabel(id: string): string {
  const raw = normalizeModelId(id).split(/[-_]/).filter(Boolean);
  if (raw.length === 0) return id;
  const cap = (value: string): string => (value.length === 0 ? value : value[0]!.toUpperCase() + value.slice(1));

  // 品牌与紧随其后的数字：qwen3.8 → [Qwen, 3.8]；hy3 → [HY3]
  const firstRaw = raw[0]!;
  const attached = firstRaw.match(/^([a-z]+)(\d[\d.]*)$/i);
  let parts: string[];
  const attachedBrand = attached?.[1]?.toLowerCase() ?? "";
  if (attached && SPLIT_BRAND_DIGITS.has(attachedBrand)) {
    parts = [attached[1]!, attached[2]!, ...raw.slice(1)];
  } else if (attached && BRAND_LABELS[attachedBrand] !== undefined) {
    // 品牌 + 数字连写：hy3 → HY3
    parts = [`${BRAND_LABELS[attachedBrand]}${attached[2]!}`, ...raw.slice(1)];
  } else {
    parts = [...raw];
  }

  // 版本连字符合并：claude-3-5-haiku → 3-5 → 3.5
  const merged: string[] = [];
  for (const part of parts) {
    const previous = merged[merged.length - 1];
    if (previous !== undefined && /^\d{1,2}$/.test(previous) && /^\d{1,2}$/.test(part)) {
      merged[merged.length - 1] = `${previous}.${part}`;
      continue;
    }
    merged.push(part);
  }

  const brandRaw = merged[0]!;
  const brand = BRAND_LABELS[brandRaw.toLowerCase()] ?? cap(brandRaw);
  const rest = merged.slice(1);
  const hasVersionHead = rest[0] !== undefined && /^\d+(\.\d+)*$/.test(rest[0]);
  const version = hasVersionHead ? rest.shift() : undefined;
  const head = version === undefined ? brand : /^gpt$/i.test(brandRaw) ? `${brand}-${version}` : `${brand} ${version}`;
  const words = rest.map((part) => (part.length <= 3 && /^[a-z]?\d/i.test(part) ? part.toUpperCase() : cap(part)));
  return [head, ...words].join(" ");
}

/** 声明是否有效：空对象/空数组视为未声明，允许自动匹配补齐。 */
function declared<T>(value: T | undefined): boolean {
  if (value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (value !== null && typeof value === "object") return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

/** 注册表行：模型 id 与最佳参数（来源 models.dev 与 OpenRouter 公开列表）。 */
interface RegistryEntry {
  contextWindow: number;
  maxTokens: number;
  input: string[];
  reasoning: boolean;
  label: string;
}

const MODALITY_NAMES: Record<string, string> = { t: "text", i: "image", a: "audio", v: "video", p: "pdf" };
/** 输入模态展示顺序：文本优先，其余按固定次序，保证同一模型输出稳定。 */
const MODALITY_ORDER = ["text", "image", "audio", "video", "pdf"];
let registryCache: Map<string, RegistryEntry> | null = null;

/** 解析注册表（首次查询时构建，避免拖慢启动）。 */
function registry(): Map<string, RegistryEntry> {
  if (registryCache !== null) return registryCache;
  const map = new Map<string, RegistryEntry>();
  for (const row of MODEL_REGISTRY_ROWS) {
    const [id, context, maxTokens, input, reasoning, label] = row.split("\t");
    if (id === undefined || id === "") continue;
    map.set(id, {
      contextWindow: Number(context ?? 0),
      maxTokens: Number(maxTokens ?? 0),
      input: (input ?? "t")
        .split("")
        .map((code) => MODALITY_NAMES[code] ?? "text")
        .sort((a, b) => MODALITY_ORDER.indexOf(a) - MODALITY_ORDER.indexOf(b)),
      reasoning: reasoning === "1",
      label: label ?? id,
    });
  }
  registryCache = map;
  return map;
}

/** 注册表条目数：供覆盖率回归与诊断使用。 */
export function modelRegistrySize(): number {
  return registry().size;
}

/** 注册表查询：id 归一化后精确匹配（注册表内已把点号统一为连字符）。 */
function registryEntry(id: string): RegistryEntry | null {
  const key = normalizeModelId(id).replace(/\./g, "-");
  return registry().get(key) ?? registry().get(normalizeModelId(id)) ?? null;
}

/** 模型 id 归一化：去供应商前缀、去免费/加速等后缀、去日期修订后缀。 */
export function normalizeModelId(raw: string): string {
  let id = raw.trim().toLowerCase();
  const slash = id.lastIndexOf("/");
  if (slash >= 0) id = id.slice(slash + 1);
  id = id.replace(/:(free|nitro|beta|extended|thinking|online)$/, "");
  id = id.replace(/@\d{8}$/, "");
  for (;;) {
    const next = id.replace(/-(20\d{2}-\d{2}-\d{2}|20\d{6}|0\d{3})$/, "");
    if (next === id) break;
    id = next;
  }
  return id;
}

/** 公开参数匹配：精确命中优先，其次按最长已知前缀匹配（如 gpt-4o-2024-08-06 → gpt-4o）。 */
export function knownModelDefaults(id: string): KnownModelSpec | null {
  const normalized = normalizeModelId(id);

  // 1) 注册表优先：来自 models.dev 与 OpenRouter 的最新公开规格
  const entry = registryEntry(id);
  if (entry !== null) {
    const family = FAMILY_RULES.find((rule) => rule.match.test(normalized))?.spec;
    const familyEfforts = family?.reasoningEfforts;
    const reasoningEfforts = entry.reasoning
      ? familyEfforts !== undefined && Object.keys(familyEfforts).length > 0
        ? familyEfforts
        : EFFORTS_FULL
      : NO_REASONING;
    return {
      name: entry.label,
      ...(entry.contextWindow > 0 ? { contextWindow: entry.contextWindow } : {}),
      ...(entry.maxTokens > 0 ? { maxTokens: entry.maxTokens } : {}),
      ...(entry.input.length > 0 ? { input: [...new Set(entry.input)] } : {}),
      reasoningEfforts: { ...reasoningEfforts },
    };
  }

  const exact = KNOWN_MODELS.find((entry) => entry.id === normalized);
  if (exact) return exact.spec;
  const prefixed = KNOWN_MODELS
    .filter((entry) => normalized.startsWith(`${entry.id}-`))
    .sort((a, b) => b.id.length - a.id.length)[0];
  if (prefixed) return prefixed.spec;
  // 家族规则兜底：新版本或未收录模型按 id 模式匹配
  return FAMILY_RULES.find((rule) => rule.match.test(normalized))?.spec ?? null;
}

/** 只补缺失字段：模型自身配置优先，其次已知公开参数。 */
export function applyKnownDefaults(model: ProviderModel): ProviderModel {
  const spec = knownModelDefaults(model.id);
  const label = model.name === undefined || model.name.trim() === "" || model.name.trim() === model.id ? autoModelLabel(model.id) : model.name;
  if (!spec) return { ...model, name: label };
  return {
    ...model,
    name: label,
    ...(!declared(model.contextWindow) && spec.contextWindow !== undefined ? { contextWindow: spec.contextWindow } : {}),
    ...(!declared(model.maxTokens) && spec.maxTokens !== undefined ? { maxTokens: spec.maxTokens } : {}),
    ...(!declared(model.input) && spec.input !== undefined ? { input: [...spec.input] } : {}),
    ...(!declared(model.reasoningEfforts) && spec.reasoningEfforts !== undefined ? { reasoningEfforts: { ...spec.reasoningEfforts } } : {}),
  };
}
