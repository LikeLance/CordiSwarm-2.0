/** QA 独立对抗性核验（软件-qa-engineer 补写，仅进 tests/qa/，不改 runtime/src/）：
 *
 * u-e30 经验记忆自进化根因定位与归因分析的对抗专项：
 * 1. 空轨迹 / 无故障轨迹：诊断不误报（无 failed span、无异常模式、结论兜底或低置信）；
 * 2. 全部 span 全 failed 的极端轨迹：管线不崩溃、有确定结论、检测/归因机器口径自洽；
 * 3. 同一 faultId 两个 variantSeed：诊断结论一致性（轨迹细节变异不影响根因归因）；
 * 4. 自进化 20 轮：权重不爆炸（收敛于 [minWeight, maxWeight]）、accuracy 曲线不显著退化、
 *    且权重确被真实更新（非写死）；
 * 5. unknown 兜底分类：特征全缺（无任何异常模式命中）时 classify 返回 unknown；
 * 6. 跨场景兼容性：场景 A 的 context-loss 注入方式作用到场景 B 的 span 结构，诊断仍归因 context-loss。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { describe, expect, it } from "vitest";
import { AnomalyDetector } from "../../src/distributed/diagnostics/anomaly.ts";
import { DEFAULT_RULES, RootCauseClassifier } from "../../src/distributed/diagnostics/classifier.ts";
import { DiagnosisExperienceStore } from "../../src/distributed/diagnostics/experience.ts";
import { DiagnosisEvolver, EVOLVER_DEFAULTS } from "../../src/distributed/diagnostics/evolver.ts";
import {
  DIAG_FAULT_LIBRARY,
  normalTraceBuilder,
  type DiagFaultSpec,
  type TraceFixture,
} from "../../src/distributed/diagnostics/fault-library.ts";
import { LinkTracer } from "../../src/distributed/diagnostics/link-tracer.ts";
import { DiagPipeline, diagFixtureFactory } from "../../src/distributed/diagnostics/pipeline.ts";
import { spanRef, traceDigest } from "../../src/distributed/diagnostics/trace.ts";
import { PIPE_SEQ, buildPipelineInferenceNormal } from "../../src/distributed/diagnostics/scenarios/pipeline-inference.ts";
import { buildSwarmClosedLoopNormal } from "../../src/distributed/diagnostics/scenarios/swarm-closed-loop.ts";
import { deriveSeed } from "../../src/distributed/determinism.ts";

const SEED = 20260930;

function makePipeline(fault: DiagFaultSpec): DiagPipeline {
  const detector = new AnomalyDetector({ seed: SEED });
  const tracer = new LinkTracer();
  const classifier = new RootCauseClassifier({ rules: [...DEFAULT_RULES], seed: SEED });
  const store = new DiagnosisExperienceStore();
  return new DiagPipeline({ detector, tracer, classifier, store, seed: SEED });
}

/** 篡改 span 后重算 ref（与 fault-library.tamper 同口径） */
function tamper<T extends { ref: string }>(span: T, patch: Record<string, unknown>): T {
  const next = { ...span, ...patch, ref: "" } as unknown as T;
  next.ref = spanRef(next as never);
  return next;
}

describe("QA 对抗：u-e30 诊断边界与稳健性", () => {
  it("① 空轨迹：detect 不抛错、无异常、accuracy=0；classify 兜底 unknown 不入覆盖", () => {
    const detector = new AnomalyDetector({ seed: SEED });
    const tracer = new LinkTracer();
    const classifier = new RootCauseClassifier({ rules: [...DEFAULT_RULES], seed: SEED });

    const emptyDet = detector.detect([], []);
    expect(emptyDet.anomalies.length).toBe(0);
    expect(emptyDet.detectionAccuracy).toBe(0);

    const emptyClf = classifier.classify([], [], tracer.trace([], []), [], "unknown");
    expect(emptyClf.causes.length).toBe(0); // 无异常 → 无命中的根因
    expect(emptyClf.coveredTypes.length).toBe(0);
    expect(emptyClf.coveredTypes).not.toContain("unknown"); // 兜底不入覆盖计数
    expect(emptyClf.confusion["unknown"]).toBeDefined(); // 机器比对仍落混淆矩阵
    expect(emptyClf.confusion["unknown"]!["unknown"]).toBe(1);
  });

  it("② 无故障轨迹（正常轨迹）：诊断不误报失败节点/异常模式", () => {
    const fault = DIAG_FAULT_LIBRARY[0]!;
    const vs = deriveSeed(SEED, `diag:${fault.id}:0`);
    const normal = buildSwarmClosedLoopNormal({ faultId: fault.id, seed: SEED, variantSeed: vs });

    expect(normal.every((s) => s.status === "ok")).toBe(true);

    const detector = new AnomalyDetector({ seed: SEED });
    const det = detector.detect(normal); // 不传 groundTruth，避免比分母为 0
    expect(det.anomalies.length).toBe(0, "正常轨迹不应检出异常");
    expect(det.failedNodes.length).toBe(0, "正常轨迹不应有失败节点");

    const fixture: TraceFixture = {
      traceId: normal[0]!.traceId,
      seed: SEED,
      scenario: "swarm-closed-loop",
      spans: normal,
      groundTruth: { faultId: fault.id, rootType: fault.rootType, failedNodes: [], failedSpans: [] },
    };
    const pipeline = makePipeline(fault);
    const strategy = new DiagnosisEvolver({ store: new DiagnosisExperienceStore(), library: [fault], seed: SEED }).coldStart();
    const report = pipeline.run(fixture, strategy);
    expect(report.phenomenon.failedSpans.length).toBe(0);
    expect(report.accuracy.detectionAccuracy).toBe(0);
    expect(report.traceDigest).toBe(traceDigest(normal));
    expect(report.confidence).toBeLessThan(0.6); // 无异常 → 低置信兜底，不构成误报
  });

  it("③ 全部 span 全 failed 的极端轨迹：不崩溃、结论确定、检测准确率口径自洽", () => {
    const fault = DIAG_FAULT_LIBRARY[0]!; // skill-logic-calc-a（swarm 8 条 span）
    const vs = deriveSeed(SEED, `diag:${fault.id}:0`);
    const normal = buildSwarmClosedLoopNormal({ faultId: fault.id, seed: SEED, variantSeed: vs });

    // 除根 span 外全部 failed + endStep 缺失 → step-timeout/node 级异常密集命中
    const spans = normal.map((s, i) =>
      i === 0 ? s : tamper(s, { status: "failed", endStep: undefined, error: { code: "logic-error", message: "全 failed 极端注入" } }),
    );
    const failedSpans = spans.filter((s) => s.status === "failed").map((s) => s.spanId);
    const fixture: TraceFixture = {
      traceId: spans[0]!.traceId,
      seed: SEED,
      scenario: "swarm-closed-loop",
      spans,
      groundTruth: {
        faultId: fault.id,
        rootType: fault.rootType,
        failedNodes: [...new Set(spans.filter((s) => s.status === "failed").map((s) => s.nodeId))].sort(),
        failedSpans,
      },
    };
    const pipeline = makePipeline(fault);
    const strategy = new DiagnosisEvolver({ store: new DiagnosisExperienceStore(), library: [fault], seed: SEED }).coldStart();
    const report = pipeline.run(fixture, strategy);

    expect(report.rootCauseType).toBeDefined();
    expect(report.rootCauseType).not.toBe("unknown");
    expect(report.accuracy.detectionAccuracy).toBe(1); // groundTruth 全列 → 全命中
    // 极端轨迹 anomalies 数 ≥ 失败 span 数（多模式命中），但不崩溃、现象字段完整
    expect(report.evidence.anomalyScores.length).toBeGreaterThan(0);
    // phenomenon.failedSpans 按 anomaly 计数（多模式命中可重复），去重后应与 groundTruth 全部命中
    const detectedUnique = new Set(report.phenomenon.failedSpans);
    expect(detectedUnique.size).toBe(failedSpans.length);
    for (const id of failedSpans) expect(detectedUnique.has(id), `真实失败 span ${id} 被检出`).toBe(true);
    expect(report.impactScope.impactedSpans.length).toBeGreaterThan(0);
  });

  it("④ 同一 faultId 两个 variantSeed：诊断结论一致（轨迹细节变异不影响根因归因）", () => {
    for (const fault of DIAG_FAULT_LIBRARY) {
      const v1 = deriveSeed(SEED, `diag:${fault.id}:0`);
      const v2 = deriveSeed(SEED, `diag:${fault.id}:1`);
      const f1 = fault.inject(normalTraceBuilder(fault, SEED), { seed: SEED, variantSeed: v1 });
      const f2 = fault.inject(normalTraceBuilder(fault, SEED), { seed: SEED, variantSeed: v2 });
      expect(traceDigest(f1.spans), `${fault.id} 两变体内容确有差异`).not.toBe(traceDigest(f2.spans));

      const pipeline = makePipeline(fault);
      const strategy = new DiagnosisEvolver({ store: new DiagnosisExperienceStore(), library: [fault], seed: SEED }).coldStart();
      const r1 = pipeline.run(f1, strategy);
      const r2 = pipeline.run(f2, strategy);
      expect(r1.rootCauseType, `${fault.id} 两 variant 结论一致`).toBe(r2.rootCauseType);
    }
  });

  it("⑤ 自进化 20 轮：权重收敛不爆炸、accuracy 无显著退化、权重被真实更新", () => {
    const store = new DiagnosisExperienceStore();
    const evolver = new DiagnosisEvolver({ store, library: [...DIAG_FAULT_LIBRARY], seed: SEED, maxRounds: 20 });
    const { series, outcome } = evolver.run(diagFixtureFactory(SEED), 20);

    for (const strategy of series) {
      for (const [name, w] of Object.entries(strategy.ruleWeights)) {
        expect(w, `规则 ${name} 权重有界（轮 ${strategy.rounds}）`).toBeGreaterThanOrEqual(EVOLVER_DEFAULTS.minWeight - 1e-9);
        expect(w, `规则 ${name} 权重有界（轮 ${strategy.rounds}）`).toBeLessThanOrEqual(EVOLVER_DEFAULTS.maxWeight + 1e-9);
      }
    }
    expect(outcome.noRegression).toBe(true);
    expect(outcome.accuracySeries[outcome.accuracySeries.length - 1]).toBeGreaterThanOrEqual(0.95);

    const last = series[series.length - 1]!;
    const cold = evolver.coldStart();
    const changed = DEFAULT_RULES.some(
      (r) => Math.abs((last.ruleWeights[r.name] ?? 0) - (cold.ruleWeights[r.name] ?? 0)) > 1e-9,
    );
    expect(changed, "自进化权重发生真实更新（非写死）").toBe(true);
  });

  it("⑥ 跨场景兼容：场景 A 的 context-loss 注入方式作用到场景 B 的 span 结构，仍归因 context-loss", () => {
    const vs = deriveSeed(SEED, "diag:context-loss-bridge-b:0");
    const normal = buildPipelineInferenceNormal({ faultId: "context-loss-bridge-b", seed: SEED, variantSeed: vs });
    const seq = PIPE_SEQ.stageInput(0); // skill-input(0)，其父为 context-pass（ctx:shared）
    const spans = normal.map((s, i) => (i === seq ? tamper(s, { contextHash: "ctx:stale" }) : s));

    const fixture: TraceFixture = {
      traceId: spans[0]!.traceId,
      seed: SEED,
      scenario: "pipeline-inference",
      spans,
      groundTruth: {
        faultId: "context-loss-bridge-b",
        rootType: "context-loss",
        failedNodes: [spans[seq]!.nodeId],
        failedSpans: [spans[seq]!.spanId],
      },
    };
    const fault = DIAG_FAULT_LIBRARY.find((f) => f.id === "context-loss-bridge-b")!;
    const pipeline = makePipeline(fault);
    const strategy = new DiagnosisEvolver({ store: new DiagnosisExperienceStore(), library: [fault], seed: SEED }).coldStart();
    const report = pipeline.run(fixture, strategy);
    expect(report.phenomenon.anomalyPatterns).toContain("context-loss");
    expect(report.rootCauseType).toBe("context-loss");
  });
});
