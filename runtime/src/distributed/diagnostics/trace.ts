/** 运行轨迹统一结构化建模（u-e30 V01）。
 *
 * - TraceSpan：编排层（task-decompose / skill-dispatch / context-pass）与
 *   Skill 执行层（skill-input / skill-output / tool-call / anomaly）双层面统一模型；
 * - TraceExporter：事件驱动收集，每条 span 一次 record() 落定，禁止事后修改；
 *   traceId 内 seq 从 0 递增保证确定性，span.ref = FNV-1a(canonicalJson(span)) 为不可变指纹，
 *   digest(traceId) 为整条轨迹摘要（黄金哈希输入）；
 * - 时间一律取逻辑步（scheduler.now()），不触碰真实时钟；随机一律 seed 派生。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveWithin } from "../../shared/path-containment.ts";
import { canonicalJson, deriveSeed, fnv1aHex } from "../determinism.ts";

/** 轨迹层次：编排层 / Skill 执行层 */
export type TraceLayer = "orchestration" | "skill-execution";

/** span 种类：编排层 task-decompose / skill-dispatch / context-pass；执行层 skill-input / skill-output / tool-call / anomaly */
export type SpanKind =
  | "task-decompose"
  | "skill-dispatch"
  | "context-pass"
  | "skill-input"
  | "skill-output"
  | "tool-call"
  | "anomaly";

/** span 状态 */
export type SpanStatus = "ok" | "failed" | "pending";

/** 轨迹 span（设计文档 §3） */
export interface TraceSpan {
  /** `${traceId}:${seq}`，确定性生成 */
  spanId: string;
  /** 一次诊断运行标识：`trace:<scenario>:<faultId>:<variantSeed>` */
  traceId: string;
  /** 0 递增的确定性序号 */
  seq: number;
  /** 父 span（链路追踪沿此回溯） */
  parentId: string | null;
  layer: TraceLayer;
  kind: SpanKind;
  /** 执行节点 */
  nodeId: string;
  /** 执行 Agent */
  agentId: string;
  taskId: string;
  /** Skill 执行层必填 */
  skillId?: string;
  /** 逻辑步（scheduler.now()，禁止 Date.now） */
  beginStep: number;
  endStep?: number;
  status: SpanStatus;
  /** 输入摘要（canonicalJson 化） */
  input?: unknown;
  /** 输出摘要 */
  output?: unknown;
  /** 异常信息（code 为确定性错误码） */
  error?: { code: string; message: string };
  /** 上下文快照哈希（上下文丢失检测依据） */
  contextHash?: string;
  /** fnv1aHex(canonicalJson(span))，不可变指纹 */
  ref: string;
}

/** TraceExporter 构造参数 */
export interface TraceExporterOptions {
  seed: number;
  scenario: string;
  faultId: string;
  /** 重复诊断变体偏移（同一故障派生多个 variantSeed，缺省 0） */
  variant?: number;
  /** 直接指定 traceId 尾段 = 真实 variantSeed（设计 §7.1；缺省按 caseSeed+variant 派生） */
  variantSeed?: number;
}

/** 事件驱动收集器：每条 span 一次 record() 落定，禁止事后修改 */
export class TraceExporter {
  private readonly seed: number;
  private readonly scenario: string;
  private readonly faultId: string;
  private readonly variantSeedValue: number;
  private readonly traceIdStr: string;
  private readonly collected: TraceSpan[] = [];
  private seq = 0;

  constructor(opts: TraceExporterOptions) {
    if (!Number.isInteger(opts.seed) || opts.seed < 0) {
      throw new Error(`TraceExporter 需要 seed 形如非负整数（收到：${String(opts.seed)}）`);
    }
    if (typeof opts.scenario !== "string" || opts.scenario.length === 0) {
      throw new Error("TraceExporter 需要 scenario 形如非空字符串");
    }
    if (typeof opts.faultId !== "string" || opts.faultId.length === 0) {
      throw new Error("TraceExporter 需要 faultId 形如非空字符串");
    }
    const variant = opts.variant ?? 0;
    if (!Number.isInteger(variant) || variant < 0) {
      throw new Error(`TraceExporter 需要 variant 形如非负整数（收到：${String(variant)}）`);
    }
    const explicitVs = opts.variantSeed;
    if (explicitVs !== undefined && (!Number.isInteger(explicitVs) || explicitVs < 0)) {
      throw new Error(`TraceExporter 需要 variantSeed 形如非负整数（收到：${String(explicitVs)}）`);
    }
    this.seed = opts.seed;
    this.scenario = opts.scenario;
    this.faultId = opts.faultId;
    // 显式 variantSeed 优先；缺省按 `caseSeed + variant` 派生（向后兼容，缺省 variant 时尾段 = 用例级种子）
    const caseSeed = deriveSeed(opts.seed, `diag:${opts.faultId}`);
    this.variantSeedValue = explicitVs ?? ((caseSeed + variant) >>> 0);
    this.traceIdStr = `trace:${opts.scenario}:${opts.faultId}:${this.variantSeedValue}`;
  }

  /** traceId 尾段（真实 variantSeed：显式传入值或 caseSeed+variant 派生值） */
  variantSeed(): number {
    return this.variantSeedValue;
  }

  /** 记录一条 span：分配 spanId/seq/ref 并冻结，返回完整 span */
  record(span: Omit<TraceSpan, "spanId" | "traceId" | "seq" | "ref">): TraceSpan {
    if (this.seq > 1000000) {
      throw new Error(`TraceExporter.record 超过 ${1000000} 条上限（疑似失控收集）`);
    }
    const seq = this.seq;
    this.seq += 1;
    const full: TraceSpan = {
      ...span,
      spanId: `${this.traceIdStr}:${seq}`,
      traceId: this.traceIdStr,
      seq,
      ref: "",
    };
    full.ref = spanRef(full);
    this.collected.push(full);
    return full;
  }

  /** 已收集 span（按 seq 升序，天然有序） */
  spans(): TraceSpan[] {
    return [...this.collected];
  }

  /** traceId：`trace:<scenario>:<faultId>:<variantSeed>` */
  traceId(): string {
    return this.traceIdStr;
  }

  /** FNV-1a(canonicalJson(spans)) —— 黄金哈希输入 */
  digest(): string {
    return fnv1aHex(canonicalJson(this.collected));
  }

  /** 落盘 `<outDir>/<traceId>.jsonl`（确定性逐行 JSON，返回文件路径；文件名将 `:` 转义为 `_` 保证跨平台） */
  exportJsonl(outDir: string): string {
    if (typeof outDir !== "string" || outDir.length === 0) {
      throw new Error("TraceExporter.exportJsonl 需要 outDir 形如非空字符串");
    }
    mkdirSync(outDir, { recursive: true });
    const fileName = `${this.traceIdStr.replace(/[^A-Za-z0-9._-]/g, "_")}.jsonl`;
    const file = resolveWithin(outDir, fileName);
    const lines = this.collected.map((s) => JSON.stringify(s)).join("\n");
    writeFileSync(file, `${lines}\n`, "utf8");
    return file;
  }
}

/** span 不可变指纹：排除 spanId/traceId/seq/ref 之外的确定性内容哈希 */
export function spanRef(span: TraceSpan): string {
  const { spanId: _spanId, traceId: _traceId, seq: _seq, ref: _ref, ...rest } = span;
  return fnv1aHex(canonicalJson(rest));
}

/** 计算一条轨迹的确定性摘要（与 TraceExporter.digest 同口径） */
export function traceDigest(spans: TraceSpan[]): string {
  return fnv1aHex(canonicalJson(spans));
}
