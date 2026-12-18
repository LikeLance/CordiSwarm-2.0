import { describe, expect, it } from "vitest";
import { parseQuestion, questionPrompt } from "../src/swarm/project-init.ts";

describe("提问轮次解析", () => {
  it("解析约定格式的问题与选项", () => {
    const content = JSON.stringify({
      question: "这个项目的最首要成功标志是哪一种？",
      options: [
        { key: "A", label: "能力沉淀型（工程）", detail: "落一个可复用的 capability/plugin。" },
        { key: "B", label: "研究评测型（科研）" },
      ],
    });
    const parsed = parseQuestion(content, content);
    expect(parsed.question).toBe("这个项目的最首要成功标志是哪一种？");
    expect(parsed.options).toHaveLength(2);
    expect(parsed.options[0]).toEqual({
      key: "A",
      label: "能力沉淀型（工程）",
      detail: "落一个可复用的 capability/plugin。",
    });
    expect(parsed.options[1]).toEqual({ key: "B", label: "研究评测型（科研）" });
  });

  it("容忍围栏与前后缀文本，只取第一个 JSON 对象", () => {
    const content = [
      "好的，这是问题：",
      "```json",
      '{"question": "环境里有没有视觉通道？", "options": [{"key": "A", "label": "有"}, {"key": "B", "label": "没有"}]}',
      "```",
    ].join("\n");
    const parsed = parseQuestion(content, content);
    expect(parsed.question).toBe("环境里有没有视觉通道？");
    expect(parsed.options.map((option) => option.key)).toEqual(["A", "B"]);
  });

  it("缺少 key 或 label 的选项被丢弃", () => {
    const content = JSON.stringify({
      question: "选哪个？",
      options: [{ key: "A", label: "有效" }, { key: "", label: "无 key" }, { key: "C" }, "文本"],
    });
    const parsed = parseQuestion(content, content);
    expect(parsed.options).toEqual([{ key: "A", label: "有效" }]);
  });

  it("非 JSON 输出退化为整段文本且无选项", () => {
    const raw = "这个项目的目标是什么？";
    const parsed = parseQuestion(raw, raw);
    expect(parsed.question).toBe(raw);
    expect(parsed.options).toEqual([]);
  });

  it("模型在 JSON 后再附含 } 的解说时仍取到正确对象", () => {
    const content = [
      '{"question": "这项对比研究最终要交付的核心价值是什么？", "options": [{"key": "A", "label": "方法选型结论", "detail": "产出可执行推荐。"}, {"key": "B", "label": "可复现基准"}]}',
      "",
      "说明：以上选项 {A、B} 均可同时成立，请在回复中补充优先级。",
      "来源：knowledge:NP006。",
    ].join("\n");
    const parsed = parseQuestion(content, content, true);
    expect(parsed.question).toBe("这项对比研究最终要交付的核心价值是什么？");
    expect(parsed.options.map((option) => option.key)).toEqual(["A", "B"]);
    expect(parsed.multi).toBe(true);
  });

  it("提问提示词要求 JSON 结构，并声明末项由界面补齐", () => {
    const prompt = questionPrompt("goal", "做一个科研蜂群", []);
    expect(prompt).toContain('"question"');
    expect(prompt).toContain('"options"');
    expect(prompt).toContain("其他看法");
    expect(prompt).toContain("不要自己生成该末项");
  });

  it("选项键值后误写冒号时按字段容错抽取，题干不再退化为整段 JSON", () => {
    const content = [
      '{"question": "你希望把哪些条目写成可判定的验收标准？", "options": [',
      '{"key": "A", "label": "分割精度指标口径与数值门槛", "detail": "给出 Dice 门槛。"}, ',
      '{"key": "B": "患者级交叉验证与统计显著性口径", "detail": "配对检验加 bootstrap。"}, ',
      '{"key": "C": "全流程可复现性", "detail": "固定种子与划分文件。"}]}',
    ].join("");
    const parsed = parseQuestion(content, content, true);
    expect(parsed.question).toBe("你希望把哪些条目写成可判定的验收标准？");
    expect(parsed.options.map((option) => option.key)).toEqual(["A", "B", "C"]);
    expect(parsed.options[1]).toEqual({
      key: "B",
      label: "患者级交叉验证与统计显著性口径",
      detail: "配对检验加 bootstrap。",
    });
    expect(parsed.multi).toBe(true);
  });
});
