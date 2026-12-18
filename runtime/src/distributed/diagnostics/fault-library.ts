/** 诊断故障库（u-e30 V03）：6 类根因 × ≥2 组 = ≥12 用例，数据驱动 + 确定性注入。
 *
 * - `TraceFixture`：一次故障诊断的输入（轨迹 + groundTruth，机器可核对）；
 * - `DiagFaultSpec`：数据驱动故障用例（新增用例只加行）；
 * - `DIAG_FAULT_LIBRARY`：6 类根因各 2 组变体 = 12 用例，场景 A/B 各 6；
 *   groundTruth 由 inject() 内部按注入机制标注，禁止运行时改写（反欺骗）；
 * - 场景 B 网络/节点故障复用既有 `SchedulerFaults` / `node.crash()`，不新造注入框架。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { deriveSeed } from "../determinism.ts";
import type { SchedulerFaults } from "../scheduler.ts";
import { spanRef } from "./trace.ts";
import type { TraceLayer, TraceSpan } from "./trace.ts";
import type { RootCauseType } from "./classifier.ts";
import { SWARM_SEQ, buildSwarmClosedLoopNormal } from "./scenarios/swarm-closed-loop.ts";
import { PIPE_SEQ, buildPipelineInferenceNormal } from "./scenarios/pipeline-inference.ts";

/** 一次故障诊断的输入：带 groundTruth 标注的确定性轨迹 */
export interface TraceFixture {
  traceId: string;
  seed: number;
  scenario: string;
  spans: TraceSpan[];
  groundTruth: { faultId: string; rootType: RootCauseType; failedNodes: string[]; failedSpans: string[] };
}

/** 数据驱动故障用例（groundTruth 由 inject 内部标注，禁止运行时改写） */
export interface DiagFaultSpec {
  id: string;
  /** ground truth 根因（covered_types 计数源） */
  rootType: RootCauseType;
  scenario: "swarm-closed-loop" | "pipeline-inference";
  /** 注入层 */
  layer: TraceLayer;
  /** 注入参数表（确定性） */
  params: Record<string, number | string[]>;
  /** 确定性注入脚本：接收基础轨迹构建器，按参数篡改 span 字段 / 节点状态，产出带 groundTruth 的 fixture。
   *  opts.variantSeed 为重复诊断变体（缺省用用例级种子，向后兼容；V10 起 evolver/pipeline 传入真实变体）。 */
  inject(base: (variantSeed: number) => TraceSpan[], opts: { seed: number; variantSeed?: number }): TraceFixture;
}

/** 基础轨迹构建器：给定 variantSeed 产出该故障的**正常**轨迹 span */
export type TraceBaseBuilder = (variantSeed: number) => TraceSpan[];

/** 用例级种子：`diag:<faultId>`（设计 §7.6） */
export function variantSeedFor(seed: number, faultId: string): number {
  return deriveSeed(seed, `diag:${faultId}`);
}

/** 按场景为故障用例构造正常轨迹构建器（pipeline/evolver/tests 与 inject 共用） */
export function normalTraceBuilder(spec: { scenario: DiagFaultSpec["scenario"]; id: string }, seed: number): TraceBaseBuilder {
  return (variantSeed) =>
    spec.scenario === "swarm-closed-loop"
      ? buildSwarmClosedLoopNormal({ faultId: spec.id, seed, variantSeed })
      : buildPipelineInferenceNormal({ faultId: spec.id, seed, variantSeed });
}

/** 篡改 span 的确定性辅助：合并 patch 后重算 ref（保持指纹与内容一致） */
function tamper(span: TraceSpan, patch: Partial<Omit<TraceSpan, "spanId" | "traceId" | "seq" | "ref">>): TraceSpan {
  const next: TraceSpan = { ...span, ...patch, ref: "" };
  next.ref = spanRef(next);
  return next;
}

/** 按 seq 篡改一条 span，返回新轨迹 + 被篡改 span 的 groundTruth 定位 */
function patchBySeq(spans: TraceSpan[], seq: number, patch: Partial<Omit<TraceSpan, "spanId" | "traceId" | "seq" | "ref">>): {
  spans: TraceSpan[];
  failed: string[];
  nodes: string[];
} {
  const target = spans[seq];
  if (!target) {
    throw new Error(`篡改失败：seq ${seq} 不存在（正常轨迹共 ${spans.length} 条）`);
  }
  const patched = tamper(target, patch);
  const next = spans.map((s, i) => (i === seq ? patched : s));
  return { spans: next, failed: [target.spanId], nodes: [target.nodeId] };
}

/** 场景 A（swarm-closed-loop）故障用例工厂：按参数表篡改确定性字段 */
function makeSwarmFixture(opts: {
  id: string;
  rootType: RootCauseType;
  layer: TraceLayer;
  params: Record<string, number | string[]>;
  tamper: (normal: TraceSpan[]) => { spans: TraceSpan[]; failed: string[]; nodes: string[] };
}): DiagFaultSpec {
  return {
    id: opts.id,
    rootType: opts.rootType,
    scenario: "swarm-closed-loop",
    layer: opts.layer,
    params: opts.params,
    inject: (base, o) => {
      const vs = o.variantSeed ?? variantSeedFor(o.seed, opts.id);
      const normal = base(vs);
      const { spans, failed, nodes } = opts.tamper(normal);
      return {
        traceId: normal[0].traceId,
        seed: o.seed,
        scenario: "swarm-closed-loop",
        spans,
        groundTruth: {
          faultId: opts.id,
          rootType: opts.rootType,
          failedNodes: [...new Set(nodes)].sort(),
          failedSpans: failed,
        },
      };
    },
  };
}

/** 场景 B（pipeline-inference）故障用例工厂：逻辑类篡改字段 / 网络节点类复用既有机制重跑 */
function makePipelineFixture(opts: {
  id: string;
  rootType: RootCauseType;
  layer: TraceLayer;
  params: Record<string, number | string[]>;
  tamper?: (normal: TraceSpan[]) => { spans: TraceSpan[]; failed: string[]; nodes: string[] };
  faults?: SchedulerFaults;
  crashNodes?: string[];
}): DiagFaultSpec {
  return {
    id: opts.id,
    rootType: opts.rootType,
    scenario: "pipeline-inference",
    layer: opts.layer,
    params: opts.params,
    inject: (base, o) => {
      const vs = o.variantSeed ?? variantSeedFor(o.seed, opts.id);
      const normal = base(vs);
      if (opts.tamper) {
        const { spans, failed, nodes } = opts.tamper(normal);
        return {
          traceId: normal[0].traceId,
          seed: o.seed,
          scenario: "pipeline-inference",
          spans,
          groundTruth: {
            faultId: opts.id,
            rootType: opts.rootType,
            failedNodes: [...new Set(nodes)].sort(),
            failedSpans: failed,
          },
        };
      }
      // 复用既有 FaultPlan 机制：SchedulerFaults / crash() 重跑真实消息流
      const fault = buildPipelineInferenceNormal({
        faultId: opts.id,
        seed: o.seed,
        variantSeed: vs,
        faults: opts.faults,
        crashNodes: opts.crashNodes,
      });
      const normalById = new Map(normal.map((s) => [s.spanId, s]));
      const failed: string[] = [];
      const nodes = new Set<string>();
      for (const f of fault) {
        const n = normalById.get(f.spanId);
        if (f.status === "failed" && n?.status !== "failed") {
          failed.push(f.spanId);
          nodes.add(f.nodeId);
        }
      }
      if (failed.length === 0) {
        throw new Error(`故障注入未生效：用例 ${opts.id} 的故障轨迹无新增失败 span（请检查注入参数）`);
      }
      return {
        traceId: fault[0].traceId,
        seed: o.seed,
        scenario: "pipeline-inference",
        spans: fault,
        groundTruth: {
          faultId: opts.id,
          rootType: opts.rootType,
          failedNodes: [...nodes].sort(),
          failedSpans: failed,
        },
      };
    },
  };
}

/** 场景 B 外部依赖注入：n1 ↔ 外部服务 n3 网络分区（复用既有 SchedulerFaults 机制；单条组对 = [[groupA],[groupB]]） */
const EXT_DEP_PARTITION = [[["n1"], ["n3"]]] as unknown as [string[], string[]][];

/** 数据驱动故障库：6 类根因 × ≥2 组参数 = 12 用例（新增用例只加行） */
export const DIAG_FAULT_LIBRARY: readonly DiagFaultSpec[] = [
  // ── 场景 A：swarm 三角色闭环（6 类各 1 例，按参数表篡改确定性字段）──
  makeSwarmFixture({
    id: "skill-logic-calc-a",
    rootType: "skill-logic",
    layer: "skill-execution",
    params: { seq: SWARM_SEQ.skillOutput },
    tamper: (normal) =>
      patchBySeq(normal, SWARM_SEQ.skillOutput, {
        status: "failed",
        error: { code: "logic-error", message: "计算错误：特征加权用错" },
        endStep: undefined,
      }),
  }),
  makeSwarmFixture({
    id: "prompt-defect-vague-a",
    rootType: "prompt-defect",
    layer: "skill-execution",
    params: { seq: SWARM_SEQ.skillOutput },
    tamper: (normal) =>
      patchBySeq(normal, SWARM_SEQ.skillOutput, {
        status: "failed",
        error: { code: "prompt-defect", message: "提示词缺少约束导致输出偏离" },
        endStep: undefined,
      }),
  }),
  makeSwarmFixture({
    id: "context-loss-split-a",
    rootType: "context-loss",
    layer: "skill-execution",
    params: { seq: SWARM_SEQ.skillInput },
    tamper: (normal) =>
      patchBySeq(normal, SWARM_SEQ.skillInput, {
        contextHash: "ctx:b2",
      }),
  }),
  makeSwarmFixture({
    id: "external-dep-api-a",
    rootType: "external-dep",
    layer: "skill-execution",
    params: { seq: SWARM_SEQ.toolCall },
    tamper: (normal) =>
      patchBySeq(normal, SWARM_SEQ.toolCall, {
        status: "failed",
        error: { code: "external-dep", message: "外部数据集 API 超时" },
      }),
  }),
  makeSwarmFixture({
    id: "model-hallucination-drift-a",
    rootType: "model-hallucination",
    layer: "skill-execution",
    params: { seq: SWARM_SEQ.skillOutput, driftThreshold: 0.6 },
    tamper: (normal) =>
      patchBySeq(normal, SWARM_SEQ.skillOutput, {
        output: { textHash: "0xdrift", expectedHash: "0xbase", driftRate: 0.8 },
      }),
  }),
  makeSwarmFixture({
    id: "tool-call-badarg-a",
    rootType: "tool-call",
    layer: "skill-execution",
    params: { seq: SWARM_SEQ.toolCall },
    tamper: (normal) =>
      patchBySeq(normal, SWARM_SEQ.toolCall, {
        status: "failed",
        error: { code: "tool-call-error", message: "工具参数校验失败" },
      }),
  }),

  // ── 场景 B：推理流水线（6 类各 1 例；网络/节点类复用既有 FaultPlan 机制）──
  makePipelineFixture({
    id: "skill-logic-loop-b",
    rootType: "skill-logic",
    layer: "skill-execution",
    params: { stage: 0 },
    tamper: (normal) =>
      patchBySeq(normal, PIPE_SEQ.stageOutput(0), {
        status: "failed",
        error: { code: "logic-error", message: "循环上界计算错误" },
        endStep: undefined,
      }),
  }),
  makePipelineFixture({
    id: "prompt-defect-vague-b",
    rootType: "prompt-defect",
    layer: "skill-execution",
    params: { stage: 1 },
    tamper: (normal) =>
      patchBySeq(normal, PIPE_SEQ.stageOutput(1), {
        status: "failed",
        error: { code: "prompt-defect", message: "提示词缺少关键约束" },
        endStep: undefined,
      }),
  }),
  makePipelineFixture({
    id: "context-loss-bridge-b",
    rootType: "context-loss",
    layer: "skill-execution",
    params: { stage: 0 },
    tamper: (normal) =>
      patchBySeq(normal, PIPE_SEQ.stageInput(0), {
        contextHash: "ctx:stale",
      }),
  }),
  makePipelineFixture({
    id: "external-dep-partition-b",
    rootType: "external-dep",
    layer: "skill-execution",
    params: { partition: ["n1;n3"] },
    // 复用 SchedulerFaults 分区：n1↔n3 消息全部丢弃 → n1 各段 tool-call 失败
    faults: { partition: EXT_DEP_PARTITION, fromStep: 0 },
  }),
  makePipelineFixture({
    id: "model-hallucination-confab-b",
    rootType: "model-hallucination",
    layer: "skill-execution",
    params: { stage: 2, driftThreshold: 0.6 },
    tamper: (normal) =>
      patchBySeq(normal, PIPE_SEQ.stageOutput(2), {
        output: { textHash: "0xconfab", expectedHash: "0xreal", driftRate: 0.9 },
      }),
  }),
  makePipelineFixture({
    id: "tool-call-crash-b",
    rootType: "tool-call",
    layer: "skill-execution",
    params: { crashNodes: ["n1"] },
    // 复用 node.crash()：n1 崩溃 → n1 各段 tool-call 失败
    crashNodes: ["n1"],
  }),
];
