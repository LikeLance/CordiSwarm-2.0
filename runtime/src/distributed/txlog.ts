/** TxLog：事务日志（T06）。
 *
 * 追加写事务记录；每条记录含 phase 序列（begin/prepare/commit/abort × nodeId × step）。
 * 确定性重放只按 (beginStep, txId) 排序、记录内按 steps 声明序应用，与节点遍历顺序无关（R06）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import type { ClusterNode } from "./node.ts";
import type { StateOp } from "./types.ts";

/** 事务内单步：目标节点 + 状态操作 */
export interface TxStep {
  nodeId: string;
  op: StateOp;
}

/** 事务日志相位 */
export type TxPhase = "begin" | "prepare" | "commit" | "abort";

/** 单条相位日志 */
export interface TxLogEntry {
  step: number;
  phase: TxPhase;
  nodeId?: string;
  ok?: boolean;
}

/** 事务记录 */
export interface TxRecord {
  txId: string;
  steps: TxStep[];
  participants: string[];
  status: "pending" | "committing" | "committed" | "aborted" | "hanging";
  beginStep: number;
  endStep?: number;
  log: TxLogEntry[];
}

export class TxLog {
  private readonly records = new Map<string, TxRecord>();

  /** 追加写一条事务记录（同 txId 重复 begin 拒绝） */
  append(record: TxRecord): void {
    if (this.records.has(record.txId)) {
      throw new Error(`TxLog.append 拒绝重复 txId=${record.txId}（事务 id 必须唯一）`);
    }
    this.records.set(record.txId, record);
  }

  /** 读取（不存在返回 undefined） */
  get(txId: string): TxRecord | undefined {
    return this.records.get(txId);
  }

  /** 全部记录快照，按 (beginStep, txId) 排序 */
  all(): TxRecord[] {
    return [...this.records.values()].sort(
      (a, b) => a.beginStep - b.beginStep || (a.txId < b.txId ? -1 : a.txId > b.txId ? 1 : 0),
    );
  }

  /** 清空（测试与重放场景用） */
  clear(): void {
    this.records.clear();
  }
}
