/**
 * 界面净化：内部标识与调试负载不外显。
 *
 * 只处理状态/事件类文本；助手与用户正文不做替换，避免破坏模型产出的代码。
 */
const INTERNAL_PATTERNS: Array<[RegExp, string]> = [
  [/请确认计划：approvalId=[^\s，。]+，actionDigest=[^\s，。]+/g, '已生成待确认计划，请在下方批准或提交修订'],
  [/approvalId=[^\s，。，]+/g, '审批单已登记'],
  [/actionDigest=[^\s，。，]+/g, '摘要已隐藏'],
  [/approval-plan-[\w-]+/g, '审批单'],
  [/\[object Object\]/g, '（结构化数据）'],
  [/\bscore=[\d.]+/g, ''],
  [/\bengine=[\w.-]+/g, ''],
  [/\bdigest=[\w-]+/g, ''],
  [/run\.status \S*/g, '运行状态已更新'],
  [/run\.stage \S*/g, '运行阶段已更新'],
];

/** 全类消息的窄模式净化：只命中系统自身产生的内部句式与 id 前缀。 */
const INTERNAL_ANY: Array<[RegExp, string]> = [
  [/请确认计划：approvalId=[^，。\n]+，actionDigest=[^\s，。\n]+/g, "已生成待确认计划，请在下方批准或提交修订"],
  [/approval-plan-[\w-]+/g, "审批单"],
  [/（score=[\d.]+）/g, ""],
  [/：score=[\d.]+，/g, "："],
];

/** 对任意类消息做窄模式净化；不会影响模型产出的代码与正文。 */
export function sanitizeAnyText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of INTERNAL_ANY) out = out.replace(pattern, replacement);
  return out;
}

/** 净化状态/事件类文本：命中内部标识时替换为可读说法，其余原样返回。 */
export function sanitizeInternalText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of INTERNAL_PATTERNS) out = out.replace(pattern, replacement);
  return out.replace(/\s{2,}/g, ' ').trim();
}
