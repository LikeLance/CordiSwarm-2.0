/** VersionVector：版本向量（T04）。
 *
 * 结构：nodeId → 计数器。合并规则为逐分量 max（设计第 7 节）。
 */

/** nodeId -> 计数器 */
export type VersionVector = Record<string, number>;

/** 逐分量 max 合并（键取并集） */
export function vvMerge(a: VersionVector, b: VersionVector): VersionVector {
  const out: VersionVector = { ...a };
  for (const [k, v] of Object.entries(b)) {
    out[k] = Math.max(out[k] ?? 0, v);
  }
  return out;
}

/** 比较：before(a 严格落后) / after(a 严格领先) / concurrent(并发) / equal */
export function vvCompare(a: VersionVector, b: VersionVector): "before" | "after" | "concurrent" | "equal" {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  let aGreater = false;
  let bGreater = false;
  for (const k of keys) {
    const x = a[k] ?? 0;
    const y = b[k] ?? 0;
    if (x > y) aGreater = true;
    else if (x < y) bGreater = true;
  }
  if (aGreater && bGreater) return "concurrent";
  if (aGreater) return "after";
  if (bGreater) return "before";
  return "equal";
}

/** a 落后于 b 的 nodeId 键（a[k] < b[k] 的分量），按字典序返回 */
export function vvDiff(a: VersionVector, b: VersionVector): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(b)) {
    if ((a[k] ?? 0) < v) out.push(k);
  }
  return out.sort();
}
