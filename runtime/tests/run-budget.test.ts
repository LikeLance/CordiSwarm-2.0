import { describe, expect, it } from "vitest";
import { DEFAULT_BUDGET, evaluateBudget, formatBudget, resolveBudget } from "../src/swarm/run-budget.ts";

describe("运行预算", () => {
  it("缺省上限由保护性默认值补齐", () => {
    expect(resolveBudget(undefined)).toEqual(DEFAULT_BUDGET);
    expect(resolveBudget({ maxSteps: 10 })).toEqual({ maxSteps: 10, maxTokens: DEFAULT_BUDGET.maxTokens });
  });

  it("未超限时给出当前用量与文案", () => {
    const state = evaluateBudget({ steps: 12, promptTokens: 900, completionTokens: 100 }, { maxSteps: 240, maxTokens: 4000000 });
    expect(state.exceeded).toBe(false);
    expect(state.reason).toBe("");
    expect(formatBudget(state)).toBe("12/240 步 · 1000/4000000 tokens");
  });

  it("步数或 token 任一达到上限即超限并给出原因", () => {
    const bySteps = evaluateBudget({ steps: 240, promptTokens: 1, completionTokens: 1 }, { maxSteps: 240, maxTokens: 4000000 });
    expect(bySteps.exceeded).toBe(true);
    expect(bySteps.reason).toContain("步数");

    const byTokens = evaluateBudget({ steps: 2, promptTokens: 4000000, completionTokens: 0 }, { maxSteps: 240, maxTokens: 4000000 });
    expect(byTokens.exceeded).toBe(true);
    expect(byTokens.reason).toContain("token");
  });

  it("无计量数据时按零计算，不误判超限", () => {
    const state = evaluateBudget(undefined, { maxSteps: 10, maxTokens: 10 });
    expect(state.spentSteps).toBe(0);
    expect(state.exceeded).toBe(false);
  });
});
