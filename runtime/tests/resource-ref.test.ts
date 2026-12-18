import { describe, expect, it } from "vitest";
import { normalizeResourceRef } from "../src/swarm/agent-session.ts";

describe("科研资源引用解析", () => {
  it("含路径时取路径本体", () => {
    expect(normalizeResourceRef("数据集：/home/black/dsh_analysis（真实工程日志）。")).toBe("/home/black/dsh_analysis");
    expect(normalizeResourceRef("权重 /home/black/models/x.safetensors。")).toBe("/home/black/models/x.safetensors");
  });

  it("声明无需外部权重时视为没有该资源", () => {
    expect(normalizeResourceRef("本地从零实现（numpy 标准库），不使用外部预训练权重")).toBe("");
    expect(normalizeResourceRef("无需外部权重")).toBe("");
    expect(normalizeResourceRef("从零训练小型模型")).toBe("");
  });

  it("既无路径也非无权重声明时保留原文", () => {
    expect(normalizeResourceRef("公开基线模型")).toBe("公开基线模型");
  });
});
