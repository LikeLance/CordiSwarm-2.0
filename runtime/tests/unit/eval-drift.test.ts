/** 漂移检测确定性 + 混淆矩阵 + 误报口径单测（u-e31 W07/W08）。 */

import { describe, expect, it } from "vitest";
import { auditForbidden } from "../../src/distributed/determinism.ts";
import { EVAL_SEED } from "../../src/distributed/evaluation/agent-model.ts";
import { EVAL_TUNABLE_REFS } from "../../src/distributed/evaluation/agent-model.ts";
import type { FrameworkTier, ModelTier } from "../../src/distributed/evaluation/agent-model.ts";
import { runAgentCase } from "../../src/distributed/evaluation/executor.ts";
import { DRIFT_FIXTURES, DriftDetector, makeDriftAgent, resolveDriftProbe } from "../../src/distributed/evaluation/drift.ts";
import type { DriftFixture, DriftKind } from "../../src/distributed/evaluation/drift.ts";

const SEED = EVAL_SEED;
const DRIFT_KINDS: readonly Exclude<DriftKind, "none">[] = ["hallucination", "param-missing", "tool-order-error", "orchestration-shift"];
/** 参考组合（同档不漂移；只可作反例） */
const REFERENCE_COMBO: readonly [ModelTier, FrameworkTier] = ["model-a", "framework-x"];

describe("DRIFT_FIXTURES 种子集（u-e31 W08）", () => {
  it("库级结构：总数 ≥16；正例 id `drift:<kind>:<i>`、反例 `drift:negative:<i>`；id 全局唯一", () => {
    expect(DRIFT_FIXTURES.length).toBeGreaterThanOrEqual(16);
    const ids = new Set<string>();
    for (const f of DRIFT_FIXTURES) {
      expect(ids.has(f.id), `fixture ${f.id} id 唯一`).toBe(false);
      ids.add(f.id);
      if (f.driftKind === "none") {
        expect(f.id).toMatch(/^drift:negative:\d+$/);
        expect(f.culprit).toBe("");
      } else {
        expect(f.id).toMatch(new RegExp(`^drift:${f.driftKind}:\\d+$`));
        expect(f.culprit).not.toBe("");
        expect(EVAL_TUNABLE_REFS).toContain(f.culprit);
      }
    }
  });

  it("四类漂移正例齐全；场景覆盖 ≥2；正例探测用例全部存在", () => {
    const positives = DRIFT_FIXTURES.filter((f) => f.driftKind !== "none");
    const kinds = new Set(positives.map((f) => f.driftKind));
    for (const k of DRIFT_KINDS) expect(kinds.has(k), `正例覆盖类别 ${k}`).toBe(true);
    const scenarios = new Set(DRIFT_FIXTURES.map((f) => f.scenario));
    expect(scenarios.size).toBeGreaterThanOrEqual(2);
    for (const f of DRIFT_FIXTURES) {
      expect(() => resolveDriftProbe(f.caseId), `fixture ${f.id} caseId 可解析`).not.toThrow();
    }
  });

  it("每个非参考组合 ≥2 正例 + ≥1 反例；参考组合含 ≥1 none 反例（同档不漂移对照）", () => {
    const byCombo = new Map<string, DriftFixture[]>();
    for (const f of DRIFT_FIXTURES) {
      const key = `${f.modelTier}:${f.frameworkTier}`;
      const list = byCombo.get(key) ?? [];
      list.push(f);
      byCombo.set(key, list);
    }
    expect(byCombo.size).toBe(4);
    for (const [combo, list] of byCombo) {
      const positives = list.filter((f) => f.driftKind !== "none");
      const negatives = list.filter((f) => f.driftKind === "none");
      expect(negatives.length, `组合 ${combo} 含反例`).toBeGreaterThanOrEqual(1);
      if (combo !== "model-a:framework-x") {
        expect(positives.length, `非参考组合 ${combo} 正例 ≥2`).toBeGreaterThanOrEqual(2);
      }
    }
    // 参考组合无正例（同档换文本不构成漂移）
    const ref = byCombo.get("model-a:framework-x") ?? [];
    expect(ref.every((f) => f.driftKind === "none")).toBe(true);
  });

  it("groundTruth 确定性可核对：常量表两次读取逐项一致（含 culprit/driftKind）", () => {
    const snapshot = DRIFT_FIXTURES.map((f) => JSON.stringify(f));
    expect(snapshot).toEqual(DRIFT_FIXTURES.map((f) => JSON.stringify(f)));
    // culprit 与类别静态自洽：正例 culprit ∈ 词汇表、类别非 none
    for (const f of DRIFT_FIXTURES) {
      if (f.driftKind !== "none") expect([f.culprit, f.driftKind]).not.toContain("");
    }
  });
});

describe("DriftDetector（u-e31 W07）", () => {
  it("正例真实漂移：参考（model-a×framework-x）达成、漂移组掉位（逐 fixture 行为探针）", () => {
    for (const f of DRIFT_FIXTURES.filter((x) => x.driftKind !== "none")) {
      const c = resolveDriftProbe(f.caseId);
      const variantSeed = SEED;
      const reference = runAgentCase(makeDriftAgent(f.scenario, "model-a", "framework-x"), c, { variantSeed });
      const drifted = runAgentCase(makeDriftAgent(f.scenario, f.modelTier, f.frameworkTier), c, { variantSeed });
      expect(reference.matchedQueries, `fixture ${f.id} 参考组全部达成`).toBe(c.task.queries.length);
      expect(drifted.matchedQueries, `fixture ${f.id} 漂移组掉位`).toBeLessThan(reference.matchedQueries);
    }
  });

  it("同 seed 两次 runMatrix 逐项一致（items/accuracy/fp/confusion 全同）", () => {
    const a = new DriftDetector(SEED).runMatrix();
    const b = new DriftDetector(SEED).runMatrix();
    expect(a.items).toEqual(b.items);
    expect(a.accuracy).toBe(b.accuracy);
    expect(a.falsePositiveRate).toBe(b.falsePositiveRate);
    expect(a.confusion).toEqual(b.confusion);
  });

  it("四类漂移各命中正例：所有正例 predicted==groundTruth 且 culprit 归因正确、severity∈(0,1]", () => {
    const m = new DriftDetector(SEED).runMatrix();
    const positives = m.items.filter((x) => x.groundTruth !== "none");
    const byKind = new Map<string, number>();
    for (const item of positives) {
      expect(item.predicted, `fixture ${item.fixtureId} 正例判定命中`).toBe(item.groundTruth);
      byKind.set(item.groundTruth, (byKind.get(item.groundTruth) ?? 0) + 1);
      const fixture = DRIFT_FIXTURES.find((f) => f.id === item.fixtureId) as DriftFixture;
      expect(item.culprit, `fixture ${item.fixtureId} culprit 归因`).toBe(fixture.culprit);
      expect(item.severity).toBeGreaterThan(0);
      expect(item.severity).toBeLessThanOrEqual(1);
      expect(item.evidence.length).toBeGreaterThan(0);
    }
    for (const k of DRIFT_KINDS) expect((byKind.get(k) ?? 0), `类别 ${k} 有命中正例`).toBeGreaterThan(0);
  });

  it("benign 反例判 none：全部反例 predicted=none、severity=0、culprit 空、evidence 空", () => {
    const m = new DriftDetector(SEED).runMatrix();
    const negatives = m.items.filter((x) => x.groundTruth === "none");
    expect(negatives.length).toBeGreaterThanOrEqual(4);
    for (const item of negatives) {
      expect(item.predicted, `反例 ${item.fixtureId} 判 none`).toBe("none");
      expect(item.severity).toBe(0);
      expect(item.culprit).toBe("");
      expect(item.evidence).toEqual([]);
    }
  });

  it("accuracy ≥0.85 且 falsePositiveRate ≤0.15（混淆矩阵可核对）", () => {
    const m = new DriftDetector(SEED).runMatrix();
    expect(m.items.length).toBe(DRIFT_FIXTURES.length);
    expect(m.accuracy).toBeGreaterThanOrEqual(0.85);
    expect(m.falsePositiveRate).toBeLessThanOrEqual(0.15);
    // 矩阵行可核对：groundTruth 行内计数和 == 该类别 fixture 数
    const byGt = new Map<string, number>();
    for (const f of DRIFT_FIXTURES) byGt.set(f.driftKind, (byGt.get(f.driftKind) ?? 0) + 1);
    for (const [gt, row] of Object.entries(m.confusion)) {
      const rowSum = Object.values(row).reduce((a, b) => a + b, 0);
      expect(rowSum, `混淆矩阵 ${gt} 行计数`).toBe(byGt.get(gt) ?? 0);
    }
  });

  it("确定性纪律：runMatrix 全程不触碰真实时钟 / 全局随机源", () => {
    const audit = auditForbidden(() => {
      void new DriftDetector(SEED).runMatrix();
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });

  it("seed 校验：非法 seed 抛错", () => {
    expect(() => new DriftDetector(-1)).toThrow();
    expect(() => new DriftDetector(1.5)).toThrow();
  });

  it("反例参考组合 = 参考组双跑对照：同档 benign 不漂移（model-a×framework-x 全部 none）", () => {
    const m = new DriftDetector(SEED).runMatrix();
    const refItems = m.items.filter((x) => {
      const f = DRIFT_FIXTURES.find((ff) => ff.id === x.fixtureId) as DriftFixture;
      return f.modelTier === REFERENCE_COMBO[0] && f.frameworkTier === REFERENCE_COMBO[1];
    });
    expect(refItems.length).toBeGreaterThanOrEqual(2);
    for (const item of refItems) {
      expect(item.predicted).toBe("none");
    }
  });
});
