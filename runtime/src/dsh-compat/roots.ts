/** DSH 服务 shim 的工作区根约束：文件系统访问限制在会话工作区 / 允许根内。 */

import { realpathSync } from "node:fs";
import path from "node:path";
import { accessDenied } from "./errors.ts";

/** 允许根集合与相对路径基准。 */
export interface DshRoots {
  /** 规范化后的允许根（绝对路径，按声明顺序去重）。 */
  readonly list: readonly string[];
  /** 相对路径的默认基准：首个允许根。 */
  readonly workspaceRoot: string;
  /** 目标路径是否位于任一允许根内。 */
  contains(target: string): boolean;
  /** 越界抛 ACCESS_DENIED；返回解析后的绝对路径。 */
  assert(target: string, api: string): string;
}

/** win32 路径大小写不敏感。 */
function normalize(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** 由允许根构造约束；缺省使用进程工作目录。 */
export function createRoots(input?: readonly string[]): DshRoots {
  const declared = (input ?? []).map((item) => String(item).trim()).filter((item) => item.length > 0);
  const roots: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string): void => {
    const key = normalize(candidate);
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(candidate);
  };
  for (const item of declared.length > 0 ? declared : [process.cwd()]) {
    const resolved = path.resolve(item);
    push(resolved);
    // 同一目录经符号链接 / 8.3 短名解析后仍算在根内。
    try {
      push(realpathSync.native(resolved));
    } catch {
      // 尚不存在的根只保留字面路径。
    }
  }
  const list: readonly string[] = Object.freeze(roots);
  const separator = path.sep;
  const contains = (target: string): boolean => {
    const candidate = normalize(target);
    return list.some((root) => {
      const base = normalize(root);
      return candidate === base || candidate.startsWith(base.endsWith(separator) ? base : base + separator);
    });
  };
  return {
    list,
    workspaceRoot: list[0] ?? process.cwd(),
    contains,
    assert(target: string, api: string): string {
      const resolved = path.resolve(target);
      if (!contains(resolved)) throw accessDenied(api, resolved, list);
      return resolved;
    },
  };
}
