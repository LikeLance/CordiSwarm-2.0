/** Arbitrator：冲突消解仲裁者（T11，R12）。
 *
 * - 租约：资源独占持有，TTL 以逻辑步计（expireStep = 授予步 + ttl）；
 * - 冲突裁决：资源空闲时对排队 claim 按（优先级 desc，claim 逻辑步 asc，
 *   nodeId 字典序 asc）确定性裁决，一次 tick 单轮完成（rounds=1 ≤ 3）；
 * - 互斥不变量：授予前若存在另一未过期租约（holder 不同）即计违规，
 *   正确实现恒为 0（R12 验收 violations=0）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

export interface Lease {
  resource: string;
  holder: string;
  expireStep: number;
  priority: number;
}

export interface ArbitrationRecord {
  /** 裁决发生的逻辑步 */
  step: number;
  resource: string;
  /** 参与争夺的全部 claimant（去重后，按 claim 先后序） */
  claimants: string[];
  winner: string;
  /** 消解轮数（本地单轮裁决，恒为 1，验收上限 3） */
  rounds: number;
}

interface QueuedClaim {
  node: string;
  priority: number;
  step: number;
}

export class Arbitrator {
  private readonly ttl: number;
  private readonly leases = new Map<string, Lease>();
  private readonly queues = new Map<string, QueuedClaim[]>();
  private readonly history: ArbitrationRecord[] = [];
  private violationCount = 0;

  constructor(opts?: { ttl?: number }) {
    this.ttl = opts?.ttl ?? 8;
    if (!Number.isInteger(this.ttl) || this.ttl < 1) {
      throw new Error(`Arbitrator 需要 ttl 形如正整数逻辑步（收到：${String(this.ttl)}）`);
    }
  }

  /** 申请资源独占租约：空闲即授予，被占即排队 */
  claim(resource: string, node: string, priority: number, step: number): "granted" | "queued" {
    if (typeof resource !== "string" || resource.length === 0) {
      throw new Error("Arbitrator.claim 需要 resource 为非空字符串");
    }
    if (typeof node !== "string" || node.length === 0) {
      throw new Error("Arbitrator.claim 需要 node 为非空字符串");
    }
    if (!Number.isInteger(step) || step < 0) {
      throw new Error(`Arbitrator.claim 需要 step 形如非负整数逻辑步（收到：${String(step)}）`);
    }
    // 过期回收
    const cur = this.leases.get(resource);
    if (cur && cur.expireStep <= step) this.leases.delete(resource);

    const active = this.leases.get(resource);
    if (!active) {
      this.grant(resource, node, priority, step);
      return "granted";
    }
    if (active.holder === node) {
      // 续租：刷新到期步与优先级
      this.leases.set(resource, { ...active, expireStep: step + this.ttl, priority });
      return "granted";
    }
    // 排队：同节点重复 claim 更新参数（保留首claim步以稳定裁决序）
    const q = this.queues.get(resource) ?? [];
    const existing = q.find((c) => c.node === node);
    if (existing) {
      existing.priority = priority;
      existing.step = Math.min(existing.step, step);
    } else {
      q.push({ node, priority, step });
    }
    this.queues.set(resource, q);
    return "queued";
  }

  /** 推进一个仲裁轮：租约到期回收 + 空闲资源的排队冲突裁决 */
  tick(step: number): ArbitrationRecord[] {
    if (!Number.isInteger(step) || step < 0) {
      throw new Error(`Arbitrator.tick 需要 step 形如非负整数逻辑步（收到：${String(step)}）`);
    }
    // 1) 到期回收
    for (const [res, lease] of this.leases) {
      if (lease.expireStep <= step) this.leases.delete(res);
    }
    // 2) 空闲资源逐个裁决
    const out: ArbitrationRecord[] = [];
    for (const [res, q] of this.queues) {
      if (this.leases.has(res)) continue; // 仍被占用，继续排队
      // 同节点去重（后写覆盖参数，claim 已保证首claim步保留）
      const byNode = new Map<string, QueuedClaim>();
      for (const c of q) byNode.set(c.node, c);
      const list = [...byNode.values()];
      // 确定性裁决：(优先级 desc, claim步 asc, nodeId 字典序 asc)
      list.sort(
        (a, b) => b.priority - a.priority || a.step - b.step || (a.node < b.node ? -1 : a.node > b.node ? 1 : 0),
      );
      const winner = list[0];
      const record: ArbitrationRecord = {
        step,
        resource: res,
        claimants: list.map((c) => c.node),
        winner: winner.node,
        rounds: 1,
      };
      this.grant(res, winner.node, winner.priority, step);
      this.history.push(record);
      out.push(record);
      this.queues.delete(res);
    }
    for (const [res, q] of this.queues) {
      if (q.length === 0) this.queues.delete(res);
    }
    return out;
  }

  /** 互斥违规计数（正确实现恒为 0） */
  violations(): number {
    return this.violationCount;
  }

  /** 历史裁决记录（诊断用） */
  records(): ArbitrationRecord[] {
    return [...this.history];
  }

  /** 当前仍在排队的 claim 总数（诊断用；无死锁时应可收敛为 0） */
  pendingClaims(): number {
    let total = 0;
    for (const q of this.queues.values()) total += q.length;
    return total;
  }

  /** 授予租约并执行互斥不变量检查 */
  private grant(resource: string, node: string, priority: number, step: number): void {
    const prev = this.leases.get(resource);
    if (prev && prev.holder !== node && prev.expireStep > step) {
      // 与未过期租约重叠：互斥违规（正确路径不会走到这里）
      this.violationCount += 1;
    }
    this.leases.set(resource, { resource, holder: node, expireStep: step + this.ttl, priority });
  }
}
