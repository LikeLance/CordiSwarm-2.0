/**
 * DSH 宿主桥接：兼容层服务需要的运行时依赖，以及插件通过 ctx.webServer.register 注册的 HTTP 路由。
 *
 * Runtime 启动时注入桥接（LLM 供应商管理器、会话服务、设置落盘路径），
 * HTTP 处理链在静态托管之前先派发插件注册的路由。
 */
import type { IncomingMessage, ServerResponse } from "node:http";

/** HTTP 方法型 kind（旧版 DSH webserver 约定，如 { kind: "get", path }）。 */
export type DshHttpMethodKind = "get" | "post" | "put" | "patch" | "delete" | "head" | "options";

/** 一条插件注册的 HTTP 路由：kind 支持 DSH 现行 exact/prefix 与旧版方法名。 */
export interface DshWebRoute {
  kind: "exact" | "prefix" | DshHttpMethodKind;
  path: string;
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
}

/** 方法型 kind 判定。 */
export function isMethodKind(kind: string): kind is DshHttpMethodKind {
  return ["get", "post", "put", "patch", "delete", "head", "options"].includes(kind);
}

/**
 * 路由匹配：exact 逐字匹配；prefix 匹配 p 与 p/<anything>；方法型 kind 同时限定 HTTP 方法。
 * @param route - 已注册路由。
 * @param pathname - 请求路径（不含查询串）。
 * @param method - 请求方法；缺省按 GET 处理。
 */
export function routeMatches(route: DshWebRoute, pathname: string, method = "GET"): boolean {
  if (isMethodKind(route.kind)) return method.toUpperCase() === route.kind.toUpperCase() && pathname === route.path;
  if (route.kind === "exact") return pathname === route.path;
  return pathname === route.path || pathname.startsWith(route.path + "/");
}

interface RegisteredRoute {
  route: DshWebRoute;
  label: string;
}

const registered: RegisteredRoute[] = [];

/** 注册一条插件路由；返回注销函数（DSH 里由 ctx.effect 持有）。 */
export function registerDshWebRoute(route: DshWebRoute, label = ""): () => void {
  const entry: RegisteredRoute = { route, label };
  registered.push(entry);
  return () => {
    const index = registered.indexOf(entry);
    if (index >= 0) registered.splice(index, 1);
  };
}

/** 按注册顺序取首个命中的插件路由。 */
export function matchDshWebRoute(pathname: string, method = "GET"): DshWebRoute | null {
  for (const entry of registered) {
    if (routeMatches(entry.route, pathname, method)) return entry.route;
  }
  return null;
}

/** 已注册路由数（诊断用）。 */
export function dshWebRouteCount(): number {
  return registered.length;
}

/** 桥接的 LLM 面：只暴露真实可映射的读取与信息方法。 */
export interface DshLlmBridge {
  listProviders(): unknown[];
  providerInfo(provider: string): unknown;
  listModels(provider: string): Promise<unknown[]>;
  current(): unknown;
}

/** 桥接的会话面：真实会话服务的只读投影。 */
export interface DshSessionsBridge {
  list(input: { workspaceId?: string; query?: string; limit?: number; offset?: number }): unknown;
  get(input: Record<string, unknown>): unknown;
}

/** 兼容层服务依赖的运行时桥接。 */
export interface DshCompatBridges {
  /** 插件设置命名空间的落盘文件。 */
  settingsFile: string;
  llm?: DshLlmBridge;
  sessions?: DshSessionsBridge;
}

let bridges: DshCompatBridges | null = null;

/** Runtime 启动时注入桥接（重复调用以最后一次为准）。 */
export function setDshCompatBridges(next: DshCompatBridges): void {
  bridges = next;
}

/** 当前桥接；未注入时为 null（服务按未配置处理）。 */
export function dshCompatBridges(): DshCompatBridges | null {
  return bridges;
}

/** 测试用：清空桥接与路由。 */
export function resetDshCompatBridgesForTest(): void {
  bridges = null;
  registered.length = 0;
}
