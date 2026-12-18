/** 属性测试确定性生成器（T17，R33）：基于 mulberry32 的整数/枚举/数组/子集/打散/图生成器。
 *
 * - 顶层 seed + 上下文键派生独立 PRNG（hashString(`${context}:${seed}`)），同 seed 两次生成
 *   完全一致，失败用例可凭 seed + context 复现；
 * - 零依赖：仅复用 distributed/determinism.ts 的 mulberry32 / hashString。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { hashString, mulberry32 } from "../../src/distributed/determinism.ts";

/** 确定性生成器句柄 */
export class Gen {
  private readonly rng: () => number;

  constructor(seed: number, context: string) {
    if (!Number.isInteger(seed) || seed < 0) {
      throw new Error(`Gen 需要 seed 形如非负整数（收到：${String(seed)}）`);
    }
    if (typeof context !== "string" || context.length === 0) {
      throw new Error("Gen 需要 context 形如非空字符串（派生子种子用）");
    }
    this.rng = mulberry32(hashString(`${context}:${seed}`));
  }

  /** 均匀 [0,1) */
  next(): number {
    return this.rng();
  }

  /** 闭区间整数 [min, max] */
  int(min: number, max: number): number {
    if (!Number.isInteger(min) || !Number.isInteger(max) || min > max) {
      throw new Error(`Gen.int 需要 min/max 为整数且 min ≤ max（收到 ${min}..${max}）`);
    }
    return min + Math.floor(this.rng() * (max - min + 1));
  }

  /** 随机枚举元素 */
  enum<T>(arr: readonly T[]): T {
    if (!Array.isArray(arr) || arr.length === 0) {
      throw new Error("Gen.enum 需要非空数组");
    }
    return arr[Math.floor(this.rng() * arr.length)];
  }

  /** 随机长度数组（长度在 [minLen, maxLen]），元素由 gen 逐个生成 */
  array<T>(minLen: number, maxLen: number, gen: (g: Gen) => T): T[] {
    const len = this.int(minLen, maxLen);
    const out: T[] = [];
    for (let i = 0; i < len; i++) out.push(gen(this));
    return out;
  }

  /** 随机子集（容量 ≤ maxSize；maxSize 缺省为全量） */
  subset<T>(arr: readonly T[], maxSize?: number): T[] {
    if (!Array.isArray(arr) || arr.length === 0) return [];
    const cap = Math.min(maxSize ?? arr.length, arr.length);
    const k = this.int(1, Math.max(1, cap));
    return this.pick(arr, k);
  }

  /** Fisher-Yates 打散（不修改原数组） */
  shuffle<T>(arr: readonly T[]): T[] {
    const out = [...arr];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(this.rng() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  /** 无放回抽取 count 个元素 */
  pick<T>(arr: readonly T[], count: number): T[] {
    if (!Array.isArray(arr)) throw new Error("Gen.pick 需要数组");
    if (!Number.isInteger(count) || count < 0 || count > arr.length) {
      throw new Error(`Gen.pick 需要 0 ≤ count ≤ arr.length（收到 ${String(count)}，长度 ${arr.length}）`);
    }
    return this.shuffle(arr).slice(0, count);
  }
}

/** 便捷入口：seed + context → Gen */
export function seededGen(seed: number, context: string): Gen {
  return new Gen(seed, context);
}
