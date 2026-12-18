/** PbftEngine：类 PBFT 拜占庭容错共识（T10，R10）。
 *
 * - 三阶段消息形态：pre-prepare → prepare → commit，quorum = 2F+1；
 * - 主节点 = nodes[view % N]，一轮 = 一次视图尝试；未达成即视图切换（view+1）；
 * - 三类拜占庭行为（沉默 silent / 伪造值 fake / 双重投票 dup）由 seed 决定
 *   行为脚本，测试可经 byzantineBehaviors 显式指定；
 * - 诚实节点对 pre-prepare 值校验：不在诚实提案池内的伪造值一律拒绝转发，
 *   伪造值最多得 F 票 < quorum，安全性与 validity 由诚实提案池保证；
 * - 投票按 from 去重（双重投票退化为单票），诚实节点 N-F ≥ 2F+1 恒可达 quorum。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { deriveSeed, mulberry32 } from "../determinism.ts";
import { DeterministicScheduler, type ClusterNodeLike } from "../scheduler.ts";
import type { Message } from "../types.ts";
import type { ConsensusEngine, ConsensusStats, ConsensusTraceRow, Proposal } from "./engine.ts";

const KINDS = {
  prePrepare: "consensus:pbft:pre-prepare",
  prepare: "consensus:pbft:prepare",
  commit: "consensus:pbft:commit",
} as const;

export type ByzantineBehavior = "silent" | "fake" | "dup";
const BEHAVIORS: readonly ByzantineBehavior[] = ["silent", "fake", "dup"];

/** PBFT 节点：消息经引擎统一统计（全互连无丢包，上帝视角统计与各节点独立统计等价） */
class PbftNode implements ClusterNodeLike {
  readonly id: string;
  belief: string | null = null;
  private seq = 0;

  constructor(id: string) {
    this.id = id;
  }

  nextSeq(): number {
    return this.seq++;
  }

  receive(_msg: Message): void {
    // 统计在引擎侧完成；节点保留 receive 以满足调度器接口
  }
}

export interface PbftSetup {
  nodes: string[];
  f: number;
  seed: number;
  byzantine?: string[];
  /** 显式指定拜占庭行为脚本（缺省由 seed 派生循环分配） */
  byzantineBehaviors?: Record<string, ByzantineBehavior>;
  maxRounds?: number;
}

export class PbftEngine implements ConsensusEngine {
  readonly name = "pbft" as const;
  private readonly scheduler: DeterministicScheduler;
  private readonly nodeList: PbftNode[];
  private readonly nodeIds: string[];
  private readonly f: number;
  private readonly byzSet: Set<string>;
  private readonly behaviors = new Map<string, ByzantineBehavior>();
  private readonly proposals: Proposal[] = [];
  private readonly honestValues = new Set<string>();
  private view = 0;
  private rounds = 0;
  private messages = 0;
  private decidedValue: string | null = null;
  private readonly maxRounds: number;
  private readonly roundHistory: Array<Array<string | null>> = [];

  constructor(opts: PbftSetup) {
    if (!Array.isArray(opts.nodes) || opts.nodes.length === 0) {
      throw new Error("PbftEngine 需要 opts.nodes 形如非空节点 id 数组");
    }
    if (!Number.isInteger(opts.f) || opts.f < 0 || opts.f * 2 + 1 > opts.nodes.length) {
      throw new Error(`PbftEngine 需要 opts.f 满足 2F+1 ≤ N（收到 F=${String(opts.f)}，N=${opts.nodes.length}）`);
    }
    this.nodeIds = [...opts.nodes];
    this.nodeList = this.nodeIds.map((id) => new PbftNode(id));
    this.f = opts.f;
    this.maxRounds = opts.maxRounds ?? 8;
    this.byzSet = new Set(opts.byzantine ?? []);
    const subSeed = deriveSeed(opts.seed, "consensus:pbft");
    this.scheduler = new DeterministicScheduler({ nodes: this.nodeList, seed: subSeed });
    // 行为脚本：seed 派生的 PRNG 逐节点分配（三类等概率）；显式指定优先
    const rng = mulberry32(deriveSeed(subSeed, "byzantine-behavior"));
    for (const id of this.byzSet) {
      this.behaviors.set(
        id,
        opts.byzantineBehaviors?.[id] ?? BEHAVIORS[Math.floor(rng() * BEHAVIORS.length)],
      );
    }
  }

  private behaviorOf(nodeId: string): ByzantineBehavior {
    return this.behaviors.get(nodeId) ?? "silent";
  }

  private node(id: string): PbftNode {
    return this.nodeList[this.nodeIds.indexOf(id)];
  }

  /** 向除 from 外的全部节点广播（拜占庭按行为脚本变形） */
  private broadcast(from: string, kind: string, payload: unknown, twice = false): void {
    const sender = this.node(from);
    for (const to of this.nodeIds) {
      if (to === from) continue;
      this.messages += 1;
      this.scheduler.send({
        id: "",
        from,
        to,
        step: this.scheduler.now(),
        seq: sender.nextSeq(),
        kind,
        payload,
      });
    }
    if (twice) {
      // 双重投票：同内容再发一轮（seq 不同，接收方按 from 去重）
      for (const to of this.nodeIds) {
        if (to === from) continue;
        this.messages += 1;
        this.scheduler.send({
          id: "",
          from,
          to,
          step: this.scheduler.now(),
          seq: sender.nextSeq(),
          kind,
          payload,
        });
      }
    }
  }

  propose(p: Proposal): void {
    if (!this.nodeIds.includes(p.proposer)) return;
    this.proposals.push(p);
    if (!this.byzSet.has(p.proposer)) this.honestValues.add(p.value);
  }

  /** 推进一轮：pre-prepare → prepare → commit，未决则视图切换 */
  round(): void {
    if (this.decidedValue !== null || this.rounds >= this.maxRounds) return;
    this.rounds += 1;
    const traceValues: Array<string | null> = this.nodeIds.map(() => null);
    const n = this.nodeIds.length;
    const primary = this.nodeIds[this.view % n];
    const quorum = 2 * this.f + 1;
    // 主节点选择提案：按提案数组顺序取第一个诚实提案（确定性）
    const primaryProp = this.proposals.find((p) => !this.byzSet.has(p.proposer));
    if (!primaryProp) {
      this.roundHistory.push(traceValues);
      return;
    }

    // ── 阶段 1：pre-prepare ──
    let preValue: string | null;
    if (!this.byzSet.has(primary)) {
      preValue = primaryProp.value;
    } else {
      const behavior = this.behaviorOf(primary);
      if (behavior === "silent") {
        this.roundHistory.push(traceValues);
        this.view += 1; // 沉默主节点：本轮无 pre-prepare，直接视图切换
        return;
      }
      preValue = behavior === "fake" ? `fake:${primary}` : primaryProp.value;
    }
    traceValues[this.nodeIds.indexOf(primary)] = preValue;
    this.broadcast(primary, KINDS.prePrepare, { view: this.view, value: preValue });
    if (this.byzSet.has(primary) && this.behaviorOf(primary) === "dup") {
      this.broadcast(primary, KINDS.prePrepare, { view: this.view, value: preValue }, true);
    }
    this.scheduler.step(1);

    // ── 阶段 2：prepare（按 from 去重计票；主节点的 pre-prepare 等价一票）──
    const prepareVotes = new Map<string, string>();
    prepareVotes.set(primary, preValue);
    for (const id of this.nodeIds) {
      if (id === primary) continue;
      const byz = this.byzSet.has(id);
      const behavior = this.behaviorOf(id);
      if (byz && behavior === "silent") continue;
      let voteValue: string;
      if (byz) {
        voteValue = behavior === "fake" ? `fake:${id}` : preValue;
      } else {
        // 诚实节点校验：伪造值（不在诚实提案池）一律拒绝
        if (!this.honestValues.has(preValue)) continue;
        voteValue = preValue;
      }
      prepareVotes.set(id, voteValue);
      traceValues[this.nodeIds.indexOf(id)] = voteValue;
      this.broadcast(id, KINDS.prepare, { view: this.view, value: voteValue }, byz && behavior === "dup");
    }
    this.scheduler.step(1);
    const prepared = this.reachQuorum(prepareVotes, quorum);
    if (prepared === null) {
      this.roundHistory.push(traceValues);
      this.view += 1; // 未达成 prepared → 视图切换
      return;
    }

    // ── 阶段 3：commit ──
    const commitVotes = new Map<string, string>();
    for (const id of this.nodeIds) {
      const byz = this.byzSet.has(id);
      const behavior = this.behaviorOf(id);
      if (byz && behavior === "silent") continue;
      let voteValue: string;
      if (byz) {
        voteValue = behavior === "fake" ? `fake:${id}` : prepared;
      } else {
        voteValue = prepared;
      }
      commitVotes.set(id, voteValue);
      traceValues[this.nodeIds.indexOf(id)] = voteValue;
      this.broadcast(id, KINDS.commit, { view: this.view, value: voteValue }, byz && behavior === "dup");
    }
    this.scheduler.step(1);
    const committed = this.reachQuorum(commitVotes, quorum);
    if (committed === null) {
      this.roundHistory.push(traceValues);
      this.view += 1; // 未达成 committed → 视图切换
      return;
    }
    this.roundHistory.push(traceValues);
    this.decidedValue = committed;
    for (const nd of this.nodeList) {
      if (!this.byzSet.has(nd.id)) nd.belief = committed;
    }
  }

  /** 统计计票：取 (票数 desc, 值字典序 asc) 达到 quorum 的值；无则 null */
  private reachQuorum(votes: Map<string, string>, quorum: number): string | null {
    const counter = new Map<string, number>();
    for (const value of votes.values()) {
      counter.set(value, (counter.get(value) ?? 0) + 1);
    }
    let best: string | null = null;
    let bestCount = 0;
    for (const [value, count] of counter) {
      if (count >= quorum && (count > bestCount || (count === bestCount && best !== null && value < best))) {
        best = value;
        bestCount = count;
      }
    }
    return best;
  }

  /** 处理外部共识消息（容错：任何异常吞掉不抛出） */
  handle(msg: Message): void {
    try {
      const nd = this.nodeList[this.nodeIds.indexOf(msg.to)];
      if (nd) nd.receive(msg);
    } catch {
      // 协议内部失败落字段，不向上抛
    }
  }

  decided(): ConsensusStats {
    // 诚实节点 belief 一致比例（决议后恒为 1）
    let top = 0;
    const dist = new Map<string, number>();
    for (const nd of this.nodeList) {
      if (this.byzSet.has(nd.id) || nd.belief === null) continue;
      const c = (dist.get(nd.belief) ?? 0) + 1;
      dist.set(nd.belief, c);
      if (c > top) top = c;
    }
    const honest = this.nodeIds.filter((id) => !this.byzSet.has(id)).length;
    return {
      decided: this.decidedValue,
      rounds: this.rounds,
      messages: this.messages,
      agreementRate: honest === 0 ? 0 : top / honest,
      valid: this.decidedValue !== null && this.honestValues.has(this.decidedValue),
    };
  }

  trace(): ConsensusTraceRow[] {
    return this.nodeList.map((node, index) => ({
      nodeId: node.id,
      byzantine: this.byzSet.has(node.id),
      values: Array.from({ length: this.maxRounds }, (_, roundIndex) => this.roundHistory[roundIndex]?.[index] ?? null),
    }));
  }

  /** 当前事件序列摘要（M10 复现凭据；测试用） */
  digest(): string {
    return this.scheduler.digest();
  }
}
