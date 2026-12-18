/** 结构化诊断报告（u-e30 V11）：DiagnosticReport 组装 + 七指标纯函数。
 *
 * - 七指标全部由机制数据驱动（机器比对 groundTruth / 真实重复诊断 / 纯计数），无合成门禁：
 *   detectionAccuracy / attributionAccuracy / cv / improvePct / noRegression /
 *   manualEffort.reductionPct / coveredTypes；
 * - snake_case 落盘（diagnostics-report.json，audit 的 diag-metrics 数据源）；
 * - generatedAt 由 seed 派生（确定性），不触碰真实时钟。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { fnv1aHex } from "../determinism.ts";
import type { Anomaly, AnomalyPattern } from "./anomaly.ts";
import type { RootCause, RootCauseType } from "./classifier.ts";
import type { FaultLink } from "./link-tracer.ts";
import type { SpanStatus, TraceLayer, TraceSpan } from "./trace.ts";

/** 单用例诊断报告（设计 §3） */
export interface DiagnosticReport {
  /** `diag:<traceId>` */
  reportId: string;
  traceId: string;
  scenario: "swarm-closed-loop" | "pipeline-inference";
  faultId: string;
  /** 注入真实根因（故障库标注，机器可核对） */
  groundTruthType: RootCauseType;
  phenomenon: {
    failedNodes: string[];
    failedSpans: string[];
    anomalyPatterns: AnomalyPattern[];
    symptom: string;
  };
  rootCauses: RootCause[];
  /** 结论：最高分类型 */
  rootCauseType: RootCauseType;
  impactScope: { impactedNodes: string[]; impactedSpans: string[]; impactedTasks: string[] };
  evidence: {
    anomalyScores: Anomaly[];
    links: FaultLink[];
    matchedRules: string[];
    retrievedExperiences: Array<{ expId: string; score: number }>;
  };
  /** 最高分根因置信度 0-1 */
  confidence: number;
  accuracy: { detectionAccuracy: number; attributionAccuracy: number };
  evolution: { rounds: number; improvePct: number; cv: number; noRegression: boolean };
  manualEffort: { baselineManualSteps: number; manualSteps: number; reductionPct: number };
  /** 轨迹摘要（黄金哈希输入） */
  traceDigest: string;
  /** 本次诊断实际采集的逐条轨迹 */
  spans?: TraceSpan[];
}

/** 矩阵级报告（diagnostics-report.json；camelCase 内存形态，落盘转 snake_case） */
export interface DiagnosticsReport {
  generatedAt: string;
  scenario: string;
  total: number;
  passed: number;
  coldStart: { detectionAccuracy: number; attributionAccuracy: number };
  evolved: { detectionAccuracy: number; attributionAccuracy: number };
  coveredTypes: RootCauseType[];
  evolution: { rounds: number; improvePct: number; cv: number; noRegression: boolean };
  manualEffort: { baselineManualSteps: number; manualSteps: number; reductionPct: number };
  cases: DiagnosticReport[];
}

// ── snake_case 落盘形态（audit diag-metrics 数据源，与设计 §7.8 一致）──

export interface DiagnosticCaseJson {
  report_id: string;
  trace_id: string;
  fault_id: string;
  scenario: string;
  ground_truth_type: string;
  root_cause_type: string;
  phenomenon: {
    failed_nodes: string[];
    failed_spans: string[];
    anomaly_patterns: string[];
    symptom: string;
  };
  impact_scope: { impacted_nodes: string[]; impacted_spans: string[]; impacted_tasks: string[] };
  confidence: number;
  accuracy: { detection_accuracy: number; attribution_accuracy: number };
  trace_digest: string;
  spans?: DiagnosticSpanJson[];
}

export interface DiagnosticSpanJson {
  seq: number;
  span_id: string;
  layer: TraceLayer;
  kind: string;
  node_id: string;
  agent_id: string;
  task_id: string;
  begin_step: number;
  end_step?: number;
  status: SpanStatus;
  anomaly?: string;
  anomaly_score?: number;
  error_code?: string;
  error_message?: string;
  ref: string;
}

export interface DiagnosticsReportJson {
  scenario: string;
  total: number;
  passed: number;
  covered_types: string[];
  cold_start: { detection_accuracy: number; attribution_accuracy: number };
  evolved: { detection_accuracy: number; attribution_accuracy: number };
  evolution: { rounds: number; improve_pct: number; cv: number; no_regression: boolean };
  manual_effort: { baseline_manual_steps: number; manual_steps: number; reduction_pct: number };
  cases: DiagnosticCaseJson[];
}

// ── 七指标纯函数（独立可单测，口径见设计 §6）──

/** 检测准确率：命中真实失败 span / 真实失败 span 总数（与 groundTruth 机器比对） */
export function computeDetectionAccuracy(hitCount: number, totalCount: number): number {
  return totalCount > 0 ? hitCount / totalCount : 0;
}

/** 归因准确率：分类结论 == groundTruthType 的比例（逐条 0/1 求均值） */
export function computeAttributionAccuracy(results: boolean[]): number {
  if (results.length === 0) return 0;
  return results.filter((r) => r).length / results.length;
}

/** CV：std / mean（mean=0 视为一致 → 0；设计 §7.5） */
export function computeCv(values: number[]): number {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  if (mean === 0) return 0;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance) / mean;
}

/** 提升百分比：(evolved − cold) / cold ×100（cold=0 → 0，避免除零） */
export function computeImprovePct(coldAccuracy: number, evolvedAccuracy: number): number {
  if (coldAccuracy <= 0) return 0;
  return ((evolvedAccuracy - coldAccuracy) / coldAccuracy) * 100;
}

/** 无退化：每轮 accuracy ≥ 上轮 − tolerance（缺省 3pp） */
export function checkNoRegression(accuracySeries: number[], tolerance = 0.03): boolean {
  for (let i = 1; i < accuracySeries.length; i++) {
    if (accuracySeries[i] < accuracySeries[i - 1] - tolerance) return false;
  }
  return true;
}

/** 人工介入降幅（设计 §6）：baseline = span 数 × 2 步；manualSteps = 异常数 + 漏检数 + 低置信根因数 */
export function computeManualEffort(opts: {
  spanCount: number;
  anomalyCount: number;
  missedCount: number;
  lowConfidenceRootCauses: number;
}): { baselineManualSteps: number; manualSteps: number; reductionPct: number } {
  if (!Number.isInteger(opts.spanCount) || opts.spanCount < 0) {
    throw new Error(`computeManualEffort 需要 spanCount 形如非负整数（收到：${String(opts.spanCount)}）`);
  }
  const baselineManualSteps = opts.spanCount * 2;
  const manualSteps = opts.anomalyCount + opts.missedCount + opts.lowConfidenceRootCauses;
  const reductionPct = baselineManualSteps > 0 ? 1 - manualSteps / baselineManualSteps : 0;
  return { baselineManualSteps, manualSteps, reductionPct };
}

/** 确定性 generatedAt（seed 派生，不触碰真实时钟） */
export function deterministicGeneratedAt(seed: number, scenario: string): string {
  return `diag:${fnv1aHex(`${scenario}:${seed}`)}`;
}

/** 报告转 snake_case 落盘形态 */
export function toDiagnosticsReportJson(report: DiagnosticsReport): DiagnosticsReportJson {
  return {
    scenario: report.scenario,
    total: report.total,
    passed: report.passed,
    covered_types: report.coveredTypes,
    cold_start: {
      detection_accuracy: report.coldStart.detectionAccuracy,
      attribution_accuracy: report.coldStart.attributionAccuracy,
    },
    evolved: {
      detection_accuracy: report.evolved.detectionAccuracy,
      attribution_accuracy: report.evolved.attributionAccuracy,
    },
    evolution: {
      rounds: report.evolution.rounds,
      improve_pct: report.evolution.improvePct,
      cv: report.evolution.cv,
      no_regression: report.evolution.noRegression,
    },
    manual_effort: {
      baseline_manual_steps: report.manualEffort.baselineManualSteps,
      manual_steps: report.manualEffort.manualSteps,
      reduction_pct: report.manualEffort.reductionPct,
    },
    cases: report.cases.map(toCaseJson),
  };
}

/** 单用例转 snake_case */
export function toCaseJson(c: DiagnosticReport): DiagnosticCaseJson {
  const spans = c.spans?.map((span) => toDiagnosticSpanJson(span, c.evidence.anomalyScores));
  return {
    report_id: c.reportId,
    trace_id: c.traceId,
    fault_id: c.faultId,
    scenario: c.scenario,
    ground_truth_type: c.groundTruthType,
    root_cause_type: c.rootCauseType,
    phenomenon: {
      failed_nodes: c.phenomenon.failedNodes,
      failed_spans: c.phenomenon.failedSpans,
      anomaly_patterns: c.phenomenon.anomalyPatterns,
      symptom: c.phenomenon.symptom,
    },
    impact_scope: {
      impacted_nodes: c.impactScope.impactedNodes,
      impacted_spans: c.impactScope.impactedSpans,
      impacted_tasks: c.impactScope.impactedTasks,
    },
    confidence: c.confidence,
    accuracy: {
      detection_accuracy: c.accuracy.detectionAccuracy,
      attribution_accuracy: c.accuracy.attributionAccuracy,
    },
    trace_digest: c.traceDigest,
    ...(spans ? { spans } : {}),
  };
}

function toDiagnosticSpanJson(span: TraceSpan, anomalies: Anomaly[]): DiagnosticSpanJson {
  const anomaly = anomalies.find((item) => item.spanId === span.spanId);
  return {
    seq: span.seq,
    span_id: span.spanId,
    layer: span.layer,
    kind: span.kind,
    node_id: span.nodeId,
    agent_id: span.agentId,
    task_id: span.taskId,
    begin_step: span.beginStep,
    ...(span.endStep === undefined ? {} : { end_step: span.endStep }),
    status: span.status,
    ...(anomaly ? { anomaly: anomaly.pattern, anomaly_score: anomaly.score } : {}),
    ...(span.error ? { error_code: span.error.code, error_message: span.error.message } : {}),
    ref: span.ref,
  };
}
