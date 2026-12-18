/** StateShareLayer：全局状态实时共享层（T05）。
 *
 * - 每逻辑步按 gossip 邻接表做一轮 anti-entropy 同步（全量推送自身状态 + 版本向量）；
 * - 版本向量逐分量 max 合并（mergeRemote 内部为逐键 LWW + 并发字典序破平）；
 * - 一致性检查器：任意时刻比对全部存活节点状态根哈希；
 * - M1 指标：写入→全部节点可见延迟 p95/p100 与单轮传播消息数。
 *
 * 拓扑约定（R04：单轮传播消息数 ≤ 2N、直径小）：推荐星型聚合拓扑——
 * 每个普通节点邻居为聚合节点，聚合节点邻居为全部普通节点，单轮消息数恰为 2(N-1)。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import type { ClusterNode } from "./node.ts";
import type { DeterministicScheduler } from "./scheduler.ts";

/** M1 共享指标：share_latency_p95 / p100 / msg_per_round / consistency_rate */
export interface ShareMetrics {
  p95: number;
  p100: number;
  msgPerRound: number;
  consistentRate: number;
}

/** 延迟探针样本 */
interface LatencySample {
  latency: number;
  messages: number;
  consistent: boolean;
}

export interface StateShareOptions {
  nodes: ClusterNode[];
  scheduler: DeterministicScheduler;
  /** gossip 邻接表：nodeId → 邻居 nodeId 列表 */
  neighbors: Record<string, string[]>;
  /** 延迟探针单次收敛步数上限（防失控），缺省 16 */
  maxProbeSteps?: number;
}

export class StateShareLayer {
  private readonly nodes: ClusterNode[];
  private readonly nodeById: Map<string, ClusterNode>;
  private readonly scheduler: DeterministicScheduler;
  private readonly neighbors: Record<string, string[]>;
  private readonly maxProbeSteps: number;
  private readonly samples: LatencySample[] = [];
  private lastRoundMessages = 0;
  private totalRounds = 0;
  private consistentRounds = 0;
  /** 隔离节点集合（u-e36 U06）：摘除后不再参与 gossip 收发与一致性比对 */
  private readonly excluded = new Set<string>();

  constructor(opts: StateShareOptions) {
    if (!Array.isArray(opts.nodes) || opts.nodes.length === 0) {
      throw new Error("StateShareLayer 需要 opts.nodes 形如 ClusterNode[]（非空数组）");
    }
    if (!opts.neighbors || typeof opts.neighbors !== "object") {
      throw new Error("StateShareLayer 需要 opts.neighbors 形如 Record<nodeId, nodeId[]>（gossip 邻接表）");
    }
    this.nodes = opts.nodes;
    this.nodeById = new Map(opts.nodes.map((n) => [n.id, n]));
    this.scheduler = opts.scheduler;
    this.neighbors = opts.neighbors;
    this.maxProbeSteps = opts.maxProbeSteps ?? 16;

    // 挂载 sync 消息处理：合并远端状态（保留节点已有的处理器，链式调用）
    for (const node of this.nodes) {
      const prev = node.onMessage;
      node.onMessage = (msg) => {
        if (msg.kind === "sync" && node.alive) {
          const payload = msg.payload as {
            state: Record<string, unknown>;
            keyMeta: ClusterNode["keyMeta"];
            vv: ClusterNode["vv"];
          };
          node.mergeRemote(payload);
        }
        prev?.(msg);
      };
    }
  }

  /** 一个逻辑步的 gossip 同步：每个存活且未隔离节点向全部存活且未隔离邻居推送自身全量状态 */
  syncRound(): void {
    this.totalRounds += 1;
    let messages = 0;
    const step = this.scheduler.now();
    for (const from of this.nodes) {
      if (!from.alive || this.excluded.has(from.id)) continue;
      const peers = this.neighbors[from.id] ?? [];
      for (const to of peers) {
        const target = this.nodeById.get(to);
        if (!target || !target.alive || to === from.id || this.excluded.has(to)) continue;
        const seq = from.nextSeq();
        this.scheduler.send({
          id: `${from.id}-${seq}`,
          from: from.id,
          to,
          step,
          seq,
          kind: "sync",
          payload: { state: from.state, keyMeta: from.keyMeta, vv: from.vv },
        });
        messages += 1;
      }
    }
    this.lastRoundMessages = messages;
  }

  /** 一致性检查器：比对全部存活且未隔离节点状态根哈希 */
  check(): { consistent: boolean; roots: Record<string, string> } {
    const roots: Record<string, string> = {};
    for (const n of this.nodes) {
      if (!n.alive || this.excluded.has(n.id)) continue;
      roots[n.id] = n.stateRoot();
    }
    const ids = Object.keys(roots);
    const consistent = ids.length > 0 && ids.every((id) => roots[id] === roots[ids[0]]);
    if (this.totalRounds > 0) {
      if (consistent) this.consistentRounds += 1;
    }
    return { consistent, roots };
  }

  /**
   * 延迟探针：在指定节点写入一个探针键，循环「推进一步 → 同步一轮」直到全部
   * 存活节点收敛（或达上限），记录延迟步数与本轮消息数（确定性，M1 数据来源）。
   */
  probeLatency(writerId: string, key: string, value: unknown): { latency: number; messages: number; consistent: boolean } {
    const writer = this.nodeById.get(writerId);
    if (!writer) {
      throw new Error(`probeLatency 需要 writerId 为已注册节点 id（收到：${String(writerId)}）`);
    }
    if (!writer.alive) {
      throw new Error(`probeLatency 被拒绝：写入节点 ${writerId} 已崩溃`);
    }
    writer.apply({ key, value, mode: "set" });
    const start = this.scheduler.now();
    let latency = this.maxProbeSteps;
    let consistent = false;
    for (let i = 0; i < this.maxProbeSteps; i++) {
      this.scheduler.step(1);
      this.syncRound();
      if (this.check().consistent) {
        latency = this.scheduler.now() - start;
        consistent = true;
        break;
      }
    }
    this.samples.push({ latency, messages: this.lastRoundMessages, consistent });
    return { latency, messages: this.lastRoundMessages, consistent };
  }

  /** 累计指标：p95 / p100 / 单轮消息数 / 一致率（M1 报告字段来源） */
  metrics(): ShareMetrics {
    const sorted = this.samples.map((s) => s.latency).sort((a, b) => a - b);
    const pick = (q: number): number => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]);
    return {
      p95: pick(0.95),
      p100: sorted.length === 0 ? 0 : sorted[sorted.length - 1],
      msgPerRound: this.lastRoundMessages,
      consistentRate: this.samples.length === 0 ? 1 : this.samples.filter((s) => s.consistent).length / this.samples.length,
    };
  }

  /** 摘除节点（u-e36 U06）：不再参与 gossip 收发与一致性比对 */
  exclude(nodeId: string): void {
    if (!this.nodeById.has(nodeId)) {
      throw new Error(`StateShareLayer.exclude 未找到节点：${nodeId}`);
    }
    this.excluded.add(nodeId);
  }

  /** 已摘除节点 id 列表 */
  excludedNodes(): string[] {
    return [...this.excluded];
  }
}
