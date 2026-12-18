import type { CapabilityPlugin, Provider } from "../capabilities/types.ts";
import { RuntimeError } from "../swarm/types.ts";

/** 联网检索来源。 */
export type WebSourceId = "github" | "bing" | "baidu";

/** 抓取请求。 */
export interface WebFetchRequest {
  url: string;
  /** 正文读取上限，超出部分丢弃；缺省 1 MiB */
  maxBytes?: number;
  /** 单次请求超时；缺省 15s */
  timeoutMs?: number;
}

/** 抓取结果：跟随重定向后的真实状态与正文。 */
export interface WebFetchResult {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  /** 实际读取到的字节数（受 maxBytes 截断） */
  bytes: number;
  title?: string;
  text: string;
}

/** 搜索结果条目。 */
export interface WebSearchItem {
  title: string;
  url: string;
  snippet: string;
  extra?: Record<string, unknown>;
}

/** 搜索结果。 */
export interface WebSearchResult {
  source: WebSourceId;
  query: string;
  items: WebSearchItem[];
  truncated: boolean;
}

/** 搜索请求。 */
export interface WebSearchRequest {
  query: string;
  source?: WebSourceId;
  limit?: number;
}

/** 来源可用性：reachable 为 null 表示本进程尚未真实探测。 */
export interface WebSourceStatus {
  id: WebSourceId;
  label: string;
  reachable: boolean | null;
  checkedAt?: string;
}

export interface WebStatusResult {
  sources: WebSourceStatus[];
}

/** 插件装配选项：搜索端点可按来源替换。 */
export interface WebPluginOptions {
  endpoints?: Partial<Record<WebSourceId, string>>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;
/** 结果块内取样的最大字符数，避免跨块误匹配。 */
const BLOCK_SAMPLE_CHARS = 8000;

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const SOURCES: readonly WebSourceId[] = ["github", "bing", "baidu"];

const SOURCE_LABELS: Record<WebSourceId, string> = {
  github: "GitHub 代码库搜索",
  bing: "Bing 网页搜索",
  baidu: "百度网页搜索",
};

const DEFAULT_ENDPOINTS: Record<WebSourceId, string> = {
  github: "https://api.github.com/search/repositories",
  bing: "https://www.bing.com/search",
  baidu: "https://www.baidu.com/s",
};

/** 各来源的查询参数名。 */
const QUERY_PARAMS: Record<WebSourceId, string> = { github: "q", bing: "q", baidu: "wd" };

/** 验证页特征：命中即判定该来源当前不可用。 */
const VERIFICATION_MARKERS = [
  "百度安全验证",
  "wappass.baidu.com",
  "验证码",
  "captcha",
  "verify you are human",
  "unusual traffic",
  "请进行验证",
];

/** Bing 结果块起始标记。 */
const BING_BLOCK = /<li[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>/i;
/** 百度结果块起始标记。 */
const BAIDU_BLOCK = /<div[^>]*class="[^"]*\bresult\b[^"]*"[^>]*>/i;

/** 命名实体表：正文里常见的空白与标点。 */
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  middot: "·",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  copy: "©",
  reg: "®",
  times: "×",
  laquo: "«",
  raquo: "»",
};

/** 参数对象校验。 */
function requireObject(value: unknown, method: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new RuntimeError("INVALID_INPUT", `${method} 需要参数对象`);
  }
  return value as Record<string, unknown>;
}

/** 正整数参数：缺失或非法取默认值，超过上限按上限截断。 */
function positiveInt(value: unknown, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const parsed = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(1, Math.min(parsed, max));
}

/** 只允许 http/https 的地址。 */
function parseUrl(value: unknown, method: string): URL {
  if (typeof value !== "string" || value.trim() === "") {
    throw new RuntimeError("INVALID_INPUT", `${method} 需要 url`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new RuntimeError("INVALID_INPUT", `url 非法：${value}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new RuntimeError("INVALID_INPUT", `只允许 http/https：${parsed.protocol}`);
  }
  return parsed;
}

/** 网络错误 → 保留原始错误文本的诊断信息。 */
function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : "";
  return cause === "" || message.includes(cause) ? message : `${message}（${cause}）`;
}

/** 实体解码：命名实体 + 十进制/十六进制数字实体。 */
function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole: string, body: string) => {
    if (body.startsWith("#")) {
      const hex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      return Number.isSafeInteger(code) && code > 0 ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/** 去掉注释与标签。 */
function stripTags(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, " ").replace(/<[^>]*>/g, " ");
}

/** 去掉 script/style 标签及其内容。 */
function stripHidden(html: string): string {
  return html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
}

/** HTML 片段 → 纯文本：去标签、解实体、折叠空白。 */
function textOf(fragment: string): string {
  return decodeEntities(stripTags(stripHidden(fragment))).replace(/\s+/g, " ").trim();
}

/** 页面标题。 */
function titleOf(html: string): string | undefined {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = match ? textOf(match[1]) : "";
  return title === "" ? undefined : title;
}

/** 内容类型是否按 HTML 处理：声明为 html/xml，或未声明但正文是 HTML 文档。 */
function isHtml(contentType: string, body: string): boolean {
  if (/html|xml/i.test(contentType)) return true;
  return contentType.trim() === "" && /^\s*(<!doctype html|<html)/i.test(body);
}

/** 按声明字符集解码，未识别时回落 utf-8。 */
function decodeBody(buffer: Buffer, contentType: string): string {
  const charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1];
  if (charset !== undefined && charset.toLowerCase() !== "utf-8") {
    try {
      return new TextDecoder(charset).decode(buffer);
    } catch {
      return new TextDecoder("utf-8").decode(buffer);
    }
  }
  return new TextDecoder("utf-8").decode(buffer);
}

/** 链接绝对化：只保留 http/https。 */
function httpUrl(href: string, base: string): string | null {
  const raw = decodeEntities(href).trim();
  if (raw === "") return null;
  try {
    const url = new URL(raw, base);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** 按起始标记切分结果块：每个元素是一个结果块的 HTML。 */
function splitBlocks(html: string, marker: RegExp): string[] {
  return stripHidden(html).split(marker).slice(1);
}

/** 首个命中片段 → 纯文本；无命中返回空串。 */
function firstText(fragment: string, patterns: RegExp[]): string {
  for (const pattern of patterns) {
    const match = pattern.exec(fragment);
    if (match) return textOf(match[1]);
  }
  return "";
}

/** 解析 Bing 结果页：标题与链接取自 h2 内的首个链接，摘要取正文段落。 */
function parseBingResults(html: string, base: string): WebSearchItem[] {
  const items: WebSearchItem[] = [];
  for (const block of splitBlocks(html, BING_BLOCK)) {
    const chunk = block.slice(0, BLOCK_SAMPLE_CHARS);
    const anchor = /<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(chunk);
    if (!anchor) continue;
    const url = httpUrl(anchor[1], base);
    const title = textOf(anchor[2]);
    if (url === null || title === "") continue;
    const snippet = firstText(chunk, [
      /<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i,
      /<div[^>]*class="[^"]*b_caption[^"]*"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i,
      /<p[^>]*>([\s\S]*?)<\/p>/i,
    ]);
    items.push({ title, url, snippet });
  }
  return items;
}

/** 解析百度结果页：标题与链接取自 h3 内的首个链接，摘要取摘要容器。 */
function parseBaiduResults(html: string, base: string): WebSearchItem[] {
  const items: WebSearchItem[] = [];
  for (const block of splitBlocks(html, BAIDU_BLOCK)) {
    const chunk = block.slice(0, BLOCK_SAMPLE_CHARS);
    const anchor = /<h3[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(chunk);
    if (!anchor) continue;
    const url = httpUrl(anchor[1], base);
    const title = textOf(anchor[2]);
    if (url === null || title === "") continue;
    const snippet = firstText(chunk, [
      /<div[^>]*class="[^"]*c-abstract[^"]*"[^>]*>([\s\S]*?)<\/div>/i,
      /<span[^>]*class="[^"]*content-right[^"]*"[^>]*>([\s\S]*?)<\/span>/i,
      /<div[^>]*class="[^"]*c-span-last[^"]*"[^>]*>([\s\S]*?)<\/div>/i,
    ]);
    items.push({ title, url, snippet });
  }
  return items;
}

/** 页面是否命中验证页特征。 */
function isVerificationPage(html: string): boolean {
  const lower = html.toLowerCase();
  return VERIFICATION_MARKERS.some((marker) => lower.includes(marker.toLowerCase()));
}

/** GitHub Search API 响应 → 结果条目与命中总数。 */
function githubItems(payload: unknown): { items: WebSearchItem[]; total: number } {
  const record = payload !== null && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const raw = Array.isArray(record.items) ? record.items : [];
  const items: WebSearchItem[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object") continue;
    const repo = entry as Record<string, unknown>;
    const url = typeof repo.html_url === "string" ? repo.html_url : "";
    const title = typeof repo.full_name === "string" ? repo.full_name : "";
    if (url === "" || title === "") continue;
    items.push({
      title,
      url,
      snippet: typeof repo.description === "string" ? repo.description : "",
      extra: {
        stars: typeof repo.stargazers_count === "number" ? repo.stargazers_count : 0,
        language: typeof repo.language === "string" ? repo.language : null,
        updatedAt: typeof repo.updated_at === "string" ? repo.updated_at : null,
      },
    });
  }
  return { items, total: typeof record.total_count === "number" ? record.total_count : items.length };
}

/**
 * 联网能力 "web"：真实 HTTP 抓取与多来源检索。
 *
 * - fetch 跟随重定向；非 2xx 仍返回真实状态与正文；HTML 去掉 script/style 后提取纯文本；
 * - search 的 github 走 Search API 解析真实 JSON，bing/baidu 抓结果页解析标题/链接/摘要，
 *   解析不到结果或命中验证页按该来源当前不可用报错；
 * - status 只回放本进程内真实探测过的来源可用性，未探测为 null。
 */
export function createWebPlugin(options: WebPluginOptions = {}): CapabilityPlugin {
  const endpoints: Record<WebSourceId, string> = { ...DEFAULT_ENDPOINTS, ...options.endpoints };
  const probes = new Map<WebSourceId, { reachable: boolean; checkedAt: string }>();

  /** 发起一次请求：网络失败与超时统一按 RESOURCE_UNAVAILABLE 抛出原始错误。 */
  const send = async (
    url: URL,
    init: { headers?: Record<string, string>; timeoutMs: number },
  ): Promise<Response> => {
    try {
      return await fetch(url, {
        redirect: "follow",
        headers: { "user-agent": USER_AGENT, ...init.headers },
        signal: AbortSignal.timeout(init.timeoutMs),
      });
    } catch (error) {
      throw new RuntimeError("RESOURCE_UNAVAILABLE", `联网请求失败：${describeError(error)}`);
    }
  };

  /** 按上限读取响应体：超出部分丢弃，读取中断按 RESOURCE_UNAVAILABLE 抛错。 */
  const readBody = async (response: Response, maxBytes: number): Promise<Buffer> => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (response.body) {
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const room = maxBytes - total;
          if (value.byteLength >= room) {
            chunks.push(value.subarray(0, room));
            await reader.cancel();
            break;
          }
          chunks.push(value);
          total += value.byteLength;
        }
      } catch (error) {
        throw new RuntimeError("RESOURCE_UNAVAILABLE", `读取响应失败：${describeError(error)}`);
      }
    }
    return Buffer.concat(chunks);
  };

  /** GitHub Search API：解析真实 JSON，非 2xx 带出服务端消息。 */
  const searchGithub = async (query: string, limit: number): Promise<WebSearchResult> => {
    const url = new URL(endpoints.github);
    url.searchParams.set(QUERY_PARAMS.github, query);
    url.searchParams.set("per_page", String(limit));
    const response = await send(url, {
      timeoutMs: DEFAULT_TIMEOUT_MS,
      headers: { accept: "application/vnd.github+json" },
    });
    const body = decodeBody(await readBody(response, DEFAULT_MAX_BYTES), response.headers.get("content-type") ?? "");
    if (!response.ok) {
      const detail = /"message"\s*:\s*"([^"]*)"/.exec(body)?.[1];
      throw new RuntimeError(
        "RESOURCE_UNAVAILABLE",
        `GitHub 搜索失败：HTTP ${response.status}${detail === undefined ? "" : ` ${detail}`}`,
      );
    }
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch (error) {
      throw new RuntimeError("RESOURCE_UNAVAILABLE", `GitHub 搜索响应不是合法 JSON：${describeError(error)}`);
    }
    const { items, total } = githubItems(payload);
    const limited = items.slice(0, limit);
    return { source: "github", query, items: limited, truncated: total > limited.length };
  };

  /** bing/baidu 结果页：跟随重定向抓 HTML，解析不到结果或命中验证页按来源不可用报错。 */
  const searchHtml = async (source: "bing" | "baidu", query: string, limit: number): Promise<WebSearchResult> => {
    const url = new URL(endpoints[source]);
    url.searchParams.set(QUERY_PARAMS[source], query);
    const response = await send(url, { timeoutMs: DEFAULT_TIMEOUT_MS });
    const buffer = await readBody(response, DEFAULT_MAX_BYTES);
    const html = decodeBody(buffer, response.headers.get("content-type") ?? "");
    if (!response.ok) {
      throw new RuntimeError("RESOURCE_UNAVAILABLE", `搜索来源 ${source} 当前不可用：HTTP ${response.status}`);
    }
    if (isVerificationPage(html)) {
      throw new RuntimeError("RESOURCE_UNAVAILABLE", `搜索来源 ${source} 当前不可用：命中验证页（HTTP ${response.status}）`);
    }
    const base = response.url === "" ? url.toString() : response.url;
    const parsed = source === "bing" ? parseBingResults(html, base) : parseBaiduResults(html, base);
    if (parsed.length === 0) {
      throw new RuntimeError("RESOURCE_UNAVAILABLE", `搜索来源 ${source} 当前不可用：未解析到结果（HTTP ${response.status}）`);
    }
    return { source, query, items: parsed.slice(0, limit), truncated: parsed.length > limit };
  };

  const provider: Provider = {
    /** 抓取网页：跟随重定向，返回真实状态、标题与正文文本。 */
    async fetch(...params: unknown[]): Promise<WebFetchResult> {
      const request = requireObject(params[0], "web.net.fetch");
      const url = parseUrl(request.url, "web.net.fetch");
      const timeoutMs = positiveInt(request.timeoutMs, DEFAULT_TIMEOUT_MS);
      const maxBytes = positiveInt(request.maxBytes, DEFAULT_MAX_BYTES);
      const response = await send(url, { timeoutMs });
      const buffer = await readBody(response, maxBytes);
      const contentType = response.headers.get("content-type") ?? "";
      const body = decodeBody(buffer, contentType);
      const html = isHtml(contentType, body);
      const title = html ? titleOf(body) : undefined;
      return {
        url: url.toString(),
        finalUrl: response.url === "" ? url.toString() : response.url,
        status: response.status,
        contentType,
        bytes: buffer.byteLength,
        ...(title === undefined ? {} : { title }),
        text: html ? textOf(body) : body,
      };
    },

    /** 多来源搜索：github 走 Search API，bing/baidu 抓结果页解析。 */
    async search(...params: unknown[]): Promise<WebSearchResult> {
      const request = requireObject(params[0], "web.net.search");
      const query = typeof request.query === "string" ? request.query.trim() : "";
      if (query === "") throw new RuntimeError("INVALID_INPUT", "web.net.search 需要非空 query");
      const declared = request.source === undefined || request.source === null
        ? "github"
        : typeof request.source === "string"
          ? request.source.trim().toLowerCase()
          : request.source;
      if (typeof declared !== "string" || !SOURCES.includes(declared as WebSourceId)) {
        throw new RuntimeError("INVALID_INPUT", `未知的搜索来源：${String(request.source)}`);
      }
      const source = declared as WebSourceId;
      const limit = positiveInt(request.limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
      try {
        const result = source === "github" ? await searchGithub(query, limit) : await searchHtml(source, query, limit);
        probes.set(source, { reachable: true, checkedAt: new Date().toISOString() });
        return result;
      } catch (error) {
        probes.set(source, { reachable: false, checkedAt: new Date().toISOString() });
        throw error;
      }
    },

    /** 来源可用性：只反映本进程内真实探测过的结果。 */
    status(): WebStatusResult {
      return {
        sources: SOURCES.map((id) => {
          const probe = probes.get(id);
          return {
            id,
            label: SOURCE_LABELS[id],
            reachable: probe?.reachable ?? null,
            ...(probe === undefined ? {} : { checkedAt: probe.checkedAt }),
          };
        }),
      };
    },
  };

  return {
    name: "web",
    def: {
      service: "web.net",
      methods: ["fetch", "search", "status"],
      description: "联网检索：跟随重定向抓取网页正文，按来源搜索互联网",
      dock: [{ id: "web", title: "联网检索", kind: "list", source: null, order: 60 }],
    },
    provider,
  };
}

export default createWebPlugin;
