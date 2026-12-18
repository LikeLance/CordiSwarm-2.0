/** plugins/kb-principles.ts 测试：list() 结构与 phaseDFilter 的 forbidden-pattern 折叠判定。 */

import { describe, expect, it } from "vitest";
import { createKbPrinciplesPlugin } from "../src/plugins/kb-principles.ts";
import type { Principle } from "../src/plugins/kb-principles.ts";

const plugin = createKbPrinciplesPlugin();

describe("kb-principles.list", () => {
  it("返回至少 10 条原则，每条含完整字段", () => {
    const { principles, error } = plugin.provider.list() as { principles: Principle[]; error?: string };

    expect(error).toBeUndefined();
    expect(principles.length).toBeGreaterThanOrEqual(10);
    for (const p of principles) {
      expect(typeof p.id).toBe("string");
      expect(typeof p.name).toBe("string");
      expect(typeof p.level).toBe("string");
      expect(typeof p.statement).toBe("string");
      expect(Array.isArray(p.forbidden_patterns)).toBe(true);
    }
  });
});

describe("kb-principles.phaseDFilter", () => {
  it('forbidden 文本命中原则（"p < 0.05 逐假设解读" 触发 P-STAT-001）', () => {
    const rejected = plugin.provider.phaseDFilter(["p < 0.05 逐假设解读"]);
    expect(rejected).toBe(true);
  });

  it("无关文本不触发任何原则", () => {
    const rejected = plugin.provider.phaseDFilter(["完全无关的内容 zzz"]);
    expect(rejected).toBe(false);
  });
});
