/** 全局轨迹异常检测单测（u-e30 V06）：6 种模式 + 失败节点识别 + 机器比对。 */

import { describe, expect, it } from "vitest";
import { AnomalyDetector } from "../../src/distributed/diagnostics/anomaly.ts";
import type { TraceSpan } from "../../src/distributed/diagnostics/trace.ts";
import { DIAG_FAULT_LIBRARY, normalTraceBuilder } from "../../src/distributed/diagnostics/fault-library.ts";
import type { TraceFixture } from "../../src/distributed/diagnostics/fault-library.ts";
import { auditForbidden } from "../../src/distributed/determinism.ts";

const T = "trace:test:anomaly:1";

/** 构造一条测试 span（缺省字段确定性补齐） */
function span(p: Partial<TraceSpan> & { spanId: string; kind: TraceSpan["kind"]; nodeId: string }): TraceSpan {
  return {
    traceId: T,
    seq: 0,
    parentId: null,
    layer: p.kind === "context-pass" || p.kind === "task-decompose" || p.kind === "skill-dispatch" ? "orchestration" : "skill-execution",
    agentId: "worker",
    taskId: "task-x",
    beginStep: 0,
    status: "ok",
    ref: "0x00000000",
    ...p,
  } as TraceSpan;
}

function detect(spans: TraceSpan[], gt?: string[]) {
  return new AnomalyDetector({ seed: 20260930 }).detect(spans, gt);
}

describe("AnomalyDetector（u-e30 V06）", () => {
  it("node-failure：failed span 且 error.code=node-down", () => {
    const r = detect([span({ spanId: "s1", nodeId: "n1", kind: "skill-output", status: "failed", error: { code: "node-down", message: "节点崩溃" }, endStep: 5, beginStep: 0 })]);
    expect(r.anomalies).toHaveLength(1);
    expect(r.anomalies[0]).toMatchObject({ spanId: "s1", nodeId: "n1", pattern: "node-failure", score: 1 });
    expect(r.patterns["node-failure"]).toBe(1);
  });

  it("step-timeout：failed 且 endStep 缺失超阈值", () => {
    const r = detect([span({ spanId: "s2", kind: "skill-output", status: "failed", beginStep: 3 }), span({ spanId: "s3", kind: "skill-output", status: "failed", beginStep: 0, endStep: 100 })]);
    const hit = r.anomalies.filter((a) => a.pattern === "step-timeout");
    expect(hit).toHaveLength(2);
    expect(hit[0].evidence).toContain("endStep:missing");
    expect(hit[1].evidence[1]).toMatch(/^gap:/);
    expect(r.patterns["step-timeout"]).toBe(2);
  });

  it("output-drift：output 携带漂移签名（hash 不一致 / driftRate≥阈值）", () => {
    const r = detect([
      span({ spanId: "d1", kind: "skill-output", output: { textHash: "0xdrift", expectedHash: "0xbase" } }),
      span({ spanId: "d2", kind: "skill-output", output: { driftRate: 0.8 } }),
      span({ spanId: "d3", kind: "skill-output", output: { driftRate: 0.05 } }),
    ]);
    const drift = r.anomalies.filter((a) => a.pattern === "output-drift");
    expect(drift.map((a) => a.spanId).sort()).toEqual(["d1", "d2"]);
  });

  it("context-loss：skill-input 与同轨迹 context-pass 哈希不一致", () => {
    const r = detect([
      span({ spanId: "p1", kind: "context-pass", nodeId: "n0", contextHash: "ctx:a" }),
      span({ spanId: "i1", kind: "skill-input", nodeId: "n1", contextHash: "ctx:b", parentId: "d1" }),
      span({ spanId: "i2", kind: "skill-input", nodeId: "n1", contextHash: "ctx:a", parentId: "d1" }),
    ]);
    const cl = r.anomalies.filter((a) => a.pattern === "context-loss");
    expect(cl).toHaveLength(1);
    expect(cl[0].spanId).toBe("i1");
    expect(cl[0].evidence[0]).toContain("ctx:a≠ctx:b");
  });

  it("tool-error：tool-call span 存在 error", () => {
    const r = detect([span({ spanId: "t1", kind: "tool-call", status: "failed", error: { code: "tool-call-error", message: "工具失败" }, beginStep: 1, endStep: 2 })]);
    const te = r.anomalies.filter((a) => a.pattern === "tool-error");
    expect(te).toHaveLength(1);
    expect(te[0].spanId).toBe("t1");
    expect(te[0].evidence).toContain("error.code:tool-call-error");
  });

  it("dependency-chain：pending span 且父 span failed", () => {
    const r = detect([
      span({ spanId: "s6", kind: "skill-dispatch", status: "failed", beginStep: 1, endStep: 2 }),
      span({ spanId: "s7", kind: "skill-input", status: "pending", parentId: "s6", beginStep: 2 }),
    ]);
    const dc = r.anomalies.filter((a) => a.pattern === "dependency-chain");
    expect(dc).toHaveLength(1);
    expect(dc[0].spanId).toBe("s7");
    expect(dc[0].score).toBe(0.8);
  });

  it("failedNodes 与 patterns 计数；正常轨迹无异常", () => {
    const r = detect([
      span({ spanId: "s6", nodeId: "n1", kind: "skill-dispatch", status: "failed", beginStep: 1, endStep: 2 }),
      span({ spanId: "s7", nodeId: "n1", kind: "skill-input", status: "pending", parentId: "s6", beginStep: 2 }),
    ]);
    expect(r.failedNodes).toEqual(["n1"]);
    const ok = detect([span({ spanId: "ok1", nodeId: "n2", kind: "skill-output", status: "ok", endStep: 2, beginStep: 1 })]);
    expect(ok.anomalies).toHaveLength(0);
    expect(ok.detectionAccuracy).toBe(0);
  });

  it("detectionAccuracy 与 groundTruth 机器比对", () => {
    const spans = [
      span({ spanId: "f1", kind: "skill-output", status: "failed", beginStep: 1 }),
      span({ spanId: "f2", kind: "skill-output", status: "ok", endStep: 3, beginStep: 1 }),
    ];
    const r = detect(spans, ["f1", "f2"]);
    expect(r.totalCount).toBe(2);
    expect(r.hitCount).toBe(1);
    expect(r.detectionAccuracy).toBe(0.5);
  });

  it("审计：detect 全程不触碰 Date.now / Math.random；非法 seed 抛中文错误", () => {
    const audit = auditForbidden(() => {
      detect([span({ spanId: "s", kind: "skill-output", status: "ok", endStep: 1, beginStep: 0 })]);
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
    expect(() => new AnomalyDetector({ seed: -1 })).toThrow(/非负整数/);
  });
});

describe("DIAG_FAULT_LIBRARY × AnomalyDetector（反欺骗：全 12 用例机器比对）", () => {
  function runFault(id: string, seed: number): TraceFixture {
    const spec = DIAG_FAULT_LIBRARY.find((s) => s.id === id)!;
    return spec.inject(normalTraceBuilder(spec, seed), { seed });
  }

  it("每用例：groundTruth.failedSpans 全部被检出（detectionAccuracy=1.0），failedNodes 一致", () => {
    for (const spec of DIAG_FAULT_LIBRARY) {
      const fx = runFault(spec.id, 20260930);
      const r = new AnomalyDetector({ seed: 20260930 }).detect(fx.spans, fx.groundTruth.failedSpans);
      expect(r.totalCount, `用例 ${spec.id} totalCount`).toBe(fx.groundTruth.failedSpans.length);
      expect(r.hitCount, `用例 ${spec.id} hitCount`).toBe(fx.groundTruth.failedSpans.length);
      expect(r.detectionAccuracy, `用例 ${spec.id} detectionAccuracy`).toBe(1);
      expect(r.failedNodes, `用例 ${spec.id} failedNodes`).toEqual(fx.groundTruth.failedNodes);
    }
  });
});
