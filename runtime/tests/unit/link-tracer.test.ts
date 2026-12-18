/** 故障链路追踪单测（u-e30 V07）：传播路径 / 影响范围 / 确定性。 */

import { describe, expect, it } from "vitest";
import { LinkTracer } from "../../src/distributed/diagnostics/link-tracer.ts";
import { AnomalyDetector } from "../../src/distributed/diagnostics/anomaly.ts";
import { DIAG_FAULT_LIBRARY, normalTraceBuilder } from "../../src/distributed/diagnostics/fault-library.ts";
import { auditForbidden } from "../../src/distributed/determinism.ts";

const T = "trace:test:link:1";

/** 构造一条链路测试 span（parentId 构建父子链） */
function span(p: { id: string; parentId?: string | null; kind: "task-decompose" | "skill-dispatch" | "skill-input" | "tool-call" | "skill-output"; node: string; task: string; step: number; status: "ok" | "failed" | "pending"; endStep?: number; error?: { code: string; message: string } }): any {
  return {
    spanId: p.id,
    traceId: T,
    seq: 0,
    parentId: p.parentId ?? null,
    layer: p.kind === "tool-call" || p.kind === "skill-input" || p.kind === "skill-output" ? "skill-execution" : "orchestration",
    kind: p.kind,
    nodeId: p.node,
    agentId: "worker",
    taskId: p.task,
    beginStep: p.step,
    endStep: p.endStep,
    status: p.status,
    error: p.error,
    ref: "0x00000000",
  };
}

/** 任务链：task → dispatch → input → tool（tool 失败） */
function failingChain(): any[] {
  return [
    span({ id: "root", kind: "task-decompose", node: "n0", task: "task-a", step: 0, status: "ok", endStep: 1 }),
    span({ id: "disp", parentId: "root", kind: "skill-dispatch", node: "n1", task: "task-a", step: 2, status: "ok", endStep: 3 }),
    span({ id: "inp", parentId: "disp", kind: "skill-input", node: "n1", task: "task-a", step: 3, status: "ok" }),
    span({ id: "tool", parentId: "inp", kind: "tool-call", node: "n1", task: "task-a", step: 4, status: "failed", endStep: 5, error: { code: "tool-call-error", message: "工具失败" } }),
  ];
}

describe("LinkTracer（u-e30 V07）", () => {
  it("path 沿 parentId 回溯：根因 tool → input → dispatch → task", () => {
    const spans = failingChain();
    const anomalies = new AnomalyDetector({ seed: 1 }).detect(spans).anomalies;
    const res = new LinkTracer().trace(spans, anomalies);
    expect(res.links).toHaveLength(1);
    const link = res.links[0];
    expect(link.rootSpanId).toBe("tool");
    expect(link.rootNodeId).toBe("n1");
    expect(link.path.map((n) => n.spanId)).toEqual(["tool", "inp", "disp", "root"]);
    expect(link.hopCount).toBe(3);
    expect(link.score).toBe(1);
  });

  it("影响范围：impactedNodes/impactedSpans/impactedTasks 与预期一致", () => {
    const spans = failingChain();
    const anomalies = new AnomalyDetector({ seed: 1 }).detect(spans).anomalies;
    const res = new LinkTracer().trace(spans, anomalies);
    expect(res.impactedNodes).toEqual(["n0", "n1"]);
    expect(res.impactedSpans).toEqual(["disp", "inp", "root", "tool"]);
    expect(res.impactedTasks).toEqual(["task-a"]);
  });

  it("多条异常 → 多条链路，rootSpanId 字典序稳定", () => {
    const spans = [
      span({ id: "root", kind: "task-decompose", node: "n0", task: "task-a", step: 0, status: "ok", endStep: 1 }),
      span({ id: "disp1", parentId: "root", kind: "skill-dispatch", node: "n1", task: "task-a", step: 2, status: "ok", endStep: 3 }),
      span({ id: "inp1", parentId: "disp1", kind: "skill-input", node: "n1", task: "task-a", step: 3, status: "ok" }),
      span({ id: "tool1", parentId: "inp1", kind: "tool-call", node: "n1", task: "task-a", step: 4, status: "failed", endStep: 5, error: { code: "external-dep", message: "外部超时" } }),
      span({ id: "disp2", parentId: "root", kind: "skill-dispatch", node: "n2", task: "task-b", step: 6, status: "ok", endStep: 7 }),
      span({ id: "inp2", parentId: "disp2", kind: "skill-input", node: "n2", task: "task-b", step: 7, status: "ok" }),
      span({ id: "tool2", parentId: "inp2", kind: "tool-call", node: "n2", task: "task-b", step: 8, status: "failed", endStep: 9, error: { code: "tool-call-error", message: "参数错误" } }),
    ];
    const anomalies = new AnomalyDetector({ seed: 1 }).detect(spans).anomalies;
    const res = new LinkTracer().trace(spans, anomalies);
    expect(res.links).toHaveLength(2);
    expect(res.links[0].rootSpanId).toBe("tool1");
    expect(res.links[1].rootSpanId).toBe("tool2");
  });

  it("审计：trace 全程不触碰 Date.now / Math.random；非法参数抛中文错误", () => {
    const audit = auditForbidden(() => {
      const spans = failingChain();
      const anomalies = new AnomalyDetector({ seed: 1 }).detect(spans).anomalies;
      new LinkTracer().trace(spans, anomalies);
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
    expect(() => new LinkTracer().trace(null as never, [])).toThrow(/需要 spans 形如 TraceSpan\[\]/);
  });
});

describe("DIAG_FAULT_LIBRARY × LinkTracer（故障库联动）", () => {
  it("每用例链路非空：至少 1 条 link，影响范围含根因 span 与根因节点", () => {
    for (const spec of DIAG_FAULT_LIBRARY) {
      const fx = spec.inject(normalTraceBuilder(spec, 20260930), { seed: 20260930 });
      const anomalies = new AnomalyDetector({ seed: 20260930 }).detect(fx.spans).anomalies;
      const res = new LinkTracer().trace(fx.spans, anomalies);
      expect(res.links.length, `用例 ${spec.id} links 非空`).toBeGreaterThan(0);
      for (const id of fx.groundTruth.failedSpans) {
        expect(res.impactedSpans, `用例 ${spec.id} 根因 span 在影响范围`).toContain(id);
      }
      for (const n of fx.groundTruth.failedNodes) {
        expect(res.impactedNodes, `用例 ${spec.id} 根因节点在影响范围`).toContain(n);
      }
    }
  });
});
