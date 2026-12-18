/** 评测报告组装 + runEvalSuite 集成单测（u-e31 W12/W13）。
 *
 *  - W12：纯函数（improvePct/cv/noRegression/reductionPct/goldOracleScore/spearman_oracle）
 *    口径 + assembleEvalReport/toEvalReportJson 字段完整性 + snake_case 落盘形态；
 *  - W13：runEvalSuite 全链路（冷启动矩阵 + 归因/漂移 + 优化闭环 + 进化后矩阵）——
 *    同 seed 两次产出一致、落盘 eval-report.json、snake_case 键完整、量化指标达标
 *    （improvePct≥30 / noRegression / cv≤10% / spearman≥0.8 / drift acc≥0.85 & fp≤0.15 /
 *    component≥0.85 / root≥0.8 / reduction≥0.5）。
 */

import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../../src/config.ts";
import { auditForbidden } from "../../src/distributed/determinism.ts";
import { buildEvaluableAgents } from "../../src/distributed/evaluation/agent-model.ts";
import {
  assembleEvalReport,
  checkNoRegression,
  computeCv,
  computeImprovePct,
  computeManualEffort,
  computeSpearmanOracle,
  deterministicEvalGeneratedAt,
  goldOracleScore,
  toEvalReportJson,
} from "../../src/distributed/evaluation/report.ts";
import type { EvalReportInput } from "../../src/distributed/evaluation/report.ts";
import { runEvalSuite } from "../../src/distributed/evaluation/runner.ts";

const SEED = 20261007;

/** 结构完整的假输入（组装/落盘形态测试用） */
function fakeInput(): EvalReportInput {
  return {
    seed: SEED,
    scenario: "swarm-closed-loop+pipeline-inference",
    suite: { totalCases: 12, totalRuns: 12, composite: 0.8326 },
    fiveDim: { correctness: 1, reliability: 1, consistency: 1, resource: 0.6667, roi: 0.413 },
    cases: [
      { caseId: "evalcase:swarm-closed-loop:0", scenario: "swarm-closed-loop", kind: "clean", passed: true, composite: 0.9 },
      { caseId: "evalcase:pipeline-inference:3", scenario: "pipeline-inference", kind: "defective", passed: true, composite: 0.85 },
    ],
    attribution: [{ ref: "skill:recipe-weights", layer: "skill", delta: 0.54, share: 0.6 }],
    componentIdentificationAccuracy: 1,
    rootAttributionAccuracy: 1,
    drift: { total: 28, accuracy: 1, falsePositiveRate: 0, confusion: { defective: { defective: 8 } } },
    evolution: { rounds: 4, qualitySeries: [0.498, 0.6305, 0.7181, 0.8326], improvePct: 67.18, cv: 0, noRegression: true },
    repeats: { count: 5, compositeCv: 0 },
    manualEffort: { baselineManualSteps: 36, manualSteps: 0, reductionPct: 1 },
    spearmanOracle: { rho: 0.8117, n: 6, oracle: "gold-oracle-rubric" },
  };
}

describe("report 纯函数（u-e31 W12）", () => {
  it("computeImprovePct：(evolved−cold)/cold×100；cold≤0 → 0；非法输入抛错", () => {
    expect(computeImprovePct(0.5, 0.8)).toBeCloseTo(60, 6);
    expect(computeImprovePct(0.498, 0.8326)).toBeCloseTo(67.189, 2);
    expect(computeImprovePct(0, 0.5)).toBe(0);
    expect(() => computeImprovePct(Number.NaN, 0.5)).toThrow(/有限数/);
  });

  it("computeCv：一致序列 → 0；空/均值 0 → 0；有离差 → std/mean", () => {
    expect(computeCv([0.8, 0.8, 0.8])).toBe(0);
    expect(computeCv([])).toBe(0);
    expect(computeCv([0, 0])).toBe(0);
    const cv = computeCv([1, 2]);
    expect(cv).toBeCloseTo((0.5 / 1.5), 6); // std=0.5 mean=1.5
  });

  it("checkNoRegression：每轮 ≥ 上轮 − tolerance；违规返回 false；非法 tolerance 抛错", () => {
    expect(checkNoRegression([0.5, 0.6, 0.58], 0.03)).toBe(true); // 0.58 ≥ 0.6−0.03
    expect(checkNoRegression([0.5, 0.6, 0.56], 0.03)).toBe(false); // 0.56 < 0.57
    expect(checkNoRegression([], 0.03)).toBe(true);
    expect(() => checkNoRegression([0.5], -0.01)).toThrow(/tolerance 形如非负数/);
  });

  it("computeManualEffort：manual = 未归因 + 漂移误判 + 低质量用例；reduction = 1 − manual/baseline", () => {
    const m = computeManualEffort({ baselineManualSteps: 36, unattributedDefects: 2, driftMisclassified: 5, lowQualityCases: 3 });
    expect(m.manualSteps).toBe(10);
    expect(m.reductionPct).toBeCloseTo(1 - 10 / 36, 6);
    expect(computeManualEffort({ baselineManualSteps: 0, unattributedDefects: 1, driftMisclassified: 1, lowQualityCases: 1 }).reductionPct).toBe(0);
    expect(() => computeManualEffort({ baselineManualSteps: -1, unattributedDefects: 0, driftMisclassified: 0, lowQualityCases: 0 })).toThrow(/非负整数/);
  });

  it("deterministicEvalGeneratedAt：同输入两次相同、seed 不同不同、不含真实时间", () => {
    const a = deterministicEvalGeneratedAt(SEED, "swarm-closed-loop+pipeline-inference");
    expect(a).toBe(deterministicEvalGeneratedAt(SEED, "swarm-closed-loop+pipeline-inference"));
    expect(a).toMatch(/^eval:/);
    expect(a).not.toBe(deterministicEvalGeneratedAt(SEED + 1, "swarm-closed-loop+pipeline-inference"));
  });

  it("goldOracleScore：按声明特征（tunables 均值 / 模型档 / 框架档）确定性打分", () => {
    const pool = buildEvaluableAgents(SEED);
    const scout = pool.find((a) => a.id === "evalagent:swarm-closed-loop:0");
    expect(scout).toBeDefined();
    if (scout === undefined) return;
    // scout：全 0.5 → 6×0.5 + 2×1.0 + 1×1.0 = 6.0
    expect(goldOracleScore(scout)).toBeCloseTo(6.0, 6);
    const coordinator = pool.find((a) => a.id === "evalagent:pipeline-inference:2");
    expect(coordinator).toBeDefined();
    if (coordinator === undefined) return;
    // coordinator：avg(0.46) model-a×fy → 6×0.46 + 2 + 0.9 = 5.66
    expect(goldOracleScore(coordinator)).toBeCloseTo(5.66, 6);
    // 确定性 & 非法输入
    expect(goldOracleScore(scout)).toBe(goldOracleScore(scout));
    expect(() => goldOracleScore(null as unknown as ReturnType<typeof buildEvaluableAgents>[number])).toThrow(/EvaluableAgent/);
  });

  it("computeSpearmanOracle：≥6 候选实测复合序 vs GOLD_ORACLE 序，rho∈(0,1)；参数校验", () => {
    const pool = buildEvaluableAgents(SEED);
    // 实测复合质量（与 pool 同序；含 s0/p0 平局 → 带平局 Spearman 仍有限）
    const measured = [0.498, 0.4325, 0.4116, 0.498, 0.3783, 0.3463];
    const r = computeSpearmanOracle(pool, measured);
    expect(r.n).toBe(6);
    expect(r.oracle).toBe("gold-oracle-rubric");
    expect(Number.isFinite(r.rho)).toBe(true);
    expect(r.rho).toBeGreaterThan(0);
    expect(r.rho).toBeLessThanOrEqual(1);
    expect(() => computeSpearmanOracle([pool[0]], [0.5])).toThrow(/≥2 候选/);
    expect(() => computeSpearmanOracle(pool, [0.5])).toThrow(/等长/);
  });
});

describe("组装与 snake_case 落盘形态（u-e31 W12）", () => {
  it("assembleEvalReport + toEvalReportJson：字段齐全、键为 snake_case、dimension_count=5", () => {
    const report = assembleEvalReport(fakeInput());
    const json = toEvalReportJson(report);

    expect(json.scenario).toBe("swarm-closed-loop+pipeline-inference");
    expect(json.seed).toBe(SEED);
    expect(json.generated_at).toMatch(/^eval:/);
    expect(json.dimension_count).toBe(5);
    expect(json.dimensions).toEqual(["correctness", "reliability", "consistency", "resource", "roi"]);
    expect(json.suite).toEqual({ total_cases: 12, total_runs: 12, composite: 0.8326 });
    expect(json.spearman_oracle.oracle).toBe("gold-oracle-rubric");
    expect(json.evolution.quality_series).toEqual([0.498, 0.6305, 0.7181, 0.8326]);
    expect(json.repeats).toEqual({ count: 5, composite_cv: 0 });
    expect(json.manual_effort).toEqual({ baseline_manual_steps: 36, manual_steps: 0, reduction_pct: 1 });
    expect(json.cases[0]).toEqual({
      case_id: "evalcase:swarm-closed-loop:0",
      scenario: "swarm-closed-loop",
      kind: "clean",
      passed: true,
      composite: 0.9,
    });
    // 必需键集合完整
    for (const key of [
      "scenario",
      "generated_at",
      "seed",
      "dimension_count",
      "dimensions",
      "suite",
      "five_dim",
      "spearman_oracle",
      "attribution",
      "component_identification",
      "root_attribution",
      "drift",
      "evolution",
      "repeats",
      "manual_effort",
      "cases",
    ]) {
      expect(json, `缺失键 ${key}`).toHaveProperty(key);
    }
  });

  it("toEvalReportJson 校验：非 EvalReport 输入抛错", () => {
    expect(() => toEvalReportJson(null as unknown as ReturnType<typeof assembleEvalReport>)).toThrow(/EvalReport/);
    expect(() => assembleEvalReport(undefined as unknown as EvalReportInput)).toThrow(/EvalReportInput/);
  });
});

describe("runEvalSuite 集成（u-e31 W13）", () => {
  it("全链路产出：snake_case 键完整；量化指标达标（进化/漂移/识别/降幅）", () => {
    const json = runEvalSuite({});
    expect(json.suite.total_cases).toBe(12);
    expect(json.suite.total_runs).toBe(12);
    expect(json.dimension_count).toBe(5);
    expect(json.drift.total).toBeGreaterThanOrEqual(16);
    // 优化闭环：提升 ≥30% / 无退化 / 收敛轮数有限 / 重复优化 cv≤10%（repeatSeeds≥5）
    expect(json.evolution.improve_pct).toBeGreaterThanOrEqual(30);
    expect(json.evolution.no_regression).toBe(true);
    expect(json.evolution.rounds).toBeLessThanOrEqual(10);
    expect(json.evolution.cv).toBeLessThanOrEqual(0.1);
    expect(json.repeats.count).toBeGreaterThanOrEqual(5);
    expect(json.repeats.composite_cv).toBeLessThanOrEqual(0.1);
    // 质量排序与金标 oracle：rho ≥0.8（口径标注 gold-oracle-rubric）
    expect(json.spearman_oracle.rho).toBeGreaterThanOrEqual(0.8);
    expect(json.spearman_oracle.oracle).toBe("gold-oracle-rubric");
    // 漂移矩阵：accuracy≥0.85、false_positive_rate≤0.15
    expect(json.drift.accuracy).toBeGreaterThanOrEqual(0.85);
    expect(json.drift.false_positive_rate).toBeLessThanOrEqual(0.15);
    // 组件级识别 ≥85% / 根因归因 ≥80%（参考 agent seeded 用例）
    expect(json.component_identification.accuracy).toBeGreaterThanOrEqual(0.85);
    expect(json.root_attribution.accuracy).toBeGreaterThanOrEqual(0.8);
    // consistency 真实扰动接线（QA P2）：进化后 five_dim 由 base+4 变体折叠，非硬编码满分
    expect(json.five_dim.consistency, "five_dim.consistency <1（真实扰动退化余量）").toBeLessThan(1);
    expect(json.five_dim.consistency, "five_dim.consistency >0（变体未全灭）").toBeGreaterThan(0);
    // 人工介入降幅 ≥50%
    expect(json.manual_effort.reduction_pct).toBeGreaterThanOrEqual(0.5);
    expect(json.manual_effort.baseline_manual_steps).toBeGreaterThan(0);
    // 落盘 eval-report.json
    const out = path.join(loadConfig().repoRoot, "runtime", "reports", "eval-report.json");
    expect(existsSync(out)).toBe(true);
  });

  it("确定性：同 seed 两次 runEvalSuite 逐字段一致", () => {
    const a = runEvalSuite({});
    const b = runEvalSuite({});
    expect(a).toEqual(b);
  });

  it("审计：runEvalSuite 全程不触碰 Date.now / Math.random；非法参数抛中文错误", () => {
    const audit = auditForbidden(() => {
      runEvalSuite({});
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
    expect(() => runEvalSuite({ seed: -1 })).toThrow(/seed 形如非负整数/);
    expect(() => runEvalSuite({ rounds: 0 })).toThrow(/rounds 形如正整数/);
  });
});
