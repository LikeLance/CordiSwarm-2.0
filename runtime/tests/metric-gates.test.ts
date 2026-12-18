import { describe, expect, it } from "vitest";
import { effectiveMetricCount } from "../src/swarm/research-stages.ts";
import { conclusionParagraphs } from "../src/plugins/paper-artifacts.ts";
import type { MetricEvidence, ResearchPlan } from "../src/swarm/types.ts";

function metric(experimentId: string, metricName: string, value: number): MetricEvidence {
  return {
    id: `${experimentId}-${metricName}`,
    runId: "run1",
    experimentId,
    artifactId: "a1",
    metricName,
    value,
    split: "test",
    datasetRef: "/data/x",
    evaluationCommand: "python eval.py",
  };
}

const PLAN = {
  id: "plan1",
  teamId: "team1",
  sessionId: "s1",
  version: 1,
  intentVersion: 1,
  objective: "事件序列下一事件预测",
  hypotheses: [],
  experiments: [
    { id: "e1", title: "基线：从零实现", purpose: "baseline", datasetRef: "/data/x", modelRef: "", evaluationCommand: "python eval.py", metrics: ["macro_f1_percent"], codePath: "baseline.py" },
    { id: "e2", title: "对比：自注意力", purpose: "comparison", datasetRef: "/data/x", modelRef: "", evaluationCommand: "python eval.py", metrics: ["macro_f1_percent"], codePath: "train.py" },
  ],
  resourceAssignments: [],
  evidenceCriteria: [],
  createdAt: "",
  updatedAt: "",
} as unknown as ResearchPlan;

describe("指标有效性门禁判定", () => {
  it("核心指标全为 0 时视为无效", () => {
    expect(effectiveMetricCount([metric("e1", "macro_f1_percent", 0), metric("e2", "top1_accuracy_percent", 0)])).toBe(0);
  });

  it("存在非零核心指标时视为有效", () => {
    expect(effectiveMetricCount([metric("e1", "macro_f1_percent", 0), metric("e2", "macro_f1_percent", 12.5)])).toBe(1);
  });

  it("非核心指标（如 ECE）单独存在不算有效区分度", () => {
    expect(effectiveMetricCount([metric("e1", "ece_percent", 9.42)])).toBe(0);
  });
});

describe("论文结论段", () => {
  it("按实验分组，核心指标全零时明说阴性结果", () => {
    const lines = conclusionParagraphs(
      [metric("e1", "macro_f1_percent", 0), metric("e1", "ece_percent", 9.42), metric("e2", "macro_f1_percent", 0)],
      PLAN,
    );
    expect(lines[0]).toContain("阴性结果");
    expect(lines.some((line) => line.includes("基线"))).toBe(true);
    expect(lines.some((line) => line.includes("未取得有效区分度"))).toBe(true);
    expect(lines.length).toBe(3);
  });

  it("取得非退化结果时给出分组主要指标", () => {
    const lines = conclusionParagraphs(
      [metric("e1", "macro_f1_percent", 31.25), metric("e2", "macro_f1_percent", 0)],
      PLAN,
    );
    expect(lines[0]).toContain("1 组取得非退化结果");
    // LaTeX 转义会把下划线写为 \\_，这里只校验数值进入结论
    expect(lines.some((line) => line.includes("31.25"))).toBe(true);
  });
});
