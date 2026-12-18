/** 性能影响集成测试（u-e36 U15）：同 seed 有/无检查点两次真实运行对比 perfImpactPct < 2；
 * 检查点序列 digest 黄金回归（recovery-digest.json）；全程冻结检查（R03）。
 *
 * 口径（设计文档 §6）：perf_impact_pct = captureCostSteps × cpCount / baseSteps × 100，
 * captureCostSteps=1、cpIntervalSteps=64 → 长任务 ≥500 步时 ≈0.8% < 2%。
 * 本测试用真实运行对比验证：同 seed 两遍长任务，差异仅为检查点捕获推进的记账步。 */

import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { auditForbidden } from "../../src/distributed/determinism.ts";
import { ClusterNode } from "../../src/distributed/node.ts";
import { DeterministicScheduler } from "../../src/distributed/scheduler.ts";
import { StateShareLayer } from "../../src/distributed/state-share.ts";
import { TxCoordinator } from "../../src/distributed/transaction.ts";
import { TxLog } from "../../src/distributed/txlog.ts";
import { captureCheckpoint } from "../../src/distributed/checkpoint.ts";
import {
  computeRecoveryEntries,
  defaultRecoveryGoldenFilePath,
  writeRecoveryGoldenFile,
  type GoldenEntry,
} from "../golden/golden-digest.ts";

const SEED = 20260910;
/** 长任务基准步数（≥500） */
const BASE_STEPS = 500;
/** 检查点间隔（每 64 步捕获一次） */
const CP_INTERVAL = 64;
/** 检查点次数（每次捕获推进 captureCostSteps=1 个记账步） */
const CP_COUNT = 4;

/** 星型邻居表（n0 聚合中心） */
function starNeighbors(nodeIds: string[]): Record<string, string[]> {
  const others = nodeIds.filter((id) => id !== "n0");
  const neighbors: Record<string, string[]> = {};
  for (const id of nodeIds) neighbors[id] = id === "n0" ? others : ["n0"];
  return neighbors;
}

/** 长任务运行：500 步调度推进 + 周期性 2PC 事务 + 状态同步；
 * capture=true 时按 cpIntervalSteps 捕获 4 次检查点（每次推进 1 个记账步）。 */
function runLongTask(seed: number, capture: boolean): { steps: number; digest: string } {
  const nodes = [
    new ClusterNode({ id: "n0", role: "aggregator" }),
    new ClusterNode({ id: "n1", role: "worker" }),
    new ClusterNode({ id: "n2", role: "worker" }),
    new ClusterNode({ id: "n3", role: "validator" }),
  ];
  const scheduler = new DeterministicScheduler({ nodes, seed });
  const stateShare = new StateShareLayer({ nodes, scheduler, neighbors: starNeighbors(nodes.map((n) => n.id)) });
  const log = new TxLog();
  const coordinator = new TxCoordinator({ nodes, scheduler, log });

  let cpCount = 0;
  for (let i = 0; i < BASE_STEPS; i++) {
    if (capture && i > 0 && i % CP_INTERVAL === 0 && cpCount < CP_COUNT) {
      captureCheckpoint({ nodes, scheduler, log, taskId: "perf-task", boundaries: [], seed, captureCostSteps: 1 });
      cpCount += 1;
    }
    if (i % 50 === 0) {
      coordinator.begin(`t-${i}`, [
        { nodeId: "n1", op: { key: `k-${i}`, value: `v-${i}`, mode: "set" } },
        { nodeId: "n2", op: { key: `k2-${i}`, value: `v2-${i}`, mode: "set" } },
      ]);
      coordinator.run(`t-${i}`, { singlePhase: true });
    }
    scheduler.step(1);
    stateShare.syncRound();
  }
  return { steps: scheduler.now(), digest: scheduler.digest() };
}

describe("性能影响与检查点黄金回归（U15）", () => {
  it("同 seed 有/无检查点对比：长任务 perfImpactPct < 2（真实运行差异）", () => {
    const baseline = runLongTask(SEED, false);
    const withCp = runLongTask(SEED, true);

    expect(baseline.steps, "基准长任务 ≥500 步").toBeGreaterThanOrEqual(500);
    const extra = withCp.steps - baseline.steps;
    // 每次捕获推进 captureCostSteps=1，共 CP_COUNT 次 → 差异恰为 CP_COUNT 个记账步
    expect(extra, `有/无检查点步差=${extra}`).toBe(CP_COUNT);
    const perfImpactPct = (extra / baseline.steps) * 100;
    expect(perfImpactPct, `perfImpactPct=${perfImpactPct.toFixed(2)}%`).toBeLessThan(2);

    // 口径核对（设计文档 §6）：公式值 = captureCostSteps × cpCount / baseSteps × 100 同样 < 2
    const formulaPct = (1 * CP_COUNT / BASE_STEPS) * 100;
    expect(formulaPct).toBeLessThan(2);
    // 真实运行与公式值同量级（同 seed 两次运行差异仅为检查点推进的记账步）
    expect(perfImpactPct).toBeLessThan(formulaPct * 2);
  });

  it("检查点序列 digest 黄金回归（recovery-digest.json）", () => {
    const entries = computeRecoveryEntries();
    const file = defaultRecoveryGoldenFilePath();
    if (!existsSync(file) || process.env.GOLDEN_UPDATE === "1") {
      // 显式更新入口（GOLDEN_UPDATE=1 npm run golden）
      writeRecoveryGoldenFile(file);
      return;
    }
    const golden = JSON.parse(readFileSync(file, "utf8")) as { entries: GoldenEntry[] };
    const byName = new Map(golden.entries.map((e) => [e.name, e.digest]));
    expect(byName.size).toBeGreaterThanOrEqual(1);
    for (const e of entries) {
      expect(
        byName.get(e.name),
        `恢复黄金条目 ${e.name} 回归（若为有意变更，请 GOLDEN_UPDATE=1 npm run golden 更新）`,
      ).toBe(e.digest);
    }
  });

  it("冻结检查：长任务运行与黄金摘要全程不触碰真实时钟 / 全局随机源（R03）", () => {
    const auditRun = auditForbidden(() => {
      runLongTask(SEED, true);
    });
    expect(auditRun.dateNowCalls, "Date.now 被调用").toBe(0);
    expect(auditRun.mathRandomCalls, "Math.random 被调用").toBe(0);

    const auditGolden = auditForbidden(() => {
      computeRecoveryEntries();
    });
    expect(auditGolden.dateNowCalls, "Date.now 被调用").toBe(0);
    expect(auditGolden.mathRandomCalls, "Math.random 被调用").toBe(0);
  });
});
