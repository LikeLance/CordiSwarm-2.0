/**
 * 依赖回退解析钩子：插件产物里的裸包名在本目录解析不到时，按 DSH 依赖根重试。
 *
 * 用 node:module 的同步 registerHooks（Node ≥22.15）：解析失败且说明符是裸包名时，
 * 以回退根的 package.json 为 parentURL 重新走一遍原生解析，命中原生 ESM 条件导出口，
 * 不做路径拼接、不写替代实现。
 */
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";

/** 裸包名：非相对、非绝对、非 URL。 */
function isBareSpecifier(specifier: string): boolean {
  return !specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("file:") && !/^[a-zA-Z][\w+.-]*:/.test(specifier);
}

/** 回退根的解析基准：该目录下的 package.json（父目录即根，node_modules 上溯可达）。 */
function parentUrlOf(root: string): string {
  return pathToFileURL(path.join(root, "package.json")).href;
}

let registered = false;

/**
 * 注册回退解析钩子（进程内只注册一次）。
 * @param roots - 回退解析根；为空时不注册。
 */
export function registerDshDependencyHook(roots: readonly string[]): void {
  if (registered || roots.length === 0) return;
  registered = true;
  const bases = roots.map(parentUrlOf);
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        if (!isBareSpecifier(specifier)) throw error;
        for (const parentURL of bases) {
          try {
            return nextResolve(specifier, { ...context, parentURL });
          } catch {
            // 换下一个回退根
          }
        }
        throw error;
      }
    },
  });
}

/** 测试用：重置注册标记。 */
export function resetDshDependencyHookForTest(): void {
  registered = false;
}
