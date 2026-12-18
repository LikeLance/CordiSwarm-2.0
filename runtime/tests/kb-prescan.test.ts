/** plugins/kb-prescan.ts 测试：临时目录扫描命中规则、--no-writeback 不污染 hit_count、非法目录报错。 */

import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { createKbPrescanPlugin } from "../src/plugins/kb-prescan.ts";
import type { PrescanResult } from "../src/plugins/kb-prescan.ts";

const plugin = createKbPrescanPlugin();
const rulesPath = path.join(loadConfig().knowledgeDir, "graph", "pre-scan-rules.json");

async function readRuleHitCount(ruleId: string): Promise<number> {
  const raw = JSON.parse(await readFile(rulesPath, "utf-8")) as { rules: Array<{ id: string; hit_count: number }> };
  const rule = raw.rules.find((r) => r.id === ruleId);
  if (!rule) throw new Error(`rule not found: ${ruleId}`);
  return rule.hit_count;
}

describe("kb-prescan.scan", () => {
  it("含 TODO 的临时目录命中 R-CONSISTENCY-001 且 total 与 hits 一致", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "kb-prescan-"));
    try {
      await writeFile(path.join(dir, "sample.md"), "该节仍未完成，见 TODO 占位。\n", "utf-8");

      const result = (await plugin.provider.scan(dir, { noWriteback: true })) as PrescanResult;

      expect(result.total).toBe(result.hits.length);
      const hit = result.hits.find((h) => h.rule === "R-CONSISTENCY-001");
      expect(hit).toBeDefined();
      expect(hit!.file).toBe("sample.md");
      expect(hit!.count).toBeGreaterThanOrEqual(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("scan 前后 pre-scan-rules.json 的 hit_count 保持不变（--no-writeback）", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "kb-prescan-nb-"));
    try {
      await writeFile(path.join(dir, "sample.md"), "TODO: 待补全\n", "utf-8");
      const before = await readRuleHitCount("R-CONSISTENCY-001");

      await plugin.provider.scan(dir, { noWriteback: true });

      const after = await readRuleHitCount("R-CONSISTENCY-001");
      expect(after).toBe(before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("扫描不存在的目录 rejects 且错误含 not a directory", async () => {
    const missing = path.join(os.tmpdir(), "kb-prescan-missing-" + Date.now());
    await expect(plugin.provider.scan(missing, { noWriteback: true })).rejects.toThrow(/not a directory/);
  });
});
