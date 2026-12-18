import path from "node:path";
import type { RuntimeConfig } from "../config.ts";
import type { CapabilityPlugin, Provider } from "../capabilities/types.ts";
import { modelsUrl } from "../providers/client.ts";
import { DEFAULT_PROVIDER, getProviderPreset } from "../providers/presets.ts";
import { readJsonFile } from "../shared/json-store.ts";
import { resolveAgentPreset } from "../swarm/presets.ts";
import { SwarmStore } from "../swarm/store.ts";
import { RuntimeError, shortId } from "../swarm/types.ts";
import type { MessageSource, SessionMessage, SessionMessageKind } from "../swarm/types.ts";

/** 单次读取会话消息的上限。 */
const MAX_MESSAGES = 1_000_000;
/** token 估算比例：4 字符 ≈ 1 token。 */
const CHARS_PER_TOKEN = 4;
/** usage 返回的最重消息条数。 */
const HEAVIEST_LIMIT = 5;
/** 注入列表默认条数与上限。 */
const INJECTION_LIMIT_DEFAULT = 20;
const INJECTION_LIMIT_MAX = 200;
/** 注入列表预览保留的最大字符数。 */
const PREVIEW_MAX = 120;
/** 折叠时单条正文保留的最大字符数。 */
const FOLD_BODY_MAX = 200;
/** compress 默认保留的最近消息条数。 */
const KEEP_LAST_DEFAULT = 20;
/** 机械折叠摘要的来源名。 */
const MECHANICAL_COMPACTION = "mechanical-compaction";
/** 参与折叠的消息类型。 */
const FOLDABLE_KINDS: readonly SessionMessageKind[] = ["user", "assistant", "tool", "context"];
/** 模型输出侧的消息类型，其余计入 prompt。 */
const OUTPUT_KINDS: readonly SessionMessageKind[] = ["assistant", "reasoning"];
/** 上下文窗口 token 默认值：项目当前默认本地模型 spark25 的真实窗口。 */
const FALLBACK_WINDOW_TOKENS = 8192;
/** 供应商 /models 探测的缓存时长：5 分钟。 */
const MODEL_WINDOW_TTL_MS = 5 * 60_000;
/** 供应商 /models 探测的超时：失败即静默回退，不阻塞 snapshot。 */
const MODEL_WINDOW_TIMEOUT_MS = 2_000;
/** 快照分区的键与中文标签。 */
const SECTION_LABELS = {
  system: "系统提示词",
  history: "对话历史",
  reasoning: "思考",
  tools: "工具调用",
  injected: "上下文注入",
  artifacts: "会话产物",
} as const;
/** 机械折叠摘要中记录原始消息序号的行前缀。 */
const FOLDED_LINE = /^#(\d+) /;
/** 计入快照分区的消息类型。 */
const SNAPSHOT_KINDS: readonly SessionMessageKind[] = ["user", "assistant", "reasoning", "tool", "context"];

/** 上下文用量视图：token 全部按字符数估算。 */
export interface ContextUsage {
  estimated: true;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  messageCount: number;
  byKind: Record<SessionMessageKind, number>;
  heaviest: Array<{ messageId: string; kind: SessionMessageKind; chars: number }>;
}

/** 注入结果：写入消息的 id 与序号。 */
export interface ContextInjectionResult {
  messageId: string;
  sequence: number;
}

/** 一条已落盘的上下文注入。 */
export interface ContextInjectionItem {
  id: string;
  sequence: number;
  source: MessageSource;
  preview: string;
}

/** 快照分区：一类上下文内容的真实字符数与估算 token 数。 */
export interface ContextSnapshotSection {
  key: string;
  label: string;
  tokens: number;
  chars: number;
  count: number;
}

/** 快照中的一条注入：来源名、形式与真实字符数。 */
export interface ContextSnapshotInjection {
  id: string;
  sequence: number;
  name: string;
  form?: string;
  summary: string;
  chars: number;
}

/** 上下文快照：窗口占用、分区构成、注入清单与最重消息，token 全部按字符估算。 */
export interface ContextBudgetSnapshot {
  budget: {
    windowTokens: number;
    windowSource: string;
    usedTokens: number;
    percent: number;
    estimated: true;
  };
  sections: ContextSnapshotSection[];
  injections: ContextSnapshotInjection[];
  heaviest: Array<{ messageId: string; kind: SessionMessageKind; chars: number }>;
}

/** 机械折叠结果：折叠/保留条数、摘要消息 id 与真实字符节省量。 */
export interface CompressResult {
  foldedCount: number;
  keptCount: number;
  summaryId: string | null;
  savedChars: number;
}

/** 供应商配置里的窗口字段：本地 llm-config.json 与预设都可显式给出。 */
const WINDOW_FIELD_KEYS = ["contextWindow", "contextLength", "maxModelLen"] as const;
/** OpenAI 兼容端点 /models 项里的真实窗口字段。 */
const MODEL_WINDOW_FIELD_KEYS = ["max_model_len", "context_length", "context_window", "max_context_length"] as const;

/** 一次解析出的上下文窗口：token 上限与真实来源。 */
interface WindowResolution {
  windowTokens: number;
  windowSource: string;
}

/** 已解析的窗口缓存：5 分钟内复用，避免每次 snapshot 都请求供应商。 */
interface WindowCacheEntry extends WindowResolution {
  at: number;
}

/** 正整数字段：非有限数或非正数返回 null。 */
function positiveWindow(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

/** 配置对象里第一个可用的窗口字段：返回 token 上限与字段名。 */
function configuredWindow(fields: Record<string, unknown>): { tokens: number; key: string } | null {
  for (const key of WINDOW_FIELD_KEYS) {
    const tokens = positiveWindow(fields[key]);
    if (tokens !== null) return { tokens, key };
  }
  return null;
}

/** /models 响应项里的窗口字段：也接受 vLLM 的 meta.max_model_len 嵌套写法。 */
function modelWindow(model: Record<string, unknown>): { tokens: number; key: string } | null {
  const meta = model.meta ?? model.model_extra ?? model.config;
  const scopes = [model, ...(meta !== null && typeof meta === "object" && !Array.isArray(meta) ? [meta as Record<string, unknown>] : [])];
  for (const scope of scopes) {
    for (const key of MODEL_WINDOW_FIELD_KEYS) {
      const tokens = positiveWindow(scope[key]);
      if (tokens !== null) return { tokens, key };
    }
  }
  return null;
}

/** 从 /models 回包里取当前模型的真实窗口；没有字段或模型不匹配时返回 null。 */
function windowFromModels(raw: unknown, model: string): { tokens: number; key: string } | null {
  const list = (raw as { data?: unknown } | null)?.data;
  if (!Array.isArray(list)) return null;
  const entries = list.filter(
    (item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item),
  );
  const chosen = entries.find((item) => item.id === model) ?? (entries.length === 1 ? entries[0]! : null);
  return chosen ? modelWindow(chosen) : null;
}

/** 当前生效的供应商端点与本地配置：llm-config.json 记录优先，其次显式配置，最后预设默认值。 */
function providerWindowEndpoint(cfg: RuntimeConfig): {
  baseUrl: string;
  model: string;
  saved: Record<string, unknown>;
} {
  const saved = readJsonFile<Record<string, unknown> | null>(path.join(cfg.storeDir, "llm-config.json"), null) ?? {};
  const savedProvider = typeof saved.provider === "string" && saved.provider ? saved.provider : "";
  const preset = getProviderPreset(savedProvider || cfg.llmProvider || DEFAULT_PROVIDER);
  const savedModel = typeof saved.model === "string" && saved.model.trim() ? saved.model.trim() : "";
  return {
    baseUrl: cfg.llmBaseUrl || preset?.baseUrl || "",
    model: savedModel || cfg.llmModel || preset?.defaultModel || "",
    saved,
  };
}

/**
 * 上下文窗口的真实解析：供应商配置字段 → 供应商 /models 的真实字段 → 默认值。
 * /models 结果带 5 分钟缓存；请求失败或字段缺失时静默回退，不抛出。
 */
function createWindowResolver(cfg: RuntimeConfig): () => Promise<WindowResolution> {
  const cache = new Map<string, WindowCacheEntry>();
  return async (): Promise<WindowResolution> => {
    const { baseUrl, model, saved } = providerWindowEndpoint(cfg);
    const configured =
      configuredWindow(saved) ?? configuredWindow(cfg as unknown as Record<string, unknown>);
    if (configured) {
      return { windowTokens: configured.tokens, windowSource: `config:${configured.key}` };
    }
    const fallback: WindowResolution = {
      windowTokens: FALLBACK_WINDOW_TOKENS,
      windowSource: `fallback:${FALLBACK_WINDOW_TOKENS}`,
    };
    if (!baseUrl) return fallback;
    const url = modelsUrl(baseUrl);
    const hit = cache.get(url);
    if (hit && Date.now() - hit.at < MODEL_WINDOW_TTL_MS) {
      return { windowTokens: hit.windowTokens, windowSource: hit.windowSource };
    }
    try {
      const response = await fetch(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(MODEL_WINDOW_TIMEOUT_MS),
      });
      if (!response.ok) return fallback;
      const found = windowFromModels(await response.json(), model);
      if (!found) return fallback;
      const resolved: WindowResolution = {
        windowTokens: found.tokens,
        windowSource: `provider:${url}#${found.key}`,
      };
      cache.set(url, { ...resolved, at: Date.now() });
      return resolved;
    } catch {
      return fallback;
    }
  };
}

/** token 估算：按字符数折算，4 字符 ≈ 1 token，向上取整。 */
function tokensOfChars(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** token 估算：4 字符 ≈ 1 token，向上取整。 */
function estimateTokens(text: string): number {
  return tokensOfChars(text.length);
}

/** 一组文本的真实字符数。 */
function totalChars(texts: string[]): number {
  return texts.reduce((sum, text) => sum + text.length, 0);
}

/** 已折叠进机械摘要的原始消息序号：从摘要正文的 "#<序号> <类型>:" 行还原。 */
function supersededSequences(messages: SessionMessage[]): Set<number> {
  const folded = new Set<number>();
  for (const message of messages) {
    if (message.kind !== "context" || message.source?.name !== MECHANICAL_COMPACTION) continue;
    for (const line of message.content.split("\n")) {
      const match = FOLDED_LINE.exec(line);
      if (match) folded.add(Number(match[1]));
    }
  }
  return folded;
}

/** 折叠空白并按上限截断，截断处补省略号。 */
function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

/** 列表条数归一化：缺失或非法取默认值，并按上限截断。 */
function positiveLimit(value: unknown, fallback: number, max: number): number {
  const parsed = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(1, Math.min(parsed, max));
}

/** keepLast 归一化：缺省 20，非数字按无效输入拒绝，负数归零。 */
function keepLastOf(value: unknown): number {
  const fields =
    value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const raw = fields.keepLast;
  if (raw === undefined) return KEEP_LAST_DEFAULT;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new RuntimeError("INVALID_INPUT", "context.budget.compress 的 keepLast 必须是数字");
  }
  return Math.max(0, Math.floor(raw));
}

/** 机械折叠摘要：逐条截断正文后按序拼接，保留原始序号与消息类型。 */
function foldSummary(folded: SessionMessage[]): string {
  const lines = folded.map(
    (message) => `#${message.sequence} ${message.kind}: ${truncate(message.content, FOLD_BODY_MAX)}`,
  );
  return `${MECHANICAL_COMPACTION} 折叠 ${folded.length} 条\n${lines.join("\n")}`;
}

/** 注入来源：name 必填，form 与 summary 可选。 */
function injectionSource(fields: Record<string, unknown>): MessageSource {
  const name = typeof fields.name === "string" ? fields.name.trim() : "";
  if (name === "") throw new RuntimeError("INVALID_INPUT", "context.budget.inject 需要非空 name");
  const form = typeof fields.form === "string" && fields.form.trim() !== "" ? fields.form.trim() : undefined;
  const summary = typeof fields.summary === "string" && fields.summary.trim() !== "" ? fields.summary.trim() : undefined;
  return { kind: "plugin", name, ...(form === undefined ? {} : { form }), ...(summary === undefined ? {} : { summary }) };
}

/**
 * 上下文预算能力 "context"：用量估算、上下文注入与机械折叠压缩。
 *
 * - usage 按字符数估算 token 并标注 estimated。
 * - inject 写入 kind "context" 消息并记录来源，界面上单独成行。
 * - compress 把 keepLast 之前的消息正文折叠成一条摘要消息，原始消息保留在日志中。
 */
export function createContextPlugin(cfg: RuntimeConfig): CapabilityPlugin {
  const store = new SwarmStore(cfg.storeDir);
  const resolveWindow = createWindowResolver(cfg);

  const requireSessionId = (sessionId: unknown): string => {
    if (typeof sessionId !== "string" || sessionId.trim() === "") {
      throw new RuntimeError("INVALID_INPUT", "context.budget 需要 sessionId");
    }
    if (!store.readSession(sessionId)) throw new RuntimeError("NOT_FOUND", `会话不存在：${sessionId}`);
    return sessionId;
  };

  /** 会话内全部消息，按序号升序。 */
  const readAll = (sessionId: string): SessionMessage[] =>
    store.readMessages(sessionId, { limit: MAX_MESSAGES }).messages;

  const provider: Provider = {
    /** 上下文用量：按字符数估算 token，并给出每类消息与最重消息。 */
    usage: (...params: unknown[]): ContextUsage => {
      const sessionId = requireSessionId(params[0]);
      const messages = readAll(sessionId);
      const byKind: Record<SessionMessageKind, number> = {
        user: 0,
        assistant: 0,
        reasoning: 0,
        tool: 0,
        status: 0,
        product: 0,
        context: 0,
      };
      let promptTokens = 0;
      let completionTokens = 0;
      for (const message of messages) {
        const tokens = estimateTokens(message.content);
        byKind[message.kind] += tokens;
        if (OUTPUT_KINDS.includes(message.kind)) completionTokens += tokens;
        else promptTokens += tokens;
      }
      const heaviest = [...messages]
        .sort((a, b) => b.content.length - a.content.length || a.sequence - b.sequence)
        .slice(0, HEAVIEST_LIMIT)
        .map((message) => ({ messageId: message.id, kind: message.kind, chars: message.content.length }));
      return {
        estimated: true,
        promptTokens,
        completionTokens,
        cachedTokens: 0,
        messageCount: messages.length,
        byKind,
        heaviest,
      };
    },

    /** 上下文快照：窗口占用、分区构成、注入清单与最重消息；已折叠进机械摘要的消息按摘要计一次。 */
    snapshot: async (...params: unknown[]): Promise<ContextBudgetSnapshot> => {
      const sessionId = requireSessionId(params[0]);
      const session = store.readSession(sessionId)!;
      const messages = readAll(sessionId);
      const dropped = supersededSequences(messages);
      const active = messages.filter((message) => !dropped.has(message.sequence));
      const ofKinds = (...kinds: SessionMessageKind[]): SessionMessage[] =>
        active.filter((message) => kinds.includes(message.kind));
      const contentChars = (items: SessionMessage[]): number =>
        totalChars(items.map((message) => message.content));
      const artifacts = store.readArtifacts({ sessionId });
      const artifactRefs = artifacts.map(
        (artifact) =>
          `${artifact.kind} ${artifact.relativePath}${artifact.summary === undefined ? "" : ` ${artifact.summary}`}`,
      );
      const section = (key: keyof typeof SECTION_LABELS, chars: number, count: number): ContextSnapshotSection => ({
        key,
        label: SECTION_LABELS[key],
        tokens: tokensOfChars(chars),
        chars,
        count,
      });
      const systemPrompt = resolveAgentPreset(session.presetId).systemPrompt;
      const history = ofKinds("user", "assistant");
      const reasoning = ofKinds("reasoning");
      const tools = ofKinds("tool");
      const injected = ofKinds("context");
      const sections: ContextSnapshotSection[] = [
        section("system", systemPrompt.length, 1),
        section("history", contentChars(history), history.length),
        section("reasoning", contentChars(reasoning), reasoning.length),
        section("tools", contentChars(tools), tools.length),
        section("injected", contentChars(injected), injected.length),
        section("artifacts", totalChars(artifactRefs), artifacts.length),
      ];
      const usedTokens = sections.reduce((sum, item) => sum + item.tokens, 0);
      const { windowTokens, windowSource } = await resolveWindow();
      return {
        budget: {
          windowTokens,
          windowSource,
          usedTokens,
          percent: Number(((usedTokens / windowTokens) * 100).toFixed(2)),
          estimated: true,
        },
        sections,
        injections: injected
          .filter(
            (message): message is SessionMessage & { source: MessageSource } => message.source !== undefined,
          )
          .map((message) => ({
            id: message.id,
            sequence: message.sequence,
            name: message.source.name,
            ...(message.source.form === undefined ? {} : { form: message.source.form }),
            summary: message.source.summary ?? truncate(message.content, PREVIEW_MAX),
            chars: message.content.length,
          })),
        heaviest: active
          .filter((message) => SNAPSHOT_KINDS.includes(message.kind))
          .sort((a, b) => b.content.length - a.content.length || a.sequence - b.sequence)
          .slice(0, HEAVIEST_LIMIT)
          .map((message) => ({ messageId: message.id, kind: message.kind, chars: message.content.length })),
      };
    },

    /** 注入上下文：写入一条 kind "context" 消息并落盘。 */
    inject: (...params: unknown[]): ContextInjectionResult => {
      const sessionId = requireSessionId(params[0]);
      const payload = params[1];
      if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
        throw new RuntimeError("INVALID_INPUT", "context.budget.inject 需要 { name, content }");
      }
      const fields = payload as Record<string, unknown>;
      if (typeof fields.content !== "string") {
        throw new RuntimeError("INVALID_INPUT", "context.budget.inject 需要 content 字符串");
      }
      const source = injectionSource(fields);
      const message = store.appendMessage({
        id: shortId("msg"),
        sessionId,
        kind: "context",
        content: fields.content,
        receivedAt: new Date().toISOString(),
        source,
      });
      return { messageId: message.id, sequence: message.sequence };
    },

    /** 已注入的上下文：按序号倒序，只列带来源的 context 消息。 */
    listInjections: (...params: unknown[]): { messages: ContextInjectionItem[] } => {
      const sessionId = requireSessionId(params[0]);
      const limit = positiveLimit(params[1], INJECTION_LIMIT_DEFAULT, INJECTION_LIMIT_MAX);
      return {
        messages: readAll(sessionId)
          .filter(
            (message): message is SessionMessage & { source: MessageSource } =>
              message.kind === "context" && message.source !== undefined,
          )
          .sort((a, b) => b.sequence - a.sequence)
          .slice(0, limit)
          .map((message) => ({
            id: message.id,
            sequence: message.sequence,
            source: message.source,
            preview: truncate(message.content, PREVIEW_MAX),
          })),
      };
    },

    /** 机械折叠：把 keepLast 之前的消息正文折叠成一条摘要消息，原文保留。 */
    compress: (...params: unknown[]): CompressResult => {
      const sessionId = requireSessionId(params[0]);
      const keepLast = keepLastOf(params[1]);
      const messages = readAll(sessionId);
      const keptCount = Math.min(keepLast, messages.length);
      const folded = messages
        .slice(0, messages.length - keptCount)
        .filter((message) => FOLDABLE_KINDS.includes(message.kind));
      if (folded.length === 0) return { foldedCount: 0, keptCount, summaryId: null, savedChars: 0 };
      const content = foldSummary(folded);
      const foldedChars = folded.reduce((sum, message) => sum + message.content.length, 0);
      const message = store.appendMessage({
        id: shortId("msg"),
        sessionId,
        kind: "context",
        content,
        receivedAt: new Date().toISOString(),
        source: { kind: "plugin", name: MECHANICAL_COMPACTION },
      });
      return { foldedCount: folded.length, keptCount, summaryId: message.id, savedChars: foldedChars - content.length };
    },
  };

  return {
    name: "context",
    def: {
      service: "context.budget",
      methods: ["usage", "snapshot", "inject", "listInjections", "compress"],
      description: "上下文预算：用量估算、上下文注入与机械折叠压缩",
      dock: [
        {
          id: "context",
          title: "上下文",
          kind: "context",
          source: "context.budget.snapshot",
          params: { sessionId: "$session" },
          order: 20,
          defaultOpen: true,
        },
      ],
    },
    panel: {
      title: "上下文预算",
      description: "会话上下文用量估算、注入与折叠压缩",
      kind: "summary",
    },
    provider,
  };
}

export default createContextPlugin;
