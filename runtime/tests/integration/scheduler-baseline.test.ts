/** 调度优化器相对基线集成测试（T18，M5–M7）：bft-optimizer 相对中心化 / 轮询的验收阈值。
 *
 * - M5 通信轮次：相比中心化调度下降 ≥30%，且配对差值 bootstrap 95% CI 上界 < 0；
 * - M6 makespan：相比简单轮询下降 ≥20%，且 CI 上界 < 0；
 * - M7 利用率 ≥ 轮询 +10pp；吞吐量 ≥ 轮询 ×1.2。
 *
 * 复用 benchmark-compare 管线组件（runStrategiesOnInstance / bootstrapMeanCi / pairedRelative），
 * 与 `npm run bench` 同一计算口径；不落盘报告（避免与 cluster-rpc 的 bench_report 文件竞争）。
 * 全量 seed 集合取场景文件（R17：≥10 seed，CI 与本地字节一致）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes（数据全部由 seed 派生）。
 */

import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildInstance,
  defaultScenarioPath,
  loadPipelineScenario,
  validatePipelineScenario,
} from "../../src/distributed/scenarios/pipeline.ts";
import {
  runStrategiesOnInstance,
  bootstrapMeanCi,
  pairedRelative,
  comparisonAcceptance,
  type BenchmarkComparison,
  type MetricCell,
  type StrategyName,
  type StrategyRow,
} from "../../src/distributed/benchmark-compare.ts";

/** bootstrap 抽样次数（验收阈值在 1000 次下与 200 次一致；测试降采样提速） */
const BOOTSTRAP_ITER = 200;

/** 每策略 5 列：makespan / commRounds / utilization / throughput / completionRate */
type Cols = [number[], number[], number[], number[], number[]];
const emptyCols = (): Cols => [[], [], [], [], []];

/** 惰性缓存：三策略 × 五指标 per-seed 值，只计算一次（三个 it 共享） */
let cached: { bft: Cols; rr: Cols; central: Cols } | null = null;

function collectRows(): { bft: Cols; rr: Cols; central: Cols } {
  if (cached) return cached;
  const scenario = loadPipelineScenario();
  const bft = emptyCols();
  const rr = emptyCols();
  const central = emptyCols();
  for (const seed of scenario.seeds) {
    const instance = buildInstance(scenario, seed);
    const r = runStrategiesOnInstance(instance);
    const push = (cols: Cols, key: StrategyName): void => {
      const m = r[key];
      cols[0].push(m.makespan);
      cols[1].push(m.commRounds);
      cols[2].push(m.utilization);
      cols[3].push(m.throughput);
      cols[4].push(m.completionRate);
    };
    push(bft, "bft-optimizer");
    push(rr, "round-robin");
    push(central, "centralized");
  }
  cached = { bft, rr, central };
  return cached;
}

describe("调度优化器相对基线（M5–M7）", () => {
  it("M5：相比中心化调度通信轮次下降 ≥30%，且 CI 上界 < 0", () => {
    const { bft, central } = collectRows();
    const rel = pairedRelative(bft[1], central[1], "comm_rounds_vs_centralized", BOOTSTRAP_ITER);
    expect(rel.significant, `配对差值 CI 上界应 < 0（实际变化 ${rel.pct.toFixed(1)}%）`).toBe(true);
    expect(rel.pct, `通信轮次下降应 ≥30%（实际 ${rel.pct.toFixed(1)}%）`).toBeLessThanOrEqual(-30);
  });

  it("M6：相比简单轮询 makespan 下降 ≥20%，且 CI 上界 < 0", () => {
    const { bft, rr } = collectRows();
    const rel = pairedRelative(bft[0], rr[0], "makespan_vs_round_robin", BOOTSTRAP_ITER);
    expect(rel.significant, `配对差值 CI 上界应 < 0（实际变化 ${rel.pct.toFixed(1)}%）`).toBe(true);
    expect(rel.pct, `makespan 下降应 ≥20%（实际 ${rel.pct.toFixed(1)}%）`).toBeLessThanOrEqual(-20);
  });

  it("M7：利用率 ≥ 轮询 +10pp；吞吐量 ≥ 轮询 ×1.2", () => {
    const { bft, rr } = collectRows();
    const bftUtil = bootstrapMeanCi(bft[2], "bft-optimizer:utilization", BOOTSTRAP_ITER);
    const rrUtil = bootstrapMeanCi(rr[2], "round-robin:utilization", BOOTSTRAP_ITER);
    const bftTp = bootstrapMeanCi(bft[3], "bft-optimizer:throughput", BOOTSTRAP_ITER);
    const rrTp = bootstrapMeanCi(rr[3], "round-robin:throughput", BOOTSTRAP_ITER);
    expect(
      bftUtil.mean,
      `利用率 ${(bftUtil.mean * 100).toFixed(1)}% 应 ≥ 轮询 ${(rrUtil.mean * 100).toFixed(1)}% + 10pp`,
    ).toBeGreaterThanOrEqual(rrUtil.mean + 0.1);
    expect(
      bftTp.mean,
      `吞吐量 ${bftTp.mean.toFixed(3)} 应 ≥ 轮询 ${rrTp.mean.toFixed(3)} ×1.2`,
    ).toBeGreaterThanOrEqual(rrTp.mean * 1.2);
  });

  it("全部 seed 完成率 = 100%（M4 附带校验：优化解全覆盖）", () => {
    const { bft } = collectRows();
    for (const c of bft[4]) {
      expect(c).toBe(1);
    }
  });

  it("M5–M7 口径与 comparisonAcceptance 一致（CLI 判断同源）", () => {
    const { bft, rr, central } = collectRows();
    const cell = (arr: number[], key: string): MetricCell => bootstrapMeanCi(arr, key, BOOTSTRAP_ITER);
    const row = (name: StrategyName, cols: Cols): StrategyRow => ({
      strategy: name,
      makespan: cell(cols[0], `${name}:makespan`),
      commRounds: cell(cols[1], `${name}:commRounds`),
      utilization: cell(cols[2], `${name}:utilization`),
      throughput: cell(cols[3], `${name}:throughput`),
      completionRate: cell(cols[4], `${name}:completionRate`),
    });
    const comparison: BenchmarkComparison = {
      scenario: "pipeline",
      seeds: [...loadPipelineScenario().seeds],
      strategies: [row("centralized", central), row("round-robin", rr), row("bft-optimizer", bft)],
      relative: {},
      generatedAt: "",
    };
    const acc = comparisonAcceptance(comparison);
    expect(acc.commRoundsDownPctVsCentral).toBeGreaterThanOrEqual(30);
    expect(acc.makespanDownPctVsRR).toBeGreaterThanOrEqual(20);
    expect(acc.utilizationVsRRpp).toBeGreaterThanOrEqual(10);
    expect(acc.throughputVsRR).toBeGreaterThanOrEqual(1.2);
    expect(acc.completionRate).toBe(1);
  });

  it("流水线场景读取与结构校验覆盖非法输入", () => {
    const base = loadPipelineScenario();
    expect(loadPipelineScenario(defaultScenarioPath()).scenario).toBe(base.scenario);

    const temp = mkdtempSync(path.join(os.tmpdir(), "pipeline-scenario-"));
    try {
      const invalidJson = path.join(temp, "invalid.json");
      writeFileSync(invalidJson, "{", "utf8");
      expect(() => loadPipelineScenario(invalidJson)).toThrow(/解析流水线场景 JSON/);
      expect(() => loadPipelineScenario(path.join(temp, "missing.json"))).toThrow(/读取流水线场景失败/);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }

    const withTemplate = (patch: Partial<typeof base.template>) => ({
      ...base,
      template: { ...base.template, ...patch },
    });
    expect(() => validatePipelineScenario(withTemplate({ taskCount: 39 }))).toThrow(/taskCount/);
    expect(() => validatePipelineScenario(withTemplate({ nodeCount: 7 }))).toThrow(/nodeCount/);
    expect(() => validatePipelineScenario(withTemplate({ layers: 3 }))).toThrow(/layers/);
    expect(() => validatePipelineScenario({ ...base, seeds: base.seeds.slice(0, 9) })).toThrow(/seeds/);
    expect(() => validatePipelineScenario(withTemplate({ resources: ["cpu"] }))).toThrow(/resources/);
    expect(() => buildInstance(base, -1)).toThrow(/seed/);
  });
});
