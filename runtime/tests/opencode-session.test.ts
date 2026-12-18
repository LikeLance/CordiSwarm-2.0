import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { providerCatalogOf, readProjectConfig } from "../src/config-file.ts";
import { LlmProviderManager } from "../src/providers/registry.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "cordis-opencode-"));
  dirs.push(dir);
  return dir;
}

const SETTINGS = [
  "llm-pi-ai:",
  "  providers:",
  "    opencode-go-dsh:",
  "      displayName: OpenCode Go",
  "      apiKeyEnv: OPENCODE_GO_API_KEY",
  "      api: openai-completions",
  "      baseURL: https://opencode.ai/zen/go/v1",
  "      defaultContextWindow: 1000000",
  "      defaultMaxTokens: 384000",
  "      models:",
  "        - id: deepseek-v4.1-flash",
  "          name: DeepSeek V4.1 Flash",
  "          contextWindow: 1000000",
  "          maxTokens: 384000",
  "    demo:",
  "      displayName: Demo",
  "      api: openai-completions",
  "      baseURL: https://example.test/v1",
  "      models:",
  "        - id: demo-model",
  "",
].join("\n");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("opencode session header", () => {
  it("derives the session header for opencode providers while keeping declared headers", () => {
    const root = tempDir();
    const configDir = path.join(root, ".cordiswarm");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(configDir, "settings.yaml"), SETTINGS, "utf8");

    const providers = providerCatalogOf(readProjectConfig(root, { CORDISWARM_CONFIG_DIR: configDir }));
    const opencode = providers.find((provider) => provider.id === "opencode-go-dsh");
    expect(opencode?.sessionHeader).toBe("x-opencode-session");
    expect(opencode?.models).toEqual(["deepseek-v4.1-flash"]);
    expect(providers.find((provider) => provider.id === "demo")?.sessionHeader).toBeUndefined();
  });

  it("attaches a stable x-opencode-session header on opencode calls only", async () => {
    const root = tempDir();
    const configDir = path.join(root, ".cordiswarm");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(configDir, "settings.yaml"), SETTINGS, "utf8");

    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      seen.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) } });
      return {
        ok: true,
        json: async () => ({ choices: [{ message: { content: "ok" } }], model: "deepseek-v4.1-flash" }),
      } as unknown as Response;
    }));

    const cfg = loadConfig({ repoRoot: root, storeDir: path.join(root, "store"), configDir });
    const manager = new LlmProviderManager(cfg);
    await manager.select({ provider: "opencode-go-dsh", model: "deepseek-v4.1-flash", apiKey: "test-key" });
    const first = await manager.chat([{ role: "user", content: "你好" }]);
    const second = await manager.chat([{ role: "user", content: "继续" }]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);

    const opencodeCalls = seen.filter((entry) => entry.url.includes("opencode.ai"));
    expect(opencodeCalls).toHaveLength(2);
    const values = opencodeCalls.map((entry) => entry.headers["x-opencode-session"]);
    expect(values.every((value) => typeof value === "string" && value.length >= 8)).toBe(true);
    expect(new Set(values).size).toBe(1);

    await manager.select({ provider: "demo", model: "demo-model", apiKey: "test-key" });
    await manager.chat([{ role: "user", content: "普通供应商" }]);
    const demoCall = seen.filter((entry) => entry.url.includes("example.test")).at(-1);
    expect(demoCall?.headers["x-opencode-session"]).toBeUndefined();
  });
});
