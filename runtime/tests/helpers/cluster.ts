/** 测试辅助：构建星型拓扑的进程内集群（聚合节点 = n0）。
 *
 * 星型拓扑满足 R04 约束：单轮传播消息数 = 2(N-1) ≤ 2N，收敛延迟 ≤ 3 步。
 */

import { ClusterNode } from "../../src/distributed/node.ts";
import { DeterministicScheduler } from "../../src/distributed/scheduler.ts";
import { StateShareLayer } from "../../src/distributed/state-share.ts";
import type { SchedulerFaults } from "../../src/distributed/scheduler.ts";
import type { NodeRole } from "../../src/distributed/types.ts";

export interface StarCluster {
  nodes: ClusterNode[];
  scheduler: DeterministicScheduler;
  share: StateShareLayer;
  aggregatorId: string;
}

/** 构建 N 节点星型集群：n0 为聚合节点（aggregator），其余为 worker */
export function buildStarCluster(n: number, seed: number, faults?: SchedulerFaults): StarCluster {
  const roles: NodeRole[] = Array.from({ length: n }, (_, i) => (i === 0 ? "aggregator" : "worker"));
  const nodes = roles.map((role, i) => new ClusterNode({ id: `n${i}`, role }));
  const scheduler = new DeterministicScheduler({ nodes, seed, faults });
  const aggregatorId = "n0";
  const neighbors: Record<string, string[]> = {};
  for (const node of nodes) {
    neighbors[node.id] = node.id === aggregatorId
      ? nodes.filter((x) => x.id !== aggregatorId).map((x) => x.id)
      : [aggregatorId];
  }
  const share = new StateShareLayer({ nodes, scheduler, neighbors });
  return { nodes, scheduler, share, aggregatorId };
}
