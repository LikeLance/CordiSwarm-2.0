import { describe, expect, it } from "vitest";
import { evidenceFileOf, reproduceManifest, traceAppendix } from "../src/plugins/paper-artifacts.ts";
import type { MetricEvidence, ResearchPlan } from "../src/swarm/types.ts";

const PLAN = {
  id: "plan1",
  teamId: "team1",
  sessionId: "s1",
  version: 2,
  intentVersion: 1,
  objective: "事件序列下一事件预测",
  hypotheses: [],
  experiments: [
    { id: "exp-1", title: "基线：从零实现", purpose: "baseline", datasetRef: "/data/x", modelRef: "", evaluationCommand: "python eval.py --mode baseline", metrics: ["macro_f1_percent"], codePath: "baseline.py", args: ["--mode", "baseline"] },
  ],
  resourceAssignments: [{ id: "ra1", kind: "dataset", locator: "/data/x" }],
  evidenceCriteria: [],
  createdAt: "",
  updatedAt: "",
} as unknown as ResearchPlan;

const METRIC = {
  id: "m1",
  runId: "run1",
  experimentId: "exp-1",
  artifactId: "art-9",
  metricName: "macro_f1_percent",
  value: 31.25,
  split: "test",
  datasetRef: "/data/x",
  evaluationCommand: "python eval.py --mode baseline",
  seed: 20250308,
} as MetricEvidence;

describe("证据溯源与复现清单", () => {
  it("证据文件名与实验阶段落盘命名一致", () => {
    expect(evidenceFileOf(METRIC)).toBe("metrics-exp-1.json");
    expect(evidenceFileOf({ ...METRIC, experimentId: undefined })).toBe("metrics.json");
  });

  it("论文附录给出实验 / 指标 / 命令 / 证据文件对应关系", () => {
    const lines = traceAppendix([METRIC], PLAN);
    const body = lines.join("\n");
    expect(body).toContain("\\appendix");
    expect(body).toContain("证据溯源");
    expect(body).toContain("基线");
    expect(body).toContain("python eval.py --mode baseline");
    expect(body).toContain("metrics-exp-1.json");
  });

  it("复现清单包含计划命令、证据文件与带 seed 的指标记录", () => {
    const manifest = reproduceManifest({ plan: PLAN, metrics: [METRIC], runId: "run1", planVersion: 2 }) as {
      experiments: Array<{ evaluationCommand: string; evidenceFile: string }>;
      metrics: Array<{ name: string; evidenceFile: string; seed?: number }>;
      datasets: string[];
    };
    expect(manifest.datasets).toEqual(["/data/x"]);
    expect(manifest.experiments[0]?.evaluationCommand).toBe("python eval.py --mode baseline");
    expect(manifest.experiments[0]?.evidenceFile).toBe("metrics-exp-1.json");
    expect(manifest.metrics[0]?.seed).toBe(20250308);
    expect(manifest.metrics[0]?.evidenceFile).toBe("metrics-exp-1.json");
  });
});
