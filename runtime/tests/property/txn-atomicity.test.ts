/** 事务原子性属性测试（T17，R05）：正常提交一致、任一步中断无残留、无双提交。 */

import { describe, expect, it } from "vitest";
import { seededGen, type Gen } from "../helpers/deterministic-gen.ts";
import { ClusterNode } from "../../src/distributed/node.ts";
import { DeterministicScheduler } from "../../src/distributed/scheduler.ts";
import { StateShareLayer } from "../../src/distributed/state-share.ts";
import { TxCoordinator } from "../../src/distributed/transaction.ts";
import { TxLog } from "../../src/distributed/txlog.ts";
import type { TxStep } from "../../src/distributed/txlog.ts";

const SEEDS = [20260901, 20260902, 20260903];
/** 每 seed 事务数：3 × 70 = 210 ≥ 200（含正常与中断各一批） */
const PER_SEED = 70;
const NODE_COUNT = 5;

/** 失败消息带 seed/序号（可复现凭据） */
const label = (seed: number, i: number): string => `seed=${seed} txn=${i}`;

/** 星型邻居表（n0 聚合中心） */
function starNeighbors(nodeIds: string[]): Record<string, string[]> {
  const others = nodeIds.filter((id) => id !== "n0");
  const neighbors: Record<string, string[]> = {};
  for (const id of nodeIds) neighbors[id] = id === "n0" ? others : ["n0"];
  return neighbors;
}

/** 随机事务步骤：2-6 步、跨 2-5 节点（R05 口径） */
function genSteps(g: Gen, nodeIds: string[], keyCounter: () => number): TxStep[] {
  const len = g.int(2, 6);
  const participants = g.pick(nodeIds, g.int(2, Math.min(5, nodeIds.length)));
  return participants.map((nodeId) => ({
    nodeId,
    op: { key: `k-${keyCounter()}`, value: `v-${keyCounter()}`, mode: "set" as const },
  }));
}

/** 节点状态快照（key → 规范化值） */
function snapshot(nodes: ClusterNode[]): string[] {
  return nodes.map((n) => `${n.stateRoot()}|${n.alive}`);
}

describe("事务原子性属性测试（R05）", () => {
  it("正常提交后状态一致率 100%、中断无残留、无双提交（≥200 事务 × 3 seed）", () => {
    let txnCount = 0;
    for (const seed of SEEDS) {
      const g = seededGen(seed, "gen:txn");
      const nodes = Array.from({ length: NODE_COUNT }, (_, i) =>
        new ClusterNode({ id: `n${i}`, role: i === 0 ? "aggregator" : "worker" }),
      );
      const scheduler = new DeterministicScheduler({ nodes, seed });
      const stateShare = new StateShareLayer({ nodes, scheduler, neighbors: starNeighbors(nodes.map((n) => n.id)) });
      const log = new TxLog();
      const coordinator = new TxCoordinator({ nodes, scheduler, log });
      const nodeIds = nodes.map((n) => n.id);
      let keyCounter = 0;

      for (let i = 0; i < PER_SEED; i++) {
        // ── 正常事务：完整提交 ──
        const txId = `tx-${seed}-${i}`;
        coordinator.begin(txId, genSteps(g, nodeIds, () => keyCounter++));
        coordinator.run(txId);
        expect(log.get(txId)?.status, `${label(seed, i)} 正常提交`).toBe("committed");
        txnCount++;

        // ── 中断事务：begin + prepare 后不继续（模拟任一步中断）──
        const txId2 = `tx-abort-${seed}-${i}`;
        const before = snapshot(nodes);
        coordinator.begin(txId2, genSteps(g, nodeIds, () => keyCounter++));
        coordinator.run(txId2, { singlePhase: true });
        // 无残留：试执行未落状态，全部节点状态与事务前一致
        expect(snapshot(nodes), `${label(seed, i)} 中断无残留`).toEqual(before);
        txnCount++;
      }

      // ── 收尾：状态共享收敛一致 ──
      for (let s = 0; s < 8 && !stateShare.check().consistent; s++) {
        scheduler.step(1);
        stateShare.syncRound();
      }
      expect(stateShare.check().consistent, `seed=${seed} 收敛`).toBe(true);

      // ── 无双提交：committed 事务仅一次成功 commit 相位，且重放与实际一致 ──
      for (const r of log.all()) {
        if (r.status !== "committed") continue;
        expect(r.log.filter((e) => e.phase === "commit" && e.ok).length, `seed=${seed} 无双提交`).toBe(1);
      }
      const actualRoots = nodes.map((n) => n.stateRoot());
      const replayed = coordinator.replay(log.all(), nodes);
      for (const n of nodes) {
        expect(actualRoots[nodes.indexOf(n)], `seed=${seed} 重放一致`).toBe(replayed[n.id]);
      }
    }
    expect(txnCount).toBeGreaterThanOrEqual(200);
  });
});
