/**
 * DSH 依赖根发现：插件产物里的裸包名（如 schemastery）由 DSH 自己的解析根提供。
 *
 * DSH 把插件依赖装在 <DSH_HOME>/profiles/<name>/node_modules 与安装目录的 node_modules；
 * 两者都不在插件目录的上溯路径上，需要显式作为回退解析根。
 */
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";

/** DSH 家目录：DSH_HOME 优先，否则 ~/.dsh。 */
export function dshHomeOf(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME?.trim();
  return configured ? path.resolve(configured) : path.join(homedir(), ".dsh");
}

/**
 * 归一化回退根：目录自身就是 node_modules 时直接作为根，否则要求它带 node_modules 子目录。
 * @param dir - 候选目录。
 * @returns 可用作解析根的目录；不可用时 null。
 */
function withNodeModules(dir: string): string | null {
  if (path.basename(dir) === "node_modules") return existsSync(dir) ? dir : null;
  return existsSync(path.join(dir, "node_modules")) ? dir : null;
}

/**
 * 回退解析根：profiles 下各档案目录 + DSH 安装目录；DSH_DEPENDENCY_ROOTS 可显式追加（冒号分隔）。
 * @param env - 进程环境（测试可替换）。
 * @returns 存在的根目录列表（去重、保序）。
 */
export function dshDependencyRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const roots: string[] = [];
  const profiles = path.join(dshHomeOf(env), "profiles");
  if (existsSync(profiles)) {
    for (const entry of readdirSync(profiles, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const dir = withNodeModules(path.join(profiles, entry.name));
        if (dir !== null) roots.push(dir);
      }
    }
  }
  try {
    const manifest = createRequire(import.meta.url).resolve("@deepseek-ai/dsh/package.json");
    const dir = withNodeModules(path.dirname(manifest));
    if (dir !== null) roots.push(dir);
  } catch {
    // 未安装 DSH 包时只用 profiles 根
  }
  for (const extra of (env.DSH_DEPENDENCY_ROOTS ?? "").split(path.delimiter)) {
    const trimmed = extra.trim();
    if (trimmed === "") continue;
    const dir = withNodeModules(path.resolve(trimmed));
    if (dir !== null) roots.push(dir);
  }
  return [...new Set(roots)];
}
