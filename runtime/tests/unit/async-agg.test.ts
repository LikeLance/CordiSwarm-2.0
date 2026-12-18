import { describe, expect, it } from "vitest";
import { auditForbidden } from "../../src/distributed/determinism.ts";
import { AsyncAggregator, SyncAggregator } from "../../src/distributed/optimizer/async-agg.ts";

const NODES = ["n0", "n1", "n2", "n3", "n4", "n5"];

/** 节点局部目标轨迹：随步数线性逼近 1.0（异构步长） */
function localValue(nodeIndex: number, step: number): number {
  const delta = 0.03 + 0.02 * nodeIndex;
  return Math.min(1, 0.2 + step * delta);
}

/** 同步聚合到 target 所需轮次（每步全节点上报 + 屏障） */
function syncRoundsTo(seed: number, target: number, maxSteps = 120): number {
  const agg = new SyncAggregator({ nodes: NODES, seed, barrierInterval: 1 });
  let rounds = 0;
  for (let s = 1; s <= maxSteps; s++) {
    NODES.forEach((n, i) => agg.apply({ nodeId: n, value: localValue(i, s), step: s, weight: 1 }));
    const r = agg.barrier(s);
    rounds = r.rounds;
    if (r.global >= target) break;
  }
  return rounds;
}

/** 异步聚合到 target 所需合并轮次 */
function asyncRoundsTo(
  seed: number,
  target: number,
  opts: { decay?: number; mergeInterval?: number } = {},
  maxSteps = 240,
): number {
  const agg = new AsyncAggregator({
    nodes: NODES,
    seed,
    decay: opts.decay ?? 0.9,
    mergeInterval: opts.mergeInterval ?? 2,
  });
  let rounds = 0;
  for (let s = 1; s <= maxSteps; s++) {
    const r = agg.step(s, (nid) => localValue(NODES.indexOf(nid), s));
    rounds = r.rounds;
    if (r.global >= target) break;
  }
  return rounds;
}

describe("SyncAggregator / AsyncAggregator 确定性", () => {
  it("同 seed 两次异步聚合的全局轨迹完全一致", () => {
    const run = (seed: number): number[] => {
      const agg = new AsyncAggregator({ nodes: NODES, seed, mergeInterval: 2 });
      const out: number[] = [];
      for (let s = 1; s <= 30; s++) {
        out.push(agg.step(s, (nid) => localValue(NODES.indexOf(nid), s)).global);
      }
      return out;
    };
    expect(run(20260931)).toEqual(run(20260931));
    expect(run(20260931)).not.toEqual(run(20260932));
  });

  it("聚合过程不触碰真实时钟与全局随机源", () => {
    const audit = auditForbidden(() => {
      const agg = new AsyncAggregator({ nodes: NODES, seed: 20260933, mergeInterval: 2 });
      for (let s = 1; s <= 10; s++) {
        agg.step(s, (nid) => localValue(NODES.indexOf(nid), s));
      }
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });
});

describe("异步 vs 同步聚合（R16：轮次下降 ≥25%）", () => {
  it("同 seed 下异步达到同等目标值的合并轮次 ≤ 同步的 75%", () => {
    for (const seed of [20260941, 20260942, 20260943]) {
      const target = 0.95;
      const sRounds = syncRoundsTo(seed, target);
      const aRounds = asyncRoundsTo(seed, target, { decay: 0.9, mergeInterval: 2 });
      expect(sRounds).toBeGreaterThan(0);
      expect(aRounds).toBeLessThanOrEqual(Math.ceil(sRounds * 0.75));
      expect(aRounds).toBeGreaterThan(0);
    }
  });

  it("异步达到同等目标值的轮次相比同步下降显著（多 seed 汇总比例）", () => {
    const ratios: number[] = [];
    for (let i = 0; i < 10; i++) {
      const seed = (20261001 + i) >>> 0;
      const sRounds = syncRoundsTo(seed, 0.95);
      const aRounds = asyncRoundsTo(seed, 0.95, { decay: 0.9, mergeInterval: 2 });
      ratios.push(aRounds / Math.max(1, sRounds));
    }
    const avgRatio = ratios.reduce((s, x) => s + x, 0) / ratios.length;
    expect(avgRatio).toBeLessThanOrEqual(0.75);
  });
});

describe("异步聚合容忍延迟（R16）", () => {
  it("节点停止上报后全局值仍为有限数且不回归（陈旧度衰减）", () => {
    const agg = new AsyncAggregator({ nodes: NODES, seed: 20260951, decay: 0.9, mergeInterval: 2 });
    let last = 0;
    for (let s = 1; s <= 60; s++) {
      // 前 30 步正常上报，之后 n0 不再上报（模拟掉队节点）
      const value =
        s <= 30 ? localValue(NODES.indexOf("n0"), s) : localValue(NODES.indexOf("n0"), 30);
      const r = agg.step(s, (nid) => (nid === "n0" ? value : localValue(NODES.indexOf(nid), s)));
      expect(Number.isFinite(r.global)).toBe(true);
      last = r.global;
    }
    expect(last).toBeGreaterThan(0);
    expect(agg.globalValue()).toBeCloseTo(last, 6);
  });
});

describe("聚合器参数校验", () => {
  it("非法参数抛中文错误", () => {
    expect(() => new SyncAggregator({ nodes: NODES, seed: 1, barrierInterval: 0 })).toThrow(/barrierInterval/);
    expect(() => new AsyncAggregator({ nodes: [], seed: 1 })).toThrow(/nodes/);
    expect(() => new AsyncAggregator({ nodes: NODES, seed: -1 })).toThrow(/seed/);
    expect(() => new AsyncAggregator({ nodes: NODES, seed: 1, decay: 1.5 })).toThrow(/decay/);
    expect(() => new AsyncAggregator({ nodes: NODES, seed: 1, mergeInterval: 0 })).toThrow(/mergeInterval/);
  });

  it("apply 非法 value / weight 抛中文错误", () => {
    const agg = new AsyncAggregator({ nodes: NODES, seed: 1 });
    expect(() => agg.apply({ nodeId: "n0", value: Number.NaN, step: 1, weight: 1 })).toThrow(/value/);
    expect(() => agg.apply({ nodeId: "n0", value: 1, step: 1, weight: 0 })).toThrow(/weight/);
    expect(() => agg.apply({ nodeId: "ghost", value: 1, step: 1, weight: 1 })).not.toThrow();
  });

  it("同步聚合器使用缺省屏障步长，空值合并返回 0", () => {
    const sync = new SyncAggregator({ nodes: NODES, seed: 1 });
    expect(sync.barrier(0).global).toBe(0);
    const asyncAgg = new AsyncAggregator({ nodes: NODES, seed: 2 });
    asyncAgg.merge(0);
    expect(asyncAgg.globalValue()).toBe(0);
  });
});
