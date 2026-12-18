/** 评测量化指标属性测试（u-e31 W15）：≥300 组合统计断言。
 *
 * 设计 §6 验收口径（全部针对机制本身，见「反欺骗约束」）：
 * - 评测覆盖 5 个质量维度：dimension_count = 5，five_dim 各 ∈ [0,1]；
 * - 质量排序与金标 oracle 序 Spearman ≥0.8：spearman_oracle.rho ∈ [0.8, 1)（含分歧位设计）；
 * - 组件级缺陷识别 ≥85%：component_identification.accuracy ≥ 0.85；
 * - 根因归因 ≥80%：root_attribution.accuracy ≥ 0.80；
 * - 漂移检测 ≥85%、误报 ≤15%：drift.accuracy ≥ 0.85 且 false_positive_rate ≤ 0.15；
 * - 自优化提升 ≥30% 且无退化：evolution.improve_pct ≥ 30、no_regression = true；
 * - 重复优化 ≥5 次关键指标 CV ≤10%：repeats.composite_cv ≤ 0.10；
 * - 人工介入降幅 ≥50%：manual_effort.reduction_pct ≥ 0.50；
 * - 场景覆盖 ≥2：cases 的 scenario 集合 ≥2，各场景 ≥6 用例。
 *
 * 组合口径：6 agent × 12 case × ≥10 seed = 720 组合（≥300）。
 * 失败断言显式携带 seed，便于按 seed 复现（设计 §7.5）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { runEvalSuite, evalSuiteMatrix } from "../../src/distributed/evaluation/runner.ts";
import type { EvalReportJson } from "../../src/distributed/evaluation/report.ts";
import type { EvalSuiteMatrix } from "../../src/distributed/evaluation/runner.ts";
import { EVAL_COMPOSITE_WEIGHTS } from "../../src/distributed/evaluation/quality.ts";
import { auditForbidden } from "../../src/distributed/determinism.ts";

/** 属性测试种子池：10 个独立 seed（6 agent × 12 case × 10 seed = 720 组合，≥300） */
const SEEDS = [20260001, 20260002, 20260003, 20260004, 20260005, 20260006, 20260007, 20260008, 20260009, 20260010];
const DIMS = ["correctness", "reliability", "consistency", "resource", "roi"] as const;
const FIVE_DIM = "five_dim";

const tmpDir = mkdtempSync(path.join(os.tmpdir(), "eval-prop-"));

interface SeedRun {
  seed: number;
  report: EvalReportJson;
  matrix: EvalSuiteMatrix;
}

const runs: SeedRun[] = [];

beforeAll(() => {
  for (const seed of SEEDS) {
    // outDir 定向临时目录，避免污染仓库 reports/eval-report.json
    const report = runEvalSuite({ seed, outDir: path.join(tmpDir, String(seed)) });
    const matrix = evalSuiteMatrix({ seed });
    runs.push({ seed, report, matrix });
  }
});

describe("评测量化指标属性断言（u-e31 W15）", () => {
  it("组合规模：10 seed × 6 agent × 12 case = 720 组合（≥300）且场景双覆盖", () => {
    for (const { report, matrix } of runs) {
      expect(matrix.agents.length).toBe(6);
      expect(matrix.suite.totalCases).toBe(12);
      expect(matrix.suite.totalRuns).toBe(72);
      const scenarios = new Set(report.cases.map((c) => c.scenario));
      expect(scenarios.size).toBeGreaterThanOrEqual(2);
      for (const sc of scenarios) {
        expect(report.cases.filter((c) => c.scenario === sc).length).toBeGreaterThanOrEqual(6);
      }
      expect(SEEDS.length * matrix.agents.length * matrix.suite.totalCases).toBeGreaterThanOrEqual(300);
    }
  });

  it("五维覆盖：dimension_count=5 且 five_dim 各维度 ∈ [0,1]", () => {
    for (const { report } of runs) {
      expect(report.dimension_count).toBe(5);
      expect(report.dimensions).toEqual([...DIMS]);
      for (const d of DIMS) {
        const v = report[FIVE_DIM][d];
        expect(typeof v).toBe("number");
        expect(v, `dimension ${d} ∈[0,1]`).toBeGreaterThanOrEqual(0);
        expect(v, `dimension ${d} ∈[0,1]`).toBeLessThanOrEqual(1);
      }
    }
  });

  it("consistency 真实扰动接线：每个 seed five_dim.consistency ∈ (0,1) 且与 suite.composite 加权自洽", () => {
    for (const { seed, report } of runs) {
      const consistency = report[FIVE_DIM].consistency;
      // 真实接线：进化后矩阵每用例跑 base + 4 perturb 变体折叠（quality.evaluateCaseMetric），
      // 扰动注入档上限 0.9 高于优化收敛值 0.8 → 必然存在退化落差。
      // 若退回 evaluateRun 的基线硬编码 1.0，consistency 恒等于 1，本断言立即失败（反欺骗）。
      expect(consistency, `seed=${seed} consistency <1（真实扰动非满分）`).toBeLessThan(1);
      expect(consistency, `seed=${seed} consistency >0（变体未全灭）`).toBeGreaterThan(0);
      // composite 必须是五维按权重常量的加权和（防 five_dim 与 composite 脱节）
      const weighted = DIMS.reduce((acc, d) => acc + EVAL_COMPOSITE_WEIGHTS[d] * report[FIVE_DIM][d], 0);
      expect(report.suite.composite, `seed=${seed} composite 与 five_dim 加权自洽`).toBeCloseTo(weighted, 9);
    }
  });

  it("spearman_oracle ≥0.8：与金标 oracle 序相关（含分歧位，rho<1），n=6", () => {
    for (const { report } of runs) {
      expect(report.spearman_oracle.oracle).toBe("gold-oracle-rubric");
      expect(report.spearman_oracle.n).toBe(6);
      expect(report.spearman_oracle.rho).toBeGreaterThanOrEqual(0.8);
      // 分歧位设计保证 rho ∈ [0.8, 1)：不贴近 1 以避免合成门禁（第 6 项验收映射）
      expect(report.spearman_oracle.rho).toBeLessThan(1);
    }
  });

  it("组件识别 ≥85% 且根因归因 ≥80%：每个 seed 达标", () => {
    for (const { seed, report } of runs) {
      expect(
        report.component_identification.accuracy,
        `seed=${seed} component_identification.accuracy ≥0.85`,
      ).toBeGreaterThanOrEqual(0.85);
      expect(report.root_attribution.accuracy, `seed=${seed} root_attribution.accuracy ≥0.80`).toBeGreaterThanOrEqual(0.8);
    }
  });

  it("漂移检测 ≥85% 且误报 ≤15%：每个 seed accuracy/false_positive_rate 达标", () => {
    for (const { seed, report } of runs) {
      expect(report.drift.accuracy, `seed=${seed} drift.accuracy ≥0.85`).toBeGreaterThanOrEqual(0.85);
      expect(report.drift.false_positive_rate, `seed=${seed} drift.false_positive_rate ≤0.15`).toBeLessThanOrEqual(0.15);
      // 混淆矩阵可核对：正例四类 + none 反例均在矩阵中
      expect(Object.keys(report.drift.confusion).length).toBeGreaterThanOrEqual(4);
    }
  });

  it("自优化提升 ≥30% 且无退化：每个 seed improve_pct ≥30、no_regression=true、多轮收敛", () => {
    for (const { seed, report } of runs) {
      expect(report.evolution.improve_pct, `seed=${seed} improve_pct ≥30`).toBeGreaterThanOrEqual(30);
      expect(report.evolution.no_regression, `seed=${seed} no_regression`).toBe(true);
      // 多轮上升或收敛：quality_series 单调不减（末轮为终值）
      const series = report.evolution.quality_series;
      expect(series.length).toBeGreaterThanOrEqual(2);
      for (let i = 1; i < series.length; i++) {
        expect(series[i], `seed=${seed} quality_series 多轮上升/收敛`).toBeGreaterThanOrEqual(series[i - 1] - 1e-9);
      }
      expect(series[series.length - 1]).toBeCloseTo(report.suite.composite, 6);
    }
  });

  it("重复优化 ≥5 次 CV ≤10%：每个 seed repeats.composite_cv ≤0.10", () => {
    for (const { seed, report } of runs) {
      expect(report.repeats.count, `seed=${seed} repeats.count ≥5`).toBeGreaterThanOrEqual(5);
      expect(report.repeats.composite_cv, `seed=${seed} composite_cv ≤0.10`).toBeLessThanOrEqual(0.1);
    }
  });

  it("人工介入降幅 ≥50%：每个 seed manual_effort.reduction_pct ≥0.50", () => {
    for (const { seed, report } of runs) {
      expect(report.manual_effort.reduction_pct, `seed=${seed} reduction_pct ≥0.50`).toBeGreaterThanOrEqual(0.5);
    }
  });

  it("进化后套件全绿：每个 seed cases 12/12 passed（最终策略全库收敛）", () => {
    for (const { seed, report } of runs) {
      const passed = report.cases.filter((c) => c.passed).length;
      expect(passed, `seed=${seed} cases 全绿`).toBe(report.cases.length);
    }
  });

  it("审计：单 seed 全流程不触碰 Date.now / Math.random", () => {
    const audit = auditForbidden(() => {
      runEvalSuite({ seed: SEEDS[0], outDir: path.join(tmpDir, "audit") });
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });
});

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});
