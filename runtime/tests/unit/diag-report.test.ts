/** 报告与管线单测（u-e30 V11–V12）：七指标纯函数 + runMatrix/runDiagnostics 行为。 */

import { existsSync, readFileSync, rmSync, mkdtempSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterAll, describe, expect, it } from "vitest";
import { auditForbidden } from "../../src/distributed/determinism.ts";
import { AnomalyDetector } from "../../src/distributed/diagnostics/anomaly.ts";
import { RootCauseClassifier } from "../../src/distributed/diagnostics/classifier.ts";
import { DEFAULT_RULES } from "../../src/distributed/diagnostics/classifier.ts";
import { DiagnosisExperienceStore } from "../../src/distributed/diagnostics/experience.ts";
import { DiagnosisEvolver } from "../../src/distributed/diagnostics/evolver.ts";
import { DIAG_FAULT_LIBRARY } from "../../src/distributed/diagnostics/fault-library.ts";
import { DiagPipeline, runDiagnostics, diagFixtureFactory } from "../../src/distributed/diagnostics/pipeline.ts";
import {
  checkNoRegression,
  computeAttributionAccuracy,
  computeCv,
  computeDetectionAccuracy,
  computeImprovePct,
  computeManualEffort,
  deterministicGeneratedAt,
  toDiagnosticsReportJson,
} from "../../src/distributed/diagnostics/report.ts";
import { LinkTracer } from "../../src/distributed/diagnostics/link-tracer.ts";

const SEED = 20260930;

const tmpDir = mkdtempSync(path.join(os.tmpdir(), "diag-report-"));

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("报告七指标纯函数（u-e30 V11）", () => {
  it("detectionAccuracy：命中/总数，total=0 → 0", () => {
    expect(computeDetectionAccuracy(8, 10)).toBeCloseTo(0.8, 6);
    expect(computeDetectionAccuracy(0, 0)).toBe(0);
  });

  it("attributionAccuracy：逐条 0/1 求均值", () => {
    expect(computeAttributionAccuracy([true, true, false, true])).toBeCloseTo(0.75, 6);
    expect(computeAttributionAccuracy([])).toBe(0);
  });

  it("cv：std/mean（mean=0 或空 → 0）", () => {
    // [1,1,1,1,1] → cv=0；[1,1,1,1,0] → std=0.4 mean=0.8 → cv=0.5
    expect(computeCv([1, 1, 1, 1, 1])).toBe(0);
    expect(computeCv([1, 1, 1, 1, 0])).toBeCloseTo(0.5, 6);
    expect(computeCv([0, 0, 0])).toBe(0);
    expect(computeCv([])).toBe(0);
  });

  it("improvePct：(evolved−cold)/cold×100，cold=0 → 0", () => {
    expect(computeImprovePct(8 / 12, 1)).toBeCloseTo(50, 6);
    expect(computeImprovePct(0, 1)).toBe(0);
  });

  it("noRegression：每轮 ≥ 上轮 − tolerance（缺省 3pp）", () => {
    expect(checkNoRegression([0.667, 0.667, 0.667, 1])).toBe(true);
    expect(checkNoRegression([1, 0.95, 0.95])).toBe(false); // 下降 5pp 超容忍 → false
    expect(checkNoRegression([1, 0.95, 0.95], 0.05)).toBe(true);
    expect(checkNoRegression([])).toBe(true);
  });

  it("manualEffort 口径：baseline = span 数×2，manualSteps = 异常+漏检+低置信，reductionPct = 1−manual/baseline（小数）", () => {
    const m = computeManualEffort({ spanCount: 34, anomalyCount: 2, missedCount: 1, lowConfidenceRootCauses: 1 });
    expect(m.baselineManualSteps).toBe(68);
    expect(m.manualSteps).toBe(4);
    expect(m.reductionPct).toBeCloseTo(1 - 4 / 68, 6); // ≈ 0.94（≥0.50 达标）
    expect(computeManualEffort({ spanCount: 0, anomalyCount: 1, missedCount: 0, lowConfidenceRootCauses: 0 }).reductionPct).toBe(0);
    expect(() => computeManualEffort({ spanCount: -1, anomalyCount: 0, missedCount: 0, lowConfidenceRootCauses: 0 })).toThrow(/spanCount/);
  });

  it("deterministicGeneratedAt：seed 派生且稳定；audit 不触碰时钟", () => {
    const a = deterministicGeneratedAt(SEED, "x");
    const b = deterministicGeneratedAt(SEED, "x");
    expect(a).toBe(b);
    expect(a.startsWith("diag:")).toBe(true);
    const audit = auditForbidden(() => {
      deterministicGeneratedAt(SEED, "x");
      computeCv([1, 0]);
      computeManualEffort({ spanCount: 10, anomalyCount: 1, missedCount: 0, lowConfidenceRootCauses: 0 });
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });
});

describe("DiagnosticReport 落盘形态（u-e30 V11）", () => {
  it("toDiagnosticsReportJson：snake_case 字段齐全且可核对", () => {
    const report = makeMiniMatrixReport();
    const json = toDiagnosticsReportJson(report);
    expect(json.scenario).toBe(report.scenario);
    expect(json.total).toBe(report.total);
    expect(json.passed).toBe(report.passed);
    expect(json.covered_types).toEqual(report.coveredTypes);
    expect(json.cold_start.detection_accuracy).toBe(report.coldStart.detectionAccuracy);
    expect(json.cold_start.attribution_accuracy).toBe(report.coldStart.attributionAccuracy);
    expect(json.evolved.detection_accuracy).toBe(report.evolved.detectionAccuracy);
    expect(json.evolution.improve_pct).toBe(report.evolution.improvePct);
    expect(json.evolution.no_regression).toBe(report.evolution.noRegression);
    expect(json.manual_effort.baseline_manual_steps).toBe(report.manualEffort.baselineManualSteps);
    expect(json.manual_effort.reduction_pct).toBe(report.manualEffort.reductionPct);
    const c0 = json.cases[0];
    expect(c0.report_id).toContain("diag:");
    expect(c0.ground_truth_type).toBeTruthy();
    expect(c0.root_cause_type).toBeTruthy();
    expect(c0.phenomenon.failed_nodes).toBeDefined();
    expect(c0.accuracy.detection_accuracy).toBeGreaterThanOrEqual(0);
    expect(c0.accuracy.attribution_accuracy).toBeGreaterThanOrEqual(0);
    expect(c0.trace_digest.startsWith("0x")).toBe(true);
    expect(c0.spans?.length).toBeGreaterThan(0);
    expect(c0.spans?.[0]?.span_id).toContain(c0.trace_id);
  });
});

describe("DiagPipeline + runDiagnostics（u-e30 V12）", () => {
  it("runMatrix：total = 库 × variants，七指标字段齐全，两场景覆盖", () => {
    const store = new DiagnosisExperienceStore();
    const pipeline = new DiagPipeline({
      detector: new AnomalyDetector({ seed: SEED }),
      tracer: new LinkTracer(),
      classifier: new RootCauseClassifier({ rules: [...DEFAULT_RULES], seed: SEED }),
      store,
      seed: SEED,
    });
    const report = pipeline.runMatrix({ strategy: { ruleWeights: coldWeights(), topK: 0, confidenceThreshold: 0.6, rounds: 0 } });
    expect(report.total).toBe(12 * 5);
    expect(report.scenario).toBe("swarm-closed-loop+pipeline-inference");
    expect(report.coveredTypes.length).toBeGreaterThanOrEqual(6);
    expect(report.cases.length).toBe(60);
    for (const c of report.cases) {
      expect(c.traceDigest).toMatch(/^0x/);
      expect(c.reportId.startsWith("diag:")).toBe(true);
      expect(c.manualEffort.baselineManualSteps).toBeGreaterThan(0);
    }
  });

  it("runDiagnostics：冷启动 → 自进化 → 落盘 diagnostics-report.json（snake_case）", () => {
    const outDir = path.join(tmpDir, "reports");
    const report = runDiagnostics({ seeds: [SEED], outDir });
    // 七指标字段齐全
    expect(report.total).toBe(60);
    expect(report.coldStart.detectionAccuracy).toBeGreaterThanOrEqual(0.85);
    expect(report.coldStart.attributionAccuracy).toBeCloseTo(8 / 12, 6);
    expect(report.evolved.attributionAccuracy).toBe(1);
    expect(report.evolution.improvePct).toBeGreaterThanOrEqual(30);
    expect(report.evolution.noRegression).toBe(true);
    expect(report.evolution.cv).toBeLessThanOrEqual(0.1);
    expect(report.manualEffort.reductionPct).toBeGreaterThanOrEqual(0.5);
    expect(report.coveredTypes.length).toBeGreaterThanOrEqual(6);
    // 落盘文件存在且 snake_case
    const file = path.join(outDir, "diagnostics-report.json");
    expect(existsSync(file)).toBe(true);
    const json = JSON.parse(readFileSync(file, "utf8"));
    expect(json.cold_start.attribution_accuracy).toBeCloseTo(8 / 12, 6);
    expect(json.evolved.attribution_accuracy).toBe(1);
    expect(json.evolution.improve_pct).toBeGreaterThanOrEqual(30);
  });

  it("确定性：同 seed 独立运行两次 runDiagnostics 逐字段一致（含落盘内容）", () => {
    const outA = path.join(tmpDir, "a");
    const outB = path.join(tmpDir, "b");
    const a = runDiagnostics({ seeds: [SEED], outDir: outA });
    const b = runDiagnostics({ seeds: [SEED], outDir: outB });
    expect(a).toEqual(b);
    expect(readFileSync(path.join(outA, "diagnostics-report.json"), "utf8")).toBe(
      readFileSync(path.join(outB, "diagnostics-report.json"), "utf8"),
    );
  });

  it("审计：runDiagnostics 全程不触碰 Date.now / Math.random", () => {
    const outDir = path.join(tmpDir, "audit");
    const audit = auditForbidden(() => {
      runDiagnostics({ seeds: [SEED], outDir });
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });

  it("DiagPipeline 与 DiagnosisEvolver 联调：diagFixtureFactory 供 evolver 复用", () => {
    const store = new DiagnosisExperienceStore();
    const evolver = new DiagnosisEvolver({ store, library: [...DIAG_FAULT_LIBRARY], seed: SEED });
    const { outcome } = evolver.run(diagFixtureFactory(SEED));
    expect(outcome.accuracySeries[outcome.accuracySeries.length - 1]).toBe(1);
  });
});

/** 构造一个迷你矩阵报告（手工，供 snake_case 转换断言） */
function makeMiniMatrixReport(): ReturnType<typeof runDiagnostics> {
  return {
    generatedAt: deterministicGeneratedAt(SEED, "mini"),
    scenario: "swarm-closed-loop",
    total: 1,
    passed: 1,
    coldStart: { detectionAccuracy: 1, attributionAccuracy: 1 },
    evolved: { detectionAccuracy: 1, attributionAccuracy: 1 },
    coveredTypes: ["skill-logic"],
    evolution: { rounds: 1, improvePct: 0, cv: 0, noRegression: true },
    manualEffort: { baselineManualSteps: 16, manualSteps: 0, reductionPct: 1 },
    cases: [
      {
        reportId: "diag:trace:swarm-closed-loop:skill-logic-calc-a:1",
        traceId: "trace:swarm-closed-loop:skill-logic-calc-a:1",
        scenario: "swarm-closed-loop",
        faultId: "skill-logic-calc-a",
        groundTruthType: "skill-logic",
        phenomenon: {
          failedNodes: ["n1"],
          failedSpans: ["trace:swarm-closed-loop:skill-logic-calc-a:1:5"],
          anomalyPatterns: ["step-timeout"],
          symptom: "failed=1 模式=step-timeout 结论=skill-logic",
        },
        rootCauses: [
          { rootSpanId: "s5", type: "skill-logic", score: 1, hitCount: 1, matchedRules: ["logic-loop-timeout"], rationale: [] },
        ],
        rootCauseType: "skill-logic",
        impactScope: { impactedNodes: ["n1"], impactedSpans: ["s5"], impactedTasks: ["task-1"] },
        evidence: { anomalyScores: [], links: [], matchedRules: ["logic-loop-timeout"], retrievedExperiences: [] },
        confidence: 1,
        accuracy: { detectionAccuracy: 1, attributionAccuracy: 1 },
        evolution: { rounds: 0, improvePct: 0, cv: 0, noRegression: true },
        manualEffort: { baselineManualSteps: 16, manualSteps: 0, reductionPct: 1 },
        traceDigest: "0x1234abcd",
        spans: [{
          spanId: "trace:swarm-closed-loop:skill-logic-calc-a:1:0",
          traceId: "trace:swarm-closed-loop:skill-logic-calc-a:1",
          seq: 0,
          parentId: null,
          layer: "orchestration",
          kind: "task-decompose",
          nodeId: "n0",
          agentId: "agent-0",
          taskId: "task-1",
          beginStep: 0,
          endStep: 1,
          status: "ok",
          ref: "0x12345678",
        }],
      },
    ],
  };
}

/** 冷启动权重（与 DEFAULT_RULES 一致的快照，避免依赖 evolver 实例） */
function coldWeights(): Record<string, number> {
  const w: Record<string, number> = {};
  for (const r of DEFAULT_RULES) w[r.name] = r.weight;
  return w;
}
