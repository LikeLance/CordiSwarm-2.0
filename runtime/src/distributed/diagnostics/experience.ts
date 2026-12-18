/** 诊断经验沉淀（u-e30 V09）：DiagnosisExperience + DiagnosisExperienceStore。
 *
 * - `DiagnosisExperience`：一次诊断的结论 + 反馈（正确/错误），round 作确定性排序键（替代 createdAt）；
 * - `computeTraceSignature`：轨迹指纹（fnv1aHex(canonicalJson(span 特征))），同 fault 不同
 *   variantSeed 只改细节（taskId 尾段 / 输出数值），不改 kind/nodeId/status/contextHash，
 *   故同 fault 变体指纹相同、跨 fault 稳定（检索键）；
 * - `DiagnosisExperienceStore`：record 校验 + 去重（同 traceSignature+outcome 判重），
 *   retrieve 按 signature / faultId 命中、round 降序 + score 降序 + id 字典序稳定排序取 top-k。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { canonicalJson, fnv1aHex } from "../determinism.ts";
import type { RootCauseType } from "./classifier.ts";
import type { TraceSpan } from "./trace.ts";

/** 一条诊断经验（设计 §3） */
export interface DiagnosisExperience {
  /** `dexp:<faultId>:<round>` */
  id: string;
  /** 轨迹指纹（检索键）：fnv1aHex(canonicalJson(spans 特征)) */
  traceSignature: string;
  faultId: string;
  /** 本次诊断的分类结论（与 groundTruth 比对得 outcome） */
  rootCauseType: RootCauseType;
  /** 诊断轨迹（检测→追踪→分类的规则/结论链；`rule:<name>` 供 evolver 提取命中规则） */
  diagnosticPath: string[];
  /** 与 groundTruth 比对：correct = 归因正确，wrong = 归因错误（机器判定，非人工） */
  outcome: "correct" | "wrong";
  /** 最高分根因置信度（0-1） */
  score: number;
  /** 自进化轮次（确定性排序键，替代 createdAt） */
  round: number;
}

/** 计算轨迹指纹：fnv1aHex(canonicalJson(spans 特征))（排除 spanId/seq/ref 等易变字段）。
 * 特征含 kind/nodeId/status/error.code/输出文本哈希/contextHash：同 fault 不同 variantSeed
 * 只改细节（taskId 尾段 / 输出数值），签名稳定；不同故障类型（error.code/漂移签名/上下文
 * 篡改不同）签名可区分，避免跨故障的经验先验污染。 */
export function computeTraceSignature(spans: TraceSpan[]): string {
  const feature = spans.map((s) => {
    const out = s.output as { textHash?: string; expectedHash?: string } | undefined;
    return {
      k: s.kind,
      n: s.nodeId,
      st: s.status,
      ec: s.error?.code ?? null,
      oh: typeof out?.textHash === "string" ? out.textHash : out?.expectedHash ?? null,
      c: s.contextHash ?? null,
    };
  });
  return fnv1aHex(canonicalJson(feature));
}

/** 检索查询：signature 为轨迹指纹，faultId 为兜底（同 fault 历史结论） */
export interface ExperienceQuery {
  signature: string;
  faultId?: string;
}

/** 诊断经验库（内存；round 排序，确定性） */
export class DiagnosisExperienceStore {
  private readonly items: DiagnosisExperience[] = [];

  /** 校验 + 去重（同 traceSignature+outcome 判重）。返回是否真正落库。 */
  record(exp: DiagnosisExperience): boolean {
    if (typeof exp.id !== "string" || exp.id.length === 0) {
      throw new Error("DiagnosisExperience.record 需要 id 形如非空字符串");
    }
    if (typeof exp.traceSignature !== "string" || exp.traceSignature.length === 0) {
      throw new Error("DiagnosisExperience.record 需要 traceSignature 形如非空字符串");
    }
    if (typeof exp.faultId !== "string" || exp.faultId.length === 0) {
      throw new Error("DiagnosisExperience.record 需要 faultId 形如非空字符串");
    }
    if (exp.outcome !== "correct" && exp.outcome !== "wrong") {
      throw new Error(`DiagnosisExperience.record 需要 outcome 为 correct|wrong（收到：${String(exp.outcome)}）`);
    }
    if (!Number.isInteger(exp.round) || exp.round < 0) {
      throw new Error(`DiagnosisExperience.record 需要 round 形如非负整数（收到：${String(exp.round)}）`);
    }
    if (exp.score < 0 || exp.score > 1) {
      throw new Error(`DiagnosisExperience.record 需要 score ∈ [0,1]（收到：${String(exp.score)}）`);
    }
    if (!Array.isArray(exp.diagnosticPath)) {
      throw new Error("DiagnosisExperience.record 需要 diagnosticPath 形如 string[]");
    }
    // 去重：同轮同 traceSignature+outcome 判重（同 fault 多 variant 只落 1 条；跨轮保留供 step 增量学习）
    const dup = this.items.some(
      (e) => e.traceSignature === exp.traceSignature && e.outcome === exp.outcome && e.round === exp.round,
    );
    if (dup) return false;
    this.items.push(exp);
    return true;
  }

  /** 检索 top-k：同 signature 或同 faultId 的经验，round 降序 → score 降序 → id 字典序 */
  retrieve(query: ExperienceQuery, k?: number): DiagnosisExperience[] {
    if (typeof query.signature !== "string" || query.signature.length === 0) {
      throw new Error("DiagnosisExperienceStore.retrieve 需要 query.signature 形如非空字符串");
    }
    const matched = this.items
      .filter((e) => {
        const sigMatch = e.traceSignature === query.signature;
        const faultMatch = query.faultId !== undefined && e.faultId === query.faultId;
        return sigMatch || faultMatch;
      })
      .sort(
        (a, b) =>
          b.round - a.round || b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
    return k !== undefined && k > 0 ? matched.slice(0, k) : matched;
  }

  /** 全部经验（round 升序 → id 字典序稳定） */
  list(): DiagnosisExperience[] {
    return [...this.items].sort(
      (a, b) => a.round - b.round || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  }

  /** 经验条数 */
  size(): number {
    return this.items.length;
  }
}
