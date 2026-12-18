/** GossipEngine：push 风格 gossip 聚合共识（T09，R09）。
 *
 * - 每轮所有已持信念的节点向其余全部节点推送自身 belief（push 全互连）；
 * - 接收方多数聚合：票数最高者胜出，平局取字典序最小值（确定性 tie-break）；
 * - 全部节点 belief 相等即收敛，decided 冻结，round() 不再推进；
 * - 丢包率 lossRate 经内部确定性调度器注入（子系统 seed：consensus:gossip）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { deriveSeed } from "../determinism.ts";
import { DeterministicScheduler, type ClusterNodeLike } from "../scheduler.ts";
import type { Message } from "../types.ts";
import type { ConsensusEngine, ConsensusStats, ConsensusTraceRow, Proposal } from "./engine.ts";

const PUSH_KIND = "consensus:gossip:push";

/** gossip 节点：仅维护信念与收件缓冲（gossip 场景下无拜占庭行为） */
class GossipNode implements ClusterNodeLike {
  readonly id: string;
  belief: string | null = null;
  private seq = 0;
  /** 按 (轮次, 发送方) 去重，防重复消息重复计票 */
  private readonly seen = new Set<string>();
  /** 本轮收到的推送缓冲（引擎在投递后统一聚合） */
  inbox: string[] = [];

  constructor(id: string) {
    this.id = id;
  }

  nextSeq(): number {
    return this.seq++;
  }

  receive(msg: Message): void {
    if (msg.kind !== PUSH_KIND) return;
    const p = msg.payload as { round?: unknown; value?: unknown } | null;
    if (p === null || typeof p !== "object") return;
    if (typeof p.round !== "number") return;
    const key = `${p.round}:${msg.from}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (typeof p.value === "string" && p.value.length > 0) {
      this.inbox.push(p.value);
    }
  }
}

export class GossipEngine implements ConsensusEngine {
  readonly name = "gossip" as const;
  private readonly scheduler: DeterministicScheduler;
  private readonly nodeList: GossipNode[];
  private readonly nodeById = new Map<string, GossipNode>();
  /** 全部提案值（gossip 场景全部提案者视为诚实，validity 据此判定） */
  private readonly honestValues = new Set<string>();
  private rounds = 0;
  private messages = 0;
  private decidedValue: string | null = null;
  private readonly maxRounds: number;
  private readonly roundHistory: Array<Array<string | null>> = [];

  constructor(opts: { nodes: string[]; seed: number; lossRate?: number; maxRounds?: number }) {
    if (!Array.isArray(opts.nodes) || opts.nodes.length === 0) {
      throw new Error("GossipEngine 需要 opts.nodes 形如非空节点 id 数组");
    }
    this.maxRounds = opts.maxRounds ?? 8;
    this.nodeList = opts.nodes.map((id) => new GossipNode(id));
    for (const n of this.nodeList) this.nodeById.set(n.id, n);
    const subSeed = deriveSeed(opts.seed, "consensus:gossip");
    this.scheduler = new DeterministicScheduler({
      nodes: this.nodeList,
      seed: subSeed,
      faults: { lossRate: opts.lossRate ?? 0 },
    });
  }

  /** 当前事件序列摘要（M10 复现凭据；测试用） */
  digest(): string {
    return this.scheduler.digest();
  }

  propose(p: Proposal): void {
    const node = this.nodeById.get(p.proposer);
    if (!node) return; // 未知提案者静默忽略
    if (node.belief === null) node.belief = p.value;
    this.honestValues.add(p.value);
  }

  /** 推进一轮：全量 push → 投递 → 多数聚合 → 收敛判定 */
  round(): void {
    if (this.decidedValue !== null || this.rounds >= this.maxRounds) return;
    const rd = this.rounds + 1;
    for (const node of this.nodeList) {
      if (node.belief === null) continue;
      for (const other of this.nodeList) {
        if (other.id === node.id) continue;
        this.messages += 1;
        this.scheduler.send({
          id: "",
          from: node.id,
          to: other.id,
          step: this.scheduler.now(),
          seq: node.nextSeq(),
          kind: PUSH_KIND,
          payload: { round: rd, value: node.belief },
        });
      }
    }
    this.scheduler.step(1);
    // 多数聚合：自身一票 + 收到的推送各一票；(票数 desc, 值字典序 asc) 取胜者
    for (const node of this.nodeList) {
      const counter = new Map<string, number>();
      if (node.belief !== null) counter.set(node.belief, 1);
      for (const value of node.inbox) {
        counter.set(value, (counter.get(value) ?? 0) + 1);
      }
      node.inbox = [];
      if (counter.size === 0) continue;
      let best = "";
      let bestCount = -1;
      for (const [value, count] of counter) {
        if (count > bestCount || (count === bestCount && value < best)) {
          best = value;
          bestCount = count;
        }
      }
      node.belief = best;
    }
    this.rounds += 1;
    this.roundHistory.push(this.nodeList.map((node) => node.belief));
    // 收敛判定：全部 belief 非空且相等
    const first = this.nodeList[0].belief;
    if (first !== null && this.nodeList.every((n) => n.belief === first)) {
      this.decidedValue = first;
    }
  }

  /** 处理外部共识消息（容错：任何异常吞掉不抛出） */
  handle(msg: Message): void {
    try {
      const node = this.nodeById.get(msg.to);
      if (node) node.receive(msg);
    } catch {
      // 协议内部失败落字段，不向上抛
    }
  }

  decided(): ConsensusStats {
    // belief 分布最大桶占比（收敛时 = 1）
    let top = 0;
    const dist = new Map<string, number>();
    for (const n of this.nodeList) {
      if (n.belief === null) continue;
      const c = (dist.get(n.belief) ?? 0) + 1;
      dist.set(n.belief, c);
      if (c > top) top = c;
    }
    const total = this.nodeList.length;
    return {
      decided: this.decidedValue,
      rounds: this.rounds,
      messages: this.messages,
      agreementRate: total === 0 ? 0 : top / total,
      valid: this.decidedValue !== null && this.honestValues.has(this.decidedValue),
    };
  }

  trace(): ConsensusTraceRow[] {
    return this.nodeList.map((node, index) => ({
      nodeId: node.id,
      byzantine: false,
      values: Array.from({ length: this.maxRounds }, (_, roundIndex) => this.roundHistory[roundIndex]?.[index] ?? null),
    }));
  }
}
