/** 系统 TeX 缺席时的密闭编译器桩：产出结构合法的最小 PDF 与日志，让阶段链在任意主机可复现。 */
import { chmodSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

const STUB_JS = `#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
const tex = process.argv[process.argv.length - 1] || "";
const base = tex.replace(/\\.tex$/i, "");
writeFileSync(base + ".log", "latex stub ok\\n");
const pad = "% pad pad pad pad pad pad pad pad pad pad pad pad pad pad pad pad pad pad pad pad pad pad pad pad pad pad pad pad pad";
const lines = ["%PDF-1.4", "1 0 obj<</Type/Catalog>>endobj", "trailer<</Root 1 0 R>>"];
for (let i = 0; i < 40; i += 1) lines.push(pad);
lines.push("%%EOF", "");
writeFileSync(base + ".pdf", lines.join("\\n"));
process.exit(0);
`;

const STUB_CMD = '@echo off\r\nnode "%~dp0latex-stub.cjs" %*\r\n';

export function latexCommands(dir: string): { latex: string; cjk: string } {
  const available = (cmd: string): boolean => spawnSync(cmd, ["--version"], { encoding: "utf8" }).status === 0;
  if (available("pdflatex") && available("xelatex")) return { latex: "pdflatex", cjk: "xelatex" };
  const script = path.join(dir, "latex-stub.cjs");
  writeFileSync(script, STUB_JS, "utf8");
  if (process.platform === "win32") {
    const wrapper = path.join(dir, "latex-stub.cmd");
    writeFileSync(wrapper, STUB_CMD, "utf8");
    return { latex: wrapper, cjk: wrapper };
  }
  chmodSync(script, 0o755);
  return { latex: script, cjk: script };
}
