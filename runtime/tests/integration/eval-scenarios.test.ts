/** 评测场景端到端集成（u-e31 W16）：2 差异化场景 + 人工介入降幅 + 2×2 漂移矩阵 + 黄金回归。
 *
 * - 场景 A `swarm-closed-loop` 与场景 B `pipeline-inference` 各 ≥6 用例全绿
 *   （设计 §6「≥2 个差异化应用场景端到端」）；
 * - 人工介入降幅 ≥50%：`manual_effort.reduction_pct = 1 − manual_steps/baseline_manual_steps ≥ 0.50`；
 * - 2×2 漂移矩阵：accuracy ≥0.85 / FP ≤0.15，DRIFT_FIXTURES 每组合 ≥2 正例 + ≥1 反例；
 * - eval digest 黄金回归：`computeEvalEntries()`（3 条：agents/library/run）与
 *   `tests/golden/eval-digest.json` 逐条目一致（GOLDEN_UPDATE=1 时显式更新）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { auditForbidden } from "../../src/distributed/determinism.ts";
import { runEvalSuite, evalDriftRun, EVAL_RUN_SEED } from "../../src/distributed/evaluation/runner.ts";
import { DRIFT_FIXTURES, DriftDetector } from "../../src/distributed/evaluation/drift.ts";
import type { EvalReportJson } from "../../src/distributed/evaluation/report.ts";
import {
  computeEvalEntries,
  defaultEvalGoldenFilePath,
  writeEvalGoldenFile,
} from "../golden/golden-digest.ts";

const SEED = EVAL_RUN_SEED;
const tmpDir = mkdtempSync(path.join(os.tmpdir(), "eval-int-"));

/** 报告运行（outDir 定向临时目录，避免污染仓库 reports/） */
function runReport(): EvalReportJson {
  return runEvalSuite({ seed: SEED, outDir: path.join(tmpDir, "run") });
}

/** 按场景统计进化后套件用例数与全绿数 */
function scenarioStats(report: EvalReportJson, scenario: string): { total: number; passed: number } {
  const cases = report.cases.filter((c) => c.scenario === scenario);
  return { total: cases.length, passed: cases.filter((c) => c.passed).length };
}

describe("评测场景端到端（u-e31 W16）", () => {
  it("场景 A/B 各 ≥6 用例且进化后全绿（两场景端到端收敛）", () => {
    const report = runReport();
    const a = scenarioStats(report, "swarm-closed-loop");
    const b = scenarioStats(report, "pipeline-inference");
    expect(a.total).toBeGreaterThanOrEqual(6);
    expect(b.total).toBeGreaterThanOrEqual(6);
    expect(report.cases.length).toBeGreaterThanOrEqual(12);
    // 各场景全部用例通过（差异化场景均收敛）
    expect(a.passed, "场景 A 全绿").toBe(a.total);
    expect(b.passed, "场景 B 全绿").toBe(b.total);
    const passed = report.cases.filter((c) => c.passed).length;
    expect(passed).toBe(report.cases.length);
  });

  it("人工介入降幅 ≥50%：reduction_pct 由 report.ts 纯函数按真实计数计算", () => {
    const report = runReport();
    const me = report.manual_effort;
    expect(me.reduction_pct).toBeGreaterThanOrEqual(0.5);
    // 口径形状：baseline = 全库 query 数（>0），manual_steps 非负，reduction_pct ∈ [0,1]
    expect(me.baseline_manual_steps).toBeGreaterThan(0);
    expect(me.manual_steps).toBeGreaterThanOrEqual(0);
    expect(me.reduction_pct).toBeLessThanOrEqual(1);
  });

  it("2×2 漂移矩阵：accuracy ≥0.85 / FP ≤0.15，DRIFT_FIXTURES 组合覆盖可核对", () => {
    // 报告内置 drift 段（与 runEvalSuite 内 DriftDetector 同源）达标
    const report = runReport();
    expect(report.drift.accuracy).toBeGreaterThanOrEqual(0.85);
    expect(report.drift.false_positive_rate).toBeLessThanOrEqual(0.15);
    // 独立 drift 矩阵入口（cluster.drift_run 数据源）同口径
    const drift = evalDriftRun({ seed: SEED }).drift;
    expect(drift.accuracy).toBe(report.drift.accuracy);
    expect(drift.items.length).toBe(DRIFT_FIXTURES.length);
    // 2×2 组合覆盖：每个非参考组合 ≥2 正例 + ≥1 反例，参考组合反例 ≥1
    const byCombo = new Map<string, { pos: number; neg: number }>();
    for (const f of DRIFT_FIXTURES) {
      const key = `${f.modelTier}:${f.frameworkTier}`;
      const rec = byCombo.get(key) ?? { pos: 0, neg: 0 };
      if (f.driftKind === "none") rec.neg += 1;
      else rec.pos += 1;
      byCombo.set(key, rec);
    }
    expect(byCombo.size).toBe(4);
    for (const [combo, rec] of byCombo) {
      expect(rec.neg, `组合 ${combo} 反例 ≥1`).toBeGreaterThanOrEqual(1);
      if (combo !== "model-a:framework-x") {
        expect(rec.pos, `非参考组合 ${combo} 正例 ≥2`).toBeGreaterThanOrEqual(2);
      }
    }
  });

  it("黄金回归：computeEvalEntries()（3 条）与 eval-digest.json 逐条目一致", () => {
    const entries = computeEvalEntries();
    expect(entries.length).toBe(3);
    const file = defaultEvalGoldenFilePath();
    if (!existsSync(file)) {
      writeEvalGoldenFile(file);
      return;
    }
    if (process.env.GOLDEN_UPDATE === "1") {
      writeEvalGoldenFile(file);
      return;
    }
    const golden = JSON.parse(readFileSync(file, "utf8")) as { entries: Array<{ name: string; digest: string }> };
    const byName = new Map(golden.entries.map((e) => [e.name, e.digest]));
    for (const e of entries) {
      expect(byName.get(e.name), `黄金条目 ${e.name} 回归（若为有意变更，请 GOLDEN_UPDATE=1 npm run golden 更新）`).toBe(e.digest);
    }
  });

  it("冻结检查：黄金摘要与评测流程全程不触碰真实时钟 / 全局随机源", () => {
    const audit = auditForbidden(() => {
      computeEvalEntries();
      runEvalSuite({ seed: SEED, outDir: path.join(tmpDir, "audit") });
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });

  it("确定性：同 seed 两次 runEvalSuite / 黄金摘要逐位一致", () => {
    const a = runReport();
    const b = runReport();
    expect(a).toEqual(b);
    expect(computeEvalEntries()).toEqual(computeEvalEntries());
  });
});

// 清理临时目录（运行期不触碰真实时钟，仅 afterAll 清理）
import { afterAll } from "vitest";
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});
