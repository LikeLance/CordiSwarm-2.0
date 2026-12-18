/** 状态收敛属性测试（T17，R04）：100 随机场景 × 3 seed 收敛后根哈希一致率 = 100%。 */

import { describe, expect, it } from "vitest";
import { seededGen } from "../helpers/deterministic-gen.ts";
import { ClusterNode } from "../../src/distributed/node.ts";
import { DeterministicScheduler } from "../../src/distributed/scheduler.ts";
import { StateShareLayer } from "../../src/distributed/state-share.ts";

const SEEDS = [20260901, 20260902, 20260903];
const SCENARIOS = 100;

/** 星型邻居表 */
function starNeighbors(nodeIds: string[]): Record<string, string[]> {
  const others = nodeIds.filter((id) => id !== "n0");
  const neighbors: Record<string, string[]> = {};
  for (const id of nodeIds) neighbors[id] = id === "n0" ? others : ["n0"];
  return neighbors;
}

describe("状态收敛属性测试（R04）", () => {
  it("100 随机场景 × 3 seed：随机写集经共享层收敛后根哈希一致率 100%", () => {
    let scenes = 0;
    for (const seed of SEEDS) {
      const g = seededGen(seed, "gen:converge");
      for (let s = 0; s < SCENARIOS; s++) {
        scenes++;
        const n = g.enum([4, 7, 16]);
        const nodeIds = Array.from({ length: n }, (_, j) => `n${j}`);
        const nodes = nodeIds.map((id) => new ClusterNode({ id, role: id === "n0" ? "aggregator" : "worker" }));
        const scheduler = new DeterministicScheduler({ nodes, seed: seed * 10000 + s });
        const stateShare = new StateShareLayer({ nodes, scheduler, neighbors: starNeighbors(nodeIds) });

        // 随机写集：1-N 个写入节点，每节点 1-3 个键
        const writerCount = g.int(1, n);
        const writers = g.pick(nodeIds, writerCount);
        for (const w of writers) {
          const writes = g.int(1, 3);
          for (let k = 0; k < writes; k++) {
            nodes.find((x) => x.id === w)!.apply({ key: `k-${s}-${w}-${k}`, value: `v-${g.int(0, 9999)}`, mode: "set" });
          }
        }

        // 收敛循环：step + syncRound，上限取 N×3（星型直径 2，余量充足）
        const maxSteps = Math.max(8, n * 3);
        let steps = 0;
        while (!stateShare.check().consistent && steps < maxSteps) {
          scheduler.step(1);
          stateShare.syncRound();
          steps++;
        }
        expect(stateShare.check().consistent, `seed=${seed} 场景=${s} N=${n} 收敛步数=${steps}`).toBe(true);
      }
    }
    expect(scenes).toBe(SEEDS.length * SCENARIOS);
  });
});
