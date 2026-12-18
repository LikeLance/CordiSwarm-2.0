#!/usr/bin/env node
/**
 * cordiswarm CLI 启动器：把参数转发给编译后的 server.js（dist/server.js）。
 *
 * 用法：
 *   cordiswarm run [goal]        # 单次闭环运行报告
 *   cordiswarm bench             # 多目标基准报告（可用 BENCH_ROUNDS 覆盖轮数）
 *   cordiswarm chaos             # 故障注入与恢复矩阵报告
 *   cordiswarm recovery          # 断点恢复矩阵报告
 *   cordiswarm diag              # 诊断矩阵与自进化报告
 *   cordiswarm eval              # 评测、漂移与自优化报告
 *   cordiswarm audit             # 独立审计报告（可用 AUDIT_ROUNDS 覆盖轮数）
 *   cordiswarm e2e [goal]        # 端到端闭环
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverJs = path.join(here, "..", "dist", "server.js");

if (!existsSync(serverJs)) {
  console.error("[cordiswarm] dist/server.js 不存在，请先在 runtime/ 下执行 npm run build");
  process.exit(1);
}

try {
  await import(pathToFileURL(serverJs).href);
} catch (error) {
  console.error("[cordiswarm] 启动失败：" + (error instanceof Error ? error.message : String(error)));
  process.exit(1);
}
