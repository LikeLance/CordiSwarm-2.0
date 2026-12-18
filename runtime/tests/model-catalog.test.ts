import { describe, expect, it } from "vitest";
import { applyKnownDefaults, knownModelDefaults, normalizeModelId } from "../src/providers/model-catalog.ts";
import type { ProviderModel } from "../src/providers/types.ts";

describe("model catalog matching", () => {
  it("normalizes provider prefixes, free suffixes and dated revisions", () => {
    expect(normalizeModelId("openai/gpt-4o")).toBe("gpt-4o");
    expect(normalizeModelId("inclusionai/ling-3.0-flash-vl:free")).toBe("ling-3.0-flash-vl");
    expect(normalizeModelId("z-ai/glm-5.3-flash")).toBe("glm-5.3-flash");
    expect(normalizeModelId("deepseek-v4-flash-0731")).toBe("deepseek-v4-flash");
    expect(normalizeModelId("claude-sonnet-4-20250514")).toBe("claude-sonnet-4");
    expect(normalizeModelId("GPT-4O")).toBe("gpt-4o");
    expect(normalizeModelId("qwen3.8-flash")).toBe("qwen3.8-flash");
  });

  // 规格由内置注册表（models.dev + OpenRouter）驱动，断言守住能力下限而不写死具体数值，
  // 使目录刷新后仍能验证「确实匹配到公开规格」。
  it("matches published parameters for well-known model families", () => {
    expect(knownModelDefaults("gpt-4o")?.contextWindow ?? 0).toBeGreaterThanOrEqual(128000);
    const gpt4oInput = knownModelDefaults("openai/gpt-4o")?.input ?? [];
    expect(gpt4oInput).toContain("text");
    expect(gpt4oInput).toContain("image");
    expect(knownModelDefaults("deepseek-chat")?.contextWindow ?? 0).toBeGreaterThanOrEqual(65536);
    expect(knownModelDefaults("deepseek-reasoner")?.maxTokens ?? 0).toBeGreaterThanOrEqual(65536);
    expect(knownModelDefaults("claude-sonnet-4")?.contextWindow ?? 0).toBeGreaterThanOrEqual(200000);
    const geminiInput = knownModelDefaults("gemini-2.5-flash")?.input ?? [];
    expect(geminiInput).toContain("text");
    expect(geminiInput).toContain("image");
    expect(knownModelDefaults("totally-unknown-model")).toBeNull();
  });

  it("fills only missing fields and keeps configured values", () => {
    const configured: ProviderModel = { id: "openai/gpt-4o", contextWindow: 4096, input: ["text"] };
    const filled = applyKnownDefaults(configured);
    expect(filled.contextWindow).toBe(4096);
    expect(filled.input).toEqual(["text"]);
    expect(filled.maxTokens).toBe(16384);

    const bare: ProviderModel = { id: "deepseek-v4-flash-0731" };
    const matched = applyKnownDefaults(bare);
    expect(matched.contextWindow ?? 0).toBeGreaterThanOrEqual(65536);
    expect(matched.maxTokens ?? 0).toBeGreaterThan(0);
    expect(matched.input?.[0]).toBe("text");
  });
});
