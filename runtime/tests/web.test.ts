/** web 联网能力测试：抓取与提取、重定向、非 2xx、超时、不可达、多来源搜索与 Agent 工具接入。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TEST_API_KEY } from "./helpers/test-values.ts";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { Kernel } from "../src/kernel.ts";
import { AGENT_TOOL_DEFINITIONS, AgentSessionService } from "../src/swarm/agent-session.ts";
import { RuntimeError } from "../src/swarm/types.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";
import {
  createWebPlugin,
  type WebFetchRequest,
  type WebFetchResult,
  type WebSearchRequest,
  type WebSearchResult,
  type WebStatusResult,
} from "../src/plugins/web.ts";

/** 插件 provider 的对外方法契约。 */
interface WebApi {
  fetch(input: WebFetchRequest): Promise<WebFetchResult>;
  search(input: WebSearchRequest): Promise<WebSearchResult>;
  status(): WebStatusResult;
}

/** 抓取用页面：标题、style/script 内容与实体都需要在提取时被处理。 */
const ARTICLE_HTML = [
  "<!DOCTYPE html>",
  '<html lang="zh-CN"><head><meta charset="utf-8">',
  "<title>  Cordis   插件内核 </title>",
  "<style>.hidden { color: red; }</style>",
  '<script>var payload = "SCRIPT_SHOULD_NOT_APPEAR";</script>',
  "</head><body>",
  "<h1>Cordis 插件内核</h1>",
  "<p>A &amp; B &#x4E2D;文 &ensp; 折叠</p>",
  "<!-- 注释不应出现在正文里 -->",
  "</body></html>",
].join("\n");

/** Bing 结果页：真实结构的两个结果块，外加相对链接与脚本链接。 */
const BING_HTML = [
  "<!DOCTYPE html>",
  '<html><head><title>cordis - 搜索</title><style>.b_algo { margin: 0 }</style></head>',
  '<body><ol id="b_results">',
  '<li class="b_algo" data-id iid=SERP.5334><h2 class=""><a target="_blank" href="https://github.com/cordiverse/cordis" h="ID=SERP,5131.2">GitHub - cordiverse/<strong>cordis</strong>: 元框架</a></h2><div class="b_caption" tabindex="-1"><p class="b_lineclamp4 b_algoSlug">Meta-Framework of Spatiotemporal Composability&ensp;·&ensp;8,351 stars</p></div></li>',
  '<li class="b_algo"><h2><a href="/ck/a?q=1&amp;u=x">相对链接结果</a></h2><p>第二段摘要</p></li>',
  '<li class="b_algo"><h2><a href="javascript:void(0)">脚本链接</a></h2><p>应被跳过</p></li>',
  "</ol></body></html>",
].join("\n");

/** 百度结果页：两个结果块，摘要分别落在 c-abstract 与 content-right。 */
const BAIDU_HTML = [
  "<!DOCTYPE html>",
  "<html><head><title>cordis_百度搜索</title></head>",
  '<body><div id="content_left">',
  '<div class="result c-container xpath-log new-pmd" id="1" srcid="1599"><h3 class="t"><a href="http://www.baidu.com/link?url=abc" target="_blank">Cordis - 插件框架</a></h3><div class="c-abstract">Cordis 是一个面向时空可组合性的插件框架</div></div>',
  '<div class="result-op c-container" id="2"><h3 class="t c-gap-bottom-small"><a href="https://cordis.moe/zh-CN/guide/" target="_blank">介绍 | Cordis</a></h3><span class="content-right_8Zs40">A VitePress site</span></div>',
  "</div></body></html>",
].join("\n");

/** 百度验证页：真实抓取到的拦截页标题。 */
const BAIDU_CAPTCHA_HTML = [
  "<!DOCTYPE html>",
  '<html lang="zh-CN"><head><meta charset="utf-8"><title>百度安全验证</title></head>',
  '<body><div id="wappass"></div></body></html>',
].join("\n");

/** GitHub Search API 响应：两条命中，total_count 高于返回条数。 */
const GITHUB_JSON = JSON.stringify({
  total_count: 42,
  incomplete_results: false,
  items: [
    {
      full_name: "cordiverse/cordis",
      html_url: "https://github.com/cordiverse/cordis",
      description: "Meta-Framework of Spatiotemporal Composability",
      stargazers_count: 8351,
      language: "TypeScript",
      updated_at: "2026-09-11T09:01:01Z",
    },
    {
      full_name: "cordiverse/koishi",
      html_url: "https://github.com/cordiverse/koishi",
      description: "Cross-platform chatbot framework",
      stargazers_count: 4200,
      language: "TypeScript",
      updated_at: "2026-09-10T09:01:01Z",
    },
  ],
});

/** 断言调用以 RuntimeError 失败，并返回该错误以核对错误码与说明。 */
async function expectRuntimeError(call: () => Promise<unknown>, code: string): Promise<RuntimeError> {
  let caught: unknown = null;
  await call().then(
    () => {
      caught = null;
    },
    (error: unknown) => {
      caught = error;
    },
  );
  expect(caught, "应抛出 RuntimeError").toBeInstanceOf(RuntimeError);
  const failure = caught as RuntimeError;
  expect(failure.code).toBe(code);
  return failure;
}

/** 本地假响应：抓取页面、重定向、错误状态、超时与三个来源的结果页/接口。 */
const serveFakeSources: RequestListener = (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const query = url.searchParams.get("q") ?? url.searchParams.get("wd") ?? "";
  if (url.pathname === "/article") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(ARTICLE_HTML);
    return;
  }
  if (url.pathname === "/redirect") {
    res.writeHead(302, { location: "/article" });
    res.end();
    return;
  }
  if (url.pathname === "/error") {
    res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
    res.end("service unavailable");
    return;
  }
  if (url.pathname === "/big") {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("x".repeat(10_000));
    return;
  }
  if (url.pathname === "/slow") {
    req.on("close", () => {});
    res.on("error", () => {});
    return;
  }
  if (url.pathname === "/github") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(GITHUB_JSON);
    return;
  }
  if (url.pathname === "/github-error") {
    res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ message: "API rate limit exceeded" }));
    return;
  }
  if (url.pathname === "/bing") {
    if (query.includes("验证")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(BAIDU_CAPTCHA_HTML);
      return;
    }
    if (query.includes("无结果")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!DOCTYPE html><html><head><title>cordis</title></head><body>no results</body></html>");
      return;
    }
    if (query.includes("被拦")) {
      res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
      res.end("blocked");
      return;
    }
    res.writeHead(302, { location: "/bing-results" });
    res.end();
    return;
  }
  if (url.pathname === "/bing-results") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(BING_HTML);
    return;
  }
  if (url.pathname === "/baidu") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(query.includes("验证") ? BAIDU_CAPTCHA_HTML : BAIDU_HTML);
    return;
  }
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  res.end("not found");
};

describe("web 抓取与搜索", () => {
  let server: Server;
  let baseUrl: string;
  let api: WebApi;
  let local: WebApi;

  beforeEach(async () => {
    server = createServer(serveFakeSources);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    baseUrl = "http://127.0.0.1:" + address.port;
    api = createWebPlugin().provider as unknown as WebApi;
    local = createWebPlugin({
      endpoints: { github: baseUrl + "/github", bing: baseUrl + "/bing", baidu: baseUrl + "/baidu" },
    }).provider as unknown as WebApi;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("抓取 HTML：跟随重定向并提取标题与折叠空白后的正文", async () => {
    const result = await api.fetch({ url: baseUrl + "/redirect" });
    expect(result.status).toBe(200);
    expect(result.finalUrl).toBe(baseUrl + "/article");
    expect(result.contentType).toContain("text/html");
    expect(result.bytes).toBeGreaterThan(0);
    expect(result.title).toBe("Cordis 插件内核");
    expect(result.text).toContain("Cordis 插件内核");
    expect(result.text).toContain("A & B 中文 折叠");
    expect(result.text).not.toContain("SCRIPT_SHOULD_NOT_APPEAR");
    expect(result.text).not.toContain("color: red");
    expect(result.text).not.toContain("注释不应出现");
    expect(result.text).not.toMatch(/\s{2,}/);
  });

  it("非 2xx 返回真实状态与正文，maxBytes 截断读取", async () => {
    const failed = await api.fetch({ url: baseUrl + "/error" });
    expect(failed.status).toBe(503);
    expect(failed.contentType).toContain("text/plain");
    expect(failed.text).toBe("service unavailable");

    const capped = await api.fetch({ url: baseUrl + "/big", maxBytes: 200 });
    expect(capped.status).toBe(200);
    expect(capped.bytes).toBe(200);
    expect(capped.text).toHaveLength(200);
  });

  it("超时与不可达都按 RESOURCE_UNAVAILABLE 返回原始错误", async () => {
    const timedOut = await expectRuntimeError(
      () => api.fetch({ url: baseUrl + "/slow", timeoutMs: 300 }),
      "RESOURCE_UNAVAILABLE",
    );
    expect(timedOut.message).toContain("联网请求失败");
    expect(timedOut.message).toMatch(/timeout|abort|超时/i);

    const closed = createServer(() => {});
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const refused = await expectRuntimeError(
      () => api.fetch({ url: "http://127.0.0.1:" + port + "/article" }),
      "RESOURCE_UNAVAILABLE",
    );
    expect(refused.message).toContain("联网请求失败");
    expect(refused.message).toMatch(/ECONNREFUSED|refused|connect/i);
  });

  it("只允许 http/https，非法参数按 INVALID_INPUT 拒绝", async () => {
    await expectRuntimeError(() => api.fetch({ url: "file:///etc/passwd" }), "INVALID_INPUT");
    await expectRuntimeError(() => api.fetch({ url: "not-a-url" }), "INVALID_INPUT");
    await expectRuntimeError(() => api.search({ query: "cordis", source: "duckduckgo" as never }), "INVALID_INPUT");
    await expectRuntimeError(() => api.search({ query: "   " }), "INVALID_INPUT");
  });

  it("github 搜索解析真实 JSON 并带出 stars/language/updatedAt", async () => {
    const result = await local.search({ query: "cordis", limit: 2 });
    expect(result.source).toBe("github");
    expect(result.query).toBe("cordis");
    expect(result.truncated).toBe(true);
    expect(result.items.map((item) => item.title)).toEqual(["cordiverse/cordis", "cordiverse/koishi"]);
    expect(result.items[0]?.url).toBe("https://github.com/cordiverse/cordis");
    expect(result.items[0]?.extra).toEqual({
      stars: 8351,
      language: "TypeScript",
      updatedAt: "2026-09-11T09:01:01Z",
    });

    const limited = await local.search({ query: "cordis", source: "github", limit: 1 });
    expect(limited.items).toHaveLength(1);
    expect(limited.truncated).toBe(true);

    const rateLimited = await expectRuntimeError(
      () =>
        createWebPlugin({ endpoints: { github: baseUrl + "/github-error" } }).provider.search({ query: "cordis" }),
      "RESOURCE_UNAVAILABLE",
    );
    expect(rateLimited.message).toContain("HTTP 403");
    expect(rateLimited.message).toContain("API rate limit exceeded");
  });

  it("bing 跟随 302 解析结果标题/链接/摘要", async () => {
    const result = await local.search({ query: "cordis", source: "bing" });
    expect(result.source).toBe("bing");
    expect(result.truncated).toBe(false);
    expect(result.items).toHaveLength(2);
    expect(result.items[0]?.title).toContain("cordis");
    expect(result.items[0]?.url).toBe("https://github.com/cordiverse/cordis");
    expect(result.items[0]?.snippet).toContain("Spatiotemporal Composability");
    expect(result.items[0]?.snippet).toContain("8,351 stars");
    expect(result.items[1]?.url).toBe(baseUrl + "/ck/a?q=1&u=x");
    expect(result.items[1]?.snippet).toBe("第二段摘要");

    const limited = await local.search({ query: "cordis", source: "bing", limit: 1 });
    expect(limited.items).toHaveLength(1);
    expect(limited.truncated).toBe(true);
  });

  it("baidu 解析结果页，验证页按来源不可用报错", async () => {
    const result = await local.search({ query: "cordis", source: "baidu" });
    expect(result.source).toBe("baidu");
    expect(result.items[0]?.title).toBe("Cordis - 插件框架");
    expect(result.items[0]?.url).toBe("http://www.baidu.com/link?url=abc");
    expect(result.items[0]?.snippet).toContain("时空可组合性");
    expect(result.items[1]?.url).toBe("https://cordis.moe/zh-CN/guide/");
    expect(result.items[1]?.snippet).toBe("A VitePress site");

    const verified = await expectRuntimeError(
      () => local.search({ query: "验证", source: "baidu" }),
      "RESOURCE_UNAVAILABLE",
    );
    expect(verified.message).toContain("baidu 当前不可用");
    expect(verified.message).toContain("验证页");
  });

  it("解析到 0 条或 HTTP 非 2xx 时抛结构化错误，不返回空数组", async () => {
    const empty = await expectRuntimeError(
      () => local.search({ query: "无结果", source: "bing" }),
      "RESOURCE_UNAVAILABLE",
    );
    expect(empty.message).toContain("bing 当前不可用");
    expect(empty.message).toContain("未解析到结果");

    const blocked = await expectRuntimeError(
      () => local.search({ query: "被拦", source: "bing" }),
      "RESOURCE_UNAVAILABLE",
    );
    expect(blocked.message).toContain("bing 当前不可用");
    expect(blocked.message).toContain("HTTP 503");

    const captcha = await expectRuntimeError(
      () => local.search({ query: "验证", source: "bing" }),
      "RESOURCE_UNAVAILABLE",
    );
    expect(captcha.message).toContain("验证页");
  });

  it("status 只反映真实探测过的来源", async () => {
    const before = api.status();
    expect(before.sources.map((source) => source.id)).toEqual(["github", "bing", "baidu"]);
    expect(before.sources.every((source) => source.reachable === null && source.checkedAt === undefined)).toBe(true);

    await local.search({ query: "cordis", source: "bing" });
    await expectRuntimeError(() => local.search({ query: "验证", source: "baidu" }), "RESOURCE_UNAVAILABLE");

    const after = local.status().sources;
    expect(after.find((source) => source.id === "bing")?.reachable).toBe(true);
    expect(after.find((source) => source.id === "bing")?.checkedAt).toBeTypeOf("string");
    expect(after.find((source) => source.id === "baidu")?.reachable).toBe(false);
    expect(after.find((source) => source.id === "github")?.reachable).toBeNull();
  });
});

describe("web 真实联网（api.github.com）", () => {
  it("github 搜索命中真实仓库并给出真实 URL，网络不可达时返回结构化错误", async () => {
    const api = createWebPlugin().provider as unknown as WebApi;
    try {
      const result = await api.search({ query: "cordis", source: "github", limit: 3 });
      expect(result.source).toBe("github");
      expect(result.items.length).toBeGreaterThan(0);
      expect(result.items.every((item) => item.url.startsWith("https://github.com/"))).toBe(true);
      expect(result.items.some((item) => item.title.toLowerCase().includes("cordis"))).toBe(true);
      expect(result.items[0]?.extra?.stars).toBeTypeOf("number");
      expect(result.truncated).toBe(true);
      expect(api.status().sources.find((source) => source.id === "github")?.reachable).toBe(true);
    } catch (error) {
      expect(error).toBeInstanceOf(RuntimeError);
      expect((error as RuntimeError).code).toBe("RESOURCE_UNAVAILABLE");
      // 不可达分两种：HTTP 错误响应与连接层失败，两者的结构化文案都要接受
      expect((error as RuntimeError).message).toMatch(/GitHub 搜索失败|联网请求失败/);
    }
  }, 30_000);
});

describe("web Agent 工具与 RPC", () => {
  let dir: string;
  let server: Server;
  let baseUrl: string;
  let kernel: Kernel;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-web-"));
    kernel = new Kernel();
    server = createServer(serveFakeSources);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    kernel.ctx.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("web_search / web_fetch 经 executeTool 走 web.net.*，结果含真实 URL", async () => {
    const registry = new CapabilityRegistry();
    registry.register(
      createWebPlugin({
        endpoints: { github: baseUrl + "/github", bing: baseUrl + "/bing", baidu: baseUrl + "/baidu" },
      }),
    );
    const service = new AgentSessionService({
      cfg: loadConfig({ storeDir: path.join(dir, "store"), agentWorkspaceRoot: path.join(dir, "workspaces") }),
      registry,
    });
    const sessionId = service.create({ title: "联网检索会话" }).id;
    expect(AGENT_TOOL_DEFINITIONS.find((tool) => tool.name === "web_search")).toBeDefined();
    expect(AGENT_TOOL_DEFINITIONS.find((tool) => tool.name === "web_fetch")).toBeDefined();
    expect(registry.isMounted("web")).toBe(false);

    const searched = await service.executeTool(sessionId, {
      id: "call-1",
      name: "web_search",
      arguments: JSON.stringify({ query: "cordis", source: "bing", limit: 2 }),
    });
    expect(searched.ok).toBe(true);
    expect(registry.isMounted("web")).toBe(true);
    const payload = JSON.parse(searched.content) as WebSearchResult;
    expect(payload.source).toBe("bing");
    expect(payload.items).toHaveLength(2);
    expect(payload.items[0]?.url).toBe("https://github.com/cordiverse/cordis");
    expect(payload.items[1]?.url).toBe(baseUrl + "/ck/a?q=1&u=x");

    const fetched = await service.executeTool(sessionId, {
      id: "call-2",
      name: "web_fetch",
      arguments: JSON.stringify({ url: baseUrl + "/article" }),
    });
    expect(fetched.ok).toBe(true);
    const document = JSON.parse(fetched.content) as WebFetchResult;
    expect(document.finalUrl).toBe(baseUrl + "/article");
    expect(document.status).toBe(200);
    expect(document.text).toContain("Cordis 插件内核");
  });

  it("工具调用失败时回传结构化错误码", async () => {
    const registry = new CapabilityRegistry();
    registry.register(createWebPlugin());
    const service = new AgentSessionService({
      cfg: loadConfig({ storeDir: path.join(dir, "store"), agentWorkspaceRoot: path.join(dir, "workspaces") }),
      registry,
    });
    const sessionId = service.create({ title: "联网错误会话" }).id;

    const refused = await service.executeTool(sessionId, {
      id: "call-3",
      name: "web_fetch",
      arguments: JSON.stringify({ url: "file:///etc/passwd" }),
    });
    expect(refused.ok).toBe(false);
    expect(refused.content).toContain("INVALID_INPUT");
    expect(refused.content).toContain("只允许 http/https");
  });

  it("web.fetch / web.search / web.status 具名参数经 RPC 到达插件", async () => {
    resetResearchServices();
    const handle: ServerHandle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        agentWorkspaceRoot: path.join(dir, "workspaces"),
        deepseekApiKey: TEST_API_KEY,
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "jobs"), maxConcurrentJobs: 2 }],
      }),
    });
    const rpc = async (
      method: string,
      params: unknown,
    ): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string; code?: string }> => {
      const response = await fetch("http://127.0.0.1:" + handle.port + "/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method, params }),
      });
      return (await response.json()) as { ok: boolean; result?: Record<string, unknown>; error?: string; code?: string };
    };
    try {
      const fetched = await rpc("web.fetch", { url: baseUrl + "/article" });
      expect(fetched.ok).toBe(true);
      const document = fetched.result as unknown as WebFetchResult;
      expect(document.finalUrl).toBe(baseUrl + "/article");
      expect(document.title).toBe("Cordis 插件内核");

      const status = await rpc("web.status", {});
      expect(status.ok).toBe(true);
      const sources = (status.result as unknown as WebStatusResult).sources;
      expect(sources.map((source) => source.id)).toEqual(["github", "bing", "baidu"]);
      expect(sources.every((source) => source.reachable === null)).toBe(true);

      const rejected = await rpc("web.search", { query: "cordis", source: "duckduckgo" });
      expect(rejected.ok).toBe(false);
      expect(rejected.code).toBe("INVALID_INPUT");
      expect(rejected.error).toContain("未知的搜索来源");

      const missing = await rpc("web.search", {});
      expect(missing.ok).toBe(false);
      expect(missing.code).toBe("INVALID_INPUT");
    } finally {
      await handle.close();
      resetResearchServices();
    }
  });
});
