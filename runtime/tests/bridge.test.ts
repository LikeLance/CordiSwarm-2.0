/** bridge.ts 测试：runPython 对 np_knowledge.py 的封装（结构化结果 / 特殊字符 / 不存在脚本 / 超时）。 */

import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { runPython } from "../src/bridge.ts";

describe("bridge.runPython", () => {
  it("调用 np_knowledge.py engine 返回结构化结果且 stdout 可解析 JSON", async () => {
    const res = await runPython("np_knowledge.py", ["engine", "多个假设未校正，直接解读 p 值"]);

    expect(res).toHaveProperty("stdout");
    expect(res).toHaveProperty("stderr");
    expect(res).toHaveProperty("exitCode");
    expect(res).toHaveProperty("error");

    expect(res.exitCode).toBe(0);
    expect(res.error).toBeNull();

    const parsed = JSON.parse(res.stdout) as { hit: boolean; id?: string; rec_approach?: string };
    expect(parsed.hit).toBe(true);
    expect(parsed.id).toBe("NP001");
    expect(parsed.rec_approach).toBeTruthy();
  });

  it("传含特殊字符的参数（shell 元字符）不报错且 error 为 null", async () => {
    const res = await runPython("np_knowledge.py", ["engine", "p<0.05; echo hacked"]);

    expect(res.error).toBeNull();
    expect(res.exitCode).toBe(0);
    expect(res.stdout.length).toBeGreaterThan(0);
  });

  it("调用不存在的脚本返回非零 exitCode", async () => {
    const res = await runPython("no_such_script_xyz.py");

    // python 可执行，脚本不存在 → python 以非零码退出
    expect(res.exitCode).not.toBe(0);
    // 结构化字段齐全
    expect(typeof res.stdout).toBe("string");
    expect(typeof res.stderr).toBe("string");
  });

  it("超过 timeoutMs 后以 ETIMEDOUT 结束", async () => {
    // 在 OS 临时目录写一个 sleep 脚本，用相对 scriptsDir 的相对路径调用
    const dir = await mkdtemp(path.join(os.tmpdir(), "kb-timeout-"));
    const scriptAbs = path.join(dir, "sleep.py");
    await writeFile(scriptAbs, "import time\ntime.sleep(5)\n", "utf-8");
    try {
      const cfg = loadConfig();
      const rel = path.relative(cfg.scriptsDir, scriptAbs);
      const res = await runPython(rel, [], { timeoutMs: 300 });
      expect(res.error).toMatch(/ETIMEDOUT/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
