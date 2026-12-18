/** Checkpoint：语义级状态快照与断点恢复基座（u-e36 U01）。
 *
 * - 纯本地捕获：读节点状态 + vv + keyMeta + TxLog 水位 + 事件日志偏移 + 步骤边界清单，
 *   计算 hash = FNV-1a(canonicalJson(内容))；捕获期间不产生任何消息、不改变任何既有状态
 *   （进程内单线程 + 单次调用冻结快照 → 原子性天然成立）；
 * - NodeSnapshot 只存状态副本的规范化序列化，不存收件箱/暂存区/调度器队列等易失内容
 *   （恢复时收件箱清空重建，事件日志通过 eventOffset 定位而非复制）；
 * - validateCheckpoint 对清单逐项校验（每节点必有快照、水位合法、hash 匹配）；
 * - restoreNodeFrom 从检查点重建单节点状态（L2 恢复基座）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { canonicalJson, fnv1aHex } from "./determinism.ts";
import type { ClusterNode, KeyMeta } from "./node.ts";
import type { DeterministicScheduler } from "./scheduler.ts";
import type { TxLog } from "./txlog.ts";
import type { NodeRole, StateOp } from "./types.ts";
import type { VersionVector } from "./version-vector.ts";

/** 步骤边界状态：已执行 / 未执行 / 执行中 */
export type StepState = "done" | "pending" | "running";

/** 步骤边界：三类状态标记（与 TxRecord 通过 txId 关联） */
export interface StepBoundary {
  /** `${taskId}:${seq}`，确定性生成 */
  stepId: string;
  taskId: string;
  state: StepState;
  /** 负责节点 */
  nodeId: string;
  /** 开始逻辑步（running 步骤必须记录） */
  beginStep?: number;
  /** 完成逻辑步（done 步骤记录） */
  endStep?: number;
  /** 关联事务（无事务步骤为空） */
  txId?: string;
  /** 无事务步骤的直接写入操作（running 判定依据，非事务步骤专用） */
  op?: StateOp;
}

/** 单节点语义级状态快照（非全量内存转储） */
export interface NodeSnapshot {
  nodeId: string;
  role: NodeRole;
  state: Record<string, unknown>;
  /** 合并规则元数据（不出现在根哈希，但恢复需要） */
  keyMeta: Record<string, KeyMeta>;
  vv: VersionVector;
}

/** 检查点：语义级捕获的不可变快照 */
export interface Checkpoint {
  /** `cp-<taskId>-<captureStep>` */
  cpId: string;
  taskId: string;
  /** 顶层种子 */
  seed: number;
  /** scheduler.now() */
  captureStep: number;
  /** 全部节点语义快照 */
  nodes: NodeSnapshot[];
  /** 已收口事务水位：TxLog.all()[0..pointer) 均 committed/aborted */
  txLogPointer: number;
  /** 任务/步骤边界清单 */
  boundaries: StepBoundary[];
  /** 调度器 eventLog() 长度（事件日志偏移） */
  eventOffset: number;
  /** FNV-1a(canonicalJson(前 8 项)) —— 清单校验 */
  hash: string;
}

/** 捕获选项：调用方组装（nodes/scheduler/log 与运行时同一实例） */
export interface CaptureOpts {
  nodes: ClusterNode[];
  scheduler: DeterministicScheduler;
  log: TxLog;
  taskId: string;
  boundaries: StepBoundary[];
  /** 顶层种子（进入检查点内容与哈希） */
  seed?: number;
  /** 每次捕获推进的记账步数，缺省 1（性能影响口径，主理人拍板：每次捕获推进 1 步） */
  captureCostSteps?: number;
}

/**
 * 原子捕获：单次调用冻结快照，捕获期间不产生消息、不改既有状态。
 * 顺序：读全部节点 → 取事务水位 → 取事件日志偏移 → 计算哈希 → 推进 captureCostSteps 个记账步。
 */
export function captureCheckpoint(opts: CaptureOpts): Checkpoint {
  if (!Array.isArray(opts.nodes) || opts.nodes.length === 0) {
    throw new Error("captureCheckpoint 需要 opts.nodes 形如 ClusterNode[]（非空数组）");
  }
  if (typeof opts.taskId !== "string" || opts.taskId.length === 0) {
    throw new Error("captureCheckpoint 需要 opts.taskId 形如非空字符串");
  }
  if (!Array.isArray(opts.boundaries)) {
    throw new Error("captureCheckpoint 需要 opts.boundaries 形如 StepBoundary[]（可为空数组）");
  }
  const cost = opts.captureCostSteps ?? 1;
  if (!Number.isInteger(cost) || cost < 1) {
    throw new Error(`captureCheckpoint 需要 captureCostSteps 形如正整数（收到：${String(cost)}）`);
  }
  const seed = opts.seed ?? 0;
  if (!Number.isInteger(seed) || seed < 0) {
    throw new Error(`captureCheckpoint 需要 seed 形如非负整数（收到：${String(seed)}）`);
  }

  const captureStep = opts.scheduler.now();

  // 全部节点语义快照（只读冻结，不复制收件箱/暂存区/调度器队列）
  const nodes: NodeSnapshot[] = opts.nodes.map((n) => ({
    nodeId: n.id,
    role: n.role,
    state: { ...n.state },
    keyMeta: { ...n.keyMeta },
    vv: { ...n.vv },
  }));

  // 已收口事务水位：TxLog.all()[0..pointer) 均 committed/aborted（事务按 beginStep 串行推进）
  let pointer = 0;
  for (const r of opts.log.all()) {
    if (r.status === "committed" || r.status === "aborted") pointer += 1;
    else break;
  }

  const boundaries: StepBoundary[] = opts.boundaries.map((b) => ({ ...b }));
  const eventOffset = opts.scheduler.eventLog().length;
  const cpId = `cp-${opts.taskId}-${captureStep}`;

  const content = {
    cpId,
    taskId: opts.taskId,
    seed,
    captureStep,
    nodes,
    txLogPointer: pointer,
    boundaries,
    eventOffset,
  };
  const cp: Checkpoint = { ...content, hash: fnv1aHex(canonicalJson(content)) };

  // 记账推进：捕获后推进 captureCostSteps 个逻辑步（性能影响有真实度量、进入事件日志）
  opts.scheduler.step(cost);
  return cp;
}

/** 清单校验：逐节点快照 / 水位 / hash 匹配，防损坏检查点 */
export function validateCheckpoint(cp: Checkpoint): { ok: boolean; detail: string } {
  if (!cp || typeof cp !== "object") return { ok: false, detail: "检查点不是对象" };
  if (typeof cp.cpId !== "string" || cp.cpId.length === 0) return { ok: false, detail: "cpId 缺失" };
  if (typeof cp.taskId !== "string" || cp.taskId.length === 0) return { ok: false, detail: "taskId 缺失" };
  if (!Number.isInteger(cp.seed) || cp.seed < 0) return { ok: false, detail: "seed 非法" };
  if (!Number.isInteger(cp.captureStep) || cp.captureStep < 0) return { ok: false, detail: "captureStep 非法" };
  if (!Array.isArray(cp.nodes) || cp.nodes.length === 0) return { ok: false, detail: "nodes 快照缺失" };
  for (const n of cp.nodes) {
    if (!n || typeof n.nodeId !== "string" || !n.state || typeof n.state !== "object" || !n.vv || typeof n.vv !== "object") {
      return { ok: false, detail: `节点快照 ${n?.nodeId ?? "?"} 字段不完整` };
    }
  }
  if (!Number.isInteger(cp.txLogPointer) || cp.txLogPointer < 0) {
    return { ok: false, detail: `txLogPointer 非法：${String(cp.txLogPointer)}` };
  }
  if (!Array.isArray(cp.boundaries)) return { ok: false, detail: "boundaries 缺失" };
  if (!Number.isInteger(cp.eventOffset) || cp.eventOffset < 0) return { ok: false, detail: "eventOffset 非法" };
  if (typeof cp.hash !== "string" || cp.hash.length === 0) return { ok: false, detail: "hash 缺失" };

  const expected = fnv1aHex(
    canonicalJson({
      cpId: cp.cpId,
      taskId: cp.taskId,
      seed: cp.seed,
      captureStep: cp.captureStep,
      nodes: cp.nodes,
      txLogPointer: cp.txLogPointer,
      boundaries: cp.boundaries,
      eventOffset: cp.eventOffset,
    }),
  );
  if (expected !== cp.hash) return { ok: false, detail: `hash 不匹配（期望 ${expected}，实际 ${cp.hash}）` };
  return { ok: true, detail: `检查点 ${cp.cpId} 合法（节点 ${cp.nodes.length} 个，边界 ${cp.boundaries.length} 条）` };
}

/** 从检查点重建单节点状态（L2 恢复基座）：状态副本覆盖 + 收件箱清空 + 重启可服务 */
export function restoreNodeFrom(cp: Checkpoint, nodeId: string, node: ClusterNode): void {
  if (!cp || typeof cp !== "object") throw new Error("restoreNodeFrom 需要 cp 形如 Checkpoint");
  if (typeof nodeId !== "string" || nodeId.length === 0) throw new Error("restoreNodeFrom 需要 nodeId 形如非空字符串");
  if (!node || node.id !== nodeId) {
    throw new Error(`restoreNodeFrom 的 nodeId 与节点不符（期望 ${node?.id ?? "?"}，收到 ${nodeId}）`);
  }
  const snap = cp.nodes.find((n) => n.nodeId === nodeId);
  if (!snap) throw new Error(`restoreNodeFrom 在检查点 ${cp.cpId} 中未找到节点 ${nodeId} 的快照`);
  node.state = { ...snap.state };
  node.keyMeta = { ...snap.keyMeta };
  node.vv = { ...snap.vv };
  node.inbox.length = 0; // 收件箱清空重建（与 recover() 语义一致）
  node.restart();
}
