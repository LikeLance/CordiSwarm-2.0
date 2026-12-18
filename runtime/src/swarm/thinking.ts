import type { SessionMessageKind } from "./types.ts";

/**
 * 思考信封解析：把模型输出中的思考段与正文分离。
 *
 * 支持四种真实形态：
 * - `<think>思考</think>正文`
 * - `<thinking>思考</thinking>正文`
 * - `思考</think>正文`：模型只输出闭合标签时，闭合标签之前仍属于思考段
 * - `<think>思考`：只有开标签时，其后全部属于思考段
 */
export interface ThinkingEnvelope {
  /** 思考段内容（已去除标签） */
  reasoning: string;
  /** 正文内容（已去除思考标签） */
  text: string;
}

const OPEN_TAG = /<think(?:ing)?>/i;
const CLOSE_TAG = /<\/think(?:ing)?>/i;

/** 拆分思考段与正文；没有思考标签时 reasoning 为空字符串。 */
export function splitThinkingEnvelope(raw: string): ThinkingEnvelope {
  const open = raw.match(OPEN_TAG);
  if (!open || open.index === undefined) {
    const close = raw.match(CLOSE_TAG);
    if (!close || close.index === undefined) return { reasoning: "", text: raw };
    return {
      reasoning: raw.slice(0, close.index).trim(),
      text: raw.slice(close.index + close[0].length),
    };
  }
  const start = open.index + open[0].length;
  const close = raw.slice(start).match(CLOSE_TAG);
  if (!close || close.index === undefined) {
    return { reasoning: raw.slice(start).trim(), text: raw.slice(0, open.index) };
  }
  const closeAt = start + close.index;
  return {
    reasoning: raw.slice(start, closeAt).trim(),
    text: `${raw.slice(0, open.index)}${raw.slice(closeAt + close[0].length)}`,
  };
}

/** 把模型文本拆成要持久化的会话消息：思考段单独成 reasoning，正文为空时省略。 */
export function splitAssistantMessages(
  kind: SessionMessageKind,
  content: string,
): Array<{ kind: SessionMessageKind; content: string }> {
  if (kind !== "assistant") return [{ kind, content }];
  const envelope = splitThinkingEnvelope(content);
  const parts: Array<{ kind: SessionMessageKind; content: string }> = [];
  if (envelope.reasoning) parts.push({ kind: "reasoning", content: envelope.reasoning });
  if (envelope.text.trim() !== "") parts.push({ kind: "assistant", content: envelope.text });
  return parts;
}
