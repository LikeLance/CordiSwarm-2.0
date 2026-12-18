/** 故障恢复协议（T07）：日志重放 + 状态补齐 + 悬挂事务处理。
 *
 * 四段恢复（对应设计第 1 节 B 组）：
 * ① 重启崩溃节点（清收件箱与暂存）；
 * ② 日志收口——TxLog 未决事务：pending（提交决策未做出）且与崩溃节点相关者
 *    一律 ABORT（无残留、保证无双提交）；committing/hanging（提交决策已做出）
 *    按幂等重放完成提交（同键同值重复应用结果不变，无双提交）；
 * ③ 状态补齐——崩溃节点从版本向量最高的存活节点拉取全量补丁，并重放自身参与的
 *    已提交事务（幂等覆盖，补齐供体缺失的键）；
 * ④ 一致性确认——经共享层同步循环收敛后比对全部存活节点根哈希。
 *
 * 确定性纪律：时间一律取 scheduler.now() 逻辑步；收敛循环步数上限固定（缺省 8）。
 */

import type { ClusterNode } from "./node.ts";
import type { DeterministicScheduler } from "./scheduler.ts";
import type { StateShareLayer } from "./state-share.ts";
import type { TxCoordinator } from "./transaction.ts";
import type { TxLog, TxRecord } from "./txlog.ts";

/** 恢复报告：inject_step / detect_step / recover_step / consistency_rate / hung_txs */
export interface RecoveryReport {
  injectStep: number;
  detectStep: number;
  recoverStep: number;
  consistencyRate: number;
  hungTxs: number;
}

export interface RecoverContext {
  nodes: ClusterNode[];
  scheduler: DeterministicScheduler;
  txCoordinator: TxCoordinator;
  stateShare: StateShareLayer;
  log: TxLog;
  /** 故障注入步（报告字段 inject_step，缺省取 detectStep） */
  injectStep?: number;
  /** 收敛循环步数上限，缺省 8 */
  maxConvergeSteps?: number;
}

/** 对崩溃节点集合执行恢复协议 */
export function recover(crashed: string[], ctx: RecoverContext): RecoveryReport {
  if (!Array.isArray(crashed)) {
    throw new Error("recover 需要 crashed 形如 nodeId[]（数组，可为空）");
  }
  const nodeById = new Map(ctx.nodes.map((n) => [n.id, n]));
  for (const id of crashed) {
    if (!nodeById.has(id)) {
      throw new Error(`recover 的崩溃节点未注册：${String(id)}`);
    }
  }

  const detectStep = ctx.scheduler.now();

  // ── ① 重启崩溃节点 ──
  for (const id of crashed) {
    const node = nodeById.get(id)!;
    node.restart();
    node.inbox.length = 0;
    ctx.txCoordinator.discardStaged(id);
  }

  // ── ② 日志收口 ──
  for (const record of ctx.log.all()) {
    if (record.status === "committed" || record.status === "aborted") continue;
    if (record.status === "committing" || record.status === "hanging") {
      // 提交决策已做出：幂等重放完成提交（存活参与节点重复应用同值，结果不变）
      for (const s of record.steps) {
        const node = nodeById.get(s.nodeId);
        if (node && node.alive) node.apply(s.op);
      }
      record.log.push({ step: ctx.scheduler.now(), phase: "commit", ok: true });
      record.status = "committed";
      record.endStep = ctx.scheduler.now();
      continue;
    }
    // pending：决策未做出，与崩溃节点相关 → 中止（试执行未落状态，无残留）
    const involvesCrashed = record.participants.some((p) => crashed.includes(p));
    if (!involvesCrashed) continue;
    record.log.push({ step: ctx.scheduler.now(), phase: "abort", ok: true });
    record.status = "aborted";
    record.endStep = ctx.scheduler.now();
  }

  // ── ③ 状态补齐：供体全量补丁 + 自身参与的已提交事务幂等重放 ──
  for (const id of crashed) {
    const node = nodeById.get(id)!;
    const donors = ctx.nodes.filter((n) => n.alive && n.id !== id);
    if (donors.length > 0) {
      // 供体 = 总版本向量最大的存活节点（平局取 id 字典序最小，确定性）
      const donor = donors.sort((a, b) => {
        const sa = Object.values(a.vv).reduce((x, y) => x + y, 0);
        const sb = Object.values(b.vv).reduce((x, y) => x + y, 0);
        return sb - sa || (a.id < b.id ? -1 : 1);
      })[0];
      node.state = { ...donor.state };
      node.keyMeta = { ...donor.keyMeta };
      node.vv = { ...donor.vv };
    }
    // 重放自身参与的已提交事务（幂等覆盖，补齐供体可能缺失的键）
    for (const record of ctx.log.all()) {
      if (record.status !== "committed") continue;
      if (!record.participants.includes(id)) continue;
      for (const s of record.steps) {
        if (s.nodeId === id) node.apply(s.op);
      }
    }
  }

  // ── ④ 一致性确认：同步循环收敛后比对根哈希 ──
  const maxSteps = ctx.maxConvergeSteps ?? 8;
  let check = ctx.stateShare.check();
  for (let i = 0; i < maxSteps && !check.consistent; i++) {
    ctx.scheduler.step(1);
    ctx.stateShare.syncRound();
    check = ctx.stateShare.check();
  }
  const roots = Object.values(check.roots);
  const modal = roots.length > 0 ? roots[0] : "";
  const consistencyRate = roots.length === 0 ? 1 : roots.filter((r) => r === modal).length / roots.length;

  return {
    injectStep: ctx.injectStep ?? detectStep,
    detectStep,
    recoverStep: ctx.scheduler.now(),
    consistencyRate,
    hungTxs: ctx.txCoordinator.hanging().length,
  };
}
