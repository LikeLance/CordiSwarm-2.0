/** 确定性回归集成测试（T18，R36/M10）：黄金哈希比对 + 冻结检查。
 *
 * - 黄金文件 tests/golden/event-digest.json：GOLDEN_UPDATE=1 时显式更新，
 *   否则逐条目比对（任何事件序列变化都会触发 diff）；
 * - 冻结检查（R03）：计算黄金摘要全程不得触碰 Date.now / Math.random。
 */

import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { auditForbidden } from "../../src/distributed/determinism.ts";
import {
  computeGoldenEntries,
  defaultGoldenFilePath,
  writeGoldenFile,
  type GoldenEntry,
} from "../golden/golden-digest.ts";

describe("确定性回归（R36/M10）", () => {
  it("黄金哈希回归：三场景摘要与 golden 文件一致", () => {
    const entries = computeGoldenEntries();
    const file = defaultGoldenFilePath();
    if (!existsSync(file)) {
      // 黄金文件缺失：显式初始化（等价于 GOLDEN_UPDATE=1）
      writeGoldenFile(file);
      return;
    }

    if (process.env.GOLDEN_UPDATE === "1") {
      // 显式更新入口（GOLDEN_UPDATE=1 npm run golden）
      writeGoldenFile(file);
      return;
    }

    const golden = JSON.parse(readFileSync(file, "utf8")) as { entries: GoldenEntry[] };
    const byName = new Map(golden.entries.map((e) => [e.name, e.digest]));
    expect(byName.size).toBeGreaterThanOrEqual(3);
    for (const e of entries) {
      expect(byName.get(e.name), `黄金条目 ${e.name} 回归（若为有意变更，请 GOLDEN_UPDATE=1 npm run golden 更新）`).toBe(e.digest);
    }
  });

  it("冻结检查：黄金摘要计算全程不触碰真实时钟 / 全局随机源（R03）", () => {
    const audit = auditForbidden(() => {
      computeGoldenEntries();
    });
    expect(audit.dateNowCalls, "Date.now 被调用").toBe(0);
    expect(audit.mathRandomCalls, "Math.random 被调用").toBe(0);
  });

  it("黄金摘要确定性：同 seed 两次计算逐位一致", () => {
    const a = computeGoldenEntries();
    const b = computeGoldenEntries();
    expect(a).toEqual(b);
  });
});
