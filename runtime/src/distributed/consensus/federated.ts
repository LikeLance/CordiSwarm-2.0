/** FederatedEngine：联邦聚合共识占位（T08，P1 未排期）。
 *
 * 设计选型（Q1 已拍板）：P0 仅实现 gossip 聚合与类 PBFT 两个共识引擎，
 * 联邦聚合只保留接口占位，调用即抛出明确的「未排期」错误（fail-fast）。
 */

import type { Message } from "../types.ts";
import type { ConsensusEngine, ConsensusStats, Proposal, ConsensusSetup } from "./engine.ts";

export class FederatedEngine implements ConsensusEngine {
  readonly name = "federated" as const;

  constructor(_opts: ConsensusSetup) {
    // 占位实现不持有任何状态
  }

  propose(_p: Proposal): void {
    throw new Error("FederatedEngine 为 P1 占位实现：联邦聚合共识尚未排期（设计文档 Q1 决策）");
  }

  round(): void {
    throw new Error("FederatedEngine 为 P1 占位实现：联邦聚合共识尚未排期（设计文档 Q1 决策）");
  }

  handle(_msg: Message): void {
    throw new Error("FederatedEngine 为 P1 占位实现：联邦聚合共识尚未排期（设计文档 Q1 决策）");
  }

  decided(): ConsensusStats {
    throw new Error("FederatedEngine 为 P1 占位实现：联邦聚合共识尚未排期（设计文档 Q1 决策）");
  }
}
