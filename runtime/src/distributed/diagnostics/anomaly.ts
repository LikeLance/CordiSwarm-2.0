/** 全局轨迹异常检测（u-e30 V06）。
 *
 * 6 种异常模式全部由 span 字段确定性判定，不触碰真实时钟 / 全局随机源：
 * - node-failure：failed span 且 error.code = "node-down"（节点级故障显式标记）；
 * - step-timeout：failed 且 endStep 缺失或耗时超阈值；
 * - output-drift：output 携带漂移签名（outputHash≠expectedHash 或 driftRate≥阈值）；
 * - context-loss：skill-input 的 contextHash 与同轨迹 context-pass 不一致；
 * - tool-error：tool-call span 存在 error；
 * - dependency-chain：pending span 且父 span failed。
 * hitCount/totalCount/detectionAccuracy 与 groundTruth 机器比对（反欺骗）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import type { TraceSpan } from "./trace.ts";

/** 异常模式 */
export type AnomalyPattern =
  | "node-failure"
  | "step-timeout"
  | "output-drift"
  | "context-loss"
  | "tool-error"
  | "dependency-chain";

/** 单条异常（spanId 定位 + 模式 + 确定性证据） */
export interface Anomaly {
  /** `anom:<spanId>:<pattern>`（span 可能多模式，保证唯一） */
  id: string;
  spanId: string;
  nodeId: string;
  pattern: AnomalyPattern;
  /** 0-1 确定性打分 */
  score: number;
  /** 命中证据（如 "contextHash:mismatch:a≠b"） */
  evidence: string[];
}

/** 异常检测报告（detectionAccuracy 与 groundTruth 机器比对） */
export interface AnomalyReport {
  traceId: string;
  anomalies: Anomaly[];
  /** 出现异常 span 的节点（与 groundTruth.failedNodes 比对） */
  failedNodes: string[];
  /** 各模式命中频次 */
  patterns: Record<AnomalyPattern, number>;
  /** 命中真实失败 span 数（与 groundTruth.failedSpans 机器比对） */
  hitCount: number;
  /** 真实失败 span 总数 */
  totalCount: number;
  /** hitCount / max(totalCount, 1) */
  detectionAccuracy: number;
}

/** AnomalyDetector 构造参数 */
export interface AnomalyDetectorOptions {
  /** endStep 缺失或耗时超过该阈值判定超时（缺省 10） */
  timeoutSteps?: number;
  /** 漂移率阈值（缺省 0.6，设计 §7.4） */
  driftThreshold?: number;
  seed: number;
}

/** 检测一条 span 是否命中某异常模式，返回证据串（未命中返回 null） */
function detectOnSpan(
  span: TraceSpan,
  byId: Map<string, TraceSpan>,
  spansByKind: { contextPass: TraceSpan[] },
  opts: { timeoutSteps: number; driftThreshold: number },
): Array<{ pattern: AnomalyPattern; score: number; evidence: string[] }> {
  const hits: Array<{ pattern: AnomalyPattern; score: number; evidence: string[] }> = [];

  // node-failure：节点级故障显式标记（error.code = "node-down"）
  if (span.status === "failed" && span.error?.code === "node-down") {
    hits.push({ pattern: "node-failure", score: 1, evidence: [`node:${span.nodeId}:down`] });
  }

  // step-timeout：failed 且 endStep 缺失或耗时超阈值
  if (span.status === "failed") {
    if (span.endStep === undefined) {
      hits.push({ pattern: "step-timeout", score: 1, evidence: ["status:failed", "endStep:missing"] });
    } else if (span.beginStep !== undefined && span.endStep - span.beginStep > opts.timeoutSteps) {
      hits.push({
        pattern: "step-timeout",
        score: 1,
        evidence: ["status:failed", `gap:${span.endStep - span.beginStep}>${opts.timeoutSteps}`],
      });
    }
  }

  // tool-error：tool-call span 存在 error
  if (span.kind === "tool-call" && span.error) {
    hits.push({ pattern: "tool-error", score: 1, evidence: [`error.code:${span.error.code}`] });
  }

  // output-drift：output 携带漂移签名（设计 §7.4：outputHash≠expectedHash 或 driftRate≥阈值）
  const out = span.output as { textHash?: string; expectedHash?: string; driftRate?: number } | undefined;
  if (out !== undefined && typeof out === "object") {
    if (typeof out.textHash === "string" && typeof out.expectedHash === "string" && out.textHash !== out.expectedHash) {
      hits.push({ pattern: "output-drift", score: 1, evidence: [`outputHash≠expectedHash:${out.textHash}≠${out.expectedHash}`] });
    } else if (typeof out.driftRate === "number" && out.driftRate >= opts.driftThreshold) {
      hits.push({ pattern: "output-drift", score: 1, evidence: [`driftRate:${out.driftRate}≥${opts.driftThreshold}`] });
    }
  }

  // context-loss：skill-input 的 contextHash 与同轨迹 context-pass 不一致
  if (span.kind === "skill-input" && span.contextHash !== undefined) {
    for (const pass of spansByKind.contextPass) {
      if (pass.contextHash !== undefined && pass.contextHash !== span.contextHash) {
        hits.push({
          pattern: "context-loss",
          score: 1,
          evidence: [`contextHash:mismatch:${pass.contextHash}≠${span.contextHash}`],
        });
        break;
      }
    }
  }

  // dependency-chain：pending span 且父 span failed
  if (span.status === "pending" && span.parentId !== null) {
    const parent = byId.get(span.parentId);
    if (parent?.status === "failed") {
      hits.push({ pattern: "dependency-chain", score: 0.8, evidence: ["parent:failed", `parent:${parent.spanId}`] });
    }
  }

  return hits;
}

/** 全局轨迹异常检测器（纯函数、确定性、禁随机） */
export class AnomalyDetector {
  private readonly timeoutSteps: number;
  private readonly driftThreshold: number;
  private readonly seed: number;

  constructor(opts: AnomalyDetectorOptions) {
    if (!Number.isInteger(opts.seed) || opts.seed < 0) {
      throw new Error(`AnomalyDetector 需要 seed 形如非负整数（收到：${String(opts.seed)}）`);
    }
    this.timeoutSteps = opts.timeoutSteps ?? 10;
    this.driftThreshold = opts.driftThreshold ?? 0.6;
    this.seed = opts.seed;
  }

  /**
   * 检测异常。可选传入 groundTruth.failedSpans 做机器比对，产出
   * hitCount/totalCount/detectionAccuracy（供报告与指标断言直接使用）。
   */
  detect(spans: TraceSpan[], groundTruthFailedSpans?: string[]): AnomalyReport {
    if (!Array.isArray(spans)) {
      throw new Error("AnomalyDetector.detect 需要 spans 形如 TraceSpan[]（非空数组）");
    }
    const traceId = spans.length > 0 ? spans[0].traceId : "";
    const byId = new Map(spans.map((s) => [s.spanId, s]));
    const contextPass = spans.filter((s) => s.kind === "context-pass");
    const ctx = { contextPass };

    const anomalies: Anomaly[] = [];
    const failedNodes = new Set<string>();
    for (const span of spans) {
      const hits = detectOnSpan(span, byId, ctx, { timeoutSteps: this.timeoutSteps, driftThreshold: this.driftThreshold });
      for (const h of hits) {
        anomalies.push({
          id: `anom:${span.spanId}:${h.pattern}`,
          spanId: span.spanId,
          nodeId: span.nodeId,
          pattern: h.pattern,
          score: h.score,
          evidence: h.evidence,
        });
        failedNodes.add(span.nodeId);
      }
    }

    const patterns: Record<AnomalyPattern, number> = {
      "node-failure": 0,
      "step-timeout": 0,
      "output-drift": 0,
      "context-loss": 0,
      "tool-error": 0,
      "dependency-chain": 0,
    };
    for (const a of anomalies) patterns[a.pattern] += 1;

    let hitCount = 0;
    let totalCount = 0;
    if (groundTruthFailedSpans !== undefined) {
      totalCount = groundTruthFailedSpans.length;
      const anomalySpans = new Set(anomalies.map((a) => a.spanId));
      hitCount = groundTruthFailedSpans.filter((id) => anomalySpans.has(id)).length;
    }

    return {
      traceId,
      anomalies,
      failedNodes: [...failedNodes].sort(),
      patterns,
      hitCount,
      totalCount,
      detectionAccuracy: totalCount > 0 ? hitCount / totalCount : 0,
    };
  }

  /** 种子（确定性约定位，供派生使用；当前检测无需随机） */
  seedValue(): number {
    return this.seed;
  }
}
