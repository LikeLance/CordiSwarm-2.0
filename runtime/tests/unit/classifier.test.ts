/** 根因分类单测（u-e30 V08）：6 类各命中一例、加权打分、unknown 兜底、混淆矩阵。 */

import { describe, expect, it } from "vitest";
import { DEFAULT_RULES, ROOT_TYPE_ORDER, RootCauseClassifier } from "../../src/distributed/diagnostics/classifier.ts";
import type { RootCauseType } from "../../src/distributed/diagnostics/classifier.ts";
import { AnomalyDetector } from "../../src/distributed/diagnostics/anomaly.ts";
import { LinkTracer } from "../../src/distributed/diagnostics/link-tracer.ts";
import { DIAG_FAULT_LIBRARY, normalTraceBuilder } from "../../src/distributed/diagnostics/fault-library.ts";
import type { TraceFixture } from "../../src/distributed/diagnostics/fault-library.ts";
import { auditForbidden } from "../../src/distributed/determinism.ts";

const SEED = 20260930;

/** 故障库用例 → 完整诊断链（检测→追踪→分类），可选 groundTruthType 做逐条归因 */
function classifyFixture(fx: TraceFixture, groundTruthType?: RootCauseType, priors?: Array<{ type: RootCauseType; weight: number }>) {
  const detector = new AnomalyDetector({ seed: SEED });
  const anomalies = detector.detect(fx.spans).anomalies;
  const links = new LinkTracer().trace(fx.spans, anomalies);
  const clf = new RootCauseClassifier({ rules: [...DEFAULT_RULES], seed: SEED });
  return clf.classify(fx.spans, anomalies, links, priors, groundTruthType);
}

function runFault(id: string): TraceFixture {
  const spec = DIAG_FAULT_LIBRARY.find((s) => s.id === id)!;
  return spec.inject(normalTraceBuilder(spec, SEED), { seed: SEED });
}

describe("RootCauseClassifier（u-e30 V08）", () => {
  it("6 类根因各命中一例（冷启动规则全部可触发）", () => {
    const cases: Array<{ id: string; type: RootCauseType }> = [
      { id: "skill-logic-calc-a", type: "skill-logic" },
      { id: "prompt-defect-vague-a", type: "prompt-defect" },
      { id: "context-loss-split-a", type: "context-loss" },
      { id: "external-dep-api-a", type: "external-dep" },
      { id: "model-hallucination-drift-a", type: "model-hallucination" },
      { id: "tool-call-badarg-a", type: "tool-call" },
    ];
    for (const c of cases) {
      const fx = runFault(c.id);
      const rep = classifyFixture(fx, c.type);
      const types = rep.causes.map((r) => r.type);
      expect(types, `用例 ${c.id} 的根因类型 ${c.type} 出现在结论中`).toContain(c.type);
    }
  });

  it("冷启动模糊对：prompt-defect 被偏向误分类为 skill-logic，external-dep 被误分类为 tool-call", () => {
    const pd = classifyFixture(runFault("prompt-defect-vague-a"));
    expect(pd.causes[0].type).toBe("skill-logic");
    const ed = classifyFixture(runFault("external-dep-api-a"));
    expect(ed.causes[0].type).toBe("tool-call");
  });

  it("经验先验（自进化）：prior 翻转模糊对结论并给出正确归因", () => {
    const pd = classifyFixture(runFault("prompt-defect-vague-a"), "prompt-defect", [{ type: "prompt-defect", weight: 1 }]);
    expect(pd.causes[0].type).toBe("prompt-defect");
    expect(pd.attributionAccuracy).toBe(1);
    const ed = classifyFixture(runFault("external-dep-api-a"), "external-dep", [{ type: "external-dep", weight: 1 }]);
    expect(ed.causes[0].type).toBe("external-dep");
    expect(ed.attributionAccuracy).toBe(1);
  });

  it("score 归一化：各结论 score ∈ (0,1] 且总和 ≈ 1；unknown 兜底不进入 coveredTypes", () => {
    const rep = classifyFixture(runFault("skill-logic-calc-a"));
    const sum = rep.causes.reduce((a, c) => a + c.score, 0);
    expect(sum).toBeCloseTo(1, 5);
    for (const c of rep.causes) {
      expect(c.score).toBeGreaterThan(0);
      expect(c.score).toBeLessThanOrEqual(1);
    }
    expect(rep.coveredTypes).not.toContain("unknown");

    // unknown 兜底：空异常
    const clf = new RootCauseClassifier({ rules: [...DEFAULT_RULES], seed: SEED });
    const empty = clf.classify([], [], { traceId: "t", links: [], impactedNodes: [], impactedSpans: [], impactedTasks: [] });
    expect(empty.causes).toHaveLength(0);
    expect(empty.coveredTypes).toEqual([]);
  });

  it("混淆矩阵可核对：同 groundTruthType 两次分类，confusion 累加且 attributionAccuracy 逐条 0/1", () => {
    const fx = runFault("context-loss-split-a");
    const a = classifyFixture(fx, "context-loss");
    const b = classifyFixture(fx, "context-loss");
    expect(a.confusion["context-loss"]["context-loss"]).toBe(1);
    expect(b.confusion["context-loss"]["context-loss"]).toBe(1);
    expect(a.attributionAccuracy).toBe(1);
    // 误分类：prompt-defect 冷启动判成 skill-logic → attribution=0
    const wrong = classifyFixture(runFault("prompt-defect-vague-a"), "prompt-defect");
    expect(wrong.attributionAccuracy).toBe(0);
    expect(wrong.confusion["prompt-defect"]["skill-logic"]).toBe(1);
  });

  it("确定性：同 seed 两次分类结果逐字段一致；平局按 ROOT_TYPE_ORDER 取前", () => {
    const fx = runFault("skill-logic-calc-a");
    const a = classifyFixture(fx);
    const b = classifyFixture(fx);
    expect(a).toEqual(b);
    // ROOT_TYPE_ORDER 前 3 位与 DEFAULT_RULES 前 3 条 target 一致（索引约定可复核）
    expect(ROOT_TYPE_ORDER.slice(0, 3)).toEqual(["skill-logic", "prompt-defect", "context-loss"]);
  });

  it("审计：classify 全程不触碰 Date.now / Math.random；非法参数抛中文错误", () => {
    const audit = auditForbidden(() => {
      classifyFixture(runFault("tool-call-badarg-a"));
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
    expect(() => new RootCauseClassifier({ rules: [], seed: 1 })).toThrow(/非空 ClassifierRule\[\]/);
    expect(() => new RootCauseClassifier({ rules: [...DEFAULT_RULES], seed: -1 })).toThrow(/非负整数/);
  });
});

describe("DIAG_FAULT_LIBRARY × RootCauseClassifier（冷启动归因基线）", () => {
  it("冷启动 attribution：8/12 正确（4 个模糊对用例初始偏向）", () => {
    let correct = 0;
    for (const spec of DIAG_FAULT_LIBRARY) {
      const fx = runFault(spec.id);
      const rep = classifyFixture(fx, spec.rootType);
      if (rep.attributionAccuracy === 1) correct += 1;
    }
    expect(correct).toBe(8);
    expect(correct / DIAG_FAULT_LIBRARY.length).toBeCloseTo(0.6667, 3);
  });
});
