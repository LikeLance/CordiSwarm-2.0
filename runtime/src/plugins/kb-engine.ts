import { npKnowledge } from "../bridge.ts";
import type { CapabilityPlugin, Provider } from "../capabilities/types.ts";

/** np_knowledge.py engine 命令返回的知识匹配结果（engine_match 的 JSON 输出） */
export interface EngineResult {
  hit: boolean;
  knowledge_gap: boolean;
  id?: string;
  title?: string;
  category?: string;
  severity?: string;
  ktype?: string;
  root_cause?: string;
  rec_approach?: string;
  forbid?: string[];
  stage_context?: string[];
  auto_draft?: string;
  suggestion?: string;
}

/** np_knowledge.py validate 命令返回的知识库一致性校验结果 */
export interface ValidateResult {
  pass: boolean;
  summary: string;
  errors: string[];
}

/** 从 stdout 中提取引擎 JSON：找到首个以 "{" 开头的行起，拼回剩余行后解析。
 *
 * engine 输出为 JSON（含 --trace 时前面还有 [trace] 前缀行），
 * 兼容单行与 indent=2 多行两种打印方式。
 */
function parseEngineResult(stdout: string): EngineResult {
  const lines = stdout.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trimStart().startsWith("{"));
  if (start === -1) {
    throw new Error(`[kb-engine] engine 输出中未找到 JSON：${stdout.slice(0, 500)}`);
  }
  const text = lines.slice(start).join("\n");
  try {
    return JSON.parse(text) as EngineResult;
  } catch (err) {
    throw new Error(`[kb-engine] engine JSON 解析失败：${String(err)}；原文：${text.slice(0, 500)}`);
  }
}

/** 解析 validate 输出：PASS 汇总行 / FAIL 汇总行 + 双空格缩进的错误行 */
function parseValidateResult(stdout: string): ValidateResult {
  const lines = stdout.split(/\r?\n/);
  const passLine = lines.find((l) => l.includes("KNOWLEDGE_VALIDATE: PASS"));
  if (passLine) {
    return { pass: true, summary: passLine.trim(), errors: [] };
  }
  const failLine = lines.find((l) => l.includes("KNOWLEDGE_VALIDATE: FAIL"));
  if (failLine) {
    const errors = lines
      .filter((l) => /^ {2}/.test(l))
      .map((l) => l.replace(/^ {2}/, ""));
    return { pass: false, summary: failLine.trim(), errors };
  }
  throw new Error(`[kb-engine] validate 输出无法识别：${stdout.slice(0, 500)}`);
}

export function createKbEnginePlugin(): CapabilityPlugin {
  return {
    name: "kb-engine",
    def: {
      service: "kb.engine",
      methods: ["match", "validate"],
    },
    panel: {
      title: "知识引擎",
      description: "按症状匹配历史经验并校验知识库一致性",
      kind: "summary",
    },
    provider: {
      async match(symptom: string, opts?: { trace?: boolean }): Promise<EngineResult> {
        const args = ["engine", symptom, ...(opts?.trace ? ["--trace"] : [])];
        const result = await npKnowledge(args);
        if (result.exitCode !== 0) {
          throw new Error(
            `[kb-engine] np_knowledge.py engine 失败 (exit=${result.exitCode})：${result.stderr || result.stdout}`,
          );
        }
        return parseEngineResult(result.stdout);
      },

      async validate(): Promise<ValidateResult> {
        const result = await npKnowledge(["validate"]);
        if (result.exitCode !== 0 && result.error) {
          // 进程级失败（如 Python 缺失/超时）才抛错；validate 语义上的 FAIL 由解析层返回 pass=false
          throw new Error(`[kb-engine] np_knowledge.py validate 失败：${result.error}`);
        }
        return parseValidateResult(result.stdout);
      },
    } as Provider,
  };
}

export default createKbEnginePlugin;
