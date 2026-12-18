/** 断点恢复成功率属性测试（u-e36 U14）：≥300 组合 × 恢复矩阵，四指标全部来自真实
 * tieredRecover 流程机器断言——sideEffectFree=true、恢复成功率≥0.99、隔离时延≤8、
 * 性能影响<2%；任何失败打印 seed + 用例 id（可复现凭据）。 */

import { describe, expect, it } from "vitest";
import { runRecoveryMatrix } from "../../src/distributed/chaos.ts";

/** 52 种子 × 6 用例 = 312 组合 ≥ 300（恢复矩阵 4 类故障数据驱动，见 RECOVERY_MATRIX） */
const SEEDS = Array.from({ length: 52 }, (_, i) => 20260910 + i);

describe("断点恢复成功率属性测试（U14）", () => {
  it("≥300 组合：全部 sideEffectFree=true 且恢复成功率≥0.99（失败打印 seed）", () => {
    const failures: string[] = [];
    const rates: number[] = [];
    let total = 0;
    for (const seed of SEEDS) {
      const report = runRecoveryMatrix({ seeds: [seed] });
      total += report.cases.length;
      for (const c of report.cases) {
        rates.push(c.resumeSuccessRate);
        if (!c.sideEffectFree) failures.push(`seed=${seed} case=${c.id} sideEffectFree=false`);
        if (c.resumeSuccessRate < 0.99) {
          failures.push(`seed=${seed} case=${c.id} resumeSuccessRate=${c.resumeSuccessRate}`);
        }
        if (c.isolateLatencySteps > 8) {
          failures.push(`seed=${seed} case=${c.id} isolateLatencySteps=${c.isolateLatencySteps}`);
        }
        if (c.perfImpactPct >= 2) failures.push(`seed=${seed} case=${c.id} perfImpactPct=${c.perfImpactPct}%`);
        if (!c.pass) failures.push(`seed=${seed} case=${c.id} pass=false`);
      }
    }

    expect(total, `组合数 ${total} ≥ 300`).toBeGreaterThanOrEqual(300);
    // 成功率统计（真实 resume+verify 流程）：聚合平均 ≥0.99
    const avgRate = rates.reduce((a, b) => a + b, 0) / rates.length;
    expect(avgRate, `平均恢复成功率=${avgRate.toFixed(4)}`).toBeGreaterThanOrEqual(0.99);

    expect(failures, failures.slice(0, 10).join("\n") || "全部组合达标").toEqual([]);
  });

  it("四指标逐项复核（防 pass 判定被篡改绕过，机器断言口径）", () => {
    // 任一组合的 case 字段独立满足阈值，不依赖 pass 字段
    for (const seed of SEEDS) {
      const report = runRecoveryMatrix({ seeds: [seed] });
      for (const c of report.cases) {
        expect(c.resumeSuccessRate, `seed=${seed} ${c.id} resumeSuccessRate`).toBeGreaterThanOrEqual(0.99);
        expect(c.isolateLatencySteps, `seed=${seed} ${c.id} isolateLatencySteps`).toBeLessThanOrEqual(8);
        expect(c.perfImpactPct, `seed=${seed} ${c.id} perfImpactPct`).toBeLessThan(2);
        expect(c.sideEffectFree, `seed=${seed} ${c.id} sideEffectFree`).toBe(true);
      }
    }
  });

  it("确定性：同 seed 两次运行逐位一致（M10 复现凭据）", () => {
    const a = runRecoveryMatrix({ seeds: [SEEDS[0]] });
    const b = runRecoveryMatrix({ seeds: [SEEDS[0]] });
    expect(a.cases.map((c) => `${c.id}:${c.tier}:${c.pass}:${c.resumeSuccessRate}:${c.isolateLatencySteps}:${c.perfImpactPct}:${c.sideEffectFree}`).join("|")).toBe(
      b.cases.map((c) => `${c.id}:${c.tier}:${c.pass}:${c.resumeSuccessRate}:${c.isolateLatencySteps}:${c.perfImpactPct}:${c.sideEffectFree}`).join("|"),
    );
  });
});
