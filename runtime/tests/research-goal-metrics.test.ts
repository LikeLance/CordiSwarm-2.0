import { describe, expect, it } from "vitest";
import { analyzeResearchGoal } from "../src/swarm/agent-session.ts";

/** 自主定义的指标（不在预置词表内）也要被认作已声明评价指标。 */
describe("科研目标完整性判定", () => {
  it("自定义指标子句被采纳，不再判为缺失", () => {
    const analysis = analyzeResearchGoal([
      "验证知识库检索流程的可靠性。",
      "数据集：/home/black/BlackSheep/CordiSwarm/knowledge/graph。",
      "模型或权重来源：远程 Runtime 已接入的 deepseek-chat。",
      "评价指标：知识条目引用数量（条）、工具调用成功与失败计数（次）、结论与来源一致率（%）。",
      "验收标准：来源一致率 ≥0.9，他人按脚本可复跑。",
    ]);
    expect(analysis.missing).not.toContain("评价指标");
    expect(analysis.spec.metrics).toContain("结论与来源一致率（%）");
    expect(analysis.complete).toBe(true);
  });

  it("预置指标名仍被识别", () => {
    const analysis = analyzeResearchGoal([
      "评估 nnU-Net 与 MedSAM 的分割表现。",
      "数据集：/mnt/data/cbct。模型：MedSAM 权重。",
      "评价指标：Dice 与 HD95。验收标准：Dice 不低于 0.85。",
    ]);
    expect(analysis.spec.metrics.some((item) => item.toLowerCase().includes("dice"))).toBe(true);
    expect(analysis.missing).not.toContain("评价指标");
  });

  it("完全没有指标表述时仍判为缺失", () => {
    const analysis = analyzeResearchGoal([
      "验证检索流程的可靠性。",
      "数据集：/mnt/data/kb。模型：deepseek-chat。",
      "验收标准：能够复跑。",
    ]);
    expect(analysis.missing).toContain("评价指标");
    expect(analysis.complete).toBe(false);
  });

  it("任意绝对路径与模型名都算已声明的资源", () => {
    const analysis = analyzeResearchGoal([
      "评估两个模型在小样本数据上的分割表现。",
      "数据集或其位置：/home/black/BlackSheep/CordiSwarm/knowledge/graph。",
      "使用的模型或权重来源：deepseek-chat。",
      "评价指标：来源一致率（%）。验收标准：一致率 ≥0.9。",
    ]);
    expect(analysis.spec.datasetRef).toBe("/home/black/BlackSheep/CordiSwarm/knowledge/graph");
    expect(analysis.spec.modelRef).toBe("deepseek-chat");
    expect(analysis.complete).toBe(true);
  });

  it("权重文件路径优先于模型名子句", () => {
    const analysis = analyzeResearchGoal([
      "复现分割实验。",
      "数据集：/mnt/data/cbct。模型：/mnt/weights/sam_vit_b.pth（MedSAM 权重）。",
      "评价指标：Dice。验收标准：Dice ≥ 0.85。",
    ]);
    expect(analysis.spec.modelRef).toBe("/mnt/weights/sam_vit_b.pth");
  });

  it("路径后的括号说明不并入资源引用", () => {
    const analysis = analyzeResearchGoal([
      "验证资源引用净化。",
      "数据集或其位置：/home/black/BlackSheep/CordiSwarm/knowledge/graph（知识库条目目录，entryCount=31）。",
      "模型或权重来源：/home/black/models/local-llm/Spark-X2.5-4B-FP8/model-00002-of-00005.safetensors（本地权重）。",
      "评价指标：来源一致率（%）。验收标准：≥0.9。",
    ]);
    expect(analysis.spec.datasetRef).toBe("/home/black/BlackSheep/CordiSwarm/knowledge/graph");
    expect(analysis.spec.modelRef).toBe("/home/black/models/local-llm/Spark-X2.5-4B-FP8/model-00002-of-00005.safetensors");
    expect(analysis.complete).toBe(true);
  });
});
