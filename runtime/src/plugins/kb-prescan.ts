import { npKnowledge } from "../bridge.ts";
import type { CapabilityPlugin } from "../capabilities/types.ts";

/** 单条预扫描命中：命中的规则、原文 pattern、相对文件路径、命中次数与关联知识条目 */
export interface PrescanHit {
  rule: string;
  pattern: string;
  file: string;
  count: number;
  kb_ref?: string;
  solution_hint?: string;
  auto_generated: boolean;
}

/** 预扫描结果：命中列表 + 命中总数 */
export interface PrescanResult {
  hits: PrescanHit[];
  total: number;
}

/** 能力插件 "kb-prescan"：对 .tex/.md 目录做风险预扫描（默认只读，不写回命中计数）。 */
export function createKbPrescanPlugin(): CapabilityPlugin {
  return {
    name: "kb-prescan",
    def: { service: "kb.prescan", methods: ["scan"] },
    panel: {
      title: "知识预扫",
      description: "对稿件目录做风险规则预扫描",
      kind: "summary",
    },
    provider: {
      async scan(...params: unknown[]): Promise<PrescanResult> {
        const [srcDir, opts] = params as [string, { noWriteback?: boolean } | undefined];
        // 默认 --no-writeback 只读；仅当显式 noWriteback===false 时允许写回命中计数
        const args = [
          "prescan",
          srcDir,
          "--json",
          ...(opts?.noWriteback === false ? [] : ["--no-writeback"]),
        ];
        const res = await npKnowledge(args);
        if (res.exitCode !== 0) {
          throw new Error(res.stderr || res.stdout || `prescan failed (exit ${res.exitCode})`);
        }
        return JSON.parse(res.stdout) as PrescanResult;
      },
    },
  };
}
