import { describe, expect, it } from "vitest";
import { cleanSessionTitle, shouldSummarizeTitle, titlePrompt, TITLE_SUMMARY_EVERY } from "../src/swarm/session-title.ts";

describe("会话标题自动总结", () => {
  it("每累计 10 条用户消息触发一次", () => {
    expect(shouldSummarizeTitle(0, 0)).toBe(false);
    expect(shouldSummarizeTitle(9, 0)).toBe(false);
    expect(shouldSummarizeTitle(10, 0)).toBe(true);
    expect(shouldSummarizeTitle(15, 10)).toBe(false);
    expect(shouldSummarizeTitle(20, 10)).toBe(true);
  });

  it("重启后（last 归零）会自愈补一次总结", () => {
    expect(shouldSummarizeTitle(35, 0)).toBe(true);
  });

  it("清洗模型输出：去引号与前缀、取首行、超长截断", () => {
    expect(cleanSessionTitle('"下颌骨骨髓炎分割对比研究"')).toBe("下颌骨骨髓炎分割对比研究");
    expect(cleanSessionTitle("标题：骨髓炎 CT 分割评测")).toBe("骨髓炎 CT 分割评测");
    expect(cleanSessionTitle("第一行\n第二行")).toBe("第一行");
    const long = cleanSessionTitle("这是一个非常非常非常长需要被截断的会话标题示例超过二十四个字符");
    expect(long?.length).toBeLessThanOrEqual(24);
    expect(cleanSessionTitle("   ")).toBeNull();
  });

  it("提示词包含当前标题与最近用户输入", () => {
    const messages = titlePrompt("旧标题", ["输入一", "输入二"]);
    expect(messages[0]?.role).toBe("system");
    expect(messages[1]?.content).toContain("旧标题");
    expect(messages[1]?.content).toContain("1. 输入一");
    expect(messages[1]?.content).toContain("2. 输入二");
  });

  it("触发间隔为 10", () => {
    expect(TITLE_SUMMARY_EVERY).toBe(10);
  });
});
