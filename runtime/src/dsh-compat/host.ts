import { symbols, type Context } from "@cordisjs/core";
import path from "node:path";
import { registerDshDependencyHook } from "./dependency-hook.ts";
import { DshCompatError, errorText, unsupportedApi } from "./errors.ts";
import { readPackageManifest } from "./manifest.ts";
import { dshDependencyRoots } from "./resolve-roots.ts";
import { importModule, readPluginDefinition, type DshPluginDefinition, type DshPluginForm } from "./module.ts";
import { createRoots, type DshRoots } from "./roots.ts";
import { installServiceBridge, type DshServiceHost } from "./service-bridge.ts";
import {
  createLoaderTree,
  createShimServices,
  DSH_FIBER_ACTIVE,
  DSH_UNSUPPORTED_SERVICES,
  type DshLoaderEntry,
  type DshLoaderTree,
} from "./services.ts";
import type {
  DshApiUse,
  DshContribution,
  DshIssue,
  DshListenerReport,
  DshLoadResult,
  DshPluginSummary,
  DshRecorder,
} from "./types.ts";

/** load() 入参。 */
export interface DshLoadInput {
  /** 插件包目录（含 package.json）。 */
  packageDir: string;
  /** 传给 apply 的插件配置；未提供时按空对象做 Config 校验。 */
  config?: unknown;
  /** 该插件的文件系统 / 子进程 / shell 允许根；缺省沿用宿主 roots。 */
  roots?: readonly string[];
}

/** 宿主构造选项。 */
export interface DshCompatHostOptions {
  /** 会话工作区 / 允许根；首个为相对路径基准，越界访问抛 ACCESS_DENIED。 */
  roots?: readonly string[];
}

/** 宿主侧可见的 Cordis 事件面（vendor/cordis/src/events.ts:257-360）。 */
interface CordisEventsPort {
  on(name: string, listener: (...args: unknown[]) => unknown, options?: unknown): unknown;
  once(name: string, listener: (...args: unknown[]) => unknown, options?: unknown): unknown;
  emit(name: string, ...args: unknown[]): unknown;
  parallel(name: string, ...args: unknown[]): Promise<unknown>;
  serial(name: string, ...args: unknown[]): Promise<unknown>;
  bail(name: string, ...args: unknown[]): unknown;
  waterfall(name: string, ...args: unknown[]): unknown;
}

/** 单个已加载插件的宿主侧记录：贡献、副作用与监听器集中回收。 */
class LoadedPlugin implements DshRecorder {
  name: string;
  packageName: string;
  version: string;
  form: DshPluginForm;
  packageDir: string;
  entry: string;
  injected: string[];
  readonly loaderEntry: DshLoaderEntry;
  readonly contributions: DshContribution[] = [];
  readonly issues: DshIssue[] = [];
  private readonly apiUses = new Map<string, string>();
  private readonly disposers: Array<{ label: string; dispose: () => unknown }> = [];
  private readonly listenerEvents: string[] = [];
  private active = true;

  constructor(init: {
    name: string;
    packageName: string;
    version: string;
    form: DshPluginForm;
    packageDir: string;
    entry: string;
    injected: string[];
    loaderEntry: DshLoaderEntry;
  }) {
    this.name = init.name;
    this.packageName = init.packageName;
    this.version = init.version;
    this.form = init.form;
    this.packageDir = init.packageDir;
    this.entry = init.entry;
    this.injected = init.injected;
    this.loaderEntry = init.loaderEntry;
  }

  api(api: string, ref: string): void {
    if (!this.apiUses.has(api)) this.apiUses.set(api, ref);
  }

  track(label: string, dispose: () => unknown): () => void {
    let released = false;
    const off = (): void => {
      if (released) return;
      released = true;
      const index = this.disposers.findIndex((item) => item.dispose === off);
      if (index >= 0) this.disposers.splice(index, 1);
      dispose();
    };
    this.disposers.push({ label, dispose: off });
    return off;
  }

  listener(event: string, dispose: () => void): () => void {
    this.listenerEvents.push(event);
    let released = false;
    return this.track("ctx.on(" + JSON.stringify(event) + ")", () => {
      if (released) return;
      released = true;
      const index = this.listenerEvents.indexOf(event);
      if (index >= 0) this.listenerEvents.splice(index, 1);
      dispose();
    });
  }

  contribute(kind: string, key: string, ref: string, value: unknown, release?: () => void): () => void {
    const contribution: DshContribution = { plugin: this.name, kind, key, ref, value };
    this.contributions.push(contribution);
    let released = false;
    return this.track("contribution " + kind + "(" + key + ")", () => {
      if (released) return;
      released = true;
      const index = this.contributions.indexOf(contribution);
      if (index >= 0) this.contributions.splice(index, 1);
      if (release !== undefined) release();
    });
  }

  issue(code: string, message: string, api?: string): void {
    this.issues.push(api === undefined ? { code, message } : { code, message, api });
  }

  /** 释放全部监听器、副作用与贡献（LIFO，单点失败隔离）。 */
  release(): void {
    if (!this.active) return;
    this.active = false;
    while (this.disposers.length > 0) {
      const entry = this.disposers.pop();
      if (entry === undefined) continue;
      try {
        entry.dispose();
      } catch (error) {
        this.issues.push({ code: "DISPOSE_FAILED", message: entry.label + ": " + errorText(error) });
      }
    }
    this.contributions.length = 0;
    this.listenerEvents.length = 0;
  }

  summary(): DshPluginSummary {
    const api: DshApiUse[] = [...this.apiUses.entries()].map(([name, ref]) => ({ api: name, ref }));
    return {
      name: this.name,
      package: this.packageName,
      version: this.version,
      form: this.form,
      packageDir: this.packageDir,
      entry: this.entry,
      injected: [...this.injected],
      api,
      contributions: [...this.contributions],
      listeners: this.listenerEvents.length,
    };
  }
}

/** 最小 logger（vendor/cordis/src/logger.ts:83 LoggerService 的 ctx.logger 面）。 */
function createLogger(name: string): Record<string, (...args: unknown[]) => void> {
  const sink = console as unknown as Record<string, (...args: unknown[]) => void>;
  const make = (level: string) => (...args: unknown[]): void => {
    const method = sink[level] !== undefined ? sink[level] : sink["log"];
    method.call(console, "[dsh:" + name + "]", ...args);
  };
  return { info: make("info"), warn: make("warn"), error: make("error"), debug: make("debug") };
}

/** 归一化 inject 声明（vendor/cordis/src/registry.ts:71-88）。 */
function injectNames(deps: unknown): string[] {
  if (Array.isArray(deps)) return deps.filter((item): item is string => typeof item === "string");
  if (deps !== null && typeof deps === "object") return Object.keys(deps as Record<string, unknown>);
  return [];
}

/** JS 对象协议键：不是 DSH API，读取时按空值返回，避免破坏宿主对 ctx 的常规操作。 */
const SAFE_KEYS = new Set([
  "then",
  "toJSON",
  "inspect",
  "constructor",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "$$typeof",
]);

/**
 * 构造插件可见的 shim ctx。
 *
 * 已实现 API 直接命中；未实现的 DSH API（含未知属性）抛 UNSUPPORTED_API，绝不静默。
 */
function createShimContext(args: {
  recorder: LoadedPlugin;
  cordis: Context;
  services: Map<string, unknown>;
  baseUrl: string;
}): Record<string, unknown> {
  const { recorder, cordis, services, baseUrl } = args;
  const events = cordis.events as unknown as CordisEventsPort;
  const surface: Record<string, unknown> = Object.assign(Object.create(null), Object.fromEntries(services));
  let shimCtx: Record<string, unknown> = surface;

  // Context.baseUrl —— 插件入口 URL（packages/llm/plugin-package-inventory-deepseek/lib/index.js:133 读取）
  surface["baseUrl"] = baseUrl;
  // ctx.logger —— vendor/cordis/src/logger.ts:83
  surface["logger"] = createLogger(recorder.name);

  // ctx.get(name) —— vendor/cordis/src/reflect.ts
  surface["get"] = (name: unknown): unknown => {
    recorder.api("ctx.get", "vendor/cordis/src/reflect.ts");
    return typeof name === "string" ? services.get(name) : undefined;
  };

  // ctx.on / ctx.once —— vendor/cordis/src/events.ts:341/:353，桥接到真实 Cordis 事件服务
  const register = (mode: "on" | "once", event: unknown, listener: unknown, options: unknown): (() => void) => {
    const ref = mode === "on" ? "vendor/cordis/src/events.ts:341" : "vendor/cordis/src/events.ts:353";
    recorder.api("ctx." + mode + "(" + JSON.stringify(String(event)) + ")", ref);
    if (typeof listener !== "function") {
      throw new DshCompatError("INVALID_DEFINITION", "ctx." + mode + " 需要监听函数");
    }
    const raw = mode === "on"
      ? events.on(String(event), listener as (...a: unknown[]) => unknown, options)
      : events.once(String(event), listener as (...a: unknown[]) => unknown, options);
    return recorder.listener(String(event), () => {
      if (typeof raw === "function") (raw as () => void)();
    });
  };
  surface["on"] = (event: unknown, listener: unknown, options?: unknown) => register("on", event, listener, options);
  surface["once"] = (event: unknown, listener: unknown, options?: unknown) => register("once", event, listener, options);

  // ctx.emit / parallel / serial / bail / waterfall —— vendor/cordis/src/events.ts:299-326
  surface["emit"] = (event: unknown, ...rest: unknown[]): unknown => {
    recorder.api("ctx.emit", "vendor/cordis/src/events.ts:302");
    return events.emit(String(event), ...rest);
  };
  surface["parallel"] = (event: unknown, ...rest: unknown[]): unknown => {
    recorder.api("ctx.parallel", "vendor/cordis/src/events.ts:299");
    return events.parallel(String(event), ...rest);
  };
  surface["serial"] = (event: unknown, ...rest: unknown[]): unknown => {
    recorder.api("ctx.serial", "vendor/cordis/src/events.ts:305");
    return events.serial(String(event), ...rest);
  };
  surface["bail"] = (event: unknown, ...rest: unknown[]): unknown => {
    recorder.api("ctx.bail", "vendor/cordis/src/events.ts:311");
    return events.bail(String(event), ...rest);
  };
  surface["waterfall"] = (event: unknown, ...rest: unknown[]): unknown => {
    recorder.api("ctx.waterfall", "vendor/cordis/src/events.ts:317");
    return events.waterfall(String(event), ...rest);
  };

  // ctx.effect —— vendor/cordis/src/fiber.ts:418；回调返回的 disposer 随插件卸载回收
  surface["effect"] = (callback: unknown, label?: unknown): (() => void) => {
    recorder.api("ctx.effect", "vendor/cordis/src/fiber.ts:418");
    if (typeof callback !== "function") {
      throw new DshCompatError("INVALID_DEFINITION", "ctx.effect 需要回调函数");
    }
    const result = (callback as () => unknown)();
    const name = typeof label === "string" ? label : "anonymous";
    return recorder.track("ctx.effect(" + name + ")", () => {
      if (typeof result === "function") (result as () => unknown)();
    });
  };

  // ctx.inject —— vendor/cordis/src/registry.ts:176-185；依赖在本 shim 服务表内判定
  surface["inject"] = (deps: unknown, callback: unknown): (() => void) => {
    const names = injectNames(deps);
    recorder.api("ctx.inject(" + JSON.stringify(names) + ")", "vendor/cordis/src/registry.ts:176-185");
    const missing = names.filter((name) => !services.has(name));
    if (missing.length > 0) {
      recorder.issue("MISSING_SERVICE", "ctx.inject 依赖未提供：" + missing.join(", "), "ctx.inject");
      return () => {};
    }
    if (typeof callback !== "function") return () => {};
    const result = (callback as (ctx: unknown) => unknown)(shimCtx);
    return recorder.track("ctx.inject", () => {
      if (typeof result === "function") (result as () => unknown)();
    });
  };

  // ctx.plugin —— vendor/cordis/src/registry.ts:92-133；仅支持 Function / Object.apply 形态子插件
  surface["plugin"] = (plugin: unknown, config?: unknown): { dispose: () => void } => {
    recorder.api("ctx.plugin", "vendor/cordis/src/registry.ts:92-133");
    const apply = typeof plugin === "function"
      ? plugin
      : plugin !== null && typeof plugin === "object"
        ? (plugin as { apply?: unknown }).apply
        : undefined;
    if (typeof apply !== "function") {
      throw new DshCompatError("PLUGIN_SHAPE_INVALID", "ctx.plugin 仅支持 Function / { apply } 形态的子插件");
    }
    const result = (apply as (ctx: unknown, config: unknown) => unknown).call(plugin, shimCtx, config);
    const dispose = recorder.track("ctx.plugin", () => {
      if (typeof result === "function") (result as () => unknown)();
    });
    return { dispose };
  };

  shimCtx = new Proxy(surface, {
    get(target, prop, receiver) {
      if (typeof prop === "symbol") return Reflect.get(target, prop, receiver);
      if (prop in target) return Reflect.get(target, prop, receiver);
      if (SAFE_KEYS.has(prop)) return undefined;
      // 服务表实时读取：Service 型插件在本插件构造期注册的服务立即可见。
      if (services.has(prop)) return services.get(prop);
      throw unsupportedApi("ctx." + prop, DSH_UNSUPPORTED_SERVICES[prop]);
    },
    has(target, prop) {
      if (typeof prop === "symbol") return false;
      return prop in target || services.has(prop) || SAFE_KEYS.has(prop);
    },
    set(_target, prop) {
      throw unsupportedApi("ctx." + String(prop) + "（赋值）", DSH_UNSUPPORTED_SERVICES[String(prop)]);
    },
    getOwnPropertyDescriptor(target, prop) {
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  return shimCtx;
}

/**
 * DSH 兼容宿主：真实动态 import @deepseek-ai/dsh-plugin-* 包，用最小 shim 桥接其调用的宿主 API。
 */
export class DshCompatHost {
  private readonly cordis: Context;
  private readonly loaded = new Map<string, LoadedPlugin>();
  private readonly loader: DshLoaderTree;
  private readonly defaultRoots: DshRoots;
  /** 更早加载的 Service 型插件提供的能力（服务名 → 实例）。 */
  private readonly provided = new Map<string, unknown>();

  constructor(cordis: Context, options?: DshCompatHostOptions) {
    this.cordis = cordis;
    // 插件产物里的裸包名由 DSH 自己的解析根提供（profiles/*/node_modules、DSH 安装目录）。
    registerDshDependencyHook(dshDependencyRoots());
    this.defaultRoots = createRoots(options?.roots);
    this.loader = createLoaderTree(
      () => [...this.loaded.values()].map((record) => record.loaderEntry),
      import.meta.url,
    );
  }

  /** 真实加载一个插件包目录。 */
  async load(input: DshLoadInput): Promise<DshLoadResult> {
    const manifest = readPackageManifest(input.packageDir);
    // 入口必须落在插件包目录内：manifest 的 exports 段把加载指向包外时拒绝。
    const base = path.resolve(manifest.dir);
    const entryAbs = path.resolve(manifest.entryPath);
    const entryRel = path.relative(base, entryAbs);
    if (entryRel.startsWith("..") || path.isAbsolute(entryRel)) {
      throw new DshCompatError("MANIFEST_INVALID", `插件入口 ${manifest.entryPath} 越出插件包目录 ${manifest.dir}`);
    }
    const mod = await importModule(manifest.entryPath, manifest.entryUrl);
    const definition: DshPluginDefinition = readPluginDefinition(mod, manifest);
    const existing = this.loaded.get(definition.name);
    if (existing !== undefined) {
      throw new DshCompatError(
        "PLUGIN_ALREADY_LOADED",
        "插件已加载：" + definition.name + "（" + existing.packageDir + "）；先 unload 再加载",
      );
    }

    const loaderEntry: DshLoaderEntry = {
      id: definition.name,
      options: { name: manifest.entryPath, disabled: false },
      disabled: false,
      fiber: { state: DSH_FIBER_ACTIVE },
      parent: { tree: this.loader },
    };
    const record = new LoadedPlugin({
      name: definition.name,
      packageName: manifest.name,
      version: manifest.version,
      form: definition.form,
      packageDir: manifest.dir,
      entry: manifest.entryPath,
      injected: [...definition.inject],
      loaderEntry,
    });

    const roots = input.roots === undefined ? this.defaultRoots : createRoots(input.roots);
    const services = createShimServices(record, this.loader, { roots, provided: this.provided });
    const missing = definition.inject.filter((service) => !services.has(service));
    if (missing.length > 0) {
      record.issue("MISSING_SERVICE", "插件 inject 声明的服务未由 dsh-compat 提供：" + missing.join(", "));
      return { plugin: record.summary(), ok: false, issues: [...record.issues] };
    }

    let config = input.config;
    if (definition.config !== undefined && typeof definition.config === "function") {
      try {
        config = (definition.config as (value: unknown) => unknown)(config === undefined ? {} : config);
      } catch (error) {
        record.issue("CONFIG_INVALID", "插件 Config 校验失败：" + errorText(error), "Plugin.Config");
        return { plugin: record.summary(), ok: false, issues: [...record.issues] };
      }
    }

    const ctx = createShimContext({ recorder: record, cordis: this.cordis, services, baseUrl: manifest.entryUrl });
    if (definition.service !== undefined) {
      installServiceBridge(definition.service, this.serviceHost(record, services));
    }
    this.loaded.set(record.name, record);
    try {
      await definition.apply(ctx, config);
    } catch (error) {
      record.release();
      this.loaded.delete(record.name);
      throw error;
    }
    return { plugin: record.summary(), ok: record.issues.length === 0, issues: [...record.issues] };
  }

  /** 已加载插件摘要。 */
  list(): DshPluginSummary[] {
    return [...this.loaded.values()].map((record) => record.summary());
  }

  /** 贡献清单：缺省返回全部插件；给 name 时仅该插件。 */
  contributions(name?: string): DshContribution[] {
    if (name === undefined) return [...this.loaded.values()].flatMap((record) => [...record.contributions]);
    const record = this.lookup(name);
    if (record === undefined) throw new DshCompatError("PLUGIN_NOT_LOADED", "插件未加载：" + name);
    return [...record.contributions];
  }

  /** 卸载：释放监听器、副作用与贡献；未加载返回 false。 */
  unload(name: string): boolean {
    const record = this.lookup(name);
    if (record === undefined) return false;
    record.release();
    this.loaded.delete(record.name);
    return true;
  }

  /** 监听器统计。 */
  listenerReport(): DshListenerReport {
    const byPlugin = [...this.loaded.values()].map((record) => {
      const summary = record.summary();
      return {
        plugin: record.name,
        total: summary.listeners,
        events: summary.api.filter((use) => use.api.startsWith("ctx.on")).map((use) => use.api),
      };
    });
    return { total: byPlugin.reduce((sum, item) => sum + item.total, 0), byPlugin };
  }

  /** 宿主收尾：卸载全部插件。 */
  dispose(): void {
    for (const name of [...this.loaded.keys()]) this.unload(name);
  }

  /**
   * Service 型插件的桥接目标：服务注册进真实 Cordis Context（vendor/cordis/src/service.ts:57 ctx.provide），
   * 同时进入本插件服务表与跨插件可见表；卸载时经贡献回收撤回。
   */
  private serviceHost(record: LoadedPlugin, services: Map<string, unknown>): DshServiceHost {
    return {
      cordis: this.cordis,
      recorder: record,
      register: (name: string, value: unknown, check: unknown): symbol | undefined => {
        const dispose = this.cordis.reflect.provide(name, value, check as (() => boolean) | undefined);
        services.set(name, value);
        this.provided.set(name, value);
        record.contribute("ctx.provide", name, "vendor/cordis/src/service.ts:57", value, () => {
          services.delete(name);
          this.provided.delete(name);
          try {
            void (dispose as unknown as () => unknown)();
          } catch (error) {
            record.issue("DISPOSE_FAILED", "ctx.provide(" + name + "): " + errorText(error));
          }
        });
        const isolate = (this.cordis as unknown as Record<PropertyKey, unknown>)[symbols.isolate] as
          | Record<string, symbol>
          | undefined;
        return isolate?.[name];
      },
    };
  }

  private lookup(name: string): LoadedPlugin | undefined {
    const direct = this.loaded.get(name);
    if (direct !== undefined) return direct;
    for (const record of this.loaded.values()) {
      if (record.packageName === name || record.packageDir === name) return record;
    }
    return undefined;
  }
}

export default DshCompatHost;
