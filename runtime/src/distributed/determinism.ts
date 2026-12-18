/** 确定性原语薄封装（T02）。
 *
 * PRNG 与 FNV-1a 直接复用 swarm/synthetic-experiment.ts 的实现（不复制），
 * 本模块只补齐分布式侧需要的派生约定：
 * - deriveSeed：顶层 seed → 子系统 seed（设计第 7 节第 4 条）
 * - canonicalJson：稳定键序的 JSON 序列化（状态根哈希 / 事件摘要的基础）
 * - fnv1aHex：FNV-1a 32 位哈希的 0x 十六进制形式
 * - auditForbidden：冻结检查工具，探测回调是否触碰真实时钟 / 全局随机源
 *
 * 确定性纪律：本模块自身禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { hashString, mulberry32 } from "../swarm/synthetic-experiment.ts";

export { hashString, mulberry32 };

/** 顶层 seed → 子系统 seed：hashString(contextKey) 异或顶层 seed，结果为 32 位无符号 */
export function deriveSeed(seed: number, contextKey: string): number {
  return (hashString(contextKey) ^ (seed >>> 0)) >>> 0;
}

/** 从顶层 seed 派生一个具名子系统的独立 PRNG */
export function subRng(seed: number, contextKey: string): () => number {
  return mulberry32(deriveSeed(seed, contextKey));
}

/** 规范化 JSON：键按字典序递归排序、数组保序、拒绝 undefined 函数等不可序列化值 */
export function canonicalJson(value: unknown): string {
  return canonicalJsonInner(value) ?? "null";
}

function canonicalJsonInner(value: unknown): string | undefined {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "number") {
    const n = value as number;
    // NaN / Infinity 序列化为字符串，保证 JSON 稳定
    if (!Number.isFinite(n)) return JSON.stringify(String(n));
    return JSON.stringify(n);
  }
  if (t === "boolean" || t === "string") return JSON.stringify(value);
  if (t === "bigint") return JSON.stringify(String(value));
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJsonInner(v) ?? "null").join(",")}]`;
  }
  if (t === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const k of keys) {
      const v = canonicalJsonInner(obj[k]);
      if (v === undefined) continue; // undefined 值字段跳过
      parts.push(`${JSON.stringify(k)}:${v}`);
    }
    return `{${parts.join(",")}}`;
  }
  return undefined; // function / symbol / undefined
}

/** FNV-1a 32 位哈希，返回 `0x` + 8 位十六进制（状态根哈希与事件摘要的统一形态） */
export function fnv1aHex(s: string): string {
  return `0x${hashString(s).toString(16).padStart(8, "0")}`;
}

/** 冻结检查结果：被检查回调内对真实时钟 / 全局随机源的调用计数 */
export interface FreezeAudit {
  dateNowCalls: number;
  mathRandomCalls: number;
}

/**
 * 冻结检查工具（R03 验收：冻结 Date.now 与 Math.random 后结果不变）。
 * 在回调执行期间把 Date.now / Math.random 替换为哨兵（调用即计数、返回固定值，
 * 不中断回调，便于统计全部违禁点），返回调用计数；两者均应为 0 才算通过确定性纪律检查。
 */
export function auditForbidden(fn: () => unknown): FreezeAudit {
  const audit: FreezeAudit = { dateNowCalls: 0, mathRandomCalls: 0 };
  const realNow = Date.now;
  const realRandom = Math.random;
  const sentinelNow = (): number => {
    audit.dateNowCalls += 1;
    return 0;
  };
  const sentinelRandom = (): number => {
    audit.mathRandomCalls += 1;
    return 0.5;
  };
  (globalThis as { Date: DateConstructor }).Date.now = sentinelNow;
  Math.random = sentinelRandom;
  try {
    fn();
  } finally {
    (globalThis as { Date: DateConstructor }).Date.now = realNow;
    Math.random = realRandom;
  }
  return audit;
}
