/** DeterministicScheduler：确定性消息调度器（T03）。
 *
 * - 逻辑步时钟：now() 返回当前逻辑步，绝不读取真实时钟；
 * - 全序队列：消息按 (投递步, 到达序) 全序投递，同 seed 两次运行事件序列完全一致；
 * - 故障注入：延迟 / 丢包 / 重复 / 乱序 / 网络分区 / 拜占庭标记，
 *   全部由 seed 派生的 PRNG 在**入队时**一次性决定（运行期只读，保证可复现）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { canonicalJson, deriveSeed, fnv1aHex, mulberry32 } from "./determinism.ts";
import type { Message, SchedulerEvent, StepResult } from "./types.ts";

/** 调度器可注入的故障配置（构建期给定，运行期只读） */
export interface SchedulerFaults {
  /** 每条消息额外延迟的步数 */
  delaySteps?: number;
  /** 丢包率 0-1 */
  lossRate?: number;
  /** 重复率 0-1（重复消息原样再投递一次） */
  dupRate?: number;
  /** 乱序率 0-1（同投递步内交换到达序） */
  reorderRate?: number;
  /** 网络分区：跨组对的节点间消息一律丢弃 */
  partition?: [string[], string[]][];
  /** 拜占庭节点标记（调度器只暴露标记，行为由共识引擎按 seed 脚本执行） */
  byzantine?: string[];
  /** 故障生效起始逻辑步（缺省 0 = 一直生效） */
  fromStep?: number;
  /** 故障持续步数（缺省无限） */
  durationSteps?: number;
}

/** 调度器视角的节点：只要求能接收消息 */
export interface ClusterNodeLike {
  readonly id: string;
  receive(msg: Message): void;
}

/** 入队条目：投递步 + 到达序（乱序即交换到达序） */
interface QueueEntry {
  msg: Message;
  deliverAt: number;
  order: number;
}

export interface SchedulerOptions {
  nodes: ClusterNodeLike[];
  seed: number;
  faults?: SchedulerFaults;
  /** 逻辑步上限（防失控循环），缺省 100000 */
  maxSteps?: number;
}

export class DeterministicScheduler {
  private readonly nodeIds: Set<string>;
  private readonly nodeById: Map<string, ClusterNodeLike>;
  private currentStep = 0;
  private readonly maxSteps: number;
  private readonly faults: SchedulerFaults;
  private readonly rng: () => number;
  private queue: QueueEntry[] = [];
  private arrival = 0;
  private readonly events: SchedulerEvent[] = [];
  /** 按记录步分桶的事件索引（StepResult 用） */
  private readonly eventsByStep = new Map<number, SchedulerEvent[]>();

  constructor(opts: SchedulerOptions) {
    if (!Array.isArray(opts.nodes) || opts.nodes.length === 0) {
      throw new Error("DeterministicScheduler 需要 opts.nodes 形如 ClusterNodeLike[]（非空数组）");
    }
    if (!Number.isInteger(opts.seed) || opts.seed < 0) {
      throw new Error("DeterministicScheduler 需要 opts.seed 形如非负整数（32 位无符号）");
    }
    this.nodeById = new Map(opts.nodes.map((n) => [n.id, n]));
    this.nodeIds = new Set(this.nodeById.keys());
    this.maxSteps = opts.maxSteps ?? 100000;
    this.faults = opts.faults ?? {};
    this.rng = mulberry32(deriveSeed(opts.seed, "scheduler"));
  }

  /** 当前逻辑步（唯一时间来源，禁止 Date.now） */
  now(): number {
    return this.currentStep;
  }

  /** 目标节点是否被标记为拜占庭 */
  isByzantine(nodeId: string): boolean {
    return this.faults.byzantine?.includes(nodeId) ?? false;
  }

  /** 故障是否在指定步生效 */
  private faultActive(step: number): boolean {
    const from = this.faults.fromStep ?? 0;
    const dur = this.faults.durationSteps ?? Number.POSITIVE_INFINITY;
    return step >= from && step < from + dur;
  }

  /** 分区隔离判定：from/to 落入任一隔离组对的两侧即被隔离 */
  private partitioned(from: string, to: string): boolean {
    const parts = this.faults.partition ?? [];
    for (const [a, b] of parts) {
      if ((a.includes(from) && b.includes(to)) || (a.includes(to) && b.includes(from))) {
        return true;
      }
    }
    return false;
  }

  /** 记录事件到总日志与按步分桶 */
  private record(ev: SchedulerEvent): void {
    this.events.push(ev);
    const bucket = this.eventsByStep.get(ev.step);
    if (bucket) bucket.push(ev);
    else this.eventsByStep.set(ev.step, [ev]);
  }

  /** 入队：故障计划在入队时一次性决定延迟/丢弃/复制/乱序 */
  send(msg: Message): void {
    if (typeof msg.from !== "string" || !this.nodeIds.has(msg.from)) {
      throw new Error(`scheduler.send 需要 msg.from 为已注册节点 id（收到：${String(msg.from)}）`);
    }
    if (typeof msg.to !== "string" || !this.nodeIds.has(msg.to)) {
      throw new Error(`scheduler.send 需要 msg.to 为已注册节点 id（收到：${String(msg.to)}）`);
    }
    if (!Number.isInteger(msg.seq) || msg.seq < 0) {
      throw new Error(`scheduler.send 需要 msg.seq 形如非负整数（收到：${String(msg.seq)}）`);
    }
    if (!Number.isInteger(msg.step) || msg.step > this.currentStep) {
      throw new Error(
        `scheduler.send 的 msg.step 需为不大于当前逻辑步的整数（当前步：${this.currentStep}，收到：${String(msg.step)}）`,
      );
    }
    const id = msg.id || `${msg.from}-${msg.seq}`;
    const at = this.currentStep;
    const base: Message = { ...msg, id, step: at };

    // 无故障窗口：直接下一步投递
    if (!this.faultActive(at)) {
      this.enqueue(base, at + 1);
      return;
    }

    // 分区：跨隔离组直接丢弃
    if (this.partitioned(base.from, base.to)) {
      this.record({ step: at, kind: "drop", msgId: id, from: base.from, to: base.to, reason: "partition" });
      return;
    }

    // 丢包
    const lossRate = this.faults.lossRate ?? 0;
    if (lossRate > 0 && this.rng() < lossRate) {
      this.record({ step: at, kind: "drop", msgId: id, from: base.from, to: base.to, reason: "loss" });
      return;
    }

    // 延迟：投递步 = 下一步 + delaySteps
    const delaySteps = this.faults.delaySteps ?? 0;
    let deliverAt = at + 1;
    if (delaySteps > 0) {
      deliverAt += delaySteps;
      this.record({
        step: at, kind: "delay", msgId: id, from: base.from, to: base.to, reason: `delay:${delaySteps}`,
      });
    }

    // 重复：同一消息再入队一次
    const dupRate = this.faults.dupRate ?? 0;
    if (dupRate > 0 && this.rng() < dupRate) {
      this.enqueue(base, deliverAt);
      this.record({ step: at, kind: "dup", msgId: id, from: base.from, to: base.to });
    }

    // 乱序：同投递步内与随机一条既有消息交换到达序
    const reorderRate = this.faults.reorderRate ?? 0;
    if (reorderRate > 0 && this.rng() < reorderRate) {
      const order = this.enqueue(base, deliverAt);
      const sameStep = this.queue.filter((e) => e.deliverAt === deliverAt);
      if (sameStep.length > 1) {
        const j = Math.floor(this.rng() * sameStep.length);
        const other = sameStep[j];
        const tmp = other.order;
        other.order = order;
        // base 所在条目即刚入队的条目
        const entry = this.queue[this.queue.length - 1];
        entry.order = tmp;
        this.record({ step: at, kind: "reorder", msgId: id, from: base.from, to: base.to, reason: `swap:${other.msg.id}` });
      }
      return;
    }

    this.enqueue(base, deliverAt);
  }

  /** 入队并返回其到达序 */
  private enqueue(msg: Message, deliverAt: number): number {
    const order = this.arrival++;
    this.queue.push({ msg, deliverAt, order });
    return order;
  }

  /** 推进逻辑步：按 (投递步, 到达序) 全序投递当前步全部消息 */
  step(count = 1): StepResult[] {
    if (!Number.isInteger(count) || count < 1) {
      throw new Error(`scheduler.step 需要 count 形如正整数（收到：${String(count)}）`);
    }
    const results: StepResult[] = [];
    for (let i = 0; i < count; i++) {
      if (this.currentStep + 1 > this.maxSteps) {
        throw new Error(`scheduler.step 超过 maxSteps=${this.maxSteps} 上限（疑似死循环，请检查协议超时逻辑）`);
      }
      this.currentStep += 1;
      const t = this.currentStep;
      const due = this.queue
        .filter((e) => e.deliverAt <= t)
        .sort((a, b) => (a.deliverAt - b.deliverAt) || (a.order - b.order));
      if (due.length > 0) {
        const dueIds = new Set(due.map((e) => e.order));
        this.queue = this.queue.filter((e) => !dueIds.has(e.order));
      }
      let delivered = 0;
      for (const entry of due) {
        // from/to 均在 send 时校验过，目标必然存在
        this.nodeById.get(entry.msg.to)!.receive(entry.msg);
        delivered += 1;
        this.record({ step: t, kind: "deliver", msgId: entry.msg.id, from: entry.msg.from, to: entry.msg.to });
      }
      const dropped = this.eventsByStep.get(t)?.filter((e) => e.kind === "drop").length ?? 0;
      results.push({ step: t, delivered, dropped, events: [...(this.eventsByStep.get(t) ?? [])] });
    }
    return results;
  }

  /** 完整确定性事件序列（digest 的输入，M10 复现凭据） */
  eventLog(): SchedulerEvent[] {
    return [...this.events];
  }

  /** FNV-1a(canonicalJson(eventLog))：同 seed 两次运行摘要必须相同 */
  digest(): string {
    return fnv1aHex(canonicalJson(this.events));
  }

  /** 当前队列中待投递消息数（诊断用） */
  pending(): number {
    return this.queue.length;
  }
}
