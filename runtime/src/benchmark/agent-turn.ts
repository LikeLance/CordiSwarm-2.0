/** 完整 Agent harness 变体：经 agent.message.send 跑一轮真实会话，取最终 assistant 正文。 */

import { parseTextToolCall } from "../providers/client.ts";
import type { RpcReply } from "../shared/rpc-client.ts";

/** 工具调用 JSON 里的可读正文：优先 content/text，否则原样返回。 */
export function extractToolPayloadText(content: string): string {
  const call = parseTextToolCall(content) ?? parseRepairedToolCall(content);
  if (call !== null) {
    try {
      const args = JSON.parse(call.arguments) as { content?: unknown; text?: unknown; output?: unknown };
      for (const key of ["content", "text", "output"] as const) {
        const value = args[key];
        if (typeof value === "string" && value.trim().length > 0) return value;
      }
    } catch {
      // fall through
    }
  }
  const loose = extractLooseContentField(content);
  if (loose !== null) return loose;
  const top = parseTopLevelPayload(content);
  return top ?? content;
}

/** 模型 JSON 常坏：content 字段从第一个引号扫到末引号，兼容未转义换行。 */
function extractLooseContentField(raw: string): string | null {
  if (!/"(content|text|output)"\s*:/i.test(raw)) return null;
  const keyMatch = /"(?:content|text|output)"\s*:\s*"/i.exec(raw);
  if (keyMatch === null) return null;
  const valueStart = keyMatch.index + keyMatch[0].length;
  const lastQuote = raw.lastIndexOf('"');
  if (lastQuote <= valueStart) return null;
  const value = raw.slice(valueStart, lastQuote);
  if (value.trim().length === 0) return null;
  return value.replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"');
}

/** 平铺结构 {"tool":"write","content":"..."} 直接取顶层正文。 */
function parseTopLevelPayload(content: string): string | null {
  const cleaned = content.replace(/```[a-zA-Z]*\n?/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  const repaired = cleaned
    .slice(start, end + 1)
    .replace(/[\u0000-\u001f]/g, (ch) => {
      if (ch === "\n") return "\\n";
      if (ch === "\r") return "\\r";
      if (ch === "\t") return "\\t";
      return "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0");
    });
  try {
    const parsed = JSON.parse(repaired) as Record<string, unknown>;
    for (const key of ["content", "text", "output"] as const) {
      const value = parsed[key];
      if (typeof value === "string" && value.trim().length > 0) return value;
    }
  } catch {
    return null;
  }
  return null;
}

/** 模型写出的工具 JSON 常含未转义控制字符；修复后再解析。 */
function parseRepairedToolCall(content: string): ReturnType<typeof parseTextToolCall> {
  const cleaned = content.replace(/```[a-zA-Z]*\n?/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  const repaired = cleaned
    .slice(start, end + 1)
    .replace(/[\u0000-\u001f]/g, (ch) => {
      if (ch === "\n") return "\\n";
      if (ch === "\r") return "\\r";
      if (ch === "\t") return "\\t";
      return "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0");
    });
  try {
    const parsed = JSON.parse(repaired) as { tool?: unknown; name?: unknown; arguments?: unknown };
    const name = typeof parsed.tool === "string" ? parsed.tool : typeof parsed.name === "string" ? parsed.name : "";
    if (!name) return null;
    return { id: `text-${name}`, name, arguments: JSON.stringify(parsed.arguments ?? {}) };
  } catch {
    return null;
  }
}

/** 只用得到的 RPC 调用面，便于测试注入假客户端。 */
export interface RpcCaller {
  call<T = unknown>(method: string, params?: unknown): Promise<RpcReply<T>>;
}

/** 会话消息视图里参与判定的字段。 */
export interface SessionMessageView {
  sequence?: number;
  kind?: string;
  content?: string;
}

/** agent.session.get 返回体里参与判定的字段。 */
export interface SessionViewResult {
  session?: { id?: string; presetId?: string };
  messages?: SessionMessageView[];
  nextMessageSequence?: number;
  stats?: {
    turns?: number;
    steps?: number;
    promptTokens?: number;
    completionTokens?: number;
    cachedTokens?: number;
    llmMs?: number;
  } | null;
  run?: { status?: string } | null;
  approval?: unknown;
}

/** 一轮 Agent 会话的真实结果。 */
export interface AgentTurnResult {
  ok: boolean;
  /** 最终 assistant 正文；没有则空串。 */
  content: string;
  sessionId: string;
  latencyMs: number;
  /** 会话统计增量：本轮真实发生的模型调用轮数与真实用量。 */
  calls: number;
  promptTokens: number;
  completionTokens: number;
  /** 本轮新增消息条数。 */
  messages: number;
  error?: string;
}

export interface AgentTurnOptions {
  client: RpcCaller;
  text: string;
  presetId?: string;
  /** 轮次总超时。 */
  timeoutMs?: number;
  /** 最后一条消息之后保持不变的静默时长，用于判定轮次结束。 */
  quiescenceMs?: number;
  pollMs?: number;
  requestId: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 完整体验路径：新建会话 → 发送题目 → 轮询会话直到出现 assistant 正文且消息停止增长。
 * 结束时取最后一条 assistant 正文作为最终回答，并给出会话统计增量。
 */
export async function runAgentTurn(opts: AgentTurnOptions): Promise<AgentTurnResult> {
  const started = Date.now();
  const fail = (error: string, sessionId = ""): AgentTurnResult => ({
    ok: false,
    content: "",
    sessionId,
    latencyMs: Date.now() - started,
    calls: 0,
    promptTokens: 0,
    completionTokens: 0,
    messages: 0,
    error,
  });
  const created = await opts.client.call<{ session?: { id?: string } }>("agent.session.create", {
    ...(opts.presetId === undefined ? {} : { presetId: opts.presetId }),
  });
  const sessionId = created.result?.session?.id;
  if (!created.ok || typeof sessionId !== "string" || sessionId.length === 0) {
    return fail(created.error ?? "agent.session.create 未返回会话");
  }
  const before = await opts.client.call<SessionViewResult>("agent.session.get", { sessionId, tail: true, limit: 1 });
  const startSequence = before.result?.nextMessageSequence ?? 0;
  const beforeStats = before.result?.stats ?? null;

  const sent = await opts.client.call<{ sequence?: number }>("agent.message.send", {
    sessionId,
    text: opts.text,
    clientRequestId: opts.requestId,
  });
  if (!sent.ok) return fail(sent.error ?? "agent.message.send 失败", sessionId);

  const pollMs = Math.max(500, opts.pollMs ?? 3_000);
  const quiescenceMs = Math.max(0, opts.quiescenceMs ?? 20_000);
  const pendingToolGraceMs = Math.max(quiescenceMs, 150_000);
  const deadline = started + (opts.timeoutMs ?? 1_200_000);
  let messages: SessionMessageView[] = [];
  let lastSequence = -1;
  let stableSince = Date.now();
  let pendingSince = 0;
  let timedOut = false;

  for (;;) {
    await sleep(pollMs);
    const view = await opts.client.call<SessionViewResult>("agent.session.get", {
      sessionId,
      afterMessageSequence: startSequence,
      limit: 200,
    });
    if (view.ok && view.result) {
      messages = view.result.messages ?? [];
      const current = view.result.nextMessageSequence ?? 0;
      if (current !== lastSequence) {
        lastSequence = current;
        stableSince = Date.now();
        pendingSince = 0;
      }
      const assistant = messages.filter((message) => message.kind === "assistant" && (message.content ?? "").trim().length > 0);
      const tailKind = messages.at(-1)?.kind;
      const tailContent = messages.at(-1)?.content ?? "";
      // Runtime 的文本工具协议：assistant 正文是工具调用 JSON 或最后是 tool 消息，都表示轮次未结束。
      const pendingTool = tailKind === "tool" || parseTextToolCall(tailContent) !== null;
      if (pendingTool && pendingSince === 0) pendingSince = Date.now();
      const quiesced = Date.now() - stableSince >= quiescenceMs;
      const settled = assistant.length > 0 && (tailKind === "assistant" || tailKind === "status")
        && ((quiesced && !pendingTool) || (pendingTool && Date.now() - pendingSince >= pendingToolGraceMs));
      if (settled) break;
    }
    if (Date.now() >= deadline) {
      timedOut = true;
      break;
    }
  }

  const after = await opts.client.call<SessionViewResult>("agent.session.get", {
    sessionId,
    afterMessageSequence: startSequence,
    limit: 200,
  });
  let finalStats = after.ok && after.result ? after.result.stats ?? null : null;
  const finalMessages = after.ok && (after.result?.messages ?? []).length > 0 ? after.result!.messages! : messages;
  let assistant = finalMessages.filter((message) => message.kind === "assistant" && (message.content ?? "").trim().length > 0);
  let content = assistant.at(-1)?.content ?? "";

  // 工具循环后最后一条正文仍是工具调用 JSON（模型以写文件代替回答）：追加一条聊天消息要求直接回答。
  if (parseTextToolCall(content) !== null && Date.now() < deadline) {
    await opts.client.call("agent.message.send", {
      sessionId,
      text: "请基于以上工作直接给出最终回答正文，作为聊天消息发送，不要再调用工具。",
      clientRequestId: opts.requestId + "-final",
    });
    const followDeadline = Math.min(Date.now() + 300_000, deadline);
    let followSeq = -1;
    let followStable = Date.now();
    for (;;) {
      await sleep(Math.max(500, opts.pollMs ?? 3_000));
      const view = await opts.client.call<SessionViewResult>("agent.session.get", {
        sessionId,
        afterMessageSequence: startSequence,
        limit: 200,
      });
      if (view.ok && view.result) {
        messages = view.result.messages ?? [];
        const current = view.result.nextMessageSequence ?? 0;
        if (current !== followSeq) {
          followSeq = current;
          followStable = Date.now();
        }
        assistant = messages.filter((message) => message.kind === "assistant" && (message.content ?? "").trim().length > 0);
        const tailKind = messages.at(-1)?.kind;
        content = assistant.at(-1)?.content ?? "";
        const pending = tailKind === "tool" || parseTextToolCall(content) !== null;
        if (assistant.length > 0 && !pending && (tailKind === "assistant" || tailKind === "status") && Date.now() - followStable >= quiescenceMs) {
          break;
        }
      }
      if (Date.now() >= followDeadline) break;
    }
    const afterFollow = await opts.client.call<SessionViewResult>("agent.session.get", {
      sessionId,
      afterMessageSequence: startSequence,
      limit: 200,
    });
    if (afterFollow.ok && (afterFollow.result?.messages ?? []).length > 0) {
      assistant = afterFollow.result!.messages!.filter((message) => message.kind === "assistant" && (message.content ?? "").trim().length > 0);
      content = assistant.at(-1)?.content ?? content;
    }
    const afterFollowStats = afterFollow.ok && afterFollow.result ? afterFollow.result.stats ?? null : null;
    if (afterFollowStats) finalStats = afterFollowStats;
  }
  const delta = (key: "steps" | "promptTokens" | "completionTokens"): number =>
    (finalStats?.[key] ?? 0) - (beforeStats?.[key] ?? 0);
  content = extractToolPayloadText(content);
  if (looksLikeStatusNote(content)) {
    content = preferSubstantiveBody(messages) ?? content;
  }
  return {
    ok: content.length > 0,
    content,
    sessionId,
    latencyMs: Date.now() - started,
    calls: delta("steps"),
    promptTokens: delta("promptTokens"),
    completionTokens: delta("completionTokens"),
    messages: finalMessages.length,
    ...(content.length > 0 ? {} : { error: timedOut ? "Agent 轮次超时且没有 assistant 正文" : "Agent 轮次结束但没有 assistant 正文" }),
  };
}

/** “已写入文件”类状态句不是可评分正文。 */
export function looksLikeStatusNote(text: string): boolean {
  const t = String(text ?? "").trim();
  if (t.length === 0) return false;
  const head = t.slice(0, 200);
  return /has been written|saved to|I have written|written and saved|已为你生成|已写入|已保存|已生成/i.test(head);
}

/** 从会话消息里挑出最长的实质正文（跳过工具 JSON 与状态句）。 */
export function preferSubstantiveBody(messages: SessionMessageView[]): string | null {
  let best = "";
  for (const message of messages) {
    const text = (message.content ?? "").trim();
    if (text.length === 0) continue;
    if (parseTextToolCall(text) !== null) continue;
    if (looksLikeStatusNote(text)) continue;
    if (text.length > best.length) best = text;
  }
  return best.length > 0 ? best : null;
}
