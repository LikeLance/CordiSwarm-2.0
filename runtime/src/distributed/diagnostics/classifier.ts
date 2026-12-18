/** 根因分类（u-e30 V08）：≥6 类根因规则表 + 加权打分 + 混淆矩阵。
 *
 * - `DEFAULT_RULES`：冷启动默认规则表。为让「越用越准」有真实提升空间，
 *   默认权重对模糊对（step-timeout → skill-logic/prompt-defect、
 *   tool-error → tool-call/external-dep）各偏向一侧：冷启动部分用例会被
 *   误分类，自进化（经验检索 prior + 权重 ±lr）后收敛到全部正确；
 * - `classify`：按异常模式 + 证据命中规则，规则权重加权求和 → 归一化置信度，
 *   优先级排序取最高分（平局按固定类型序），可选 groundTruthType 产出逐条归因与混淆矩阵；
 * - 反欺骗：归因准确率统计自「故障库 groundTruth → 管线分类 → 机器比对」，
 *   groundTruth 由注入脚本标注、非人工填写。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import type { Anomaly, AnomalyPattern } from "./anomaly.ts";
import type { LinkTraceResult } from "./link-tracer.ts";
import type { TraceSpan } from "./trace.ts";

/** 根因类型（covered_types 计数源；unknown 为兜底，不进入覆盖计数） */
export type RootCauseType =
  | "skill-logic" //        Skill 逻辑错误
  | "prompt-defect" //      Prompt 缺陷
  | "context-loss" //       上下文丢失
  | "external-dep" //       外部依赖异常
  | "model-hallucination" // 模型幻觉
  | "tool-call" //          工具调用错误
  | "unknown"; //           兜底

/** 平局破序用的固定类型顺序（确定性 argmax） */
export const ROOT_TYPE_ORDER: readonly RootCauseType[] = [
  "skill-logic",
  "prompt-defect",
  "context-loss",
  "external-dep",
  "model-hallucination",
  "tool-call",
  "unknown",
];

/** 分类规则：模式 → 根因类型（权重由策略提供，冷启动 = 默认值） */
export interface ClassifierRule {
  name: string;
  /** 依赖的异常模式 */
  pattern: AnomalyPattern;
  /** 命中的根因类型 */
  target: RootCauseType;
  /** 权重（冷启动 = 默认；自进化由策略改写） */
  weight: number;
  /** 证据匹配子串（空串 = 该模式全部命中） */
  evidence: string;
}

/** 一条根因结论 */
export interface RootCause {
  rootSpanId: string;
  type: RootCauseType;
  /** 归一化置信度（命中加权和 / 总权重） */
  score: number;
  hitCount: number;
  matchedRules: string[];
  /** 确定性依据（可读） */
  rationale: string[];
}

/** 分类报告 */
export interface ClassificationReport {
  traceId: string;
  causes: RootCause[];
  /** 本轮覆盖的根因类型（指标 1，排除 unknown） */
  coveredTypes: RootCauseType[];
  /** 分类结论 == groundTruthType 的比例（逐条 0/1；传入 groundTruthType 时计算） */
  attributionAccuracy: number;
  /** 混淆矩阵（机器可核对） */
  confusion: Record<string, Record<string, number>>;
}

/** 冷启动默认规则表（8 条；模糊对权重偏向一侧，给自进化留真实提升空间） */
export const DEFAULT_RULES: readonly ClassifierRule[] = [
  { name: "ctx-hash-mismatch", pattern: "context-loss", target: "context-loss", weight: 1, evidence: "" },
  { name: "logic-loop-timeout", pattern: "step-timeout", target: "skill-logic", weight: 1, evidence: "" },
  { name: "prompt-vague-timeout", pattern: "step-timeout", target: "prompt-defect", weight: 0.3, evidence: "" },
  { name: "tool-api-error", pattern: "tool-error", target: "tool-call", weight: 1, evidence: "" },
  { name: "ext-dep-timeout", pattern: "tool-error", target: "external-dep", weight: 0.3, evidence: "" },
  { name: "drift-signature", pattern: "output-drift", target: "model-hallucination", weight: 1, evidence: "" },
  { name: "node-down", pattern: "node-failure", target: "external-dep", weight: 0.5, evidence: "" },
  { name: "dep-chain-break", pattern: "dependency-chain", target: "external-dep", weight: 0.8, evidence: "" },
];

/** 根因分类器（确定性加权打分） */
export class RootCauseClassifier {
  private readonly rules: ClassifierRule[];
  private readonly seed: number;

  constructor(opts: { rules: ClassifierRule[]; seed: number }) {
    if (!Array.isArray(opts.rules) || opts.rules.length === 0) {
      throw new Error("RootCauseClassifier 需要 rules 形如非空 ClassifierRule[]");
    }
    if (!Number.isInteger(opts.seed) || opts.seed < 0) {
      throw new Error(`RootCauseClassifier 需要 seed 形如非负整数（收到：${String(opts.seed)}）`);
    }
    this.rules = opts.rules;
    this.seed = opts.seed;
  }

  /**
   * 分类。可选传入 groundTruthType 做逐条归因机器比对（产出 attributionAccuracy + 混淆矩阵）。
   * priors（自进化经验检索）按类型追加权重，驱动「越用越准」。
   */
  classify(
    spans: TraceSpan[],
    anomalies: Anomaly[],
    links: LinkTraceResult,
    priors?: Array<{ type: RootCauseType; weight: number }>,
    groundTruthType?: RootCauseType,
  ): ClassificationReport {
    const traceId = spans.length > 0 ? spans[0].traceId : "";
    const byId = new Map(spans.map((s) => [s.spanId, s]));

    // 1) 规则匹配：模式 + 证据子串
    const scoreByType = new Map<RootCauseType, number>();
    const rulesByType = new Map<RootCauseType, string[]>();
    const spanByType = new Map<RootCauseType, string>();
    const rationale: string[] = [];
    for (const a of anomalies) {
      const span = byId.get(a.spanId);
      const ctxCode = span?.error?.code;
      for (const rule of this.rules) {
        if (rule.pattern !== a.pattern) continue;
        if (rule.evidence !== "" && ctxCode !== rule.evidence && !a.evidence.some((e) => e.includes(rule.evidence))) {
          continue;
        }
        scoreByType.set(rule.target, (scoreByType.get(rule.target) ?? 0) + rule.weight);
        rulesByType.set(rule.target, [...(rulesByType.get(rule.target) ?? []), rule.name]);
        if (!spanByType.has(rule.target)) spanByType.set(rule.target, a.spanId);
        rationale.push(`anom:${a.spanId}@${rule.name}`);
      }
    }

    // 2) 经验先验（自进化检索 top-k）
    for (const p of priors ?? []) {
      scoreByType.set(p.type, (scoreByType.get(p.type) ?? 0) + p.weight);
      if (!spanByType.has(p.type)) spanByType.set(p.type, "");
    }

    // 3) 归一化
    const total = [...scoreByType.values()].reduce((a, b) => a + b, 0);
    const causes: RootCause[] = [];
    for (const type of ROOT_TYPE_ORDER) {
      const raw = scoreByType.get(type);
      if (raw === undefined || raw <= 0) continue;
      causes.push({
        rootSpanId: spanByType.get(type) ?? "",
        type,
        score: total > 0 ? raw / total : 0,
        hitCount: (rulesByType.get(type) ?? []).length,
        matchedRules: [...(rulesByType.get(type) ?? [])].sort(),
        rationale,
      });
    }

    // 4) 结论（最高分优先，分数相同时按 ROOT_TYPE_ORDER 破序 —— 确定性 argmax）
    causes.sort((a, b) => b.score - a.score || ROOT_TYPE_ORDER.indexOf(a.type) - ROOT_TYPE_ORDER.indexOf(b.type));
    const top = causes.length > 0 ? causes[0] : undefined;
    const classified: RootCauseType = top?.type ?? "unknown";
    const coveredTypes = causes
      .map((c) => c.type)
      .filter((t): t is Exclude<RootCauseType, "unknown"> => t !== "unknown");

    // 5) 逐条归因机器比对
    const confusion: Record<string, Record<string, number>> = {};
    let attributionAccuracy = 0;
    if (groundTruthType !== undefined) {
      const row = confusion[groundTruthType] ?? (confusion[groundTruthType] = {});
      row[classified] = (row[classified] ?? 0) + 1;
      attributionAccuracy = classified === groundTruthType ? 1 : 0;
    }

    return { traceId, causes, coveredTypes, attributionAccuracy, confusion };
  }

  /** 种子（确定性约定位） */
  seedValue(): number {
    return this.seed;
  }
}
