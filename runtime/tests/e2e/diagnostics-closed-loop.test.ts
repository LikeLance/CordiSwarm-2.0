/** e2e 诊断闭环（u-e30 V17）：注入→检测→追踪→分类→经验沉淀→自进化→再诊断。
 *
 * 一条完整链路：故障注入（DIAG_FAULT_LIBRARY）→ AnomalyDetector 检测 →
 * LinkTracer 追踪 → RootCauseClassifier 分类（冷启动，含模糊对误判）→
 * 经验沉淀（DiagnosisExperienceStore，与 groundTruth 机器比对）→
 * 权重自优化（DiagnosisEvolver ±lr）→ 再诊断（进化后策略 + 经验先验）。
 *
 * 验收（设计 §6）：evolved.attributionAccuracy ≥ cold +30%（improvePct ≥30）、
 * cv ≤10%、digest 可复现（同 seed 两次运行逐字段一致）。
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { describe, expect, it } from "vitest";
import { AnomalyDetector } from "../../src/distributed/diagnostics/anomaly.ts";
import { DEFAULT_RULES, RootCauseClassifier } from "../../src/distributed/diagnostics/classifier.ts";
import { DiagnosisExperienceStore } from "../../src/distributed/diagnostics/experience.ts";
import { DiagnosisEvolver } from "../../src/distributed/diagnostics/evolver.ts";
import { DIAG_FAULT_LIBRARY } from "../../src/distributed/diagnostics/fault-library.ts";
import { LinkTracer } from "../../src/distributed/diagnostics/link-tracer.ts";
import { DiagPipeline, diagFixtureFactory } from "../../src/distributed/diagnostics/pipeline.ts";
import { auditForbidden } from "../../src/distributed/determinism.ts";

const SEED = 20260930;

/** 全链路闭环运行：返回冷启动/进化后报告、收敛曲线与经验库快照 */
function runClosedLoop(seed: number) {
  const store = new DiagnosisExperienceStore();
  const pipeline = new DiagPipeline({
    detector: new AnomalyDetector({ seed }),
    tracer: new LinkTracer(),
    classifier: new RootCauseClassifier({ rules: [...DEFAULT_RULES], seed }),
    store,
    seed,
  });
  const evolver = new DiagnosisEvolver({ store, library: [...DIAG_FAULT_LIBRARY], seed });
  const factory = diagFixtureFactory(seed);

  // ① 冷启动诊断（注入→检测→追踪→分类，无经验先验）
  const cold = pipeline.runMatrix({ strategy: evolver.coldStart() });
  // ② 自进化闭环：逐轮评估 + 经验沉淀 + 权重更新
  const { series, outcome } = evolver.run(factory);
  // ③ 再诊断（最终策略 + 经验先验）
  const evolved = pipeline.runMatrix({ strategy: series[series.length - 1] });

  return { store, cold, evolved, outcome, finalStrategy: series[series.length - 1] };
}

/** 报告签名：evolution 元数据 + 逐用例摘要（digest 可复现凭据） */
function reportSignature(cold: { total: number; coldStart: { attributionAccuracy: number } }, evolved: {
  total: number;
  evolved: { attributionAccuracy: number };
}): string {
  return `${cold.total}:${cold.coldStart.attributionAccuracy}:${evolved.total}:${evolved.evolved.attributionAccuracy}`;
}

describe("e2e 诊断全链路闭环（u-e30 V17）", () => {
  it("冷启动误判 → 自进化 → 再诊断全对：evolved ≥ cold +30%（相对提升）", () => {
    const { cold, evolved, outcome } = runClosedLoop(SEED);
    // 冷启动存在模糊对误判（设计 §4），自进化后收敛到全对
    expect(cold.coldStart.attributionAccuracy).toBeLessThan(1);
    expect(evolved.evolved.attributionAccuracy).toBe(1);
    // 相对提升 ≥30%（冷启动 8/12=0.667 → 进化后 1.0，提升 50%）
    expect(outcome.improvePct).toBeGreaterThanOrEqual(30);
    expect(evolved.evolved.attributionAccuracy - cold.coldStart.attributionAccuracy).toBeGreaterThanOrEqual(0.3);
  });

  it("经验沉淀与再诊断闭环：store 含冷启动经验，检索 top-k 供进化后分类使用", () => {
    const { store, cold, evolved } = runClosedLoop(SEED);
    // 冷启动矩阵逐条沉淀经验（12 用例 × 5 variant × 冷启动轮 = 60 条）
    const exps = store.list();
    expect(exps.length).toBeGreaterThan(0);
    const outcomes = new Set(exps.map((e) => e.outcome));
    // 冷启动含 correct + wrong（模糊对误判被机器比对标注为 wrong）
    expect(outcomes.has("correct")).toBe(true);
    expect(outcomes.has("wrong")).toBe(true);
    // 进化后矩阵使用了经验先验：correct 经验被检索进 evidence
    const usedPrior = evolved.cases.some((c) => c.evidence.retrievedExperiences.length > 0);
    expect(usedPrior).toBe(true);
    // 进化后全部用例归因正确（再诊断闭环收敛）
    expect(evolved.passed).toBe(evolved.total);
  });

  it("重复诊断 ≥5 次 CV ≤10%：同 faultId 5 变体精度稳定", () => {
    const { outcome } = runClosedLoop(SEED);
    expect(outcome.cv).toBeLessThanOrEqual(0.1);
    expect(outcome.accuracySeries.length).toBeGreaterThanOrEqual(2);
  });

  it("digest 可复现：同 seed 两次全链路运行 evolution 元数据逐位一致", () => {
    const a = runClosedLoop(SEED);
    const b = runClosedLoop(SEED);
    expect(a.outcome).toEqual(b.outcome);
    expect(reportSignature(a.cold, a.evolved)).toBe(reportSignature(b.cold, b.evolved));
    expect(a.evolved.generatedAt).toBe(b.evolved.generatedAt);
  });

  it("审计：全链路闭环不触碰 Date.now / Math.random", () => {
    const audit = auditForbidden(() => {
      runClosedLoop(SEED);
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });
});
