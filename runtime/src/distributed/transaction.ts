/** TxCoordinator：跨 Agent 多步事务协调器——消息驱动的两阶段提交（T06/T07）。
 *
 * 流程（全部消息经 DeterministicScheduler，进入确定性事件日志）：
 *   begin → PREPARE（参与节点校验式试执行，登记暂存、不落状态、天然可回滚）
 *         → 全部 yes：COMMITTING → 逐节点应用并 ACK → committed
 *         → 任一 no / 暂存丢失：ABORT（无残留）
 *         → prepare 全 yes 但提交窗口内未收到全部 applied-ACK：hanging（交由恢复协议收口）
 *
 * run() 为可续推状态机：pending → prepare 阶段 → committing → commit 阶段。
 * opts.singlePhase=true 只推一个阶段（供故障注入测试在阶段间插入崩溃）。
 *
 * 确定性纪律：时间一律取 scheduler.now() 逻辑步；协议内部失败不抛异常，
 * 全部落为 TxRecord.status 与日志字段。
 */

import type { ClusterNode } from "./node.ts";
import type { DeterministicScheduler } from "./scheduler.ts";
import type { TxLog, TxRecord, TxStep } from "./txlog.ts";

export interface TxCoordinatorOptions {
  nodes: ClusterNode[];
  scheduler: DeterministicScheduler;
  log: TxLog;
  /** 提交窗口（逻辑步数）：等待 applied-ACK 的步数上限，缺省 2 */
  commitWindow?: number;
  /** 协调者节点 id（协议消息的收方/发方，必须已注册），缺省第一个节点 */
  coordinatorId?: string;
}

/** 参与节点本地暂存（prepare 已 yes、等待 commit / abort 的操作） */
interface StagedOp {
  op: TxStep["op"];
  /** 同事务在该节点的全部操作（commit 时按序应用） */
  ops?: TxStep["op"][];
}

interface TxAckPayload {
  txId: string;
  phase: "prepare" | "applied";
  ok: boolean;
  nodeId: string;
}

export class TxCoordinator {
  private readonly nodeById: Map<string, ClusterNode>;
  private readonly scheduler: DeterministicScheduler;
  private readonly log: TxLog;
  private readonly commitWindow: number;
  private readonly coordinatorId: string;
  /** 参与节点暂存区：nodeId → (txId → staged op) */
  private readonly staged = new Map<string, Map<string, StagedOp>>();

  constructor(opts: TxCoordinatorOptions) {
    if (!Array.isArray(opts.nodes) || opts.nodes.length === 0) {
      throw new Error("TxCoordinator 需要 opts.nodes 形如 ClusterNode[]（非空数组）");
    }
    this.nodeById = new Map(opts.nodes.map((n) => [n.id, n]));
    this.scheduler = opts.scheduler;
    this.log = opts.log;
    this.commitWindow = opts.commitWindow ?? 2;
    this.coordinatorId = opts.coordinatorId ?? opts.nodes[0].id;
    if (!this.nodeById.has(this.coordinatorId)) {
      throw new Error(`TxCoordinator 的 coordinatorId 未注册：${String(this.coordinatorId)}`);
    }
    this.attachHandlers();
  }

  /** 给参与节点挂载 tx:* 协议处理器（保留既有处理器，链式调用） */
  private attachHandlers(): void {
    for (const node of this.nodeById.values()) {
      if (!this.staged.has(node.id)) this.staged.set(node.id, new Map());
      const prev = node.onMessage;
      node.onMessage = (msg) => {
        if (msg.kind.startsWith("tx:") && node.alive) {
          this.handleProtocol(node, msg);
        }
        prev?.(msg);
      };
    }
  }

  /** 参与节点协议处理：prepare（试执行）/ commit（落状态）/ abort（弃暂存） */
  private handleProtocol(node: ClusterNode, msg: import("./types.ts").Message): void {
    const payload = msg.payload as { txId: string; ops?: TxStep["op"][] };
    const txId = payload?.txId;
    if (typeof txId !== "string") return;
    const bucket = this.staged.get(node.id)!;

    if (msg.kind === "tx:prepare" && Array.isArray(payload.ops)) {
      const ops = payload.ops;
      const valid = ops.length > 0 && ops.every((op) => this.validOp(op));
      if (valid && node.alive) {
        // 多步操作同属一个事务，登记为同一暂存条目（数组形态）
        bucket.set(txId, { op: ops[0] });
        bucket.get(txId)!.ops = ops;
        this.reply(node, { txId, phase: "prepare", ok: true, nodeId: node.id });
      } else {
        this.reply(node, { txId, phase: "prepare", ok: false, nodeId: node.id });
      }
      return;
    }
    if (msg.kind === "tx:commit") {
      const staged = bucket.get(txId);
      const ops = staged?.ops ?? (staged ? [staged.op] : []);
      if (staged && node.alive && ops.length > 0) {
        for (const op of ops) node.apply(op);
        bucket.delete(txId);
        this.reply(node, { txId, phase: "applied", ok: true, nodeId: node.id });
      } else {
        // 暂存缺失（如崩溃重启后）：如实报告未应用，由协调者走悬挂/中止路径
        this.reply(node, { txId, phase: "applied", ok: false, nodeId: node.id });
      }
      return;
    }
    if (msg.kind === "tx:abort") {
      bucket.delete(txId);
    }
  }

  /** 参与节点向协调者回 ACK */
  private reply(node: ClusterNode, ack: TxAckPayload): void {
    const seq = node.nextSeq();
    this.scheduler.send({
      id: `${node.id}-ack-${seq}`,
      from: node.id,
      to: this.coordinatorId,
      step: this.scheduler.now(),
      seq,
      kind: "tx:ack",
      payload: ack,
    });
  }

  /** 协调者发出协议消息（from 为协调者节点） */
  private sendTo(record: TxRecord, to: string, kind: string, payload: unknown): void {
    const proxy = this.nodeById.get(this.coordinatorId)!;
    const seq = proxy.nextSeq();
    this.scheduler.send({
      id: `${record.txId}-${kind}-${to}-${seq}`,
      from: proxy.id,
      to,
      step: this.scheduler.now(),
      seq,
      kind: `tx:${kind}`,
      payload,
    });
  }

  /** 收割协调者收件箱中的 tx:ack（按 txId 过滤并消费） */
  private drainAcks(txId: string): TxAckPayload[] {
    const proxy = this.nodeById.get(this.coordinatorId)!;
    const kept: typeof proxy.inbox = [];
    const acks: TxAckPayload[] = [];
    for (const m of proxy.inbox) {
      const p = m.payload as TxAckPayload | undefined;
      if (m.kind === "tx:ack" && p?.txId === txId) acks.push(p);
      else kept.push(m);
    }
    proxy.inbox.length = 0;
    proxy.inbox.push(...kept);
    return acks;
  }

  /** 操作合法性：key 为非空字符串且 mode 合法 */
  private validOp(op: TxStep["op"]): boolean {
    return typeof op?.key === "string" && op.key.length > 0 && (op.mode === "set" || op.mode === "del");
  }

  /** 开启事务：登记参与者并写 begin 相位（status=pending） */
  begin(txId: string, steps: TxStep[]): TxRecord {
    if (typeof txId !== "string" || txId.length === 0) {
      throw new Error("TxCoordinator.begin 需要 txId 形如非空字符串");
    }
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new Error(`TxCoordinator.begin(${txId}) 需要 steps 形如 TxStep[]（至少一步）`);
    }
    for (const s of steps) {
      if (!this.nodeById.has(s.nodeId)) {
        throw new Error(`TxCoordinator.begin(${txId}) 的参与者 nodeId 未注册：${String(s.nodeId)}`);
      }
      if (!this.validOp(s.op)) {
        throw new Error(
          `TxCoordinator.begin(${txId}) 的操作非法（需要 { nodeId, op: { key: 非空字符串, value, mode: "set"|"del" } }）`,
        );
      }
    }
    const participants = [...new Set(steps.map((s) => s.nodeId))];
    const record: TxRecord = {
      txId,
      steps,
      participants,
      status: "pending",
      beginStep: this.scheduler.now(),
      log: [{ step: this.scheduler.now(), phase: "begin" }],
    };
    this.log.append(record);
    return record;
  }

  /** 2PC 推进（可续推）：pending → prepare → committing → commit → 终态 */
  run(txId: string, opts: { singlePhase?: boolean } = {}): TxRecord {
    const record = this.log.get(txId);
    if (!record) {
      throw new Error(`TxCoordinator.run 未找到事务：txId=${String(txId)}（需先 begin）`);
    }
    if (record.status === "committed" || record.status === "aborted" || record.status === "hanging") {
      return record; // 终态幂等
    }

    if (record.status === "pending") {
      this.preparePhase(record);
      if (opts.singlePhase || (record.status as string) !== "committing") return record;
    }
    if (record.status === "committing") {
      this.commitPhase(record);
    }
    return record;
  }

  /** PREPARE 阶段：全部 yes → committing；任一 no → aborted */
  private preparePhase(record: TxRecord): void {
    for (const p of record.participants) {
      const ops = record.steps.filter((s) => s.nodeId === p).map((s) => s.op);
      this.sendTo(record, p, "prepare", { txId: record.txId, ops });
    }
    this.scheduler.step(2); // 第 1 步投递 prepare，第 2 步投递 ACK
    const acks = this.drainAcks(record.txId).filter((a) => a.phase === "prepare");
    let allYes = true;
    for (const p of record.participants) {
      const ok = acks.some((a) => a.nodeId === p && a.ok);
      record.log.push({ step: this.scheduler.now(), phase: "prepare", nodeId: p, ok });
      if (!ok) allYes = false;
    }
    record.log.push({ step: this.scheduler.now(), phase: "prepare", ok: allYes });

    if (allYes) {
      record.status = "committing";
    } else {
      this.abortPhase(record);
    }
  }

  /** ABORT 阶段：通知参与节点弃暂存（试执行未落状态，无残留） */
  private abortPhase(record: TxRecord): void {
    for (const p of record.participants) this.sendTo(record, p, "abort", { txId: record.txId });
    this.scheduler.step(2);
    for (const p of record.participants) this.staged.get(p)?.delete(record.txId);
    record.log.push({ step: this.scheduler.now(), phase: "abort", ok: true });
    record.status = "aborted";
    record.endStep = this.scheduler.now();
  }

  /** COMMIT 阶段：等待窗口内收集 applied-ACK，超窗未齐 → hanging */
  private commitPhase(record: TxRecord): void {
    for (const p of record.participants) this.sendTo(record, p, "commit", { txId: record.txId });
    this.scheduler.step(2); // 第 1 步投递 commit 并触发应用，第 2 步投递 applied-ACK
    let applied = this.collectApplied(record);
    for (let w = 0; w < this.commitWindow && !applied; w++) {
      this.scheduler.step(1);
      applied = this.collectApplied(record);
    }
    record.log.push({ step: this.scheduler.now(), phase: "commit", ok: applied });
    if (applied) {
      record.status = "committed";
      record.endStep = this.scheduler.now();
    } else {
      record.status = "hanging";
    }
  }

  /** 是否全部参与节点均已应用（依据 applied-ACK） */
  private collectApplied(record: TxRecord): boolean {
    const acks = this.drainAcks(record.txId).filter((a) => a.phase === "applied");
    return record.participants.every((p) => acks.some((a) => a.nodeId === p && a.ok));
  }

  /** 悬挂/未决事务（status ∈ hanging/pending，供恢复协议与报告） */
  hanging(): TxRecord[] {
    return this.log.all().filter((r) => r.status === "hanging" || r.status === "pending");
  }

  /** 丢弃节点本地暂存（恢复协议对重启节点调用，防止陈旧暂存被误提交） */
  discardStaged(nodeId: string): void {
    this.staged.get(nodeId)?.clear();
  }

  /** R06 确定性重放：只应用 committed 事务，按 (beginStep, txId) 与 steps 声明序，
   * 与节点遍历顺序无关；返回各节点终态根哈希。 */
  replay(logs: TxRecord[], nodes: ClusterNode[]): Record<string, string> {
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const committed = logs
      .filter((r) => r.status === "committed")
      .sort((a, b) => a.beginStep - b.beginStep || (a.txId < b.txId ? -1 : a.txId > b.txId ? 1 : 0));
    for (const r of committed) {
      for (const s of r.steps) {
        const node = nodeById.get(s.nodeId);
        if (!node) {
          throw new Error(`TxCoordinator.replay 的目标节点未注册：${String(s.nodeId)}`);
        }
        node.apply(s.op);
      }
    }
    const roots: Record<string, string> = {};
    for (const n of nodes) roots[n.id] = n.stateRoot();
    return roots;
  }
}
