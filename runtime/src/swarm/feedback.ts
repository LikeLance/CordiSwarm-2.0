import type { FeedbackItem, FeedbackSource } from "./types.ts";

/**
 * 被动反馈：
 * 把门禁/校验器/实验产出的证据做 Rank（按优先级）、Dedup（组内去重）、
 * Limit（按来源与总量限流），再格式化注入下一轮执行。
 */

export interface FeedbackLimitOptions {
  /** 每个来源最多保留多少条 */
  perSource?: number;
  /** 总量上限 */
  total?: number;
  /** 只保留优先级 >= 该值的反馈（越大越重要） */
  minPriority?: number;
}

/** 由 kind 推导缺省优先级：error=3 warning=2 info=1 */
export function defaultPriority(item: Pick<FeedbackItem, "kind">): number {
  return item.kind === "error" ? 3 : item.kind === "warning" ? 2 : 1;
}

/** 去重键：优先 groupKey，否则 message */
export function feedbackKey(item: FeedbackItem): string {
  return item.groupKey ?? item.message;
}

/**
 * Rank（按优先级降序，平手保序）→ Dedup（按来源+组键，保留首个）→
 * Limit（按来源上限 + 总量上限）。纯函数、确定性。
 */
export function rankDedupLimit(
  items: FeedbackItem[],
  opts: FeedbackLimitOptions = {},
): FeedbackItem[] {
  const perSource = opts.perSource ?? 4;
  const total = opts.total ?? 8;
  const minPriority = opts.minPriority ?? 0;

  // 1) 归一化优先级 + 标记原始序号（保序）
  const enriched = items
    .map((it, idx) => ({
      item: it,
      priority: it.priority ?? defaultPriority(it),
      idx,
    }))
    .filter((x) => x.priority >= minPriority);

  // 2) Dedup：同 (source,key) 仅保留首个
  const seen = new Set<string>();
  const deduped: typeof enriched = [];
  for (const x of enriched) {
    const key = `${x.item.source}|${feedbackKey(x.item)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(x);
  }

  // 3) Rank：优先级降序，平手按原始顺序稳定
  deduped.sort((a, b) => b.priority - a.priority || a.idx - b.idx);

  // 4) Limit：每个来源限流，再总量限流
  const perSourceCount = new Map<FeedbackSource, number>();
  const limited: FeedbackItem[] = [];
  for (const x of deduped) {
    const s = x.item.source;
    const used = perSourceCount.get(s) ?? 0;
    if (used >= perSource) continue;
    perSourceCount.set(s, used + 1);
    limited.push(x.item);
    if (limited.length >= total) break;
  }
  return limited;
}

/** FNV-1a 摘要（确定性），用于把反馈签名化以驱动下一轮 seed */
function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** 反馈签名：把一组反馈压缩成一个短哈希串，用于影响后续执行（如实验 seed） */
export function feedbackSignature(items: FeedbackItem[]): string {
  if (items.length === 0) return "";
  const bytes = items.map((it) => `${it.source}|${it.message}|${it.kind}`).join("\n");
  return fnv1a(bytes).toString(16).padStart(8, "0");
}

/** 格式化反馈为一行可注入文本 */
export function formatFeedback(items: FeedbackItem[]): string {
  return items.map((it) => `[${it.source}:${it.kind}] ${it.message}`).join("; ");
}

/** 从实验门禁结果构建反馈（未通过时逐条 reason 转为 error） */
export function gateFeedback(
  gates: { pass: boolean; reasons: string[] },
  experimentId: string,
): FeedbackItem[] {
  if (gates.pass) return [];
  return gates.reasons.map((reason) => ({
    source: "gate",
    kind: "error",
    message: reason,
    priority: 3,
    groupKey: `gate:${experimentId}:${reason}`,
  }));
}

export default rankDedupLimit;

/** 错误指纹：忽略路径与数字差异，用于识别「同一步骤重复失败」。 */
export function errorFingerprint(message: string): string {
  return message
    .replace(/[A-Za-z]:\\[^\s"']+/g, "<path>")
    .replace(/\/(?:[\w.-]+\/)+[\w.-]+/g, "<path>")
    .replace(/\b\d+(?:\.\d+)?\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240)
    .toLowerCase();
}

/** 连续失败达到阈值后的处理建议。 */
export interface FailureDecision {
  fingerprint: string;
  consecutive: number;
  /** 达到阈值时切换策略；否则按原策略重试。 */
  action: "retry" | "switch_strategy" | "blocked";
  strategy: string;
  message: string;
}

const STRATEGY_LADDER = [
  "缩小学习率并减少每轮训练步数后重试",
  "更换数据划分/增强配置后重试",
  "降级到更小的模型或批次后重试",
];

/** 记录同一指纹的连续失败；达到 3 次要求切换策略，策略用尽后进入阻塞。 */
export class FailureTracker {
  private readonly counts = new Map<string, number>();
  private readonly threshold: number;

  constructor(threshold = 3) {
    this.threshold = threshold;
  }

  /** 记录一次失败并给出下一步动作。 */
  record(message: string): FailureDecision {
    const fingerprint = errorFingerprint(message);
    const consecutive = (this.counts.get(fingerprint) ?? 0) + 1;
    this.counts.set(fingerprint, consecutive);
    if (consecutive < this.threshold) {
      return {
        fingerprint,
        consecutive,
        action: "retry",
        strategy: "按原策略重试",
        message: `第 ${consecutive} 次相同失败，保留现场后按原策略重试`,
      };
    }
    const attempt = consecutive - this.threshold;
    const strategy = STRATEGY_LADDER[attempt];
    if (!strategy) {
      return {
        fingerprint,
        consecutive,
        action: "blocked",
        strategy: "无可执行修复",
        message: `相同失败连续 ${consecutive} 次且修复策略已用尽，保存现场并等待用户处理：${message}`,
      };
    }
    return {
      fingerprint,
      consecutive,
      action: "switch_strategy",
      strategy,
      message: `相同失败连续 ${consecutive} 次，切换策略：${strategy}`,
    };
  }

  /** 成功后清除该指纹计数。 */
  reset(message: string): void {
    this.counts.delete(errorFingerprint(message));
  }

  /** 当前指纹计数快照。 */
  snapshot(): Record<string, number> {
    return Object.fromEntries(this.counts);
  }
}
