import { describe, expect, it } from "vitest";
import { unavailableResourceMessage } from "../src/swarm/research-stages.ts";

describe("prepare 资源阻塞文案", () => {
  it("locator 为空时点名「未提供路径」，不拼出空串", () => {
    const message = unavailableResourceMessage([
      { kind: "dataset", locator: "" },
      { kind: "weights", locator: "" },
    ]);
    expect(message).toContain("数据集未提供路径");
    expect(message).toContain("模型权重未提供路径");
    expect(message).not.toContain("资源不可用：，");
    expect(message).toContain("恢复运行");
  });

  it("有路径时带上路径与不可用判定", () => {
    const message = unavailableResourceMessage([{ kind: "dataset", locator: "/home/black/data/cbct" }]);
    expect(message).toContain("数据集 /home/black/data/cbct 不可用");
    expect(message).toContain("请");
  });
});
