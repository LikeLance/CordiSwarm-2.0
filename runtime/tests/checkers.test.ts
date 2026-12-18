/** plugins/checkers.ts 测试：np_run.py verify 门禁（不存在路径返回非零 exitCode 且不抛错）。 */

import { describe, expect, it } from "vitest";
import { createCheckersPlugin } from "../src/plugins/checkers.ts";
import type { CheckerResult } from "../src/plugins/checkers.ts";

const plugin = createCheckersPlugin();
const MISSING = "C:\\does-not-exist-proj-xyz";

describe("checkers.checkState", () => {
  it("对不存在的 project 路径返回非零 exitCode 且不抛异常", async () => {
    const result = (await plugin.provider.checkState(MISSING)) as CheckerResult;

    expect(result).toHaveProperty("command");
    expect(result).toHaveProperty("exitCode");
    expect(result).toHaveProperty("stdout");
    expect(result).toHaveProperty("stderr");

    expect(typeof result.command).toBe("string");
    expect(result.exitCode).not.toBe(0);
  });
});

describe("checkers.checkDiscipline", () => {
  it("返回数值 exitCode（含 --strict）", async () => {
    const result = (await plugin.provider.checkDiscipline(MISSING)) as CheckerResult;

    expect(typeof result.exitCode).toBe("number");
    expect(result.exitCode).not.toBe(0);
    expect(result.command).toContain("--strict");
  });
});
