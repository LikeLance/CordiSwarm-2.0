/** 状态共享延迟指标集成测试（T18，M1）：N=16 星型，p95 ≤ 3 / p100 ≤ 6 / 消息 ≤ 2N。 */

import { describe, expect, it } from "vitest";
import { ClusterNode } from "../../src/distributed/node.ts";
import { DeterministicScheduler } from "../../src/distributed/scheduler.ts";
import { StateShareLayer } from "../../src/distributed/state-share.ts";

const N = 16;
const PROBES = 12;

function starNeighbors(nodeIds: string[]): Record<string, string[]> {
  const others = nodeIds.filter((id) => id !== "n0");
  const neighbors: Record<string, string[]> = {};
  for (const id of nodeIds) neighbors[id] = id === "n0" ? others : ["n0"];
  return neighbors;
}

describe("状态共享延迟指标（M1）", () => {
  it("N=16 星型拓扑：写入→全部可见 p95 ≤ 3、p100 ≤ 6，单轮消息 ≤ 2N", () => {
    const nodeIds = Array.from({ length: N }, (_, i) => `n${i}`);
    const nodes = nodeIds.map((id) => new ClusterNode({ id, role: id === "n0" ? "aggregator" : "worker" }));
    const scheduler = new DeterministicScheduler({ nodes, seed: 20260901 });
    const stateShare = new StateShareLayer({ nodes, scheduler, neighbors: starNeighbors(nodeIds) });

    // 从多个写入节点探测（含聚合中心与普通节点）
    const writers = [nodeIds[0], nodeIds[3], nodeIds[7], nodeIds[15]];
    for (let k = 0; k < PROBES; k++) {
      const writer = writers[k % writers.length];
      stateShare.probeLatency(writer, `probe-${k}`, { round: k });
    }

    const m = stateShare.metrics();
    expect(m.p95, `p95=${m.p95} 应 ≤ 3`).toBeLessThanOrEqual(3);
    expect(m.p100, `p100=${m.p100} 应 ≤ 6`).toBeLessThanOrEqual(6);
    expect(m.msgPerRound, `msgPerRound=${m.msgPerRound} 应 ≤ ${2 * N}`).toBeLessThanOrEqual(2 * N);
    expect(m.consistentRate).toBe(1);
  });

  it("指标确定性：同 seed 两次运行指标一致", () => {
    const run = (): string => {
      const nodeIds = Array.from({ length: N }, (_, i) => `n${i}`);
      const nodes = nodeIds.map((id) => new ClusterNode({ id, role: id === "n0" ? "aggregator" : "worker" }));
      const scheduler = new DeterministicScheduler({ nodes, seed: 20260902 });
      const stateShare = new StateShareLayer({ nodes, scheduler, neighbors: starNeighbors(nodeIds) });
      for (let k = 0; k < 4; k++) stateShare.probeLatency(`n${k * 4}`, `p-${k}`, k);
      const m = stateShare.metrics();
      return `${m.p95},${m.p100},${m.msgPerRound},${m.consistentRate}`;
    };
    expect(run()).toBe(run());
  });
});
