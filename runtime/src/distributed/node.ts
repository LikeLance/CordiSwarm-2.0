/** ClusterNode：进程内集群节点（T04）。
 *
 * 每节点持有本地状态副本 + 版本向量 + 收件箱；状态根哈希 = FNV-1a(canonicalJson(state))。
 * crash/restart 由故障恢复协议维护（alive 标志），节点身份与角色映射由创建参数逐项给定（R02）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes / swarm shortId。
 */

import { canonicalJson, fnv1aHex } from "./determinism.ts";
import type { ClusterNodeLike } from "./scheduler.ts";
import type { Message, NodeRole, StateOp } from "./types.ts";
import { vvMerge, type VersionVector } from "./version-vector.ts";

/** 节点创建规格 */
export interface ClusterNodeSpec {
  id: string;
  role: NodeRole;
}

/** 状态键的元数据：最后写入者、写入时的计数器与操作类型（合并规则用，LWW + 并发字典序破平） */
export interface KeyMeta {
  writer: string;
  ver: number;
  mode: "set" | "del";
}

export class ClusterNode implements ClusterNodeLike {
  readonly id: string;
  readonly role: NodeRole;
  /** 本地状态副本 */
  state: Record<string, unknown> = {};
  /** 状态键元数据：state 合并规则的依据（不出现在根哈希中） */
  keyMeta: Record<string, KeyMeta> = {};
  vv: VersionVector = {};
  /** 收件箱：调度器投递的消息按到达序追加 */
  inbox: Message[] = [];
  /** crash/restart 由恢复协议维护 */
  alive = true;
  /** 消息处理器（由上层协议注入：状态共享 / 共识 / 事务等） */
  onMessage?: (msg: Message) => void;
  /** 发送序号：节点自身单调递增 */
  private seq = 0;

  constructor(spec: ClusterNodeSpec) {
    if (typeof spec?.id !== "string" || spec.id.length === 0) {
      throw new Error("ClusterNode 需要 spec 形如 { \"id\": \"n0\", \"role\": \"worker\" }（id 非空字符串）");
    }
    if (typeof spec?.role !== "string") {
      throw new Error(`ClusterNode(${spec?.id}) 需要 spec.role 形如 NodeRole（explorer/worker/validator/aggregator）`);
    }
    this.id = spec.id;
    this.role = spec.role;
  }

  /** 下一条消息的发送序号 */
  nextSeq(): number {
    return this.seq++;
  }

  /** 应用状态操作：更新状态并递增自身计数器（alive=false 时拒绝） */
  apply(op: StateOp): void {
    if (!op || (op.mode !== "set" && op.mode !== "del")) {
      throw new Error(`ClusterNode(${this.id}).apply 需要 op 形如 { key, value, mode: "set" | "del" }`);
    }
    if (!this.alive) {
      throw new Error(`ClusterNode(${this.id}).apply 被拒绝：节点已崩溃（crash 后需先经恢复协议重启）`);
    }
    if (op.mode === "del") delete this.state[op.key];
    else this.state[op.key] = op.value;
    this.vv[this.id] = (this.vv[this.id] ?? 0) + 1;
    this.keyMeta[op.key] = { writer: this.id, ver: this.vv[this.id], mode: op.mode };
  }

  /** 状态根哈希：FNV-1a(canonicalJson(state)) */
  stateRoot(): string {
    return fnv1aHex(canonicalJson(this.state));
  }

  /** 与远端 (state, keyMeta, vv) 合并：逐键 LWW（ver 高者胜，平局 writer 字典序小者胜） */
  mergeRemote(remote: {
    state: Record<string, unknown>;
    keyMeta: Record<string, KeyMeta>;
    vv: VersionVector;
  }): boolean {
    let changed = false;
    for (const [key, meta] of Object.entries(remote.keyMeta)) {
      const local = this.keyMeta[key];
      const localVer = local?.ver ?? -1;
      const takeRemote =
        local === undefined ||
        meta.ver > localVer ||
        (meta.ver === localVer && meta.writer < local.writer);
      if (takeRemote) {
        const prev = canonicalJson(this.state[key]);
        if (meta.mode === "del") delete this.state[key];
        else this.state[key] = remote.state[key];
        this.keyMeta[key] = { writer: meta.writer, ver: meta.ver, mode: meta.mode };
        if (prev !== canonicalJson(this.state[key])) changed = true;
      }
    }
    this.vv = vvMerge(this.vv, remote.vv);
    return changed;
  }

  /** 调度器投递入口：追加收件箱并转交处理器（alive=false 时不处理） */
  receive(msg: Message): void {
    this.inbox.push(msg);
    if (this.alive) this.onMessage?.(msg);
  }

  /** 崩溃：清空暂存区（收件箱保留供诊断，不再处理消息） */
  crash(): void {
    this.alive = false;
  }

  /** 重启：恢复消息处理（状态与日志由恢复协议补齐） */
  restart(): void {
    this.alive = true;
  }
}

export type { VersionVector };
