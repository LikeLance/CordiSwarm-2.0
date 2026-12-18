import { describe, expect, it } from "vitest";
import {
  defaultHumanIntent,
  evaluateIntentFit,
  intentFeedback,
  normalizeHumanIntent,
  type HumanIntent,
} from "../src/swarm/intent-fit.ts";

describe("intent-fit", () => {
  it("默认合同把目标映射到质量门、证据和角色收敛", () => {
    const intent = defaultHumanIntent("验证医学影像实验");
    expect(intent.objective).toBe("验证医学影像实验");
    expect(intent.criteria.map((item) => item.evidenceKey)).toEqual([
      "gates.pass",
      "experiment.valid",
      "tasks.converged",
    ]);
  });

  it("全部证据满足时返回 aligned", () => {
    const intent = defaultHumanIntent("g");
    const alignment = evaluateIntentFit(intent, {
      gatesPass: true,
      experimentValid: true,
      tasksConverged: true,
    });
    expect(alignment.status).toBe("aligned");
    expect(alignment.requiredAligned).toBe(true);
    expect(alignment.score).toBe(1);
    expect(intentFeedback(alignment)).toEqual([]);
  });

  it("质量门失败时形成可注入的意图差距反馈", () => {
    const intent = defaultHumanIntent("g");
    const alignment = evaluateIntentFit(intent, {
      gatesPass: false,
      experimentValid: true,
      tasksConverged: false,
    });
    const feedback = intentFeedback(alignment);
    expect(alignment.status).toBe("adjusting");
    expect(alignment.openGaps.length).toBeGreaterThan(0);
    expect(feedback.some((item) => item.source === "intent" && item.kind === "error")).toBe(true);
  });

  it("自定义合同必须绑定可验证证据", () => {
    const intent = normalizeHumanIntent("g", {
      objective: "g2",
      criteria: [
        { id: "gate", description: "通过质量门", evidenceKey: "gates.pass", required: true },
      ],
      constraints: ["可复现"],
      evidenceRequirements: ["experiment.gates"],
    });
    expect(intent.objective).toBe("g2");
    expect(() => normalizeHumanIntent("g", {
      criteria: [{ id: "free", description: "自由描述" }],
    })).toThrow(/evidenceKey/);
  });
});

describe("科研证据键扩展（T023）", () => {
  it("数据准备、指标、日志与评估证据可映射到 required criteria", () => {
    const intent: HumanIntent = {
      version: 2,
      objective: "遥感影像分割",
      criteria: [
        { id: "c1", description: "资源就绪", weight: 1, required: true, evidenceKey: "resources.ready" },
        { id: "c2", description: "指标已记录", weight: 1, required: true, evidenceKey: "metrics.recorded" },
        { id: "c3", description: "日志留档", weight: 1, required: true, evidenceKey: "logs.persisted" },
        { id: "c4", description: "评估完整", weight: 1, required: true, evidenceKey: "evaluation.complete" },
      ],
      constraints: [],
      evidenceRequirements: ["mIoU"],
    };

    const aligned = evaluateIntentFit(intent, {
      resourcesReady: true,
      metricsRecorded: true,
      logsPersisted: true,
      evaluationComplete: true,
      details: { "metrics.recorded": "3 条指标：miou/f1/loss" },
    }, { round: 1 });
    expect(aligned.status).toBe("aligned");
    expect(aligned.score).toBe(1);
    expect(aligned.fits[1].evidence).toContain("miou");

    const gap = evaluateIntentFit(intent, { resourcesReady: true, metricsRecorded: false, logsPersisted: true, evaluationComplete: false }, { round: 2 });
    expect(gap.requiredAligned).toBe(false);
    expect(gap.openGaps.join(" ")).toContain("指标已记录");
    expect(intentFeedback(gap).map((item) => item.message).join(" ")).toContain("评估完整");
  });

  it("未产生的证据保持 unknown 并给出下一步动作", () => {
    const intent = defaultHumanIntent("目标");
    const alignment = evaluateIntentFit(intent, { resourcesReady: true }, { round: 1 });
    expect(alignment.fits.every((fit) => fit.status !== "aligned")).toBe(true);
    expect(alignment.nextActions.length).toBeGreaterThan(0);
  });
});

describe("论文阶段证据（T032）", () => {
  it("图稿与投稿状态映射到 required criteria，缺项给出差距", () => {
    const intent: HumanIntent = {
      version: 3,
      objective: "投稿准备",
      criteria: [
        { id: "figures", description: "图稿可编辑且与模型一致", weight: 1, required: true, evidenceKey: "figures.editable" },
        { id: "paper", description: "稿件达到投稿准备完成", weight: 2, required: true, evidenceKey: "submission.ready" },
      ],
      constraints: [],
      evidenceRequirements: ["PDF", "drawio"],
    };

    const blocked = evaluateIntentFit(intent, { figuresEditable: true, submissionReady: false, details: { "figures.editable": "2 个源文件" } }, { round: 3, hardLimitReached: true });
    expect(blocked.requiredAligned).toBe(false);
    expect(blocked.status).toBe("blocked");
    expect(blocked.openGaps.join(" ")).toContain("投稿准备完成");
    expect(evaluateIntentFit(intent, { figuresEditable: true, submissionReady: true }, { round: 3 }).requiredAligned).toBe(true);
  });
});
