/** plugins/kb-engine.ts 测试：match 命中/未命中、validate 一致性校验。
 *
 * 注意：engine 对 knowledge_gap 查询会经 cmd_engine 自动写入 knowledge/drafts/ 草稿，
 * 本文件在跑完 match(gap) 后清理新增草稿，保持 knowledge/ 不被测试污染。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { createKbEnginePlugin } from "../src/plugins/kb-engine.ts";
import type { EngineResult, ValidateResult } from "../src/plugins/kb-engine.ts";

const plugin = createKbEnginePlugin();
const draftsDir = path.join(loadConfig().knowledgeDir, "drafts");

async function listDrafts(): Promise<Set<string>> {
  try {
    return new Set(await readdir(draftsDir));
  } catch {
    return new Set();
  }
}

describe("kb-engine.match", () => {
  let before: Set<string>;

  beforeAll(async () => {
    before = await listDrafts();
  });

  afterAll(async () => {
    // 清理 match(gap) 触发引擎自动生成的草稿，恢复 knowledge/drafts 原状
    const after = await listDrafts();
    for (const name of after) {
      if (!before.has(name)) {
        await rm(path.join(draftsDir, name), { force: true });
      }
    }
  });

  it("命中已知知识条目（NP001）且给出修复建议", async () => {
    const result = (await plugin.provider.match("多个假设未校正，直接解读 p 值")) as EngineResult;

    expect(result.hit).toBe(true);
    expect(result.id).toBe("NP001");
    expect(result.knowledge_gap).toBe(false);
    expect(result.rec_approach).toBeTruthy();
  });

  it("无关文本返回 knowledge_gap（hit=false）", async () => {
    const result = (await plugin.provider.match("靐齉齾爩麤龖 灪爨癵籱")) as EngineResult;

    expect(result.hit).toBe(false);
    expect(result.knowledge_gap).toBe(true);
  });
});

describe("kb-engine.validate", () => {
  it("validate 返回 pass=true 且 summary 含 PASS 汇总", async () => {
    const result = (await plugin.provider.validate()) as ValidateResult;

    expect(result.pass).toBe(true);
    expect(result.summary).toContain("KNOWLEDGE_VALIDATE: PASS");
  });
});
