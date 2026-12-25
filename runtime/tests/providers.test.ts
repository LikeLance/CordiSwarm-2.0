/** providers 模块测试：预设完整性、ProviderManager 切换/解析/对话、Ollama RPC 接入与 LLMBrain 动态解析。 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { DEFAULT_PROVIDER, PROVIDER_PRESETS, getProviderPreset } from "../src/providers/presets.ts";
import { chatCompletion, chatCompletionUrl, chatCompletionWithTools, parseTextToolCall, parseTokenUsage, textToolInstruction } from "../src/providers/client.ts";
import { knownModelDefaults } from "../src/providers/model-catalog.ts";
import { LlmProviderManager, requireStoredProvider } from "../src/providers/registry.ts";
import { TEST_API_KEY } from "./helpers/test-values.ts";
import { LLMBrain } from "../src/swarm/brain.ts";
import type { BrainInput, Role } from "../src/swarm/types.ts";
import { startServer, type ServerHandle } from "../src/server.ts";

const tmpDirs: string[] = [];
const handles: ServerHandle[] = [];

function tempStore(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "llm-provider-"));
  tmpDirs.push(dir);
  return dir;
}

function makeInput(role: Role, goal = "goal"): BrainInput {
  return {
    role,
    goal,
    stageContext: "stage",
    context: {
      knowledge: { entryCount: 0, principles: 0, recipes: 0 },
      tasks: [],
      attempts: [],
      recentEvents: [],
    },
  };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  while (handles.length > 0) {
    const h = handles.pop()!;
    await h.close().catch(() => undefined);
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ProviderPreset 预设", () => {
  it("默认供应商为 deepseek（DeepSeek 官方）", () => {
    expect(DEFAULT_PROVIDER).toBe("deepseek");
    const deepseek = getProviderPreset(DEFAULT_PROVIDER);
    expect(deepseek?.name).toContain("DeepSeek");
    expect(deepseek?.requiresKey).toBe(true);
  });

  it("内置多个知名供应商，远程均声明 apiKeyEnv、本地 Ollama 无需密钥", () => {
    expect(PROVIDER_PRESETS.length).toBeGreaterThanOrEqual(8);
    const ids = PROVIDER_PRESETS.map((p) => p.id);
    for (const id of ["deepseek", "openai", "anthropic", "gemini", "moonshot", "zhipu", "qwen", "siliconflow", "openrouter", "ollama"]) {
      expect(ids).toContain(id);
    }
    for (const p of PROVIDER_PRESETS.filter((x) => x.kind === "remote")) {
      expect(p.apiKeyEnv).toBeTruthy();
      expect(p.requiresKey).toBe(true);
      expect(p.defaultModel).toBeTruthy();
    }
    const ollama = getProviderPreset("ollama")!;
    expect(ollama.kind).toBe("local");
    expect(ollama.requiresKey).toBe(false);
  });
});

describe("LlmProviderManager", () => {
  it("从项目 agent-default-model 读取默认思考档位", async () => {
    const root = tempStore();
    const configDir = path.join(root, ".cordiswarm");
    const repoRoot = path.dirname(root);
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(configDir, "settings.yaml"), [
      "llm-pi-ai:",
      "  providers:",
      "    demo:",
      "      displayName: Demo",
      "      api: openai-completions",
      "      baseURL: https://example.test/v1",
      "      models:",
      "        - id: demo-model",
      "          reasoningEfforts:",
      "            off: null",
      "            high: high",
      "agent-default-model:",
      "  provider: demo",
      "  model: demo-model",
      "  reasoningEffort: high",
      "",
    ].join("\n"), "utf8");
    const manager = new LlmProviderManager(loadConfig({ repoRoot, configDir, storeDir: root, llmProvider: "demo", llmModel: "demo-model" }));
    expect((await manager.status()).thinkingEffort).toBe("high");
  });

  it("切换到不支持旧档位的模型时回退到该模型支持的档位", async () => {
    const root = tempStore();
    const configDir = path.join(root, ".cordiswarm");
    const repoRoot = path.dirname(root);
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(configDir, "settings.yaml"), [
      "llm-pi-ai:",
      "  providers:",
      "    demo:",
      "      displayName: Demo",
      "      api: openai-completions",
      "      baseURL: https://example.test/v1",
      "      models:",
      "        - id: broad",
      "          reasoningEfforts: { off: null, high: high, max: max }",
      "        - id: narrow",
      "          reasoningEfforts: { off: null, low: low }",
      "",
    ].join("\n"), "utf8");
    const manager = new LlmProviderManager(loadConfig({ repoRoot, configDir, storeDir: root, llmProvider: "demo", llmModel: "broad" }));
    await manager.select({ provider: "demo", model: "broad", thinkingEffort: "max" });
    expect((await manager.select({ provider: "demo", model: "narrow" })).thinkingEffort).toBe("off");
  });

  it("模型明确不支持思考时不发送 reasoning 或 thinking budget 参数", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.reasoning_effort).toBeUndefined();
      expect(body.thinking_budget).toBeUndefined();
      return { ok: true, text: async () => "", json: async () => ({ choices: [{ message: { content: "ok" } }] }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    await chatCompletion({
      baseUrl: "https://example.test/v1",
      model: "demo",
      messages: [{ role: "user", content: "hi" }],
      protocol: "openai-chat",
      thinking: "high",
      thinkingBudgets: { high: 4096 },
      reasoningEfforts: { high: "high" },
      compat: { supportsReasoningEffort: false },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("模型能力未知时 status 与实际运行时都回落为关闭思考", async () => {
    const root = tempStore();
    const configDir = path.join(root, ".cordiswarm");
    const repoRoot = path.dirname(root);
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(configDir, "settings.yaml"), [
      "llm-pi-ai:",
      "  providers:",
      "    demo:",
      "      displayName: Demo",
      "      api: openai-completions",
      "      baseURL: https://example.test/v1",
      "      models:",
      "        - id: unknown-model",
      "",
    ].join("\n"), "utf8");
    const manager = new LlmProviderManager(loadConfig({ repoRoot, configDir, storeDir: root, llmProvider: "demo", llmModel: "unknown-model" }));
    const status = await manager.select({ provider: "demo", model: "unknown-model", thinkingEffort: "high" });
    expect(status.thinkingEffort).toBe("off");
    expect(manager.resolveRuntime().thinkingEffort).toBe("off");
  });

  it("内置供应商没有模型级能力元数据时保留历史档位兼容", async () => {
    const manager = new LlmProviderManager(
      loadConfig({ storeDir: tempStore(), llmProvider: "deepseek", llmModel: "deepseek-chat" }),
    );
    const status = await manager.select({ provider: "deepseek", model: "deepseek-chat", thinkingEffort: "high" });
    expect(status.thinkingEffort).toBe("high");
    expect(manager.resolveRuntime().thinkingEffort).toBe("high");
  });

  it("默认选中 deepseek，无密钥时 apiKeySet=false", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    const manager = new LlmProviderManager(
      loadConfig({ storeDir: tempStore(), llmProvider: "deepseek", deepseekApiKey: "" }),
    );
    const status = await manager.status();
    expect(status.provider).toBe("deepseek");
    expect(status.kind).toBe("remote");
    expect(status.apiKeySet).toBe(false);
    expect(manager.list().selected).toBe("deepseek");
  });

  it("select 切换到 ollama 本地供应商并持久化 provider", async () => {
    const storeDir = tempStore();
    const manager = new LlmProviderManager(loadConfig({ storeDir, llmProvider: "deepseek", deepseekApiKey: "" }));
    const status = await manager.select({ provider: "ollama", model: "qwen3:8b" });
    expect(status.provider).toBe("ollama");
    expect(status.kind).toBe("local");
    expect(status.model).toBe("qwen3:8b");
    const rt = manager.resolveRuntime();
    expect(rt.requiresKey).toBe(false);
    expect(rt.apiKey).toBe("");
  });

  it("select 持久化思考强度并通过 status 暴露", async () => {
    const storeDir = tempStore();
    const manager = new LlmProviderManager(loadConfig({ storeDir, llmProvider: "deepseek", deepseekApiKey: "" }));
    const status = await manager.select({ provider: "ollama", model: "qwen3:8b", thinkingEffort: "high" });
    expect(status.thinkingEffort).toBe("high");
    const reloaded = new LlmProviderManager(loadConfig({ storeDir, llmProvider: "deepseek", deepseekApiKey: "" }));
    expect((await reloaded.status()).thinkingEffort).toBe("high");
  });

  it("select 未知供应商抛错", async () => {
    const manager = new LlmProviderManager(loadConfig({ storeDir: tempStore() }));
    await expect(manager.select({ provider: "no-such-provider" })).rejects.toThrow(/未知供应商/);
  });

  it("chat：远程缺密钥返回结构化失败，不抛错", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    const manager = new LlmProviderManager(
      loadConfig({ storeDir: tempStore(), llmProvider: "deepseek", deepseekApiKey: "" }),
    );
    const result = await manager.chat([{ role: "user", content: "hi" }]);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("未配置 API Key");
  });

  it("chat：stub fetch 解析 OpenAI 兼容响应", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      text: async () => "",
      json: async () => ({
        choices: [{ message: { content: "hello" } }],
        model: "deepseek-chat",
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const manager = new LlmProviderManager(
      loadConfig({ storeDir: tempStore(), llmProvider: "deepseek", deepseekApiKey: "sk-test" }),
    );
    const result = await manager.chat([{ role: "user", content: "hi" }]);
    expect(result.ok).toBe(true);
    expect(result.content).toBe("hello");
    expect(result.model).toBe("deepseek-chat");
  });

  it("select 接受运行时 apiKey（仅内存，不落盘）", async () => {
    const storeDir = tempStore();
    const manager = new LlmProviderManager(loadConfig({ storeDir, llmProvider: "deepseek", deepseekApiKey: "" }));
    await manager.select({ provider: "deepseek", apiKey: "sk-runtime" });
    expect(manager.resolveRuntime().apiKey).toBe("sk-runtime");
    const reloaded = new LlmProviderManager(loadConfig({ storeDir, llmProvider: "deepseek", deepseekApiKey: "" }));
    expect(reloaded.resolveRuntime().apiKey).toBe("");
  });

  it("ollama.start：可执行文件缺失且服务不可达时干净报错（不崩溃）", async () => {
    const manager = new LlmProviderManager(
      loadConfig({
        storeDir: tempStore(),
        ollamaBin: "no-such-ollama-binary-xyz",
        ollamaBaseUrl: "http://127.0.0.1:19999/v1",
      }),
    );
    await expect(manager.ollamaStart()).rejects.toThrow(/无法启动 ollama/);
  });
});

describe("OpenAI 风格语音转写", () => {
  it("自定义 Base URL 下 404 时回退到 /v1/audio/transcriptions", async () => {
    vi.stubEnv("OPENAI_API_KEY", TEST_API_KEY);
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      calls.push(String(url));
      return calls.length === 1
        ? { ok: false, status: 404, text: async () => "route not found" }
        : { ok: true, status: 200, json: async () => ({ text: "转写完成" }) };
    }));
    const manager = new LlmProviderManager(loadConfig({
      storeDir: tempStore(),
      llmProvider: "openai",
      llmBaseUrl: "https://voice.example/custom",
    }));

    const result = await manager.transcribe({ model: "whisper-1", audio: Buffer.from("audio").toString("base64"), mime: "audio/webm", language: "zh" });
    expect(result.text).toBe("转写完成");
    expect(calls).toEqual([
      "https://voice.example/custom/audio/transcriptions",
      "https://voice.example/custom/v1/audio/transcriptions",
    ]);
  });

  it("显式接口路径优先使用用户配置的路径", async () => {
    vi.stubEnv("OPENAI_API_KEY", TEST_API_KEY);
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      calls.push(String(url));
      return { ok: true, status: 200, json: async () => ({ text: "自定义路径正常" }) };
    }));
    const manager = new LlmProviderManager(loadConfig({
      storeDir: tempStore(),
      llmProvider: "openai",
      llmBaseUrl: "https://voice.example/custom/v1",
    }));

    const result = await manager.transcribe({
      model: "whisper-1",
      audio: Buffer.from("audio").toString("base64"),
      mime: "audio/webm",
      endpointPath: "/speech/transcribe",
    });
    expect(result.text).toBe("自定义路径正常");
    expect(calls).toEqual(["https://voice.example/custom/v1/speech/transcribe"]);
  });
});

describe("LLMBrain 动态供应商解析", () => {
  it("resolve 提供本地供应商（无 key）时直接调用 chat", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      text: async () => "",
      json: async () => ({
        choices: [{ message: { content: '{"role":"validator","action":"revise","score":0.4,"summary":"s"}' } }],
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const brain = new LLMBrain({
      resolve: () => ({
        provider: "ollama",
        providerName: "Ollama 本地",
        kind: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "qwen3:8b",
        apiKey: "",
        requiresKey: false,
      }),
    });
    const d = await brain.decide(makeInput("worker"));
    expect(d.action).toBe("revise");
    expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:11434/v1/chat/completions", expect.anything());
    const request = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(request.body)).chat_template_kwargs).toEqual({ enable_thinking: false });
  });
});

describe("client 工具", () => {
  it("chatCompletionUrl 去尾部斜杠", () => {
    expect(chatCompletionUrl("http://127.0.0.1:11434/v1/")).toBe("http://127.0.0.1:11434/v1/chat/completions");
  });

  it("chatCompletion 抛出 HTTP 错误信息", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 401, text: async () => "unauthorized" })),
    );
    await expect(
      chatCompletion({
        baseUrl: "https://api.deepseek.com",
        model: "deepseek-chat",
        messages: [{ role: "user", content: "hi" }],
      }),
    ).rejects.toThrow(/HTTP 401/);
  });
});

describe("llm.* / ollama.* RPC", () => {
  it("llm.providers / llm.status / ollama.status 可达", async () => {
    const handle = await startServer({
      port: 0,
      llm: new LlmProviderManager(
        loadConfig({ storeDir: tempStore(), llmProvider: "deepseek", deepseekApiKey: "" }),
      ),
    });
    handles.push(handle);
    const base = `http://127.0.0.1:${handle.port}/rpc`;

    const providers = (await (await fetch(base, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "llm.providers", params: {} }),
    })).json()) as { ok: boolean; result?: { selected: string; providers: Array<{ id: string }>; availablePresets?: Array<{ id: string; baseUrl: string }> } };
    expect(providers.ok).toBe(true);
    expect(providers.result?.selected).toBe("deepseek");
    const installedIds = (providers.result?.providers ?? []).map((p) => p.id);
    expect(installedIds).toContain("deepseek");
    expect(installedIds).toContain("ollama");
    expect(installedIds).toContain("local-llm");
    expect(installedIds).not.toContain("openai");
    const available = providers.result?.availablePresets ?? [];
    expect(available.length).toBeGreaterThanOrEqual(5);
    expect(available.map((p) => p.id)).toContain("openai");
    expect(available.find((p) => p.id === "openai")?.baseUrl).toBe("https://api.openai.com/v1");

    const status = (await (await fetch(base, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "llm.status", params: {} }),
    })).json()) as { ok: boolean; result?: { provider: string; ollama?: { running: boolean } } };
    expect(status.ok).toBe(true);
    expect(status.result?.provider).toBe("deepseek");
    expect(typeof status.result?.ollama?.running).toBe("boolean");

    const ollama = (await (await fetch(base, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "ollama.status", params: {} }),
    })).json()) as { ok: boolean; result?: { running: boolean } };
    expect(ollama.ok).toBe(true);
    expect(typeof ollama.result?.running).toBe("boolean");
  });

  it("llm.select 未知供应商返回 ok:false 且不抛 500", async () => {
    const handle = await startServer({
      port: 0,
      llm: new LlmProviderManager(loadConfig({ storeDir: tempStore() })),
    });
    handles.push(handle);
    const res = await fetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "llm.select", params: { provider: "nope" } }),
    });
    const body = (await res.json()) as { ok: boolean; error?: string };
    expect(res.status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.error).toContain("未知供应商");
  });
});

describe("工具轮次契约", () => {
  const tools = [
    {
      name: "read_file",
      description: "读取工作区文件",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  ];

  function stubFetch(payload: unknown): ReturnType<typeof vi.fn> {
    const mock = vi.fn(async () => ({ ok: true, text: async () => "", json: async () => payload }));
    vi.stubGlobal("fetch", mock);
    return mock;
  }

  function bodyOf(mock: ReturnType<typeof vi.fn>): Record<string, unknown> {
    const init = mock.mock.calls[0]?.[1] as RequestInit;
    return JSON.parse(String(init.body)) as Record<string, unknown>;
  }

  it("openai-chat：请求携带 function 工具定义，响应解析 tool_calls", async () => {
    const mock = stubFetch({
      model: "deepseek-chat",
      choices: [{
        message: {
          content: "",
          tool_calls: [{ id: "call-1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }],
        },
      }],
    });
    const result = await chatCompletionWithTools({
      baseUrl: "https://api.example.com/v1",
      model: "deepseek-chat",
      protocol: "openai-chat",
      messages: [{ role: "user", content: "读取 a.txt" }],
      tools,
    });
    expect(result.toolCalls).toEqual([{ id: "call-1", name: "read_file", arguments: '{"path":"a.txt"}' }]);
    const body = bodyOf(mock);
    expect(body.tools).toEqual([{ type: "function", function: { name: "read_file", description: "读取工作区文件", parameters: tools[0].parameters } }]);
  });

  it("openai-chat：工具结果按 tool_call_id 回传", async () => {
    const mock = stubFetch({ choices: [{ message: { content: "完成" } }] });
    await chatCompletionWithTools({
      baseUrl: "https://api.example.com/v1",
      model: "m",
      protocol: "openai-chat",
      messages: [
        { role: "user", content: "读取 a.txt" },
        { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "read_file", arguments: "{}" }] },
        { role: "tool", content: "文件内容", toolCallId: "call-1", name: "read_file" },
      ],
      tools,
    });
    const messages = bodyOf(mock).messages as Array<Record<string, unknown>>;
    expect(messages[1].tool_calls).toEqual([{ id: "call-1", type: "function", function: { name: "read_file", arguments: "{}" } }]);
    expect(messages[2]).toEqual({ role: "tool", tool_call_id: "call-1", content: "文件内容" });
  });

  it("解析供应商返回的真实用量（OpenAI 兼容与 Anthropic 字段）", () => {
    expect(
      parseTokenUsage({
        usage: { prompt_tokens: 1200, completion_tokens: 340, prompt_tokens_details: { cached_tokens: 960 } },
      }),
    ).toEqual({ promptTokens: 1200, completionTokens: 340, cachedTokens: 960 });
    expect(parseTokenUsage({ usage: { input_tokens: 500, output_tokens: 80, cache_read_input_tokens: 400 } })).toEqual({
      promptTokens: 500,
      completionTokens: 80,
      cachedTokens: 400,
    });
    expect(
      parseTokenUsage({ usage: { input_tokens: 900, output_tokens: 120, input_tokens_details: { cached_tokens: 800 } } }),
    ).toEqual({ promptTokens: 900, completionTokens: 120, cachedTokens: 800 });
    expect(
      parseTokenUsage({ usage: { prompt_tokens: 700, completion_tokens: 60, prompt_cache_hit_tokens: 640 } }),
    ).toEqual({ promptTokens: 700, completionTokens: 60, cachedTokens: 640 });
    expect(
      parseTokenUsage({ usageMetadata: { promptTokenCount: 1500, candidatesTokenCount: 210, cachedContentTokenCount: 1200 } }),
    ).toEqual({ promptTokens: 1500, completionTokens: 210, cachedTokens: 1200 });
    expect(parseTokenUsage({ usage: {} })).toBeUndefined();
    expect(parseTokenUsage({ usage: { prompt_tokens: 0, completion_tokens: 0 } })).toBeUndefined();
    expect(parseTokenUsage({})).toBeUndefined();
  });

  it("工具轮次结果带回 usage", async () => {
    stubFetch({
      model: "deepseek-chat",
      choices: [{ message: { content: "完成" } }],
      usage: { prompt_tokens: 900, completion_tokens: 120, prompt_tokens_details: { cached_tokens: 768 } },
    });
    const result = await chatCompletionWithTools({
      baseUrl: "https://api.example.com/v1",
      model: "deepseek-chat",
      protocol: "openai-chat",
      messages: [{ role: "user", content: "继续" }],
      tools,
    });
    expect(result.usage).toEqual({ promptTokens: 900, completionTokens: 120, cachedTokens: 768 });
  });

  it("openai-responses：function_call 与 function_call_output 双向转换", async () => {
    const mock = stubFetch({
      output: [{ type: "function_call", call_id: "call-9", name: "read_file", arguments: '{"path":"b.txt"}' }],
    });
    const result = await chatCompletionWithTools({
      baseUrl: "https://api.example.com/v1",
      model: "m",
      protocol: "openai-responses",
      messages: [
        { role: "assistant", content: "", toolCalls: [{ id: "call-9", name: "read_file", arguments: "{}" }] },
        { role: "tool", content: "内容", toolCallId: "call-9", name: "read_file" },
      ],
      tools,
    });
    expect(result.toolCalls[0]).toEqual({ id: "call-9", name: "read_file", arguments: '{"path":"b.txt"}' });
    const input = bodyOf(mock).input as Array<Record<string, unknown>>;
    expect(input[0]).toEqual({ type: "function_call", call_id: "call-9", name: "read_file", arguments: "{}" });
    expect(input[1]).toEqual({ type: "function_call_output", call_id: "call-9", output: "内容" });
    expect((bodyOf(mock).tools as Array<Record<string, unknown>>)[0]).toMatchObject({ type: "function", name: "read_file" });
  });

  it("anthropic-messages：input_schema 与 tool_use/tool_result 转换", async () => {
    const mock = stubFetch({
      content: [
        { type: "text", text: "先读文件" },
        { type: "tool_use", id: "toolu-1", name: "read_file", input: { path: "c.txt" } },
      ],
    });
    const result = await chatCompletionWithTools({
      baseUrl: "https://api.anthropic.com/v1",
      model: "claude",
      protocol: "anthropic-messages",
      messages: [
        { role: "assistant", content: "先读文件", toolCalls: [{ id: "toolu-1", name: "read_file", arguments: '{"path":"c.txt"}' }] },
        { role: "tool", content: "内容", toolCallId: "toolu-1", name: "read_file" },
      ],
      tools,
    });
    expect(result.content).toBe("先读文件");
    expect(result.toolCalls[0]).toEqual({ id: "toolu-1", name: "read_file", arguments: '{"path":"c.txt"}' });
    const body = bodyOf(mock);
    expect((body.tools as Array<Record<string, unknown>>)[0]).toMatchObject({ name: "read_file", input_schema: tools[0].parameters });
    const messages = body.messages as Array<Record<string, unknown>>;
    expect((messages[0].content as Array<Record<string, unknown>>)[1]).toMatchObject({ type: "tool_use", id: "toolu-1", input: { path: "c.txt" } });
    expect((messages[1].content as Array<Record<string, unknown>>)[0]).toMatchObject({ type: "tool_result", tool_use_id: "toolu-1" });
  });

  it("gemini-generate：functionDeclarations 与 functionCall 转换", async () => {
    const mock = stubFetch({
      candidates: [{ content: { parts: [{ functionCall: { name: "read_file", args: { path: "d.txt" } } }] } }],
    });
    const result = await chatCompletionWithTools({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      model: "gemini-pro",
      protocol: "gemini-generate",
      messages: [{ role: "user", content: "读取 d.txt" }],
      tools,
    });
    expect(result.toolCalls[0]).toMatchObject({ name: "read_file", arguments: '{"path":"d.txt"}' });
    const body = bodyOf(mock);
    const declarations = (body.tools as Array<Record<string, unknown>>)[0].functionDeclarations as Array<Record<string, unknown>>;
    expect(declarations[0]).toMatchObject({ name: "read_file", parameters: tools[0].parameters });
  });

  it("无正文也无工具调用时按协议报错，HTTP 失败原样传播", async () => {
    stubFetch({ choices: [{ message: { content: "" } }] });
    await expect(
      chatCompletionWithTools({
        baseUrl: "https://api.example.com/v1",
        model: "m",
        protocol: "openai-chat",
        messages: [{ role: "user", content: "hi" }],
        tools,
      }),
    ).rejects.toThrow(/tool calls/);

    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 429, text: async () => "rate limited" })));
    await expect(
      chatCompletionWithTools({
        baseUrl: "https://api.example.com/v1",
        model: "m",
        protocol: "openai-chat",
        messages: [{ role: "user", content: "hi" }],
        tools,
      }),
    ).rejects.toThrow(/HTTP 429/);
  });

  it("ProviderManager.chatWithTools 返回工具调用，缺密钥时不发请求", async () => {
    const mock = stubFetch({
      choices: [{ message: { content: "", tool_calls: [{ id: "c1", function: { name: "read_file", arguments: "{}" } }] } }],
    });
    const manager = new LlmProviderManager(
      loadConfig({ storeDir: tempStore(), llmProvider: "deepseek", deepseekApiKey: "sk-test" }),
    );
    const result = await manager.chatWithTools([{ role: "user", content: "读取" }], tools);
    expect(result.ok).toBe(true);
    expect(result.toolCalls).toHaveLength(1);
    expect(mock).toHaveBeenCalledTimes(1);

    vi.unstubAllGlobals();
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    const denied = new LlmProviderManager(
      loadConfig({ storeDir: tempStore(), llmProvider: "deepseek", deepseekApiKey: "" }),
    );
    const missing = await denied.chatWithTools([{ role: "user", content: "读取" }], tools);
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("未配置 API Key");
  });

  it("服务端未开启原生工具调用时回退文本 JSON 协议并标注来源", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url: String(url), body });
      if (body.tools) {
        return {
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: { message: '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set' } }),
        };
      }
      return {
        ok: true,
        text: async () => "",
        json: async () => ({ model: "spark25", choices: [{ message: { content: '{"tool":"read","arguments":{"path":"a.txt"}}' } }] }),
      };
    }));

    const result = await chatCompletionWithTools({
      baseUrl: "http://127.0.0.1:30000/v1",
      model: "spark25",
      protocol: "openai-chat",
      messages: [{ role: "user", content: "读取 a.txt" }],
      tools,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0].body.tools).toBeDefined();
    expect(calls[1].body.tools).toBeUndefined();
    expect(String((calls[1].body.messages as Array<{ content: string }>)[0].content)).toContain("可用工具");
    expect(result.toolProtocol).toBe("text-json");
    expect(result.toolCalls).toEqual([{ id: "text-read", name: "read", arguments: '{"path":"a.txt"}' }]);
    expect(result.content).toBe("");
  });

  it("文本工具协议解析与错误传播", async () => {
    expect(parseTextToolCall('说明\n{"tool":"write","arguments":{"path":"a","content":"b"}}')).toEqual({
      id: "text-write",
      name: "write",
      arguments: '{"path":"a","content":"b"}',
    });
    expect(parseTextToolCall("没有结构化请求")).toBeNull();
    expect(textToolInstruction(tools)).toContain("read_file");

    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 500, text: async () => "boom" })));
    await expect(
      chatCompletionWithTools({
        baseUrl: "http://127.0.0.1:30000/v1",
        model: "spark25",
        protocol: "openai-chat",
        messages: [{ role: "user", content: "读取" }],
        tools,
      }),
    ).rejects.toThrow(/HTTP 500/);
  });
});

describe("项目配置供应商与凭据来源", () => {
  function projectManager(): LlmProviderManager {
    return new LlmProviderManager(loadConfig({ storeDir: tempStore(), llmProvider: "deepseek", deepseekApiKey: "" }));
  }

  it("llm.providers 未安装无密钥供应商进入 availablePresets，安装后进入列表", () => {
    const manager = projectManager();
    const listed = manager.list();
    const availableIds = listed.availablePresets.map((p) => p.id);
    for (const id of ["baiyzj", "dlzz", "openrouter", "nvidia", "jiyuan178", "tokenfree", "opencode-go-dsh"]) {
      expect(availableIds).toContain(id);
      expect(listed.providers.map((p) => p.id)).not.toContain(id);
    }
    expect(availableIds).toContain("openai");

    manager.installFromPreset("dlzz");
    const after = manager.list();
    const ids = after.providers.map((p) => p.id);
    expect(ids).toContain("dlzz");
    expect(after.availablePresets.map((p) => p.id)).not.toContain("dlzz");

    const dlzz = after.providers.find((p) => p.id === "dlzz")!;
    expect(dlzz.baseUrl).toBe("https://gpt.dalongzhuazi.top");
    expect(dlzz.models).toEqual(expect.arrayContaining(["gpt-5.2", "gpt-5.4", "gpt-5.5", "gpt-5.6", "gpt-6"]));
    for (const model of dlzz.modelDetails ?? []) {
      expect(model.input).toEqual(expect.arrayContaining(["text", "image"]));
    }

    manager.installFromPreset("jiyuan178");
    const jiyuan = manager.list().providers.find((p) => p.id === "jiyuan178")!;
    expect(jiyuan.models).toEqual(expect.arrayContaining(["glm-5.2", "kimi-k2.6", "qwen3.8-max", "seed-2.1-pro"]));
    expect(jiyuan.modelDetails?.find((model) => model.id === "glm-5.2")?.contextWindow).toBe(1000000);
    expect(jiyuan.modelDetails?.find((model) => model.id === "kimi-k2.6")?.input).toEqual(["text", "image"]);

    manager.installFromPreset("openrouter");
    const openrouter = manager.list().providers.find((p) => p.id === "openrouter")!;
    expect(openrouter.models).toContain("z-ai/glm-5.2:free");
  });

  // 规格来自内置注册表（models.dev + OpenRouter 公开列表）：断言守住能力下限，
  // 目录刷新后仍验证「确实匹配到公开规格」。
  it("新模型按公开规格补齐上下文窗口、最大输出与输入模态", () => {
    const luna = knownModelDefaults("gpt-5.6-luna");
    expect(luna?.contextWindow ?? 0).toBeGreaterThanOrEqual(200000);
    expect(luna?.maxTokens ?? 0).toBeGreaterThan(0);
    expect(luna?.input ?? []).toContain("text");

    expect(knownModelDefaults("openai/gpt-5.2-pro")?.contextWindow ?? 0).toBeGreaterThanOrEqual(200000);
    expect(knownModelDefaults("minimax-m2.7")?.maxTokens ?? 0).toBeGreaterThan(0);

    const seed = knownModelDefaults("seed-2.1-pro");
    expect(seed?.input ?? []).toContain("image");
    expect(seed?.contextWindow ?? 0).toBeGreaterThanOrEqual(100000);
  });

  it("拒绝不完整或非 http/https 的供应商 Base URL", () => {
    expect(() => requireStoredProvider({ id: "custom", baseUrl: "https://", defaultModel: "model" })).toThrow(/合法 URL/);
    expect(() => requireStoredProvider({ id: "custom", baseUrl: "file:///tmp/provider", defaultModel: "model" })).toThrow(/http\/https/);
    expect(requireStoredProvider({ id: "custom", baseUrl: "http://127.0.0.1:30000/v1", defaultModel: "model" }).baseUrl)
      .toBe("http://127.0.0.1:30000/v1");
  });

  it("环境变量缺失时按 apiKeyEnv 名读取 DSH 凭据文件", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "llm-credentials-"));
    tmpDirs.push(dir);
    const file = path.join(dir, ".credentials.yaml");
    writeFileSync(file, ["version: 1", "refs:", "  JIYUAN178_API_KEY: " + TEST_API_KEY, ""].join("\n"));
    const previous = process.env.DSH_CREDENTIALS_FILE;
    process.env.DSH_CREDENTIALS_FILE = file;
    try {
      const manager = projectManager();
      await manager.select({ provider: "jiyuan178" });
      expect(manager.resolveRuntime().apiKey).toBe(TEST_API_KEY);
      expect((await manager.status()).apiKeySet).toBe(true);

      process.env.JIYUAN178_API_KEY = ["env", "value"].join("-");
      expect(manager.resolveRuntime().apiKey).toBe("env-value");
      delete process.env.JIYUAN178_API_KEY;

      process.env.DSH_CREDENTIALS_FILE = path.join(dir, "absent.yaml");
      expect(manager.resolveRuntime().apiKey).toBe("");
      expect((await manager.status()).apiKeySet).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.DSH_CREDENTIALS_FILE;
      else process.env.DSH_CREDENTIALS_FILE = previous;
    }
  });
});
