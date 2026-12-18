/** 凭据来源：环境变量缺失时按 apiKeyEnv 名从 DSH 凭据文件的 refs 段取值，密钥只在后端内存中使用。 */

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parse } from "yaml";

/** 凭据文件位置：DSH_CREDENTIALS_FILE 显式指定，否则取 DSH_HOME（默认 ~/.dsh）下的 .credentials.yaml。 */
export function credentialsFileOf(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.DSH_CREDENTIALS_FILE?.trim();
  if (explicit) return path.resolve(explicit);
  const home = env.DSH_HOME?.trim() || path.join(homedir(), ".dsh");
  return path.join(home, ".credentials.yaml");
}

interface CredentialCache {
  file: string;
  stamp: string;
  refs: Record<string, string>;
}

let cache: CredentialCache | null = null;

/** refs 段按文件指纹缓存，凭据文件更新后自动重读。 */
function refsOf(file: string): Record<string, string> {
  let stamp = "";
  try {
    const stat = statSync(file);
    stamp = String(stat.mtimeMs) + ":" + String(stat.size);
  } catch {
    stamp = "";
  }
  if (cache && cache.file === file && cache.stamp === stamp) return cache.refs;
  const refs: Record<string, string> = {};
  if (stamp) {
    try {
      const parsed: unknown = parse(readFileSync(file, "utf8"));
      const section = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>).refs : undefined;
      if (section !== null && typeof section === "object") {
        for (const [name, value] of Object.entries(section as Record<string, unknown>)) {
          if (typeof value === "string" && value.trim()) refs[name] = value.trim();
        }
      }
    } catch {
      // 凭据文件不可读时按未配置处理，由调用方给出未配置密钥的结果
    }
  }
  cache = { file, stamp, refs };
  return refs;
}

/** 按 apiKeyEnv 名读取凭据；未配置时返回空串。 */
export function credentialRef(name: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!name) return "";
  return refsOf(credentialsFileOf(env))[name] ?? "";
}
