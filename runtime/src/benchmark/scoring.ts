/** Benchmark 判分：剥离思考块、归一化、选择题字母判定与开放题匹配。 */

import type { BenchmarkItem } from "./dataset.ts";

/** 单题判分结果。 */
export interface ScoreResult {
  /** 参与比较的参考答案：选择题为解析出的选项字母。 */
  expected: string;
  /** 从模型回答中提取出的答案：选择题为选项字母。 */
  predicted: string;
  correct: boolean;
}

/** 短回答整体解析的上限；长回答只解析最终答案行。 */
export const FINAL_ANSWER_MAX_CHARS = 200;

/** 写进 summary.json 的判分规则。 */
export const SCORING_RULE = [
  "多选题（存在选项）：参考答案先解析为选项序号——(1) 单个字母按字母序；(2) 与选项文本归一化后完全相等；(3) 纯整数先按 0 基下标，越界再按 1 基下标。模型回答先剥离思考块并取最终答案段（最后一个非空行；思考外正文短于 " + FINAL_ANSWER_MAX_CHARS + " 字符时也整体解析），再按「整句即单个字母 / 句首字母 / 答案提示词后的字母 / 首个独立大写字母」取选项字母；取不到字母时用归一化文本匹配选项，仍未命中记为错误，predicted 保留最终答案段。",
  "开放题：先剥离思考块并取最终答案段（最后一个非空行，被截断的推理过程不算答案），再做归一化精确匹配；不相等时做包含匹配——参考答案含中文且长度≥2 时按子串包含，其余把最终答案段与参考答案都用空格补齐首尾后按词边界完整出现。",
  "归一化 = NFKC + 转小写 + 非字母数字统一替换为空格 + 折叠空白。",
  "思考块 = <think>…</think> / <thinking>…</thinking>；未闭合的开标签之后内容、以及孤立闭合标签之前内容一并剥离。",
  "指标：total 为已评测题数（含失败），correct 为判对题数，accuracy = correct / total；模型报错、RPC 失败、超出上下文窗口一律计入 errors 且不计为正确。avgLatencyMs / p50 / p95 只统计成功的模型请求，取 RPC 返回的真实 latencyMs，分位采用线性插值。",
].join("\n");

/** 序号转选项字母；超过 26 个选项时退化为 1 基序号。 */
export function letterFor(index: number): string {
  return index >= 0 && index < 26 ? String.fromCharCode(65 + index) : String(index + 1);
}

/** 选项字母转序号；非字母返回 -1。 */
export function letterToIndex(letter: string): number {
  if (letter.length !== 1) return -1;
  const code = letter.toUpperCase().charCodeAt(0);
  return code >= 65 && code <= 90 ? code - 65 : -1;
}

/** 选项字母序列文案，如 A/B/C/D。 */
export function lettersLabel(count: number): string {
  const labels: string[] = [];
  for (let index = 0; index < count; index += 1) labels.push(letterFor(index));
  return labels.join("/");
}

/** 剥离思考块，只留正文。 */
export function stripThink(text: string): string {
  let out = String(text ?? "").replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, " ");
  const open = out.search(/<think(?:ing)?>/i);
  if (open >= 0) out = out.slice(0, open);
  const closer = /<\/think(?:ing)?>/gi;
  let last = -1;
  for (let match = closer.exec(out); match; match = closer.exec(out)) last = match.index + match[0].length;
  if (last >= 0) out = out.slice(last);
  return out.trim();
}

/** 是否出现思考闭合标签；截断且无闭合时正文不可用。 */
export function hasClosedThink(text: string): boolean {
  return /<\/think(?:ing)?>/i.test(String(text ?? ""));
}

/** 答案归一化：NFKC、小写、非字母数字转空格、折叠空白。 */
export function normalizeAnswer(text: string): string {
  return stripThink(String(text ?? ""))
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/** 按候选正则逐个取第一个落在选项范围内的字母。 */
function firstLetterInRange(pattern: RegExp, text: string, count: number): number | null {
  const flags = pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g";
  const regex = new RegExp(pattern.source, flags);
  for (let match = regex.exec(text); match; match = regex.exec(text)) {
    const group = match[1];
    if (typeof group !== "string" || group.length === 0) continue;
    const index = letterToIndex(group);
    if (index >= 0 && index < count) return index;
  }
  return null;
}

/** 从模型回答里提取选项序号；提取不到返回 -1。 */
export function extractChoiceLetter(answer: string, choiceCount: number): number | null {
  const text = answer.trim();
  if (text.length === 0 || choiceCount <= 0) return null;
  const patterns = [
    /^[\s\(\[]*([A-Za-z])[\s\)\]]*[.。、,，:：]?\s*$/,
    /^[\s\(\[]*([A-Za-z])[\s\)\]]*[.。、,，:：]/,
    /(?:答案|选项|正确选项|answer|choice|option)[^\p{L}]*[\(\[]?\s*([A-Za-z])\b/iu,
    /\b([A-Z])\b/,
  ];
  for (const pattern of patterns) {
    const hit = firstLetterInRange(pattern, text, choiceCount);
    if (hit !== null) return hit;
  }
  return null;
}

/** 参考答案解析为选项序号；无法解析返回 -1。 */
export function resolveExpectedChoice(choices: string[], expected: string): number {
  const trimmed = expected.trim();
  if (trimmed.length === 0) return -1;
  const single = /^[\(\[]?\s*([A-Za-z])\s*[\)\]]?\s*[.。]?$/.exec(trimmed);
  if (single?.[1] !== undefined) {
    const index = letterToIndex(single[1]);
    if (index >= 0 && index < choices.length) return index;
  }
  const normalized = normalizeAnswer(trimmed);
  if (normalized.length > 0) {
    const exact = choices.findIndex((choice) => normalizeAnswer(choice) === normalized);
    if (exact >= 0) return exact;
  }
  const numeric = Number(trimmed);
  if (Number.isInteger(numeric)) {
    if (numeric >= 0 && numeric < choices.length) return numeric;
    if (numeric >= 1 && numeric <= choices.length) return numeric - 1;
  }
  if (normalized.length > 0) {
    const contained = choices.findIndex((choice) => {
      const value = normalizeAnswer(choice);
      return value.length > 0 && (" " + normalized + " ").includes(" " + value + " ");
    });
    if (contained >= 0) return contained;
  }
  return -1;
}

/** 模型回答解析为选项序号；字母取不到时退化为选项文本匹配。 */
export function resolvePredictedChoice(answer: string, choices: string[]): number {
  const letter = extractChoiceLetter(answer, choices.length);
  if (letter !== null) return letter;
  const normalized = normalizeAnswer(answer);
  if (normalized.length === 0) return -1;
  let best = -1;
  let bestLength = 0;
  for (let index = 0; index < choices.length; index += 1) {
    const choice = normalizeAnswer(choices[index] ?? "");
    if (choice.length === 0) continue;
    if (choice === normalized || (" " + normalized + " ").includes(" " + choice + " ")) {
      if (choice.length > bestLength) {
        best = index;
        bestLength = choice.length;
      }
    }
  }
  return best;
}

/** 最终答案文本：剥离思考块后的最后一个非空行。 */
export function extractFinalAnswer(text: string): string {
  const stripped = stripThink(String(text ?? "")).trim();
  if (stripped.length === 0) return "";
  const lines = stripped.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  return lines.at(-1) ?? "";
}

/** 中文答案没有空格分词，包含匹配需要按子串而不是词边界。 */
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/** 包含匹配：中文答案按子串，其余按空格补齐首尾的词边界。 */
export function containsAnswer(predicted: string, target: string): boolean {
  if (predicted.length === 0 || target.length === 0) return false;
  if (CJK_RE.test(target) && target.length >= 2) return predicted.includes(target);
  return (" " + predicted + " ").includes(" " + target + " ");
}

/** 开放题判分：只比较最终答案行，归一化精确匹配，其次包含匹配。 */
export function scoreOpen(expected: string, answer: string): ScoreResult {
  const finalAnswer = extractFinalAnswer(answer);
  const target = normalizeAnswer(expected);
  const predicted = normalizeAnswer(finalAnswer);
  const exact = target.length > 0 && predicted === target;
  const contains = !exact && containsAnswer(predicted, target);
  return { expected, predicted: finalAnswer, correct: exact || contains };
}

/** 单题判分：有选项走选择题规则，否则走开放题规则。 */
export function scoreItem(item: BenchmarkItem, rawResponse: string): ScoreResult {
  const answer = stripThink(String(rawResponse ?? ""));
  if (item.choices.length > 0) {
    const expectedIndex = resolveExpectedChoice(item.choices, item.expected);
    if (expectedIndex >= 0) {
      let predictedIndex = resolvePredictedChoice(extractFinalAnswer(rawResponse), item.choices);
      if (predictedIndex < 0 && answer.length <= FINAL_ANSWER_MAX_CHARS) {
        predictedIndex = resolvePredictedChoice(answer, item.choices);
      }
      return {
        expected: letterFor(expectedIndex),
        predicted: predictedIndex >= 0 ? letterFor(predictedIndex) : answer,
        correct: predictedIndex >= 0 && predictedIndex === expectedIndex,
      };
    }
  }
  return scoreOpen(item.expected, answer);
}
