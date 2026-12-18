/** TraceSpan 建模 / span 命名 / digest 确定性 / jsonl 落盘单测（u-e30 V01）。 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TraceExporter, spanRef, traceDigest } from "../../src/distributed/diagnostics/trace.ts";
import type { TraceSpan } from "../../src/distributed/diagnostics/trace.ts";
import { auditForbidden } from "../../src/distributed/determinism.ts";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

/** 确定性构造一条编排层 + 执行层 span 序列（模拟正常轨迹） */
function buildSpans(exporter: TraceExporter, stepBase = 0): TraceSpan[] {
  const task = exporter.record({
    kind: "task-decompose",
    layer: "orchestration",
    parentId: null,
    nodeId: "n0",
    agentId: "explorer",
    taskId: "task-a",
    beginStep: stepBase,
    endStep: stepBase + 1,
    status: "ok",
    input: { goal: "医学影像二分类" },
    output: { subtasks: ["检索", "实验"] },
  });
  const dispatch = exporter.record({
    kind: "skill-dispatch",
    layer: "orchestration",
    parentId: task.spanId,
    nodeId: "n1",
    agentId: "worker",
    taskId: "task-a",
    skillId: "exp-runner",
    beginStep: stepBase + 2,
    endStep: stepBase + 3,
    status: "ok",
  });
  const input = exporter.record({
    kind: "skill-input",
    layer: "skill-execution",
    parentId: dispatch.spanId,
    nodeId: "n1",
    agentId: "worker",
    taskId: "task-a",
    skillId: "exp-runner",
    beginStep: stepBase + 3,
    status: "ok",
    contextHash: "0xabc",
  });
  exporter.record({
    kind: "skill-output",
    layer: "skill-execution",
    parentId: input.spanId,
    nodeId: "n1",
    agentId: "worker",
    taskId: "task-a",
    skillId: "exp-runner",
    beginStep: stepBase + 4,
    endStep: stepBase + 5,
    status: "ok",
    output: { auc: 0.88 },
  });
  return exporter.spans();
}

describe("TraceExporter / TraceSpan（u-e30 V01）", () => {
  it("span 命名：spanId = traceId:seq，seq 从 0 递增", () => {
    const exp = new TraceExporter({ seed: 20260930, scenario: "swarm-closed-loop", faultId: "skill-logic-a" });
    const spans = buildSpans(exp);
    expect(spans.length).toBe(4);
    expect(spans[0].spanId).toBe(`${spans[0].traceId}:0`);
    expect(spans[1].spanId).toBe(`${spans[1].traceId}:1`);
    expect(spans[2].spanId).toBe(`${spans[2].traceId}:2`);
    expect(spans[3].spanId).toBe(`${spans[3].traceId}:3`);
    expect(spans[0].traceId).toMatch(/^trace:swarm-closed-loop:skill-logic-a:[0-9a-f]+$/);
  });

  it("双层面字段约定：编排层必填 taskId，执行层必填 skillId", () => {
    const exp = new TraceExporter({ seed: 1, scenario: "pipeline-inference", faultId: "f1" });
    const spans = buildSpans(exp);
    expect(spans[0].layer).toBe("orchestration");
    expect(spans[0].taskId).toBe("task-a");
    expect(spans[2].layer).toBe("skill-execution");
    expect(spans[2].skillId).toBe("exp-runner");
  });

  it("span.ref 为不可变指纹：同输入两次 record 的 ref 相同，篡改后变化", () => {
    const a = new TraceExporter({ seed: 42, scenario: "s", faultId: "f" });
    const b = new TraceExporter({ seed: 42, scenario: "s", faultId: "f" });
    const sa = buildSpans(a);
    const sb = buildSpans(b);
    for (let i = 0; i < sa.length; i++) {
      expect(sa[i].ref).toBe(sb[i].ref);
      expect(sa[i].ref).toMatch(/^0x[0-9a-f]{8}$/);
    }
    // 篡改 output 后指纹变化
    const mutated: TraceSpan = { ...sa[0], output: { subtasks: ["篡改"] } };
    expect(spanRef(mutated)).not.toBe(sa[0].ref);
  });

  it("digest 确定性：同 seed 两次 digest 相同，不同 seed 不同；traceDigest 与 digest 一致", () => {
    const a = new TraceExporter({ seed: 20260930, scenario: "swarm-closed-loop", faultId: "ctx-loss-a" });
    const b = new TraceExporter({ seed: 20260930, scenario: "swarm-closed-loop", faultId: "ctx-loss-a" });
    const c = new TraceExporter({ seed: 20260931, scenario: "swarm-closed-loop", faultId: "ctx-loss-a" });
    buildSpans(a);
    buildSpans(b);
    buildSpans(c);
    expect(a.digest()).toBe(b.digest());
    expect(a.digest()).not.toBe(c.digest());
    expect(traceDigest(a.spans())).toBe(a.digest());
  });

  it("variantSeed 派生：同 faultId 不同 variant 的 traceId 不同（重复诊断变体）", () => {
    const v0 = new TraceExporter({ seed: 7, scenario: "s", faultId: "tool-call-a", variant: 0 });
    const v1 = new TraceExporter({ seed: 7, scenario: "s", faultId: "tool-call-a", variant: 1 });
    const v0b = new TraceExporter({ seed: 7, scenario: "s", faultId: "tool-call-a", variant: 0 });
    expect(v0.traceId()).toBe(v0b.traceId());
    expect(v0.traceId()).not.toBe(v1.traceId());
    expect(v0.variantSeed()).not.toBe(v1.variantSeed());
  });

  it("exportJsonl：落盘行序稳定，同 seed 两次文件内容一致", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "trace-jsonl-"));
    tmpDirs.push(dir);
    const a = new TraceExporter({ seed: 99, scenario: "pipeline-inference", faultId: "ext-dep-a" });
    const b = new TraceExporter({ seed: 99, scenario: "pipeline-inference", faultId: "ext-dep-a" });
    buildSpans(a);
    buildSpans(b);
    const fa = a.exportJsonl(dir);
    const fb = b.exportJsonl(dir);
    expect(fa).toBe(fb);
    const lines = readFileSync(fa, "utf8").trim().split("\n");
    expect(lines.length).toBe(4);
    for (const line of lines) {
      const parsed = JSON.parse(line) as TraceSpan;
      expect(parsed.ref).toMatch(/^0x[0-9a-f]{8}$/);
    }
  });

  it("auditForbidden：digest 计算全程不触碰 Date.now / Math.random", () => {
    const exp = new TraceExporter({ seed: 5, scenario: "s", faultId: "f" });
    buildSpans(exp);
    const audit = auditForbidden(() => {
      void exp.digest();
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });

  it("参数校验：非法 seed / 空 scenario / 空 faultId / 非法 variant 抛中文错误", () => {
    expect(() => new TraceExporter({ seed: -1, scenario: "s", faultId: "f" })).toThrow(/非负整数/);
    expect(() => new TraceExporter({ seed: 1, scenario: "", faultId: "f" })).toThrow(/非空字符串/);
    expect(() => new TraceExporter({ seed: 1, scenario: "s", faultId: "" })).toThrow(/非空字符串/);
    expect(() => new TraceExporter({ seed: 1, scenario: "s", faultId: "f", variant: -1 })).toThrow(/非负整数/);
  });
});
