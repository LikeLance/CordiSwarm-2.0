import { describe, expect, it } from "vitest";
import { applyKnownDefaults, autoModelLabel, knownModelDefaults } from "../src/providers/model-catalog.ts";
import type { ProviderModel } from "../src/providers/types.ts";

describe("模型 id 家族匹配", () => {
  it("gpt-6 / gpt-7 家族自动获得满档思考强度与百万上下文", () => {
    for (const id of ["gpt-6-luna", "gpt-6-sol", "gpt-7-preview", "gpt-6"]) {
      const spec = knownModelDefaults(id);
      expect(spec?.contextWindow, id).toBeGreaterThanOrEqual(1000000);
      // 同家族档位统一：可关闭且支持满档
      expect(Object.keys(spec?.reasoningEfforts ?? {}), id).toContain("high");
      expect(Object.keys(spec?.reasoningEfforts ?? {}), id).toContain("off");
      expect(Object.keys(spec?.reasoningEfforts ?? {}), id).toContain("max");
    }
  });

  it("图像模型自动判为文本输入且无思考档位", () => {
    for (const id of ["gpt-image-2.5-flare", "dall-e-4", "flux-pro"]) {
      const spec = knownModelDefaults(id);
      expect(spec?.input, id).toEqual(["text", "image"]);
      expect(Object.keys(spec?.reasoningEfforts ?? {}).length, id).toBe(0);
    }
  });

  it("常见家族按 id 模式匹配到上下文与档位", () => {
    expect(knownModelDefaults("claude-opus-5")).not.toBeNull();
    expect(knownModelDefaults("gemini-3.1-ultra")?.maxTokens).toBe(65536);
    expect(Object.keys(knownModelDefaults("qwen4-max")?.reasoningEfforts ?? {})).toContain("max");
    expect(knownModelDefaults("codex-auto-review")?.input).toEqual(["text"]);
  });

  it("未知家族不臆造参数", () => {
    expect(knownModelDefaults("acme-mystery-1")).toBeNull();
  });

  it("gpt 家族通用兜底覆盖未收录型号", () => {
    const spec = knownModelDefaults("gpt-reserve");
    expect(spec).not.toBeNull();
    expect(Object.keys(spec?.reasoningEfforts ?? {})).toContain("max");
  });
});

describe("模型别名", () => {
  it("由 id 生成可读别名", () => {
    expect(autoModelLabel("gpt-6-luna")).toBe("GPT-6 Luna");
    expect(autoModelLabel("deepseek-v4-flash")).toBe("DeepSeek V4 Flash");
    expect(autoModelLabel("glm-5.3")).toBe("GLM 5.3");
    expect(autoModelLabel("kimi-k2.7-code")).toBe("Kimi K2.7 Code");
  });

  it("合并连字符版本、拆分紧邻数字的品牌、保留一体品牌", () => {
    expect(autoModelLabel("claude-3-5-haiku-20241022")).toBe("Claude 3.5 Haiku");
    expect(autoModelLabel("claude-opus-4-20250514")).toBe("Claude Opus 4");
    expect(autoModelLabel("qwen3.8-flash")).toBe("Qwen 3.8 Flash");
    expect(autoModelLabel("hy3")).toBe("HY3");
  });
});

describe("参数补全优先级", () => {
  it("空声明视为未声明，按 id 自动补齐", () => {
    const model: ProviderModel = { id: "gpt-6-sol", name: "gpt-6-sol", reasoningEfforts: {} };
    const resolved = applyKnownDefaults(model);
    expect(Object.keys(resolved.reasoningEfforts ?? {})).toContain("high");
    expect(resolved.name).toBe("GPT-6 Sol");
  });

  it("显式声明的参数优先，不被自动值覆盖", () => {
    const model: ProviderModel = {
      id: "gpt-6-luna",
      name: "自定义别名",
      contextWindow: 32000,
      reasoningEfforts: { off: null },
    };
    const resolved = applyKnownDefaults(model);
    expect(resolved.contextWindow).toBe(32000);
    expect(Object.keys(resolved.reasoningEfforts ?? {})).toEqual(["off"]);
    expect(resolved.name).toBe("自定义别名");
  });

  it("未收录模型只补别名，不注入参数", () => {
    const resolved = applyKnownDefaults({ id: "acme-mystery-1", name: "acme-mystery-1" });
    expect(resolved.name).toBe("Acme Mystery 1");
    expect(resolved.contextWindow).toBeUndefined();
    expect(resolved.reasoningEfforts).toBeUndefined();
  });
});

describe("模型参数注册表（models.dev + OpenRouter）", () => {
  it("主流模型按注册表命中上下文与模态", () => {
    const sonnet = knownModelDefaults("claude-sonnet-4");
    expect(sonnet?.contextWindow).toBeGreaterThanOrEqual(200000);
    expect(sonnet?.input).toContain("image");

    const gemini = knownModelDefaults("gemini-2.5-pro");
    expect(gemini?.contextWindow).toBeGreaterThanOrEqual(1000000);

    const deepseek = knownModelDefaults("deepseek-v3");
    expect(deepseek).not.toBeNull();
    expect(deepseek?.maxTokens).toBeGreaterThan(0);
  });

  it("带供应商前缀与版本点号的 id 也能命中", () => {
    expect(knownModelDefaults("anthropic/claude-sonnet-4.5")).not.toBeNull();
    expect(knownModelDefaults("openai/gpt-5.2")).not.toBeNull();
  });

  it("注册表标注无推理的模型不给思考档位", () => {
    const image = knownModelDefaults("gpt-image-1");
    if (image !== null) {
      expect(Object.keys(image.reasoningEfforts ?? {}).length).toBe(0);
    }
  });
});
