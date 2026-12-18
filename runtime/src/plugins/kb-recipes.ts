import { npKnowledge } from "../bridge.ts";
import type { CapabilityPlugin } from "../capabilities/types.ts";

/** 单条配方检索命中：相似度分数与配方骨架信息 */
export interface RecipeHit {
  score: number;
  id: string;
  title: string;
  stage: string;
  topics: string[];
  metrics: string[];
  adapted: boolean;
  path: string;
}

/** 能力插件 "kb-recipes"：正向配方检索（deep-mine，从成功案例找最相似骨架）。 */
export function createKbRecipesPlugin(): CapabilityPlugin {
  return {
    name: "kb-recipes",
    def: { service: "kb.recipes", methods: ["search"] },
    panel: {
      title: "配方检索",
      description: "从成功案例检索最相似的配方骨架",
      kind: "summary",
    },
    provider: {
      async search(...params: unknown[]): Promise<RecipeHit[]> {
        const [query, opts] = params as [
          string,
          { stage?: string; metrics?: string; top?: number } | undefined,
        ];
        const args = [
          "recipe-search",
          query,
          "--json",
          ...(opts?.stage ? ["--stage", opts.stage] : []),
          ...(opts?.metrics ? ["--metrics", opts.metrics] : []),
          ...(opts?.top ? ["--top", String(opts.top)] : []),
        ];
        const res = await npKnowledge(args);
        const trimmed = res.stdout.trim();
        if (!trimmed) return [];
        try {
          return JSON.parse(trimmed) as RecipeHit[];
        } catch {
          // 无相似配方等非 JSON 文案 → 空结果，不抛错
          return [];
        }
      },
    },
  };
}
