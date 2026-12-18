import { describe, expect, it } from "vitest";
import { codegenRetryable, failureFeedback, missingLatexCompiler } from "../src/swarm/research-stages.ts";

describe("阶段失败分类", () => {
  it("识别缺 LaTeX 编译器（可降级为仅可编辑源文件）", () => {
    expect(missingLatexCompiler("未找到 LaTeX 编译器：pdflatex")).toBe(true);
    expect(missingLatexCompiler("未找到 LaTeX 编译器：xelatex")).toBe(true);
    expect(missingLatexCompiler("LaTeX 编译失败（exit=1）：! Undefined control sequence")).toBe(false);
    expect(missingLatexCompiler("训练代码生成失败：The operation was aborted due to timeout")).toBe(false);
  });

  it("识别代码生成的瞬时失败（可重试）", () => {
    expect(codegenRetryable("The operation was aborted due to timeout")).toBe(true);
    expect(codegenRetryable("fetch failed")).toBe(true);
    expect(codegenRetryable("socket hang up")).toBe(true);
    expect(codegenRetryable("训练代码生成失败：模型返回空内容")).toBe(false);
  });
});

describe("失败原文回灌", () => {
  it("取错误行与其上文，保留 traceback 上下文", () => {
    const log = [
      "loading dataset",
      "读取表头：name,value",
      "开始训练",
      "epoch 1/3",
      "epoch 2/3",
      "epoch 3/3",
      "保存中间结果",
      "Traceback (most recent call last):",
      '  File "baseline.py", line 42, in <module>',
      "    for name, value in row:",
      "ValueError: too many values to unpack (expected 2, got 5)",
      "process exited with code 1",
    ].join("\n");
    const feedback = failureFeedback(log);
    expect(feedback).toContain("ValueError: too many values to unpack");
    expect(feedback).toContain("baseline.py");
    expect(feedback).toContain("Traceback");
    expect(feedback).not.toContain("loading dataset");
  });

  it("无错误关键字时取尾部若干行，且长度有上限", () => {
    const feedback = failureFeedback("line1\nline2\nline3");
    expect(feedback).toContain("line3");
    expect(failureFeedback("").length).toBe(0);
    expect(failureFeedback(Array.from({ length: 80 }, (_, i) => `日志行 ${i}`).join("\n")).length).toBeLessThanOrEqual(1200);
  });
});
