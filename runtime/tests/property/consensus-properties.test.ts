/** 共识三性质属性测试（T17，R13）：agreement / validity / termination，每种实现 ≥500 随机组合。 */

import { describe, expect, it } from "vitest";
import { seededGen } from "../helpers/deterministic-gen.ts";
import { GossipEngine } from "../../src/distributed/consensus/gossip.ts";
import { PbftEngine } from "../../src/distributed/consensus/pbft.ts";

const SEEDS = [20260901, 20260902, 20260903];
/** 每 seed 组合数：3 × 180 = 540 ≥ 500（每种引擎独立计数） */
const PER_SEED = 180;
const MAX_ROUNDS = 16;

/** 失败消息带 seed/组合号（可复现凭据） */
const label = (seed: number, i: number): string => `seed=${seed} case=${i}`;

describe("共识三性质属性测试（R13）", () => {
  it("gossip：agreement / validity / termination 违反数 = 0（≥500 随机组合 × 丢包故障注入）", () => {
    let cases = 0;
    for (const seed of SEEDS) {
      const g = seededGen(seed, "gen:consensus:gossip");
      for (let i = 0; i < PER_SEED; i++) {
        cases++;
        const n = g.enum([4, 7, 10, 16]);
        const lossRate = g.enum([0, 0.05, 0.1, 0.2]);
        const nodeIds = Array.from({ length: n }, (_, j) => `n${j}`);
        const engine = new GossipEngine({ nodes: nodeIds, seed: seed * 1000 + i, lossRate, maxRounds: MAX_ROUNDS });

        const proposerCount = g.int(2, Math.min(4, n));
        const proposers = g.pick(nodeIds, proposerCount);
        for (const p of proposers) {
          engine.propose({ id: `p${i}-${p}`, value: `v${i}-${p}`, proposer: p });
        }
        for (let r = 0; r < MAX_ROUNDS && engine.decided().decided === null; r++) engine.round();
        const stats = engine.decided();

        if (stats.decided !== null) {
          // agreement：全部节点取值一致
          expect(stats.agreementRate, `${label(seed, i)} agreement`).toBe(1);
          // validity：决议必须是诚实节点提案
          expect(stats.valid, `${label(seed, i)} validity`).toBe(true);
        }
        // termination：全诚实节点，预算内必收敛
        expect(stats.decided, `${label(seed, i)} termination`).not.toBeNull();
      }
    }
    expect(cases).toBeGreaterThanOrEqual(500);
  });

  it("pbft：agreement / validity / termination 违反数 = 0（≥500 随机组合 × 拜占庭故障注入）", () => {
    let cases = 0;
    for (const seed of SEEDS) {
      const g = seededGen(seed, "gen:consensus:pbft");
      for (let i = 0; i < PER_SEED; i++) {
        cases++;
        const n = g.enum([4, 7, 10]);
        const f = g.int(0, Math.floor((n - 1) / 3));
        const byzCount = g.int(0, f);
        const nodeIds = Array.from({ length: n }, (_, j) => `n${j}`);
        const byzantine = g.pick(nodeIds, byzCount);
        const engine = new PbftEngine({
          nodes: nodeIds,
          f,
          seed: seed * 1000 + i,
          byzantine,
          maxRounds: MAX_ROUNDS,
        });

        // 提案者 ≥1 个诚实（保证诚实提案池非空，termination 可判定）
        const proposerCount = g.int(2, Math.min(4, n));
        const proposers = g.pick(nodeIds, proposerCount);
        if (proposers.every((p) => byzantine.includes(p))) {
          proposers[0] = nodeIds.find((id) => !byzantine.includes(id)) ?? nodeIds[0];
        }
        for (const p of proposers) {
          engine.propose({ id: `p${i}-${p}`, value: `v${i}-${p}`, proposer: p });
        }
        for (let r = 0; r < MAX_ROUNDS && engine.decided().decided === null; r++) engine.round();
        const stats = engine.decided();

        if (stats.decided !== null) {
          expect(stats.agreementRate, `${label(seed, i)} agreement (n=${n},f=${f},byz=${byzantine.length})`).toBe(1);
          expect(stats.valid, `${label(seed, i)} validity (n=${n},f=${f},byz=${byzantine.length})`).toBe(true);
        }
        // termination：诚实多数（N - 实际拜占庭 ≥ 2F+1 = quorum）时预算内必收敛
        const honest = n - byzantine.length;
        if (honest >= 2 * f + 1) {
          expect(stats.decided, `${label(seed, i)} termination (n=${n},f=${f},byz=${byzantine.length})`).not.toBeNull();
        }
      }
    }
    expect(cases).toBeGreaterThanOrEqual(500);
  });

  it("同 seed 引擎事件摘要可复现（确定性基线）", () => {
    const make = () => {
      const engine = new GossipEngine({ nodes: ["n0", "n1", "n2", "n3"], seed: 20260901, maxRounds: 8 });
      engine.propose({ id: "p1", value: "v1", proposer: "n0" });
      for (let r = 0; r < 8 && engine.decided().decided === null; r++) engine.round();
      return engine.digest();
    };
    expect(make()).toBe(make());
  });
});
