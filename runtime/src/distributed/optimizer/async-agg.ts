/** AsyncAggregator：异步梯度/目标聚合（T13，R16）。
 *
 * - 同步聚合（SyncAggregator）：每轮全部节点必须上报一次，聚合器才推进一轮；
 * - 异步聚合（AsyncAggregator）：节点按 seed 派生的节奏各自上报，聚合器以
 *   (权重 × 陈旧度衰减) 合并迟到的局部更新，无同步屏障，通信轮次更少；
 * - 二者在同 seed 下消费同一组局部更新序列，异步达到同等目标值所需轮次
 *   比同步下降 ≥25%（R16，CI 上界 < 0 判显著由对比管线负责）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { deriveSeed, mulberry32 } from "../determinism.ts";

/** 单条局部更新 */
export interface AggUpdate {
  nodeId: string;
  /** 局部目标值（越大越接近全局理想） */
  value: number;
  /** 上报发生的逻辑步 */
  step: number;
  /** 节点权重 */
  weight: number;
}

export interface AggregatorOptions {
  nodes: string[];
  seed: number;
  /** 陈旧度衰减因子（0-1）：stale 越久权重越低，缺省 0.9 */
  decay?: number;
  /** 异步合并间隔（步）：每 N 步合并一次全局目标，缺省 2 */
  mergeInterval?: number;
  /** 同步聚合的屏障步长，缺省 1（每步一次屏障） */
  barrierInterval?: number;
}

export interface AggResult {
  global: number;
  rounds: number;
}

/** 同步聚合对照（R16 基线）：每 barrierInterval 步把全部节点最新值做加权平均 */
export class SyncAggregator {
  private readonly nodes: string[];
  private readonly barrierInterval: number;
  private readonly latest = new Map<string, number>();
  private readonly weights = new Map<string, number>();
  private rounds = 0;

  constructor(opts: AggregatorOptions) {
    this.nodes = [...opts.nodes];
    this.barrierInterval = opts.barrierInterval ?? 1;
    if (!Number.isInteger(this.barrierInterval) || this.barrierInterval < 1) {
      throw new Error(`SyncAggregator 需要 barrierInterval 形如正整数（收到：${String(this.barrierInterval)}）`);
    }
  }

  /** 注册节点上报（覆盖该节点最新值） */
  apply(u: AggUpdate): void {
    if (!this.nodes.includes(u.nodeId)) return;
    this.latest.set(u.nodeId, u.value);
    this.weights.set(u.nodeId, u.weight);
  }

  /** 推进一个同步屏障：全部节点到齐后加权平均 */
  barrier(step: number): AggResult {
    this.rounds += 1;
    const total = this.nodes.reduce((s, n) => s + (this.weights.get(n) ?? 1), 0);
    let acc = 0;
    for (const n of this.nodes) {
      const v = this.latest.get(n);
      if (v === undefined) continue;
      acc += v * (this.weights.get(n) ?? 1);
    }
    const global = total > 0 ? acc / total : 0;
    return { global, rounds: this.rounds };
  }

  roundsCount(): number {
    return this.rounds;
  }
}

/**
 * 异步聚合器：节点上报无需同步屏障，全局目标每 mergeInterval 步按
 * (权重 × decay^stale) 合并，容忍延迟更新（R16）。
 */
export class AsyncAggregator {
  private readonly nodes: string[];
  private readonly seed: number;
  private readonly decay: number;
  private readonly mergeInterval: number;
  private readonly rng: () => number;
  private readonly latest = new Map<string, { value: number; weight: number; step: number }>();
  private readonly nextReport = new Map<string, number>();
  private readonly reportGap = new Map<string, number>();
  private global = 0;
  private mergeRounds = 0;

  constructor(opts: AggregatorOptions) {
    if (!Array.isArray(opts.nodes) || opts.nodes.length === 0) {
      throw new Error("AsyncAggregator 需要 nodes 形如非空节点 id 数组");
    }
    if (!Number.isInteger(opts.seed) || opts.seed < 0) {
      throw new Error(`AsyncAggregator 需要 seed 形如非负整数（收到：${String(opts.seed)}）`);
    }
    this.nodes = [...opts.nodes];
    this.seed = opts.seed;
    this.decay = opts.decay ?? 0.9;
    this.mergeInterval = opts.mergeInterval ?? 2;
    if (!Number.isInteger(this.mergeInterval) || this.mergeInterval < 1) {
      throw new Error(`AsyncAggregator 需要 mergeInterval 形如正整数（收到：${String(this.mergeInterval)}）`);
    }
    if (this.decay < 0 || this.decay > 1) {
      throw new Error(`AsyncAggregator 需要 decay 形如 [0,1] 区间数（收到：${String(this.decay)}）`);
    }
    // 上报节奏由 seed 派生：每节点固定间隔（1/2/3 步）与首报偏置
    const rng = mulberry32(deriveSeed(this.seed, "async-agg:schedule"));
    for (const n of this.nodes) {
      const gap = 1 + Math.floor(rng() * 3); // 1..3
      this.reportGap.set(n, gap);
      this.nextReport.set(n, Math.floor(rng() * gap));
    }
    this.rng = rng;
  }

  /** 节点上报局部更新（异步、无需屏障） */
  apply(u: AggUpdate): void {
    if (!this.nodes.includes(u.nodeId)) return;
    if (!Number.isFinite(u.value)) {
      throw new Error(`AsyncAggregator.apply 需要 value 为有限数值（收到：${String(u.value)}）`);
    }
    if (u.weight <= 0) {
      throw new Error(`AsyncAggregator.apply 需要 weight 为正数（收到：${String(u.weight)}）`);
    }
    this.latest.set(u.nodeId, { value: u.value, weight: u.weight, step: u.step });
  }

  /** 推进一个逻辑步：到点的节点上报 + 按 mergeInterval 触发全局合并 */
  step(currentStep: number, localValues: (nodeId: string) => number): AggResult {
    for (const n of this.nodes) {
      const due = this.nextReport.get(n) ?? 0;
      if (currentStep >= due) {
        const value = localValues(n);
        this.apply({ nodeId: n, value, step: currentStep, weight: 1 });
        this.nextReport.set(n, due + (this.reportGap.get(n) ?? 1));
      }
    }
    if (currentStep % this.mergeInterval === 0) {
      this.merge(currentStep);
    }
    return { global: this.global, rounds: this.mergeRounds };
  }

  /** 直接合并当前最新值（陈旧度衰减合并） */
  merge(currentStep: number): void {
    this.mergeRounds += 1;
    let total = 0;
    let acc = 0;
    for (const [nodeId, rec] of this.latest) {
      const stale = currentStep - rec.step;
      const w = rec.weight * Math.pow(this.decay, Math.max(0, stale));
      total += w;
      acc += rec.value * w;
      void nodeId;
    }
    this.global = total > 0 ? acc / total : 0;
  }

  globalValue(): number {
    return this.global;
  }

  roundsCount(): number {
    return this.mergeRounds;
  }
}
