/** e2e 评测全链路闭环（u-e31 W17）：建模 → 评测 → 漂移 → 优化 → 再评测。
 *
 * 一条完整闭环：候选池冷启动评测（6 agent × 12 case，含 Spearman/oracle 分歧位）→
 * 漂移矩阵（2×2 档位组合）→ 参考 agent 自优化（AgentOptimizer ±lr、经验沉淀、重复优化 CV）
 * → 再评测（最终策略全库收敛）。验收（设计 §6）：
 * - 进化后 composite ≥ 冷启动 +30%（相对 improve_pct ≥30）；
 * - no_regression = true（多轮上升或收敛，无显著退化）；
 * - 重复优化 ≥5 次 CV ≤10%；
 * - 闭环 digest 可复现：同 seed 两次 runEvalSuite 逐字段一致，且与黄金条目 eval-run 一致；
 * - audit 全程不触碰 Date.now / Math.random。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { describe, expect, it, afterAll } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { auditForbidden, canonicalJson, fnv1aHex } from "../../src/distributed/determinism.ts";
import { runEvalSuite, evalSuiteMatrix, evalEvolve, EVAL_RUN_SEED } from "../../src/distributed/evaluation/runner.ts";

const SEED = EVAL_RUN_SEED;
const tmpDir = mkdtempSync(path.join(os.tmpdir(), "eval-e2e-"));

/** 全链路闭环运行：冷启动矩阵 → 漂移 → 自进化 → 再评测 */
function runClosedLoop(seed: number) {
  const matrix = evalSuiteMatrix({ seed });
  const evolve = evalEvolve({ seed });
  const report = runEvalSuite({ seed, outDir: path.join(tmpDir, String(seed)) });
  return { matrix, evolve, report };
}

/** 闭环摘要：冷启动 scout composite → 进化后 composite（digest 可复现凭据） */
function loopSignature(r: ReturnType<typeof runClosedLoop>): string {
  return `${r.evolve.coldComposite}:${r.evolve.evolvedComposite}:${r.evolve.rounds}:${r.evolve.improvePct}`;
}

describe("e2e 评测全链路闭环（u-e31 W17）", () => {
  it("冷启动 → 自进化 → 再评测：evolved ≥ cold +30%（相对提升）且全库收敛", () => {
    const { matrix, evolve, report } = runClosedLoop(SEED);
    // 冷启动：候选池 6 agent × 12 case，scout composite < 1（存在可提升空间）
    expect(matrix.agents.length).toBe(6);
    const scout = matrix.agents.find((a) => a.agentId === "evalagent:swarm-closed-loop:0");
    expect(scout).toBeDefined();
    expect(scout!.composite).toBeGreaterThan(0);
    expect(scout!.composite).toBeLessThan(1);
    // 相对提升 ≥30%（设计：cold≈0.50 → evolved≈0.83，提升 ≈67%）
    expect(evolve.improvePct).toBeGreaterThanOrEqual(30);
    expect(evolve.evolvedComposite).toBeGreaterThanOrEqual(evolve.coldComposite + 0.3);
    // 再评测与进化视图一致：runEvalSuite suite.composite == evalEvolve.evolvedComposite
    expect(report.suite.composite).toBeCloseTo(evolve.evolvedComposite, 6);
    // 全库收敛：12/12 passed
    expect(report.cases.filter((c) => c.passed).length).toBe(report.cases.length);
  });

  it("多轮上升或收敛、无显著退化：no_regression=true 且 quality_series 单调不减", () => {
    const { evolve } = runClosedLoop(SEED);
    expect(evolve.noRegression).toBe(true);
    const series = evolve.qualitySeries;
    expect(series.length).toBeGreaterThanOrEqual(2);
    expect(series[0]).toBeCloseTo(evolve.coldComposite, 6);
    expect(series[series.length - 1]).toBeCloseTo(evolve.evolvedComposite, 6);
    for (let i = 1; i < series.length; i++) {
      expect(series[i]).toBeGreaterThanOrEqual(series[i - 1] - 1e-9);
    }
  });

  it("重复优化 ≥5 次 CV ≤10%：repeats 达标", () => {
    const { evolve, report } = runClosedLoop(SEED);
    expect(report.repeats.count).toBeGreaterThanOrEqual(5);
    expect(report.repeats.composite_cv).toBeLessThanOrEqual(0.1);
    expect(evolve.cv).toBe(report.repeats.composite_cv);
  });

  it("digest 可复现：同 seed 两次全链路闭环 evolution 元数据与报告逐位一致", () => {
    const a = runClosedLoop(SEED);
    const b = runClosedLoop(SEED);
    expect(loopSignature(a)).toBe(loopSignature(b));
    expect(a.evolve.qualitySeries).toEqual(b.evolve.qualitySeries);
    expect(a.report).toEqual(b.report);
  });

  it("黄金 eval-run 回归：闭环摘要 == 黄金文件 eval-run 条目（有意变更须 GOLDEN_UPDATE=1）", () => {
    const { report } = runClosedLoop(SEED);
    const digest = fnv1aHex(
      canonicalJson({
        suiteComposite: report.suite.composite,
        qualitySeries: report.evolution.quality_series,
        improvePct: report.evolution.improve_pct,
        cv: report.evolution.cv,
        drift: { accuracy: report.drift.accuracy, fp: report.drift.false_positive_rate },
        spearman: report.spearman_oracle.rho,
        compId: report.component_identification.accuracy,
        root: report.root_attribution.accuracy,
        reduction: report.manual_effort.reduction_pct,
        cases: report.cases.map((c) => c.passed),
      }),
    );
    // 与黄金条目比对（条目本身由 computeEvalEntries 在 integration 黄金回归中校验）
    const goldenPath = path.join(process.cwd(), "tests", "golden", "eval-digest.json");
    const golden = JSON.parse(readFileSync(goldenPath, "utf8")) as {
      entries: Array<{ name: string; digest: string }>;
    };
    const evalRun = golden.entries.find((e) => e.name === "eval-run");
    expect(evalRun).toBeDefined();
    expect(digest, "闭环摘要与黄金 eval-run 一致（有意变更请 GOLDEN_UPDATE=1 npm run golden 更新）").toBe(evalRun!.digest);
  });

  it("审计：全链路闭环不触碰 Date.now / Math.random", () => {
    const audit = auditForbidden(() => {
      runClosedLoop(SEED);
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });
});

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});
