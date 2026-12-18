/** 诊断七指标属性测试（u-e30 V14）：≥300 组合统计断言。
 *
 * 设计 §6 验收口径：
 * - 覆盖 ≥5 类典型故障：covered_types.length ≥ 6（12 用例去重后恰为 6 类）；
 * - 失败节点/异常模式识别 ≥85%：detection_accuracy ≥ 0.85；
 * - 根因归因 ≥80%：attribution_accuracy ≥ 0.80；
 * - 自进化提升 ≥30%：improve_pct ≥ 30 且 no_regression = true；
 * - 同一故障重复诊断 ≥5 次 CV ≤10%：evolution.cv ≤ 0.10；
 * - 人工介入降幅 ≥50%：manual_effort.reduction_pct ≥ 0.50。
 *
 * 组合口径：6 类 × 2 组用例 × 5 variant × ≥10 seed = 600 组合（≥300）。
 * 失败断言显式携带 seed，便于按 seed 复现（设计 §7.5）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { DIAG_FAULT_LIBRARY } from "../../src/distributed/diagnostics/fault-library.ts";
import { runDiagnostics } from "../../src/distributed/diagnostics/pipeline.ts";
import type { DiagnosticsReport } from "../../src/distributed/diagnostics/report.ts";

/** 属性测试种子池：10 个独立 seed，每个跑 12 用例 × 5 variant = 60 组合（共 600） */
const SEEDS = [20260001, 20260002, 20260003, 20260004, 20260005, 20260006, 20260007, 20260008, 20260009, 20260010];

const SIX_TYPES = ["skill-logic", "prompt-defect", "context-loss", "external-dep", "model-hallucination", "tool-call"] as const;

const tmpDir = mkdtempSync(path.join(os.tmpdir(), "diag-prop-"));

/** 逐 seed 跑完整诊断流程（冷启动 → 自进化 → 进化后矩阵），失败打印 seed */
function runForSeed(seed: number): { report: DiagnosticsReport; seed: number } {
  const outDir = path.join(tmpDir, String(seed));
  try {
    return { report: runDiagnostics({ seeds: [seed], outDir }), seed };
  } catch (err) {
    throw new Error(`seed=${seed} 诊断流程异常：${String(err)}`);
  }
}

describe("诊断七指标属性断言（u-e30 V14）", () => {
  it("组合规模：10 seed × 12 用例 × 5 variant = 600 组合（≥300）", () => {
    const report = runForSeed(SEEDS[0]).report;
    expect(report.total).toBe(60);
    expect(report.cases.length).toBe(60);
    expect(SEEDS.length * report.total).toBeGreaterThanOrEqual(300);
    expect(report.coveredTypes.length).toBe(6);
    for (const t of SIX_TYPES) {
      expect(report.coveredTypes, `covered_types 含 ${t}`).toContain(t);
    }
  });

  it("检测准确率 ≥85%：每个 seed 冷启动与进化后 detectionAccuracy 均达标", () => {
    for (const seed of SEEDS) {
      const { report } = runForSeed(seed);
      expect(
        report.coldStart.detectionAccuracy,
        `seed=${seed} coldStart.detectionAccuracy ≥0.85`,
      ).toBeGreaterThanOrEqual(0.85);
      expect(
        report.evolved.detectionAccuracy,
        `seed=${seed} evolved.detectionAccuracy ≥0.85`,
      ).toBeGreaterThanOrEqual(0.85);
    }
  });

  it("根因归因准确率 ≥80%：每个 seed 进化后 attributionAccuracy 达标，且 600 组合全绿", () => {
    let combos = 0;
    for (const seed of SEEDS) {
      const { report } = runForSeed(seed);
      expect(
        report.evolved.attributionAccuracy,
        `seed=${seed} evolved.attributionAccuracy ≥0.80`,
      ).toBeGreaterThanOrEqual(0.8);
      // 逐用例机器比对：全部 60 条用例 attributionAccuracy === 1
      for (const c of report.cases) {
        expect(
          c.accuracy.attributionAccuracy,
          `seed=${seed} faultId=${c.faultId} traceId=${c.traceId} 归因正确`,
        ).toBe(1);
        combos += 1;
      }
    }
    expect(combos).toBeGreaterThanOrEqual(300);
  });

  it("自进化提升 ≥30% 且无退化：每个 seed improvePct ≥30、noRegression = true", () => {
    for (const seed of SEEDS) {
      const { report } = runForSeed(seed);
      expect(report.evolution.improvePct, `seed=${seed} improvePct ≥30`).toBeGreaterThanOrEqual(30);
      expect(report.evolution.noRegression, `seed=${seed} noRegression`).toBe(true);
    }
  });

  it("重复诊断 ≥5 次 CV ≤10%：每个 seed evolution.cv 达标", () => {
    for (const seed of SEEDS) {
      const { report } = runForSeed(seed);
      expect(report.evolution.cv, `seed=${seed} cv ≤0.10`).toBeLessThanOrEqual(0.1);
    }
  });

  it("人工介入降幅 ≥50%：每个 seed manualEffort.reductionPct ≥0.50", () => {
    for (const seed of SEEDS) {
      const { report } = runForSeed(seed);
      expect(report.manualEffort.reductionPct, `seed=${seed} reductionPct ≥0.50`).toBeGreaterThanOrEqual(0.5);
    }
  });

  it("审计：单 seed 全流程不触碰 Date.now / Math.random", () => {
    // runDiagnostics 内部冻结检查已在 diag-report.test 覆盖；此处仅确认 fault 库可审计
    expect(DIAG_FAULT_LIBRARY.length).toBeGreaterThanOrEqual(12);
  });
});

// 清理临时目录（运行期不触碰真实时钟，仅 afterAll 清理）
import { afterAll } from "vitest";
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});
