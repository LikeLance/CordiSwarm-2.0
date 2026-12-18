import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { readProjectConfig, providerCatalogOf } from "../src/config-file.ts";
import { LlmProviderManager } from "../src/providers/registry.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "cordiswarm-config-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("project CordiSwarm settings", () => {
  it("loads a DSH-shaped provider catalog and normalizes protocol aliases", () => {
    const root = tempDir();
    const configDir = path.join(root, "custom-config");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(configDir, "settings.yaml"), [
      "llm-pi-ai:",
      "  providers:",
      "    demo:",
      "      displayName: Demo Provider",
      "      apiKeyEnv: DEMO_API_KEY",
      "      api: openai-completions",
      "      baseURL: https://example.test/v1",
      "      defaultContextWindow: 65536",
      "      defaultMaxTokens: 8192",
      "      defaultInput:",
      "        - text",
      "      reasoning: high",
      "      compat:",
      "        supportsDeveloperRole: true",
      "        maxTokensField: max_tokens",
      "      models:",
      "        - id: demo-model",
      "          name: Demo Model",
      "          contextWindow: 32768",
      "          maxTokens: 4096",
      "          input:",
      "            - text",
      "            - image",
      "          reasoningEfforts:",
      "            off: none",
      "            high: high",
      "agent-default-model:",
      "  provider: demo",
      "  model: demo-model",
      "  reasoningEffort: high",
      "runtime:",
      "  rpcPort: 18123",
      "research:",
      "  validationRoundMax: 4",
      "ui:",
      "  showReasoning: true",
      "  showFlow: false",
      "",
    ].join("\n"), "utf8");

    const project = readProjectConfig(root, { CORDISWARM_CONFIG_DIR: configDir });
    const providers = providerCatalogOf(project);
    expect(providers).toHaveLength(1);
    expect(providers[0]).toMatchObject({
      id: "demo",
      name: "Demo Provider",
      protocol: "openai-chat",
      baseUrl: "https://example.test/v1",
      defaultModel: "demo-model",
      apiKeyEnv: "DEMO_API_KEY",
      contextWindow: 65536,
      defaultMaxTokens: 8192,
    });
    expect(providers[0]?.models).toEqual(["demo-model"]);
    expect(providers[0]?.modelDetails?.[0]).toMatchObject({
      id: "demo-model",
      contextWindow: 32768,
      maxTokens: 4096,
      input: ["text", "image"],
      reasoningEfforts: { off: "none", high: "high" },
    });
    expect(project.agentDefaultModel).toEqual({ provider: "demo", model: "demo-model", reasoningEffort: "high" });
    expect(project.runtime).toEqual({ rpcPort: 18123 });
    expect(project.research).toEqual({ validationRoundMax: 4 });
    expect(project.ui).toEqual({ showReasoning: true, showFlow: false });
  });

  it("keeps configured relative workspace roots inside an isolated store", () => {
    const root = tempDir();
    const configDir = path.join(root, ".cordiswarm");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(configDir, "settings.yaml"), [
      "storage:",
      "  storeDir: runtime/store",
      "  jobWorkspaceRoot: runtime/store/workspaces",
      "  agentWorkspaceRoot: runtime/store/workspaces/sessions",
      "",
    ].join("\n"), "utf8");
    const storeDir = path.join(root, "isolated-store");
    const cfg = loadConfig({ repoRoot: root, configDir, storeDir });
    expect(cfg.jobWorkspaceRoot).toBe(path.join(storeDir, "workspaces"));
    expect(cfg.agentWorkspaceRoot).toBe(path.join(storeDir, "workspaces", "sessions"));
  });

  it("loads the project OpenCode Go default model and its model metadata", () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const project = readProjectConfig(repoRoot);
    expect(project.error).toBeUndefined();
    expect(project.agentDefaultModel).toEqual({
      provider: "opencode-go-dsh",
      model: "space-bunny-free",
      reasoningEffort: "xhigh",
    });

    const provider = providerCatalogOf(project).find((item) => item.id === "opencode-go-dsh");
    expect(provider?.apiKeyEnv).toBe("OPENCODE_GO_API_KEY");
    expect(provider?.models).toContain("space-bunny-free");
    expect(provider?.modelDetails?.find((model) => model.id === "space-bunny-free")).toMatchObject({
      contextWindow: 1000000,
      maxTokens: 384000,
      input: ["text"],
      reasoningEfforts: { off: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
    });

    vi.stubEnv("LLM_PROVIDER", undefined);
    vi.stubEnv("LLM_MODEL", undefined);
    const config = loadConfig({
      repoRoot,
      configDir: path.join(repoRoot, ".cordiswarm"),
      storeDir: path.join(tempDir(), "store"),
    });
    expect(config.llmProvider).toBe("opencode-go-dsh");
    expect(config.llmModel).toBe("space-bunny-free");
  });

  it("migrates legacy DeepSeek overrides and records to the project OpenCode Go default", async () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    vi.stubEnv("LLM_PROVIDER", undefined);
    vi.stubEnv("LLM_MODEL", undefined);
    vi.stubEnv("LLM_THINKING_EFFORT", undefined);

    const keyStore = path.join(tempDir(), "key-store");
    const withLegacyKey = loadConfig({
      repoRoot,
      configDir: path.join(repoRoot, ".cordiswarm"),
      storeDir: keyStore,
      deepseekApiKey: "test-only-legacy-placeholder",
    });
    expect(withLegacyKey.llmProvider).toBe("opencode-go-dsh");
    expect(withLegacyKey.llmModel).toBe("space-bunny-free");

    const persistedStore = path.join(tempDir(), "persisted-store");
    mkdirSync(persistedStore, { recursive: true });
    writeFileSync(
      path.join(persistedStore, "llm-config.json"),
      JSON.stringify({ provider: "deepseek", model: "deepseek-chat", thinkingEffort: "low" }),
      "utf8",
    );
    const manager = new LlmProviderManager(loadConfig({
      repoRoot,
      configDir: path.join(repoRoot, ".cordiswarm"),
      storeDir: persistedStore,
    }));
    const status = await manager.status();
    expect(status).toMatchObject({
      provider: "opencode-go-dsh",
      model: "space-bunny-free",
      thinkingEffort: "xhigh",
    });
    expect(JSON.parse(readFileSync(path.join(persistedStore, "llm-config.json"), "utf8"))).toMatchObject({
      provider: "opencode-go-dsh",
      model: "space-bunny-free",
      thinkingEffort: "xhigh",
    });
  });

  it("uses project settings for ProviderManager without persisting a credential", async () => {
    const root = tempDir();
    const configDir = path.join(root, ".cordiswarm");
    const storeDir = path.join(root, "store");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(configDir, "settings.yaml"), [
      "llm-pi-ai:",
      "  providers:",
      "    demo:",
      "      displayName: Demo Provider",
      "      apiKeyEnv: DEMO_API_KEY",
      "      api: openai-responses",
      "      baseURL: https://example.test/v1",
      "      defaultContextWindow: 65536",
      "      defaultMaxTokens: 8192",
      "      models:",
      "        - id: demo-model",
      "          name: Demo Model",
      "          contextWindow: 32768",
      "          maxTokens: 4096",
      "          reasoningEfforts:",
      "            off: null",
      "            high: high",
      "",
    ].join("\n"), "utf8");

    const cfg = loadConfig({ repoRoot: root, storeDir, configDir, llmProvider: "demo", llmModel: "" });
    const manager = new LlmProviderManager(cfg);
    await manager.select({ provider: "demo", model: "demo-model", apiKey: "secret-demo-key", thinkingEffort: "high" });
    const status = await manager.status();
    expect(status.provider).toBe("demo");
    expect(status.protocol).toBe("openai-responses");
    expect(status.model).toBe("demo-model");
    expect(status.thinkingEffort).toBe("high");
    expect(manager.resolveRuntime().apiKey).toBe("secret-demo-key");
    const persisted = readFileSync(path.join(storeDir, "llm-config.json"), "utf8");
    expect(persisted).not.toContain("secret-demo-key");
    expect(existsSync(path.join(storeDir, "llm-config.json"))).toBe(true);
  });

  it("keeps environment overrides ahead of project settings", () => {
    const root = tempDir();
    const configDir = path.join(root, ".cordiswarm");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(configDir, "settings.yaml"), [
      "runtime:",
      "  rpcPort: 18123",
      "  bridgeTimeoutMs: 60000",
      "research:",
      "  validationRoundMax: 4",
      "  latexCommand: xelatex",
      "",
    ].join("\n"), "utf8");

    const storeDir = path.join(root, "store");
    const fromProject = loadConfig({ repoRoot: root, storeDir, configDir });
    expect(fromProject.rpcPort).toBe(18123);
    expect(fromProject.validationRoundMax).toBe(4);
    expect(fromProject.latexCommand).toBe("xelatex");

    vi.stubEnv("RUNTIME_PORT", "19123");
    vi.stubEnv("BRIDGE_TIMEOUT_MS", "1234");
    vi.stubEnv("VALIDATION_ROUND_MAX", "6");
    vi.stubEnv("CORDISWARM_LATEX_CMD", "latex-env-cmd");
    const fromEnv = loadConfig({ repoRoot: root, storeDir, configDir });
    expect(fromEnv.rpcPort).toBe(19123);
    expect(fromEnv.bridgeTimeoutMs).toBe(1234);
    expect(fromEnv.validationRoundMax).toBe(6);
    expect(fromEnv.latexCommand).toBe("latex-env-cmd");

    const explicit = loadConfig({ repoRoot: root, storeDir, configDir, rpcPort: 20123 });
    expect(explicit.rpcPort).toBe(20123);
  });

  it("回退并持久化已经失效的供应商模型", async () => {
    const root = tempDir();
    const configDir = path.join(root, ".cordiswarm");
    const storeDir = path.join(root, "store");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(storeDir, { recursive: true });
    writeFileSync(path.join(configDir, "settings.yaml"), [
      "llm-pi-ai:",
      "  providers:",
      "    demo:",
      "      displayName: Demo Provider",
      "      api: openai-completions",
      "      baseURL: https://example.test/v1",
      "      models:",
      "        - id: current-model",
      "          reasoningEfforts: { off: null }",
      "",
    ].join("\n"), "utf8");
    writeFileSync(path.join(storeDir, "llm-config.json"), JSON.stringify({ provider: "demo", model: "removed-model", thinkingEffort: "high" }), "utf8");
    const manager = new LlmProviderManager(loadConfig({ repoRoot: root, storeDir, configDir, llmProvider: "demo" }));
    expect((await manager.status()).model).toBe("current-model");
    expect(JSON.parse(readFileSync(path.join(storeDir, "llm-config.json"), "utf8"))).toMatchObject({ model: "current-model", thinkingEffort: "off" });
  });

  it("回退并持久化当前模型不支持的思考档位", async () => {
    const root = tempDir();
    const configDir = path.join(root, ".cordiswarm");
    const storeDir = path.join(root, "store");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(storeDir, { recursive: true });
    writeFileSync(path.join(configDir, "settings.yaml"), [
      "llm-pi-ai:",
      "  providers:",
      "    demo:",
      "      displayName: Demo Provider",
      "      api: openai-completions",
      "      baseURL: https://example.test/v1",
      "      models:",
      "        - id: current-model",
      "          reasoningEfforts: { off: null, low: low }",
      "",
    ].join("\n"), "utf8");
    writeFileSync(path.join(storeDir, "llm-config.json"), JSON.stringify({ provider: "demo", model: "current-model", thinkingEffort: "high" }), "utf8");
    const manager = new LlmProviderManager(loadConfig({ repoRoot: root, storeDir, configDir, llmProvider: "demo" }));
    expect((await manager.status()).thinkingEffort).toBe("off");
    expect(JSON.parse(readFileSync(path.join(storeDir, "llm-config.json"), "utf8"))).toMatchObject({ thinkingEffort: "off" });
  });
});
