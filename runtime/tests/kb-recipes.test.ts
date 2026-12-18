/** plugins/kb-recipes.ts 测试：正向配方检索命中与无关查询空结果。 */

import { describe, expect, it } from "vitest";
import { createKbRecipesPlugin } from "../src/plugins/kb-recipes.ts";
import type { RecipeHit } from "../src/plugins/kb-recipes.ts";

const plugin = createKbRecipesPlugin();

describe("kb-recipes.search", () => {
  it('search("bootstrap ci 医学影像分类", {stage:"validation"}) 首项为 R001 且分数合理', async () => {
    const results = (await plugin.provider.search("bootstrap ci 医学影像分类", {
      stage: "validation",
    })) as RecipeHit[];

    expect(results.length).toBeGreaterThan(0);
    expect(results[0].id).toBe("R001");
    expect(results[0].score).toBeGreaterThanOrEqual(0.4);
  });

  it("无关查询返回空数组", async () => {
    const results = (await plugin.provider.search("zzzzqqqq 无意义词")) as RecipeHit[];
    expect(results).toEqual([]);
  });
});
