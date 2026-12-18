/** 混沌矩阵测试（T15，R07/R34）：8 类 × 3 组参数 = 24 用例，数据驱动断言。 */

import { describe, expect, it } from "vitest";
import { runChaosMatrix } from "../../src/distributed/chaos.ts";
import type { FaultKind } from "../../src/distributed/types.ts";

const ALL_KINDS: readonly FaultKind[] = [
  "crash",
  "restart",
  "partition",
  "loss",
  "dup",
  "reorder",
  "delay",
  "byzantine",
];

/** 用例结果签名：同 seed 两次运行必须逐位一致（M10 复现凭据） */
function signature(report: ReturnType<typeof runChaosMatrix>): string {
  return report.cases
    .map(
      (c) =>
        `${c.id}:${c.pass}:${c.injectStep}:${c.detectStep}:${c.recoverStep}:${c.consistencyRate}:${c.hungTxs}:${c.doubleCommit}`,
    )
    .join("|");
}

describe("混沌矩阵 runChaosMatrix", () => {
  it("矩阵规模：8 类故障 × 3 组参数 = 24 用例，且覆盖全部 8 类", () => {
    const report = runChaosMatrix();
    expect(report.total).toBe(24);
    expect(report.cases.length).toBe(24);
    const kinds = new Set(report.cases.map((c) => c.kind));
    expect(kinds.size).toBe(ALL_KINDS.length);
    for (const kind of ALL_KINDS) expect(kinds.has(kind)).toBe(true);
    // 每类恰好 3 组参数
    for (const kind of ALL_KINDS) {
      expect(report.cases.filter((c) => c.kind === kind).length).toBe(3);
    }
  });

  it("全部用例通过且收尾一致率 100%（M3 验收口径）", () => {
    const report = runChaosMatrix();
    expect(report.passed).toBe(report.total);
    for (const c of report.cases) {
      expect(c.pass).toBe(true);
      expect(c.consistencyRate).toBeGreaterThanOrEqual(1 - 1e-9);
      expect(c.hungTxs).toBe(0);
      expect(c.doubleCommit).toBe(0);
    }
  });

  it("用例字段形状合法：步骤单调且一致率在 [0,1]", () => {
    for (const c of runChaosMatrix().cases) {
      expect(typeof c.id).toBe("string");
      expect(typeof c.kind).toBe("string");
      expect(typeof c.params).toBe("object");
      expect(Number.isInteger(c.injectStep)).toBe(true);
      expect(Number.isInteger(c.detectStep)).toBe(true);
      expect(Number.isInteger(c.recoverStep)).toBe(true);
      expect(c.injectStep).toBeLessThanOrEqual(c.detectStep);
      expect(c.detectStep).toBeLessThanOrEqual(c.recoverStep);
      expect(c.consistencyRate).toBeGreaterThanOrEqual(0);
      expect(c.consistencyRate).toBeLessThanOrEqual(1);
      expect(Number.isInteger(c.hungTxs)).toBe(true);
      expect(Number.isInteger(c.doubleCommit)).toBe(true);
    }
  });

  it("确定性：同 seed 两次运行签名完全一致，多 seed 亦如此", () => {
    const seeds = [20260901, 20260902];
    const a = runChaosMatrix({ seeds });
    const b = runChaosMatrix({ seeds });
    expect(signature(a)).toBe(signature(b));
    expect(a.total).toBe(48);
    expect(a.passed).toBe(48);
  });

  it("数据驱动：新增用例只加表行——每个用例 id 唯一且断言失败可定位", () => {
    const report = runChaosMatrix();
    const ids = report.cases.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const c of report.cases) {
      expect(c.id.startsWith(c.kind)).toBe(true);
    }
  });

  it("参数校验：种子非法时抛中文错误", () => {
    expect(() => runChaosMatrix({ seeds: [] })).toThrow(/非空/);
    expect(() => runChaosMatrix({ seeds: [-1] })).toThrow(/非负整数/);
  });
});
