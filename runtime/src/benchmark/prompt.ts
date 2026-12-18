/** Benchmark 提示构造：多选题给出字母选项，开放题要求只答最终答案。 */

import type { BenchmarkItem } from "./dataset.ts";
import { letterFor, lettersLabel } from "./scoring.ts";

/** 发给模型的消息（OpenAI 兼容子集）。 */
export interface BenchmarkMessage {
  role: "system" | "user";
  content: string;
}

const SYSTEM_PROMPT = "你是严谨的评测答题助手。只输出最终答案，不要解释过程，不要复述题目。";

/** 题干 + 选项 + 作答要求。 */
export function buildPrompt(item: BenchmarkItem): string {
  if (item.choices.length === 0) {
    return item.question + "\n\n只输出最终答案。";
  }
  const options = item.choices.map((choice, index) => letterFor(index) + ". " + choice).join("\n");
  return (
    item.question +
    "\n\n选项：\n" +
    options +
    "\n\n只回答一个选项字母（" +
    lettersLabel(item.choices.length) +
    "），不要输出其他内容。"
  );
}

/** 单题完整消息序列。 */
export function buildMessages(item: BenchmarkItem): BenchmarkMessage[] {
  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: buildPrompt(item) },
  ];
}
