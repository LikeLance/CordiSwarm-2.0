import { createRequire } from "node:module";
import { DshCompatError, errorText } from "./errors.ts";
import type { DshPackageManifest } from "./manifest.ts";
import { isServicePlugin } from "./service-bridge.ts";

/** Node 原生 ESM 动态 import；@vite-ignore 阻止打包器改写说明符，使包内依赖按包自身位置解析。 */
const nativeImport = (specifier: string): Promise<unknown> => import(/* @vite-ignore */ specifier);

/** Node 原生加载器回退；require(esm) 由 Node 直接加载入口与依赖。 */
const nativeRequire = createRequire(import.meta.url);

/** Cordis 插件三形态（vendor/cordis/src/registry.ts:92-133）。 */
export type DshPluginForm = "function" | "constructor" | "object";

/** 归一化后的插件定义。 */
export interface DshPluginDefinition {
  name: string;
  inject: string[];
  config: unknown;
  form: DshPluginForm;
  /** Service 型插件（default 导出 class 继承 DSH Service）的构造器：加载前做基类原型改写。 */
  service?: Function;
  apply(ctx: unknown, config: unknown): unknown;
}

/**
 * 加载插件包入口：优先原生 import()，失败时回退 Node 原生 require(esm)。
 *
 * 回退覆盖 vitest/vite-node 场景：Windows 短路径经 pathToFileURL 转义出 %7E，
 * 打包器的 URL 解析会拒绝该说明符；此时改用 Node 加载器仍真实加载同一入口与依赖。
 */
export async function importModule(entryPath: string, entryUrl: string): Promise<Record<string, unknown>> {
  try {
    return (await nativeImport(entryUrl)) as Record<string, unknown>;
  } catch (importError) {
    try {
      return nativeRequire(entryPath) as Record<string, unknown>;
    } catch (requireError) {
      throw new DshCompatError(
        "IMPORT_FAILED",
        "插件入口导入失败：" + entryUrl + "（import: " + errorText(importError) + "；require: " + errorText(requireError) + "）",
      );
    }
  }
}

function isClass(value: Function): boolean {
  return /^class[\s{]/.test(Function.prototype.toString.call(value));
}

function methodOf(target: unknown, key: string): ((...args: unknown[]) => unknown) | undefined {
  if (target === null || (typeof target !== "object" && typeof target !== "function")) return undefined;
  const value = (target as Record<string, unknown>)[key];
  return typeof value === "function" ? (value as (...args: unknown[]) => unknown) : undefined;
}

interface DshPluginMetadata {
  name: string;
  inject: string[];
  config: unknown;
}

/** 元数据 name/inject/Config 取命名导出，回退 default 与包清单（Plugin.Base，registry.ts:100-111）。 */
function metadataOf(mod: Record<string, unknown>, base: unknown, manifest: DshPackageManifest): DshPluginMetadata {
  const read = (key: string): unknown => {
    if (mod[key] !== undefined) return mod[key];
    if (base !== null && (typeof base === "object" || typeof base === "function")) {
      const value = (base as Record<string, unknown>)[key];
      if (value !== undefined) return value;
    }
    return undefined;
  };
  const rawName = read("name");
  const rawInject = read("inject");
  const inject = Array.isArray(rawInject)
    ? rawInject.filter((item): item is string => typeof item === "string")
    : rawInject !== null && typeof rawInject === "object"
      ? Object.keys(rawInject as Record<string, unknown>)
      : [];
  return {
    name: typeof rawName === "string" && rawName.trim() !== "" ? rawName : manifest.name,
    inject,
    config: read("Config"),
  };
}

/** 从模块命名空间解析 Cordis 三形态之一。 */
export function readPluginDefinition(
  mod: Record<string, unknown>,
  manifest: DshPackageManifest,
): DshPluginDefinition {
  const namedApply = methodOf(mod, "apply");
  const fallback = mod.default;
  const fallbackApply = methodOf(fallback, "apply");

  if (namedApply !== undefined) {
    const base = mod;
    return {
      ...metadataOf(mod, base, manifest),
      form: "object",
      apply: (ctx, config) => namedApply.call(base, ctx, config),
    };
  }

  if (typeof fallback === "function") {
    const fn = fallback as Function;
    // DSH 服务型插件（vendor/cordis/src/service.ts:11-59）由桥接基类承接 super(ctx, name)。
    const service = isServicePlugin(fn) ? fn : undefined;
    const meta = metadataOf(mod, fn, manifest);
    if (service !== undefined || isClass(fn) || typeof (fn as { prototype?: { apply?: unknown } }).prototype?.apply === "function") {
      return {
        ...meta,
        form: "constructor",
        ...(service === undefined ? {} : { service }),
        apply: (ctx, config) => new (fn as new (ctx: unknown, config: unknown) => unknown)(ctx, config),
      };
    }
    return {
      ...meta,
      form: "function",
      apply: (ctx, config) => (fn as (ctx: unknown, config: unknown) => unknown)(ctx, config),
    };
  }

  if (fallbackApply !== undefined) {
    return {
      ...metadataOf(mod, fallback, manifest),
      form: "object",
      apply: (ctx, config) => fallbackApply.call(fallback, ctx, config),
    };
  }

  throw new DshCompatError(
    "PLUGIN_SHAPE_INVALID",
    "模块未导出 Cordis 插件形态（Function / Constructor / { apply }）：" + manifest.entryPath,
  );
}
