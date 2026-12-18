/**
 * 会话标题自动总结：每累计 10 条用户消息，用会话当前模型把标题改写为简短摘要。
 *
 * 触发与防护：
 * - 以「距上次总结的用户消息数 ≥10」判定（重启后 last 归零，会自动补一次总结）；
 * - 会话轮次进行中不触发（下一条消息会自愈补上）；
 * - 总结失败静默，不影响消息流。
 */

/** 触发间隔：每累计 10 条用户消息总结一次。 */
export const TITLE_SUMMARY_EVERY = 10;

/** 标题最大长度（字符），超出截断。 */
export const TITLE_MAX_LENGTH = 24;

/** 是否应当总结：距上次总结的用户消息数达到间隔。 */
export function shouldSummarizeTitle(count: number, lastSummarizedAt: number, every = TITLE_SUMMARY_EVERY): boolean {
  if (!Number.isFinite(count) || count <= 0) return false;
  return count - Math.max(0, lastSummarizedAt) >= every;
}

/** 清洗模型输出的标题：去引号/前缀/换行，超出截断。 */
export function cleanSessionTitle(raw: string): string | null {
  let text = raw.replace(/\r\n/g, "\n").split("\n")[0]!.trim();
  text = text.replace(/^(?:标题|title)\s*[:：]\s*/i, "").trim();
  text = text.replace(/^["'“”『』「」]+|["'“”『』「」。.]+$/g, "").trim();
  if (text === "") return null;
  return text.length > TITLE_MAX_LENGTH ? text.slice(0, TITLE_MAX_LENGTH) : text;
}

/** 总结提示词：给出当前标题与最近用户输入，要求输出短标题。 */
export function titlePrompt(currentTitle: string, recentUserTexts: readonly string[]): Array<{ role: "system" | "user"; content: string }> {
  const recent = recentUserTexts
    .slice(-10)
    .map((text, index) => `${index + 1}. ${text.replace(/\s+/g, " ").slice(0, 120)}`)
    .join("\n");
  return [
    {
      role: "system" as const,
      content:
        "你是会话命名助手。根据对话内容给出一个不超过 12 个字的中文标题，概括这段对话的主题。直接输出标题本身，不要引号、句号、前缀或任何解释。",
    },
    {
      role: "user" as const,
      content: `当前标题：${currentTitle}\n\n最近的用户输入：\n${recent}`,
    },
  ];
}
