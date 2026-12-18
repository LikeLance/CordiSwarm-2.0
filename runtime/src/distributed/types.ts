/** 分布式运行时共享类型定义（批次一）。
 *
 * 命名与结构以 docs/DESIGN-DISTRIBUTED-SWARM.md 第 3 节为准。
 * 确定性纪律：本模块及其下游禁止 Date.now / Math.random / crypto.randomBytes。
 */

/** 节点角色：与 profile 的 persona 映射（profiles.ts） */
export type NodeRole = "explorer" | "worker" | "validator" | "aggregator";

/** 8 类故障（R07 故障注入矩阵） */
export type FaultKind =
  | "crash"
  | "restart"
  | "partition"
  | "loss"
  | "dup"
  | "reorder"
  | "delay"
  | "byzantine";

/** 分布式消息：全序键 = (step, from, seq) */
export interface Message {
  /** `${from}-${seq}`，确定性生成 */
  id: string;
  /** 源 nodeId */
  from: string;
  /** 目标 nodeId */
  to: string;
  /** 发送时逻辑步 */
  step: number;
  /** 发送方单调递增序号（去重/乱序判定依据） */
  seq: number;
  /** "sync" | "tx:*" | "consensus:*" | "lease:*" ... */
  kind: string;
  payload: unknown;
}

/** 状态操作：本地状态副本的写入单元（key-value + set/del） */
export interface StateOp {
  /** 状态键 */
  key: string;
  /** mode="del" 时忽略 */
  value: unknown;
  mode: "set" | "del";
}

/** 节点创建规格：身份与角色由创建参数逐项给定（R02） */
export interface ClusterNodeSpec {
  id: string;
  role: NodeRole;
}

/** 故障注入计划：由 seed 派生，构建期一次性生成、运行期只读 */
export interface FaultPlan {
  kind: FaultKind;
  /** 注入步 */
  fromStep: number;
  /** 持续步 */
  durationSteps: number;
  /** 目标节点 */
  targets: string[];
  /** 丢包率（0-1）/ 延迟步数 / 分区组等 */
  param?: number;
}

/** 调度器事件：确定性事件序列的最小单元（digest 的输入） */
export interface SchedulerEvent {
  step: number;
  kind: "send" | "deliver" | "drop" | "dup" | "delay" | "reorder";
  /** 消息 id */
  msgId: string;
  from: string;
  to: string;
  /** 原因说明（如 "loss" / "partition" / "delay:2"） */
  reason?: string;
}

/** 单个逻辑步的推进结果 */
export interface StepResult {
  step: number;
  delivered: number;
  dropped: number;
  events: SchedulerEvent[];
}
