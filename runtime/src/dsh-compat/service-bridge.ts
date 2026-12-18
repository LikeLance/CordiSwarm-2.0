/** DSH Service 型插件（class X extends Service）的基类桥接。
 *
 * DSH 把 Cordis vendor 成 @deepseek-ai/cordis（vendor/cordis/src/service.ts:11-115），
 * 其 Service 与 @cordisjs/core 的 Service 不同源：构造器/原型不同，但 service symbols 由
 * Symbol.for 注册（vendor/cordis/src/utils.ts:50-73 与 @cordisjs/core utils symbols 同值）。
 * 因此这里做原型改写：把插件类的静态链与实例原型链接到一个桥接基类上，使
 * super(ctx, name) 落到本实现，再按 DSH 语义（ctx.provide + symbols.tracker + 可选 callable）
 * 把服务实例真实注册进 @cordisjs/core 的 Context，供 CordiSwarm 直接调用。
 */

import { createCallable, joinPrototype, symbols, type Context, type Tracker } from "@cordisjs/core";
import { DshCompatError } from "./errors.ts";
import type { DshRecorder } from "./types.ts";

const CORDIS_CHECK = symbols.check;
const CORDIS_INVOKE = symbols.invoke;
const CORDIS_EXTEND = symbols.extend;
const CORDIS_TRACKER = symbols.tracker;
const CORDIS_RESOLVE_CONFIG = symbols.resolveConfig;
const CORDIS_FILTER = symbols.filter;
const CORDIS_ISOLATE = symbols.isolate;
const CORDIS_INTERCEPT = symbols.intercept;

/** 桥接目标：真实 Cordis Context、记录器与服务表发布口。 */
export interface DshServiceHost {
  /** 服务注册进这个真实 Context，CordiSwarm 可直接 get。 */
  readonly cordis: Context;
  readonly recorder: DshRecorder;
  /**
   * 提供服务：注册进真实 Context 并发布到插件服务表。
   * @returns 该服务在真实 Context 的 isolate 键（卸载时用于撤回）。
   */
  register(name: string, value: unknown, check: unknown): symbol | undefined;
}

/** 已创建的桥接类：用于识别重复改写。 */
const BRIDGES = new WeakSet<Function>();

/** 服务实例在真实 Context 的 isolate 键（[Service.filter] 用）。 */
const ISOLATE_KEYS = new WeakMap<object, symbol>();

/** 服务实例面（DSH Service 构造器写入的字段与 symbol 键）。 */
interface ServiceFacet {
  ctx?: unknown;
  name?: string;
  [key: symbol]: unknown;
}

function isServiceLike(base: Function): boolean {
  const record = base as unknown as Record<PropertyKey, unknown>;
  if (record[CORDIS_CHECK] === CORDIS_CHECK) return true;
  return base.name === "Service";
}

/** 静态继承链上最近的 DSH Service 基类（vendor/cordis/src/service.ts:11）。 */
export function serviceBaseOf(value: Function): Function | undefined {
  let base: unknown = Object.getPrototypeOf(value);
  while (typeof base === "function" && base !== Function.prototype) {
    if (isServiceLike(base)) return base;
    base = Object.getPrototypeOf(base);
  }
  return undefined;
}

/** 识别 class 形态插件是否继承 DSH Service。 */
export function isServicePlugin(value: unknown): value is Function {
  return typeof value === "function" && serviceBaseOf(value) !== undefined;
}

/**
 * 原型改写：静态链与实例原型链都插入桥接类。
 *
 * 派生类构造器的 super() 按 GetSuperConstructor（活动函数的原型）动态解析，
 * 因此改写 Object.setPrototypeOf(ctor, bridge) 后 super(ctx, name) 会调用桥接构造器；
 * 桥接类仍是 base class，new.target 语义保留（实例原型为 ctor.prototype）。
 */
export function installServiceBridge(ctor: Function, host: DshServiceHost): void {
  const currentBase: unknown = Object.getPrototypeOf(ctor);
  const base = typeof currentBase === "function" && BRIDGES.has(currentBase)
    ? Object.getPrototypeOf(currentBase)
    : currentBase;
  if (typeof base !== "function") {
    throw new DshCompatError("PLUGIN_SHAPE_INVALID", "Service 型插件缺少可桥接的基类", "Plugin.Constructor(extends Service)");
  }
  // 同一次会话内重复加载同一类（例如上次加载失败）时，跳过既有的桥接原型避免链式堆积。
  const currentProto: unknown = Object.getPrototypeOf(ctor.prototype);
  const previous = (currentProto as { constructor?: unknown } | null)?.constructor;
  const proto = typeof previous === "function" && BRIDGES.has(previous)
    ? Object.getPrototypeOf(currentProto)
    : currentProto;
  const bridge = createBridgeClass(host);
  BRIDGES.add(bridge);
  Object.setPrototypeOf(bridge, base);
  Object.setPrototypeOf(bridge.prototype, proto);
  Object.setPrototypeOf(ctor, bridge);
  Object.setPrototypeOf(ctor.prototype, bridge.prototype);
}

function createBridgeClass(host: DshServiceHost): Function {
  return class DshServiceBridge {
    /** 与 vendor/cordis/src/service.ts:42-59 等价的注册流程。 */
    constructor(ctx: unknown, name: unknown) {
      const facet = this as unknown as ServiceFacet;
      const declared = (this.constructor as unknown as { provide?: unknown }).provide;
      const serviceName = typeof name === "string" && name.length > 0
        ? name
        : typeof declared === "string" && declared.length > 0
          ? declared
          : undefined;
      if (serviceName === undefined) {
        throw new DshCompatError(
          "INVALID_DEFINITION",
          "Service 型插件必须在 super(ctx, name) 传入服务名（vendor/cordis/src/service.ts:43）",
          "Plugin.Constructor(extends Service)",
        );
      }
      const tracker: Tracker = { associate: serviceName, property: "ctx" };
      let instance: unknown = this;
      if (facet[CORDIS_INVOKE]) {
        instance = createCallable(serviceName, joinPrototype(Object.getPrototypeOf(this), Function.prototype), tracker);
      }
      const self = instance as ServiceFacet;
      self.ctx = ctx;
      self.name = serviceName;
      Object.defineProperty(self, CORDIS_TRACKER, { value: tracker, enumerable: false, configurable: true, writable: false });
      host.recorder.api("ctx.provide", "vendor/cordis/src/service.ts:57");
      const key = host.register(serviceName, instance, facet[CORDIS_CHECK]);
      if (key !== undefined) ISOLATE_KEYS.set(self as object, key);
      return self as unknown as DshServiceBridge;
    }

    /** vendor/cordis/src/service.ts:61-63：按 isolate 作用域判定服务归属。 */
    [CORDIS_FILTER](ctx: unknown): boolean {
      const mark = ISOLATE_KEYS.get(this as object);
      if (mark === undefined) return true;
      const owner = (ctx as Record<PropertyKey, unknown> | null | undefined)?.[CORDIS_ISOLATE] as Record<string, symbol> | undefined;
      return owner?.[String((this as ServiceFacet).name)] === mark;
    }

    /** vendor/cordis/src/service.ts:65-73：派生服务实例。 */
    [CORDIS_EXTEND](props?: unknown): unknown {
      const self = this as unknown as ServiceFacet;
      const derived: unknown = self[CORDIS_INVOKE]
        ? createCallable(String(self.name), this, (self[CORDIS_TRACKER] as Tracker | undefined) ?? {})
        : Object.create(this);
      return Object.assign(derived as Record<string, unknown>, props);
    }

    /** vendor/cordis/src/service.ts:86-102：合并 base/head 与祖先 intercept 配置。 */
    [CORDIS_RESOLVE_CONFIG](base?: unknown, head?: unknown): unknown {
      const self = this as unknown as ServiceFacet;
      const configs: unknown[] = [];
      let intercept = (self.ctx as Record<PropertyKey, unknown> | null | undefined)?.[CORDIS_INTERCEPT];
      while (intercept !== null && typeof intercept === "object" && String(self.name) in intercept) {
        if (Object.hasOwn(intercept, String(self.name))) {
          configs.unshift((intercept as Record<string, unknown>)[String(self.name)]);
        }
        intercept = Object.getPrototypeOf(intercept);
      }
      if (base) configs.unshift(base);
      if (head) configs.push(head);
      const Config = (self as Record<string, unknown>)["Config"] as { merge?: (...items: unknown[]) => unknown } | undefined;
      if (Config !== undefined && typeof Config.merge === "function") return Config.merge(...configs);
      const merged: Record<string, unknown> = {};
      for (const item of configs) Object.assign(merged, item);
      return merged;
    }
  };
}
