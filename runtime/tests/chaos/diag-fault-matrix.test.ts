/** 混沌联动：诊断故障库数据驱动用例组（u-e30 V15）。
 *
 * 复用既有混沌故障注入机制：
 * - external-dep-partition-b 走 `SchedulerFaults.partition`（n1↔n3 网络分区）；
 * - tool-call-crash-b 走 `node.crash()`（n1 崩溃）；
 * 不新造注入框架（设计 V05/V15：故障注入复用 + 数据驱动）。
 *
 * 验收：每用例 traceDigest 确定性、coveredTypes 覆盖 ≥6 类、自进化后全 pass。
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { describe, expect, it } from "vitest";
import { AnomalyDetector } from "../../src/distributed/diagnostics/anomaly.ts";
import { DEFAULT_RULES, RootCauseClassifier } from "../../src/distributed/diagnostics/classifier.ts";
import { DiagnosisExperienceStore } from "../../src/distributed/diagnostics/experience.ts";
import { DiagnosisEvolver } from "../../src/distributed/diagnostics/evolver.ts";
import {
  DIAG_FAULT_LIBRARY,
  normalTraceBuilder,
  variantSeedFor,
} from "../../src/distributed/diagnostics/fault-library.ts";
import { LinkTracer } from "../../src/distributed/diagnostics/link-tracer.ts";
import { DiagPipeline, diagFixtureFactory } from "../../src/distributed/diagnostics/pipeline.ts";
import type { DiagnosticsReport } from "../../src/distributed/diagnostics/report.ts";
import { traceDigest } from "../../src/distributed/diagnostics/trace.ts";
import { auditForbidden } from "../../src/distributed/determinism.ts";

const SEED = 20260930;

/** 全流程内联：冷启动矩阵 + 自进化闭环 + 进化后矩阵（内存态，不落盘） */
function runEvolvedMatrix(seed: number): { cold: DiagnosticsReport; evolved: DiagnosticsReport } {
  const store = new DiagnosisExperienceStore();
  const pipeline = new DiagPipeline({
    detector: new AnomalyDetector({ seed }),
    tracer: new LinkTracer(),
    classifier: new RootCauseClassifier({ rules: [...DEFAULT_RULES], seed }),
    store,
    seed,
  });
  const evolver = new DiagnosisEvolver({ store, library: [...DIAG_FAULT_LIBRARY], seed });
  const cold = pipeline.runMatrix({ strategy: evolver.coldStart() });
  const { series } = evolver.run(diagFixtureFactory(seed));
  const evolved = pipeline.runMatrix({ strategy: series[series.length - 1] });
  return { cold, evolved };
}

/** 用例签名：faultId → (traceId, traceDigest, attributionAccuracy) 序列，用于确定性比对 */
function signatureOf(report: DiagnosticsReport): string {
  return report.cases
    .map((c) => `${c.faultId}:${c.traceDigest}:${c.accuracy.attributionAccuracy}`)
    .sort()
    .join("|");
}

describe("诊断故障库混沌联动（u-e30 V15）", () => {
  it("矩阵规模：12 用例、6 类根因各 ≥2 组、场景 A/B 各 6、id 唯一可定位", () => {
    const report = runEvolvedMatrix(SEED).evolved;
    expect(report.total).toBe(60);
    expect(report.cases.length).toBe(60);
    const types = new Set(report.cases.map((c) => c.groundTruthType));
    expect(types.size).toBe(6);
    expect(report.coveredTypes.length).toBe(6);
    // 场景 A/B 各 6 个故障用例（×5 variant）
    const byScenario = new Map<string, number>();
    for (const c of report.cases) byScenario.set(c.scenario, (byScenario.get(c.scenario) ?? 0) + 1);
    expect(byScenario.get("swarm-closed-loop")).toBe(30);
    expect(byScenario.get("pipeline-inference")).toBe(30);
    const ids = report.cases.map((c) => c.faultId);
    expect(new Set(ids).size).toBe(DIAG_FAULT_LIBRARY.length);
    for (const spec of DIAG_FAULT_LIBRARY) expect(spec.id).toMatch(new RegExp(`^${spec.rootType}-`));
  });

  it("复用既有 FaultPlan 注入机制：分区与崩溃注入产生增量失败 span", () => {
    const byId = new Map(DIAG_FAULT_LIBRARY.map((s) => [s.id, s]));
    // external-dep-partition-b：SchedulerFaults.partition 注入 → n1 段 tool-call 失败
    const partition = byId.get("external-dep-partition-b")!;
    const partFx = partition.inject(normalTraceBuilder(partition, SEED), {
      seed: SEED,
      variantSeed: variantSeedFor(SEED, partition.id),
    });
    const partFailed = partFx.spans.filter((s) => partFx.groundTruth.failedSpans.includes(s.spanId));
    expect(partFailed.length).toBeGreaterThan(0);
    for (const f of partFailed) {
      expect(f.kind).toBe("tool-call");
      expect(f.nodeId).toBe("n1");
      expect(f.status).toBe("failed");
      expect(f.error?.code).toBe("external-dep");
    }
    // tool-call-crash-b：node.crash() 注入 → n1 段 tool-call 失败
    const crash = byId.get("tool-call-crash-b")!;
    const crashFx = crash.inject(normalTraceBuilder(crash, SEED), {
      seed: SEED,
      variantSeed: variantSeedFor(SEED, crash.id),
    });
    const crashFailed = crashFx.spans.filter((s) => crashFx.groundTruth.failedSpans.includes(s.spanId));
    expect(crashFailed.length).toBeGreaterThan(0);
    for (const f of crashFailed) {
      expect(f.kind).toBe("tool-call");
      expect(f.nodeId).toBe("n1");
      expect(f.status).toBe("failed");
      expect(f.error?.code).toBe("tool-call-error");
    }
  });

  it("全部用例诊断通过：自进化后矩阵 passed == total（60 组合全绿）", () => {
    const { cold, evolved } = runEvolvedMatrix(SEED);
    // 冷启动存在模糊对误判（设计 §4 冷启动基线），自进化后收敛 100%
    expect(cold.passed).toBeLessThan(cold.total);
    expect(evolved.passed).toBe(evolved.total);
    expect(evolved.passed).toBe(60);
    expect(evolved.evolved.attributionAccuracy).toBe(1);
    expect(evolved.evolved.detectionAccuracy).toBeGreaterThanOrEqual(0.85);
  });

  it("每用例 traceDigest 确定性：同 seed 两次矩阵逐用例摘要一致", () => {
    const a = runEvolvedMatrix(SEED).evolved;
    const b = runEvolvedMatrix(SEED).evolved;
    expect(signatureOf(a)).toBe(signatureOf(b));
    expect(signatureOf(a)).toContain("0x");
    for (const c of a.cases) {
      expect(c.traceDigest).toMatch(/^0x[0-9a-f]{8}$/);
    }
  });

  it("审计：自进化矩阵全程不触碰 Date.now / Math.random", () => {
    const audit = auditForbidden(() => {
      runEvolvedMatrix(SEED);
      // 注入路径（含 FaultPlan 复用）也在冻结范围
      for (const spec of DIAG_FAULT_LIBRARY) {
        spec.inject(normalTraceBuilder(spec, SEED), { seed: SEED });
        void traceDigest(spec.inject(normalTraceBuilder(spec, SEED), { seed: SEED }).spans);
      }
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });
});
