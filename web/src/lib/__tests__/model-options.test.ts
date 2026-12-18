import { describe, expect, it } from "vitest";
import { effortOptionsFor, effortOptionsForModel, modelsForProvider } from "../model-options";

const EFFORT_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_LABELS: Record<string, string> = { off: "关闭", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "超高", max: "极限" };

describe("model options", () => {
  it("lists only the efforts declared by the selected model, in canonical order", () => {
    const options = effortOptionsFor({ max: "max", low: "low", off: null }, EFFORT_LABELS, EFFORT_ORDER);
    expect(options.map((item) => item.value)).toEqual(["off", "low", "max"]);
    expect(options.map((item) => item.label)).toEqual(["关闭", "低", "极限"]);
  });

  it("falls back to the canonical effort set when the model declares none", () => {
    const options = effortOptionsFor(undefined, EFFORT_LABELS, EFFORT_ORDER);
    expect(options.map((item) => item.value)).toEqual(EFFORT_ORDER);
  });

  it("shows only off when neither the model nor provider declares reasoning support", () => {
    const options = effortOptionsForModel({ id: "unknown" }, { compat: {} }, EFFORT_LABELS, EFFORT_ORDER);
    expect(options.map((item) => item.value)).toEqual(["off"]);
  });

  it("uses provider-level reasoning support for models without per-model metadata", () => {
    const options = effortOptionsForModel({ id: "provider-default" }, { compat: { supportsReasoningEffort: true } }, EFFORT_LABELS, EFFORT_ORDER);
    expect(options.map((item) => item.value)).toEqual(EFFORT_ORDER);
  });

  it("keeps only the models of the active provider, including a live ollama list", () => {
    expect(modelsForProvider({ id: "demo", models: ["a", "b"], defaultModel: "a" }, [])).toEqual(["a", "b"]);
    expect(modelsForProvider({ id: "demo", models: ["a", "b"], defaultModel: "a", enabledModels: ["b"] }, [])).toEqual(["b"]);
    expect(modelsForProvider({ id: "ollama", models: [], defaultModel: "qwen" }, ["qwen3.5:4b", "spark25"])).toEqual(["qwen3.5:4b", "spark25"]);
    expect(modelsForProvider({ id: "ollama", models: [], defaultModel: "qwen", enabledModels: ["spark25"] }, ["qwen3.5:4b", "spark25"])).toEqual(["spark25"]);
    expect(modelsForProvider({ id: "empty", models: [], defaultModel: "only" }, [])).toEqual(["only"]);
  });
});
