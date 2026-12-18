import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { loadConfig, type RuntimeConfig } from "../config.ts";
import type { CapabilityPlugin, Provider } from "../capabilities/types.ts";

/** principles.json 中的单条原则 */
export interface Principle {
  id?: string;
  name?: string;
  level?: string;
  statement?: string;
  forbidden_patterns?: string[];
}

/** list() 返回：principles 数组；文件缺失/解析失败时 error 携带说明（不抛错） */
export interface PrinciplesList {
  principles: Principle[];
  error?: string;
}

/** 单条 forbidden_pattern 对 joined 文本做正则搜索。
 *
 * 注：principles.json 中的正则按 Python 字符串转义存储（如 "p\\s*" 实为 \s），
 * 折叠一层反斜杠转义以还原意图语义，与 Python re.search 的本意一致。
 */
function patternMatches(joined: string, pattern: string): boolean {
  const rx = new RegExp(pattern.replace(/\\\\/g, "\\"));
  return rx.test(joined);
}

/** 复现 np_knowledge.py _principles_reject（Engine Phase D）：
 * joined = forbid.join(" ")，任一 forbidden_pattern 命中即 true；正则非法则跳过该条。
 */
function rejectsAnyForbiddenPattern(principles: Principle[], forbid: string[]): boolean {
  const joined = forbid.join(" ");
  for (const principle of principles) {
    for (const pattern of principle.forbidden_patterns ?? []) {
      try {
        if (patternMatches(joined, pattern)) return true;
      } catch {
        continue; // 非法正则跳过该条
      }
    }
  }
  return false;
}

export function createKbPrinciplesPlugin(cfg?: RuntimeConfig): CapabilityPlugin {
  const config = cfg ?? loadConfig();
  const principlesPath = path.join(config.knowledgeDir, "graph", "principles.json");

  function readPrinciples(): Principle[] {
    if (!existsSync(principlesPath)) return [];
    try {
      const data = JSON.parse(readFileSync(principlesPath, "utf-8")) as { principles?: Principle[] };
      return Array.isArray(data.principles) ? data.principles : [];
    } catch {
      return [];
    }
  }

  return {
    name: "kb-principles",
    def: {
      service: "kb.principles",
      methods: ["list", "phaseDFilter"],
    },
    panel: {
      title: "知识原则",
      description: "读取研究原则并过滤禁止模式",
      kind: "summary",
    },
    provider: {
      list(): PrinciplesList {
        if (!existsSync(principlesPath)) {
          return { principles: [], error: `principles.json 不存在：${principlesPath}` };
        }
        try {
          const data = JSON.parse(readFileSync(principlesPath, "utf-8")) as { principles?: Principle[] };
          return { principles: Array.isArray(data.principles) ? data.principles : [] };
        } catch (err) {
          return { principles: [], error: `principles.json 解析失败：${String(err)}` };
        }
      },

      phaseDFilter(forbid: string[]): boolean {
        return rejectsAnyForbiddenPattern(readPrinciples(), forbid);
      },
    } as Provider,
  };
}

export default createKbPrinciplesPlugin;
