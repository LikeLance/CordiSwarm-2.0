/**
 * dsh-compat 补充服务：settings / webServer / sessions / llm / systemPrompt / userQuestions。
 *
 * 每项都标注 DSH API 名与出处；有真实映射的走真实实现（设置落盘、路由注册、会话与模型查询），
 * 无法诚实提供的调用一律抛 UNSUPPORTED_API，不返回占位数据。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { unsupportedApi } from "./errors.ts";
import type { DshRecorder } from "./types.ts";
import {
  dshCompatBridges, dshWebRouteCount, isMethodKind, registerDshWebRoute, type DshWebRoute,
} from "./web-routes.ts";

/** 设置文件读写：命名空间 → 值对象；文件缺失按空表处理。 */
function readSettings(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? { ...(parsed as Record<string, unknown>) } : {};
  } catch {
    return {};
  }
}

function writeSettings(file: string, values: Record<string, unknown>): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(values, null, 2) + "\n", "utf8");
}

/** 系统提示词片段：字段与 DSH PromptSection 同形（name/order/text，可选 complete）。 */
interface PromptSection {
  name: string;
  order: number;
  text: string | ((context: unknown) => string);
  complete?: boolean;
}

/** 系统提示词动态上下文：字段与 DSH PromptContext 同形（name/order/text）。 */
interface PromptContext {
  name: string;
  order: number;
  text: string | ((context: unknown) => string);
}

/** DSH 片段顺序表（packages/core/system-prompt/src/index.ts 的 SECTION_ORDERS）。 */
const SECTION_ORDERS: Record<string, number> = {
  HARNESS_IDENTITY: -1000, DEPLOYMENT_PERSONA_PREFIX: 0, PLAN_POLICY: 500, TEAM_POLICY: 600, PTC_ONLY: 800,
  FILE_REFERENCE: 900, TOOL_BASH: 1000, TOOL_PWSH: 1010, TOOL_READ: 1100, TOOL_WRITE: 1200, TOOL_EDIT: 1300,
  TOOL_GLOB: 1400, TOOL_GREP: 1500, TOOL_JOBS: 1600, TOOL_PTY: 1700, TOOL_WEB_SEARCH: 2000,
  TOOL_WEB_FETCH: 2100, TOOL_LSP: 2200, TOOL_SESSION_QUERY: 2300, TOOL_GOAL: 2400, TOOL_CORDIS: 2500,
  TOOL_WORKFLOW: 2600, TOOL_RALPH: 2700, TOOL_SUBAGENT: 2800, TOOL_REPORT: 2900, TOOLS_SDK: 5000,
  DELIVERABLE_FILE_REFERENCES: 9000, STRUCTURED_OUTPUT: 9900, HARNESS_SOURCE: 10000, WEB_SURFACE: 10100,
  DEPLOYMENT_PERSONA_SUFFIX: 10200,
};

/** DSH 动态上下文顺序表（CONTEXT_ORDERS）。 */
const CONTEXT_ORDERS: Record<string, number> = { SANDBOX_POLICY: 110, APPROVAL_POLICY: 115, SUBAGENT_DELEGATION: 120 };

/** installSection 的入参：DSH 侧为 (namespace, definition)，definition 可带 schema/onChange。 */
export interface SettingsSectionDefinition {
  schema?: unknown;
  onChange?: (value: unknown) => void;
  [key: string]: unknown;
}

/**
 * ctx.settings —— packages/settings/settings/src/index.ts:350。
 *
 * installSection(namespace, definition)：登记设置卡并在装载时同步回调一次 onChange（真实当前值）；
 * update(namespace, values)：合并写入并回调；get(namespace)：返回真实值（未写过时 undefined）。
 */
export function createSettingsService(recorder: DshRecorder): Record<string, unknown> {
  const sections = new Map<string, SettingsSectionDefinition>();
  return {
    installSection: (namespace: unknown, definition?: unknown): (() => void) => {
      recorder.api("ctx.settings.installSection", "packages/settings/settings/src/index.ts:350");
      if (typeof namespace !== "string" || namespace.trim() === "") {
        throw new Error("ctx.settings.installSection 需要非空命名空间");
      }
      const section = (definition !== null && typeof definition === "object" ? definition : {}) as SettingsSectionDefinition;
      const release = recorder.contribute("settings.installSection", namespace, "packages/settings/settings/src/index.ts:350", section, () => {
        sections.delete(namespace);
      });
      sections.set(namespace, section);
      const file = dshCompatBridges()?.settingsFile;
      const current = file === undefined ? undefined : readSettings(file)[namespace];
      // DSH 语义：装载时同步回调一次真实当前值（插件据此镜像活值）
      if (typeof section.onChange === "function") section.onChange(current);
      return release;
    },
    update: async (namespace: unknown, values?: unknown): Promise<void> => {
      recorder.api("ctx.settings.update", "packages/settings/settings/src/index.ts:350");
      if (typeof namespace !== "string" || namespace.trim() === "") {
        throw new Error("ctx.settings.update 需要非空命名空间");
      }
      const file = dshCompatBridges()?.settingsFile;
      if (file === undefined) throw new Error("ctx.settings.update 不可用：Runtime 未注入设置文件路径");
      const patch = values !== null && typeof values === "object" ? (values as Record<string, unknown>) : {};
      const all = readSettings(file);
      const previous = all[namespace] !== null && typeof all[namespace] === "object" ? (all[namespace] as Record<string, unknown>) : {};
      const next = { ...previous, ...patch };
      all[namespace] = next;
      writeSettings(file, all);
      const section = sections.get(namespace);
      if (section !== undefined && typeof section.onChange === "function") section.onChange(next);
    },
    get: (namespace: unknown): unknown => {
      recorder.api("ctx.settings.get", "packages/settings/settings/src/index.ts:350");
      const file = dshCompatBridges()?.settingsFile;
      if (file === undefined || typeof namespace !== "string") return undefined;
      return readSettings(file)[namespace];
    },
    /** 已登记命名空间（宿主面板与诊断用）。 */
    sections: (): string[] => [...sections.keys()],
  };
}

/**
 * ctx.webServer —— packages/host/webserver/src/index.ts:124。
 *
 * register(route, label?)：按 DSH WebRoute 形状登记，返回注销函数；请求由 Runtime 的 HTTP 链派发。
 */
export function createWebServerService(recorder: DshRecorder): Record<string, unknown> {
  const toRoute = (value: unknown): DshWebRoute => {
    if (value === null || typeof value !== "object") throw new Error("ctx.webServer.register 需要路由对象");
    const raw = value as Record<string, unknown>;
    const kindText = typeof raw.kind === "string" ? raw.kind.toLowerCase() : "";
    const kind =
      kindText === "exact" || kindText === "prefix"
        ? kindText
        : isMethodKind(kindText)
          ? kindText
          : null;
    const routePath = typeof raw.path === "string" ? raw.path.replace(/\/+$/, "") : "";
    if (kind === null) throw new Error("ctx.webServer.register 的 kind 只支持 exact / prefix / HTTP 方法名");
    if (!routePath.startsWith("/")) throw new Error("ctx.webServer.register 的 path 必须以 / 开头");
    if (typeof raw.handler !== "function") throw new Error("ctx.webServer.register 需要 handler");
    return { kind, path: routePath, handler: raw.handler as DshWebRoute["handler"] };
  };
  return {
    register: (route: unknown, label?: unknown): (() => void) => {
      recorder.api("ctx.webServer.register", "packages/host/webserver/src/index.ts:124");
      const parsed = toRoute(route);
      const text = typeof label === "string" ? label : "";
      const release = registerDshWebRoute(parsed, text);
      return recorder.track("webserver.register:" + parsed.path, release) as () => void;
    },
    registerFallback: (): never => {
      throw unsupportedApi("ctx.webServer.registerFallback", "packages/host/webserver/src/index.ts:124");
    },
    registerUpgrade: (): never => {
      throw unsupportedApi("ctx.webServer.registerUpgrade", "packages/host/webserver/src/index.ts:124");
    },
    tapIndex: (): never => {
      throw unsupportedApi("ctx.webServer.tapIndex", "packages/host/webserver/src/index.ts:124");
    },
    /** 已注册路由数（诊断用，非 DSH API）。 */
    routes: (): number => dshWebRouteCount(),
  };
}

/**
 * ctx.sessions —— packages/core/session/src/index.ts:897（只读投影）。
 *
 * list / get 映射到 Runtime 的真实会话服务；创建、追加与会话内写入一律 UNSUPPORTED_API。
 */
export function createSessionsService(recorder: DshRecorder): Record<string, unknown> {
  const requireBridge = (api: string): NonNullable<ReturnType<typeof dshCompatBridges>>["sessions"] => {
    const bridge = dshCompatBridges()?.sessions;
    if (bridge === undefined) throw new Error(api + " 不可用：Runtime 未注入会话桥接");
    return bridge;
  };
  return {
    list: (input?: unknown): unknown => {
      recorder.api("ctx.sessions.list", "packages/core/session/src/index.ts:897");
      const bridge = requireBridge("ctx.sessions.list");
      const value = input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {};
      return bridge!.list({
        ...(typeof value.workspaceId === "string" ? { workspaceId: value.workspaceId } : {}),
        ...(typeof value.query === "string" ? { query: value.query } : {}),
        ...(typeof value.limit === "number" ? { limit: value.limit } : {}),
        ...(typeof value.offset === "number" ? { offset: value.offset } : {}),
      });
    },
    get: (input?: unknown): unknown => {
      recorder.api("ctx.sessions.get", "packages/core/session/src/index.ts:897");
      const bridge = requireBridge("ctx.sessions.get");
      const value = input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {};
      return bridge!.get(value);
    },
    create: (): never => {
      throw unsupportedApi("ctx.sessions.create", "packages/core/session/src/index.ts:897");
    },
    append: (): never => {
      throw unsupportedApi("ctx.sessions.append", "packages/core/session/src/index.ts:897");
    },
  };
}

/**
 * ctx.llm —— packages/llm/llm/src/index.ts:342（读取面）。
 *
 * listProviders / providerInfo / listModels 走 Runtime 真实供应商管理器；
 * 适配器注册与具体调用（prepareCall/stream/complete）未桥接，调用即 UNSUPPORTED_API。
 */
export function createLlmService(recorder: DshRecorder): Record<string, unknown> {
  const requireBridge = (api: string): NonNullable<ReturnType<typeof dshCompatBridges>>["llm"] => {
    const bridge = dshCompatBridges()?.llm;
    if (bridge === undefined) throw new Error(api + " 不可用：Runtime 未注入 LLM 桥接");
    return bridge;
  };
  return {
    listProviders: (): unknown[] => {
      recorder.api("ctx.llm.listProviders", "packages/llm/llm/src/index.ts:342");
      return requireBridge("ctx.llm.listProviders")!.listProviders();
    },
    providerInfo: (provider?: unknown): unknown => {
      recorder.api("ctx.llm.providerInfo", "packages/llm/llm/src/index.ts:342");
      return requireBridge("ctx.llm.providerInfo")!.providerInfo(typeof provider === "string" ? provider : "");
    },
    listModels: async (provider?: unknown): Promise<unknown[]> => {
      recorder.api("ctx.llm.listModels", "packages/llm/llm/src/index.ts:342");
      return requireBridge("ctx.llm.listModels")!.listModels(typeof provider === "string" ? provider : "");
    },
    current: (): unknown => {
      recorder.api("ctx.llm.current", "packages/llm/llm/src/index.ts:342");
      return requireBridge("ctx.llm.current")!.current();
    },
    registerAdapter: (): never => {
      throw unsupportedApi("ctx.llm.registerAdapter", "packages/llm/llm/src/index.ts:342");
    },
    prepareCall: (): never => {
      throw unsupportedApi("ctx.llm.prepareCall", "packages/llm/llm/src/index.ts:342");
    },
    stream: (): never => {
      throw unsupportedApi("ctx.llm.stream", "packages/llm/llm/src/index.ts:342");
    },
    complete: (): never => {
      throw unsupportedApi("ctx.llm.complete", "packages/llm/llm/src/index.ts:342");
    },
  };
}

/**
 * ctx.systemPrompt —— packages/core/system-prompt/src/index.ts:416（注册面）。
 *
 * register(entry)：登记提示词片段并返回注销函数；list/sections 返回真实登记内容。
 */
export function createSystemPromptService(recorder: DshRecorder): Record<string, unknown> {
  const sections = new Map<string, PromptSection>();
  const contexts = new Map<string, PromptContext>();
  const toolProviders: Array<(context: unknown) => unknown> = [];
  const variables = new Map<string, (context: unknown) => string | undefined>();
  let runtimeContextSuppressed = false;
  const ref = "packages/core/system-prompt/src/index.ts:416";

  const register = <T extends { name: string; order: number; text: unknown }>(target: Map<string, T>, value: unknown, api: string): (() => void) => {
    recorder.api(api, ref);
    if (value === null || typeof value !== "object") throw new Error(api + " 需要 { name, order, text }");
    const raw = value as Record<string, unknown>;
    if (typeof raw.name !== "string" || raw.name.trim() === "") throw new Error(api + " 需要非空 name");
    if (typeof raw.text !== "string" && typeof raw.text !== "function") throw new Error(api + " 的 text 必须是字符串或函数");
    if (target.has(raw.name)) throw new Error(api + " 重复登记名称：" + raw.name);
    const entry = { ...raw, name: raw.name, order: typeof raw.order === "number" ? raw.order : 0 } as T;
    target.set(entry.name, entry);
    return recorder.contribute(api, entry.name, ref, value, () => {
      if (target.get(entry.name) === entry) target.delete(entry.name);
    });
  };

  return {
    /** SystemPrompt.section：登记提示词片段，重名抛错，返回注销函数。 */
    section: (value: unknown): (() => void) => register(sections, value, "ctx.systemPrompt.section"),
    /** 兼容别名（部分插件按 register 调用）。 */
    register: (value: unknown): (() => void) => register(sections, value, "ctx.systemPrompt.section"),
    /** SystemPrompt.context：登记动态上下文片段。 */
    context: (value: unknown): (() => void) => register(contexts, value, "ctx.systemPrompt.context"),
    getSectionOrder: (name: unknown): number => (typeof name === "string" ? SECTION_ORDERS[name] ?? 0 : 0),
    getContextOrder: (name: unknown): number => (typeof name === "string" ? CONTEXT_ORDERS[name] ?? 0 : 0),
    suppressRuntimeContext: (): (() => void) => {
      recorder.api("ctx.systemPrompt.suppressRuntimeContext", ref);
      runtimeContextSuppressed = true;
      return () => { runtimeContextSuppressed = false; };
    },
    tools: (provider: unknown): (() => void) => {
      recorder.api("ctx.systemPrompt.tools", ref);
      if (typeof provider !== "function") throw new Error("ctx.systemPrompt.tools 需要 provider 函数");
      toolProviders.push(provider as (context: unknown) => unknown);
      return () => {
        const index = toolProviders.indexOf(provider as (context: unknown) => unknown);
        if (index >= 0) toolProviders.splice(index, 1);
      };
    },
    variable: (name: unknown, provider: unknown): (() => void) => {
      recorder.api("ctx.systemPrompt.variable", ref);
      if (typeof name !== "string" || name.trim() === "") throw new Error("ctx.systemPrompt.variable 需要非空 name");
      if (typeof provider !== "function") throw new Error("ctx.systemPrompt.variable 需要 provider 函数");
      variables.set(name, provider as (context: unknown) => string | undefined);
      return () => { variables.delete(name); };
    },
    /** 已登记的片段（宿主面板与诊断用，非 DSH API）。 */
    list: (): unknown[] => [...sections.values()],
    sections: (): unknown[] => [...sections.values()],
    /** SystemPrompt.assemble：按 order 升序装配已登记片段、上下文、工具与变量。 */
    assemble: async (context?: unknown): Promise<unknown> => {
      recorder.api("ctx.systemPrompt.assemble", ref);
      const resolveText = (text: unknown): string => (typeof text === "function" ? String((text as (c: unknown) => unknown)(context ?? {})) : String(text ?? ""));
      const byOrder = <T extends { name: string; order: number }>(items: T[]): T[] => [...items].sort((a, b) => (a.order === b.order ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : a.order - b.order));
      const complete = [...sections.values()].filter((section) => (section as unknown as { complete?: boolean }).complete === true);
      if (complete.length > 1) throw new Error("系统提示词装配失败：complete 片段多于一个");
      const chosen = complete.length === 1 ? complete : [...sections.values()];
      return {
        sections: byOrder(chosen).map((section) => ({ name: section.name, text: resolveText(section.text) })),
        contexts: runtimeContextSuppressed ? [] : byOrder([...contexts.values()]).map((item) => ({ name: item.name, text: resolveText(item.text) })).filter((item) => item.text !== ""),
        tools: toolProviders.flatMap((provider) => {
          const result = provider(context ?? {}) as { schemas?: unknown[] } | undefined;
          return Array.isArray(result?.schemas) ? result.schemas : [];
        }),
        variables: Object.fromEntries([...variables.entries()].map(([name, provider]) => [name, provider(context ?? {})])),
      };
    },
  };
}

/**
 * ctx.userQuestions —— packages/interaction/user-questions/src/index.ts:67。
 *
 * Runtime 侧尚无“向用户提问并等待答复”的通道，ask 抛 UNSUPPORTED_API（服务存在，避免挂载期缺服务；
 * 插件侧调用时按真实错误处理，不返回伪造答案）。
 */
export function createUserQuestionsService(recorder: DshRecorder): Record<string, unknown> {
  return {
    ask: (): never => {
      recorder.api("ctx.userQuestions.ask", "packages/interaction/user-questions/src/index.ts:67");
      throw unsupportedApi("ctx.userQuestions.ask", "packages/interaction/user-questions/src/index.ts:67");
    },
  };
}
