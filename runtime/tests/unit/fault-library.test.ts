/** 诊断故障库 / 两场景 fixture 构建器单测（u-e30 V03–V05）。 */

import { describe, expect, it } from "vitest";
import { DIAG_FAULT_LIBRARY, normalTraceBuilder, variantSeedFor } from "../../src/distributed/diagnostics/fault-library.ts";
import type { DiagFaultSpec, TraceFixture } from "../../src/distributed/diagnostics/fault-library.ts";
import { traceDigest } from "../../src/distributed/diagnostics/trace.ts";
import type { TraceSpan } from "../../src/distributed/diagnostics/trace.ts";
import { buildSwarmClosedLoopNormal, SWARM_SEQ } from "../../src/distributed/diagnostics/scenarios/swarm-closed-loop.ts";
import { PIPE_SEQ, buildPipelineInferenceNormal } from "../../src/distributed/diagnostics/scenarios/pipeline-inference.ts";
import { auditForbidden } from "../../src/distributed/determinism.ts";

const SIX_TYPES = ["skill-logic", "prompt-defect", "context-loss", "external-dep", "model-hallucination", "tool-call"] as const;

/** 按规范方式运行一个故障用例（与 pipeline/evolver/tests 共用同一入口） */
function runFault(spec: DiagFaultSpec, seed: number): TraceFixture {
  return spec.inject(normalTraceBuilder(spec, seed), { seed });
}

describe("DIAG_FAULT_LIBRARY（u-e30 V03）", () => {
  it("≥12 用例且 6 类根因各 ≥2 组；coveredTypes 去重数 = 6", () => {
    expect(DIAG_FAULT_LIBRARY.length).toBeGreaterThanOrEqual(12);
    const types = new Set(DIAG_FAULT_LIBRARY.map((s) => s.rootType));
    expect(types.size).toBe(6);
    for (const t of SIX_TYPES) {
      const count = DIAG_FAULT_LIBRARY.filter((s) => s.rootType === t).length;
      expect(count, `根因类型 ${t} 至少 2 组`).toBeGreaterThanOrEqual(2);
    }
  });

  it("id 命名符合 <rootType>-<变体>；每用例 groundTruth.failedSpans 非空且 traceId 确定性", () => {
    for (const spec of DIAG_FAULT_LIBRARY) {
      expect(spec.id).toMatch(new RegExp(`^${spec.rootType}-`));
      const a = runFault(spec, 20260930);
      const b = runFault(spec, 20260930);
      // 同 seed 两次：traceId 一致、digest 一致、groundTruth 一致
      expect(a.traceId).toBe(b.traceId);
      expect(traceDigest(a.spans)).toBe(traceDigest(b.spans));
      expect(a.groundTruth).toEqual(b.groundTruth);
      expect(a.groundTruth.failedSpans.length, `用例 ${spec.id} failedSpans 非空`).toBeGreaterThan(0);
      expect(a.groundTruth.failedNodes.length).toBeGreaterThan(0);
      expect(a.traceId).toBe(a.spans[0].traceId);
      expect(a.traceId).toMatch(/^trace:(swarm-closed-loop|pipeline-inference):/);
    }
  });

  it("同 seed 不同用例 traceId 互异；不同 seed 同用例 traceId 互异（变体派生）", () => {
    const a = runFault(DIAG_FAULT_LIBRARY[0], 20260930);
    const b = runFault(DIAG_FAULT_LIBRARY[1], 20260930);
    expect(a.traceId).not.toBe(b.traceId);
    const c = runFault(DIAG_FAULT_LIBRARY[0], 20260931);
    expect(a.traceId).not.toBe(c.traceId);
  });

  it("variantSeedFor 与 normalTraceBuilder 配合：base(vs) 的 traceId 尾段 == vs", () => {
    const spec = DIAG_FAULT_LIBRARY[0];
    const seed = 20260930;
    const vs = variantSeedFor(seed, spec.id);
    const base = normalTraceBuilder(spec, seed);
    const spans = base(vs);
    expect(spans[0].traceId).toBe(`trace:${spec.scenario}:${spec.id}:${vs}`);
  });

  it("auditForbidden：全部 12 用例 fixture 构建不触碰 Date.now / Math.random", () => {
    const audit = auditForbidden(() => {
      for (const spec of DIAG_FAULT_LIBRARY) runFault(spec, 20260930);
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });
});

describe("场景 A：swarm-closed-loop（u-e30 V04）", () => {
  const aCases = DIAG_FAULT_LIBRARY.filter((s) => s.scenario === "swarm-closed-loop");

  it("场景 A 用例数 ≥6 且 6 类各至少 1 例", () => {
    expect(aCases.length).toBeGreaterThanOrEqual(6);
    const types = new Set(aCases.map((s) => s.rootType));
    expect(types.size).toBe(6);
  });

  it("正常轨迹结构：三角色闭环、SWARM_SEQ 定位稳定、同 seed 两次 digest 相同", () => {
    const a = buildSwarmClosedLoopNormal({ faultId: "probe-a", seed: 20260930, variantSeed: variantSeedFor(20260930, "probe-a") });
    const b = buildSwarmClosedLoopNormal({ faultId: "probe-a", seed: 20260930, variantSeed: variantSeedFor(20260930, "probe-a") });
    expect(traceDigest(a)).toBe(traceDigest(b));
    expect(a.length).toBe(9);
    // 三角色闭环：explorer → worker → validator
    expect(a[0].agentId).toBe("explorer");
    expect(a[SWARM_SEQ.skillInput].agentId).toBe("worker");
    expect(a[SWARM_SEQ.skillOutput].kind).toBe("skill-output");
    expect(a[SWARM_SEQ.toolCall].kind).toBe("tool-call");
    expect(a[8].agentId).toBe("validator");
    // 上下文链路：context-pass 与 skill-input 的 contextHash 一致
    expect(a[2].contextHash).toBe(a[SWARM_SEQ.skillInput].contextHash);
  });

  it("不同 variantSeed 轨迹细节不同但结构稳定（故障模式相同）", () => {
    const vs1 = 100;
    const vs2 = 200;
    const a = buildSwarmClosedLoopNormal({ faultId: "probe-a", seed: 20260930, variantSeed: vs1 });
    const b = buildSwarmClosedLoopNormal({ faultId: "probe-a", seed: 20260930, variantSeed: vs2 });
    expect(traceDigest(a)).not.toBe(traceDigest(b));
    expect(a.map((s) => s.kind)).toEqual(b.map((s) => s.kind));
  });

  it("场景 A 各用例失败定位符合注入语义", () => {
    const byId = new Map(aCases.map((s) => [s.id, s]));
    const cases: Array<{ id: string; expectKind: string; expectCode?: string }> = [
      { id: "skill-logic-calc-a", expectKind: "skill-output" },
      { id: "prompt-defect-vague-a", expectKind: "skill-output" },
      { id: "context-loss-split-a", expectKind: "skill-input" },
      { id: "external-dep-api-a", expectKind: "tool-call", expectCode: "external-dep" },
      { id: "model-hallucination-drift-a", expectKind: "skill-output" },
      { id: "tool-call-badarg-a", expectKind: "tool-call", expectCode: "tool-call-error" },
    ];
    for (const c of cases) {
      const spec = byId.get(c.id);
      expect(spec, `用例 ${c.id} 存在`).toBeDefined();
      const fx = runFault(spec!, 20260930);
      const failed = fx.spans.find((s) => s.spanId === fx.groundTruth.failedSpans[0]);
      expect(failed, `用例 ${c.id} 失败 span 定位`).toBeDefined();
      expect(failed!.kind, `用例 ${c.id} 注入层`).toBe(c.expectKind);
      if (c.expectCode) expect(failed!.error?.code).toBe(c.expectCode);
    }
  });
});

describe("场景 B：pipeline-inference（u-e30 V05）", () => {
  const bCases = DIAG_FAULT_LIBRARY.filter((s) => s.scenario === "pipeline-inference");

  it("场景 B 用例数 ≥6 且覆盖 6 类", () => {
    expect(bCases.length).toBeGreaterThanOrEqual(6);
    const types = new Set(bCases.map((s) => s.rootType));
    expect(types.size).toBe(6);
  });

  it("正常轨迹：子链 ≥8 任务、同 seed 两次 digest 相同、无失败 span", () => {
    const a = buildPipelineInferenceNormal({ faultId: "probe-b", seed: 20260930, variantSeed: 1 });
    const b = buildPipelineInferenceNormal({ faultId: "probe-b", seed: 20260930, variantSeed: 1 });
    expect(traceDigest(a)).toBe(traceDigest(b));
    expect(a.length).toBe(2 + 8 * 4);
    expect(a.filter((s) => s.status === "failed")).toHaveLength(0);
    expect(a[PIPE_SEQ.stageOutput(0)].kind).toBe("skill-output");
    expect(a[PIPE_SEQ.stageInput(0)].kind).toBe("skill-input");
    // 8 个任务 skill-output 全部存在
    for (let i = 0; i < 8; i++) expect(a[PIPE_SEQ.stageOutput(i)].skillId).toBeTruthy();
  });

  it("external-dep-partition-b 复用 SchedulerFaults 分区：n1 段 tool-call 失败且 error.code=external-dep", () => {
    const spec = bCases.find((s) => s.id === "external-dep-partition-b")!;
    const fx = runFault(spec, 20260930);
    const failed = fx.spans.filter((s) => fx.groundTruth.failedSpans.includes(s.spanId));
    expect(failed.length).toBeGreaterThan(0);
    for (const f of failed) {
      expect(f.kind).toBe("tool-call");
      expect(f.nodeId).toBe("n1");
      expect(f.status).toBe("failed");
      expect(f.error?.code).toBe("external-dep");
    }
  });

  it("tool-call-crash-b 复用 node.crash()：n1 段 tool-call 失败且 error.code=tool-call-error", () => {
    const spec = bCases.find((s) => s.id === "tool-call-crash-b")!;
    const fx = runFault(spec, 20260930);
    const failed = fx.spans.filter((s) => fx.groundTruth.failedSpans.includes(s.spanId));
    expect(failed.length).toBeGreaterThan(0);
    for (const f of failed) {
      expect(f.kind).toBe("tool-call");
      expect(f.nodeId).toBe("n1");
      expect(f.status).toBe("failed");
      expect(f.error?.code).toBe("tool-call-error");
    }
  });

  it("场景 B 逻辑类用例失败定位符合注入语义", () => {
    const byId = new Map(bCases.map((s) => [s.id, s]));
    const logicCases: Array<{ id: string; expectSeq: number; expectKind: string }> = [
      { id: "skill-logic-loop-b", expectSeq: PIPE_SEQ.stageOutput(0), expectKind: "skill-output" },
      { id: "prompt-defect-vague-b", expectSeq: PIPE_SEQ.stageOutput(1), expectKind: "skill-output" },
      { id: "context-loss-bridge-b", expectSeq: PIPE_SEQ.stageInput(0), expectKind: "skill-input" },
      { id: "model-hallucination-confab-b", expectSeq: PIPE_SEQ.stageOutput(2), expectKind: "skill-output" },
    ];
    for (const c of logicCases) {
      const spec = byId.get(c.id);
      expect(spec, `用例 ${c.id} 存在`).toBeDefined();
      const fx = runFault(spec!, 20260930);
      const failed = fx.spans.find((s) => s.spanId === fx.groundTruth.failedSpans[0]);
      expect(failed, `用例 ${c.id} 失败 span 定位`).toBeDefined();
      expect(failed!.kind, `用例 ${c.id} 注入层`).toBe(c.expectKind);
      expect(fx.spans.indexOf(failed!), `用例 ${c.id} 目标 seq`).toBe(c.expectSeq);
    }
  });

  it("复用机制：故障轨迹与正常轨迹同 spanId 比对的 failedSpans 是增量失败（机器比对，非手填）", () => {
    const normal = buildPipelineInferenceNormal({ faultId: "external-dep-partition-b", seed: 20260930, variantSeed: variantSeedFor(20260930, "external-dep-partition-b") });
    const spec = bCases.find((s) => s.id === "external-dep-partition-b")!;
    const fx = runFault(spec, 20260930);
    const normalById = new Map(normal.map((s) => [s.spanId, s]));
    for (const id of fx.groundTruth.failedSpans) {
      const n = normalById.get(id);
      expect(n, `正常轨迹存在同 spanId ${id}`).toBeDefined();
      expect(n!.status, `正常轨迹中 ${id} 非失败`).not.toBe("failed");
    }
  });
});
