/** 诊断场景端到端集成（u-e30 V16）：2 差异化场景 + 人工介入降幅口径 + 黄金回归。
 *
 * - 场景 A `swarm-closed-loop`（swarm 三角色闭环）与场景 B `pipeline-inference`
 *   （推理流水线）各 ≥6 用例全绿（设计 §6「≥2 个差异化应用场景端到端」）；
 * - 人工介入降幅 ≥50%：`reduction_pct = 1 − manualSteps/baselineManualSteps ≥ 0.50`；
 * - diag digest 黄金回归：`computeDiagEntries()` 与 `tests/golden/diag-digest.json`
 *   逐条目一致（GOLDEN_UPDATE=1 时显式更新，与 event/recovery 黄金互不影响）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { auditForbidden } from "../../src/distributed/determinism.ts";
import { runDiagnostics } from "../../src/distributed/diagnostics/pipeline.ts";
import type { DiagnosticsReport } from "../../src/distributed/diagnostics/report.ts";
import { computeManualEffort } from "../../src/distributed/diagnostics/report.ts";
import {
  computeDiagEntries,
  defaultDiagGoldenFilePath,
  writeDiagGoldenFile,
} from "../golden/golden-digest.ts";

const SEED = 20260930;
const outDir = mkdtempSync(path.join(os.tmpdir(), "diag-scenarios-"));

afterAll(() => {
  rmSync(outDir, { recursive: true, force: true });
});

/** 按场景过滤进化后矩阵用例，返回该场景用例数 / 全绿数 */
function scenarioStats(report: DiagnosticsReport, scenario: string): { total: number; passed: number } {
  const cases = report.cases.filter((c) => c.scenario === scenario);
  const passed = cases.filter((c) => c.accuracy.attributionAccuracy === 1).length;
  return { total: cases.length, passed };
}

describe("诊断场景端到端（u-e30 V16）", () => {
  it("场景 A/B 各 ≥6 用例且自进化后全绿（设计 §6 两场景端到端）", () => {
    const report = runDiagnostics({ seeds: [SEED], outDir: path.join(outDir, "matrix") });
    // 12 用例 × 5 variant，场景 A/B 各 6 用例 → 各 30 组合
    const a = scenarioStats(report, "swarm-closed-loop");
    const b = scenarioStats(report, "pipeline-inference");
    expect(a.total).toBeGreaterThanOrEqual(6);
    expect(b.total).toBeGreaterThanOrEqual(6);
    expect(a.total).toBe(30);
    expect(b.total).toBe(30);
    // 各场景全部用例归因正确（差异化场景均收敛 100%）
    expect(a.passed, "场景 A 全绿").toBe(a.total);
    expect(b.passed, "场景 B 全绿").toBe(b.total);
    expect(report.passed).toBe(report.total);
  });

  it("人工介入降幅 ≥50%：reductionPct 口径由 report.ts 纯函数按真实计数计算", () => {
    const report = runDiagnostics({ seeds: [SEED], outDir: path.join(outDir, "effort") });
    expect(report.manualEffort.reductionPct).toBeGreaterThanOrEqual(0.5);
    // 字段形状：baseline = span 数×2（>0），manualSteps 非负，reductionPct 落在 [0,1]
    expect(report.manualEffort.baselineManualSteps).toBeGreaterThan(0);
    expect(report.manualEffort.manualSteps).toBeGreaterThanOrEqual(0);
    expect(report.manualEffort.reductionPct).toBeLessThanOrEqual(1);
    for (const c of report.cases) {
      expect(c.manualEffort.baselineManualSteps).toBeGreaterThan(0);
      expect(c.manualEffort.manualSteps).toBeGreaterThanOrEqual(0);
      expect(c.manualEffort.reductionPct).toBeGreaterThanOrEqual(0);
      expect(c.manualEffort.reductionPct).toBeLessThanOrEqual(1);
    }
    // 口径复核：baseline = span 数×2（与纯函数一致；纯函数单测见 diag-report.test）
    const m = computeManualEffort({ spanCount: 34, anomalyCount: 2, missedCount: 1, lowConfidenceRootCauses: 1 });
    expect(m.baselineManualSteps).toBe(68);
  });

  it("黄金回归：computeDiagEntries() 与 diag-digest.json 逐条目一致（V02 已建条目）", () => {
    const entries = computeDiagEntries();
    const file = defaultDiagGoldenFilePath();
    if (!existsSync(file)) {
      writeDiagGoldenFile(file);
      return;
    }
    if (process.env.GOLDEN_UPDATE === "1") {
      writeDiagGoldenFile(file);
      return;
    }
    const golden = JSON.parse(readFileSync(file, "utf8")) as { entries: Array<{ name: string; digest: string }> };
    const byName = new Map(golden.entries.map((e) => [e.name, e.digest]));
    expect(byName.size).toBeGreaterThanOrEqual(2);
    for (const e of entries) {
      expect(byName.get(e.name), `黄金条目 ${e.name} 回归（若为有意变更，请 GOLDEN_UPDATE=1 npm run golden 更新）`).toBe(e.digest);
    }
  });

  it("冻结检查：黄金摘要与诊断流程全程不触碰真实时钟 / 全局随机源", () => {
    const audit = auditForbidden(() => {
      computeDiagEntries();
      runDiagnostics({ seeds: [SEED], outDir: path.join(outDir, "audit") });
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });

  it("黄金摘要确定性：同 seed 两次计算逐位一致", () => {
    expect(computeDiagEntries()).toEqual(computeDiagEntries());
  });
});
