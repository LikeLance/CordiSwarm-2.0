import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DshCompatError, errorText } from "./errors.ts";

/** DSH 插件包清单身份与 ESM 入口。 */
export interface DshPackageManifest {
  name: string;
  version: string;
  dir: string;
  entryPath: string;
  entryUrl: string;
}

/** exports["."] 取 string 或条件对象（default/import/node/require 分支）。 */
function exportsEntry(exportsField: unknown): string | undefined {
  if (typeof exportsField === "string") return exportsField;
  if (exportsField === null || typeof exportsField !== "object" || Array.isArray(exportsField)) return undefined;
  const record = exportsField as Record<string, unknown>;
  const root = record["."] !== undefined ? record["."] : record;
  if (typeof root === "string") return root;
  if (root === null || typeof root !== "object" || Array.isArray(root)) return undefined;
  const conditions = root as Record<string, unknown>;
  for (const key of ["default", "import", "node", "require"]) {
    if (typeof conditions[key] === "string") return conditions[key];
  }
  return undefined;
}

/** 读取 <packageDir>/package.json，解析 name / version 与入口（exports["."] → main → index.js）。 */
export function readPackageManifest(packageDir: string): DshPackageManifest {
  const dir = path.resolve(packageDir);
  const manifestPath = path.join(dir, "package.json");
  if (!existsSync(manifestPath)) {
    throw new DshCompatError("PACKAGE_NOT_FOUND", "插件包缺少 package.json：" + manifestPath, "load({ packageDir })");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new DshCompatError("MANIFEST_INVALID", "package.json 无法解析：" + manifestPath + "（" + errorText(error) + "）");
  }
  const manifest = raw as Record<string, unknown>;
  const name = typeof manifest.name === "string" && manifest.name.trim() !== "" ? manifest.name : path.basename(dir);
  const version = typeof manifest.version === "string" && manifest.version.trim() !== "" ? manifest.version : "0.0.0";
  const declared = exportsEntry(manifest.exports);
  const relative = declared !== undefined ? declared : typeof manifest.main === "string" ? manifest.main : "index.js";
  const candidate = path.resolve(dir, relative);
  const entryPath = existsSync(candidate) && statSync(candidate).isDirectory() ? path.join(candidate, "index.js") : candidate;
  if (!existsSync(entryPath)) {
    throw new DshCompatError("MANIFEST_INVALID", "插件入口不存在：" + entryPath);
  }
  return { name, version, dir, entryPath, entryUrl: pathToFileURL(entryPath).href };
}
