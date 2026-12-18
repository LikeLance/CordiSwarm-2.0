/** Rust 演化调度优化器接入：二进制存在时优先，失败/未构建时回退 TS 实现。
 *
 * 与 TS 实现逐位对拍通过（native/scripts/compare_optimizer.py），
 * 通过 `SWARM_OPTIMIZER_BACKEND=ts` 强制走 TS，`SWARM_OPTIMIZER_BIN` 覆盖二进制路径。
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../config.ts";
import type { LoadInstance, OptimizerOptions, OptimizerResult } from "./optimizer/evolutionary.ts";

function optimizerBinPath(): string | null {
  const envBin = process.env.SWARM_OPTIMIZER_BIN;
  if (envBin) return existsSync(envBin) ? envBin : null;
  const cfg = loadConfig();
  const name = process.platform === "win32" ? "swarm-optimizer.exe" : "swarm-optimizer";
  const bin = path.join(cfg.repoRoot, "native", "target", "release", name);
  return existsSync(bin) ? bin : null;
}

/** 调用 Rust 优化器；不可用/失败返回 null（调用方回退 TS） */
export function tryNativeOptimize(
  instance: LoadInstance,
  opts: Pick<OptimizerOptions, "generations" | "population" | "localWeight" | "globalWeight" | "asyncInterval"> = {},
): OptimizerResult | null {
  if (process.env.SWARM_OPTIMIZER_BACKEND === "ts") return null;
  const bin = optimizerBinPath();
  if (!bin) return null;
  const payload = {
    instance,
    options: {
      population: opts.population ?? 24,
      generations: opts.generations ?? 60,
      localWeight: opts.localWeight ?? 0.4,
      globalWeight: opts.globalWeight ?? 0.6,
      asyncInterval: opts.asyncInterval ?? 8,
    },
  };
  const proc = spawnSync(bin, [], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: 120_000,
  });
  if (proc.status !== 0 || !proc.stdout) {
    console.warn(
      `[native-optimizer] 调用失败（status=${proc.status}），回退 TS 实现：${(proc.stderr ?? "").slice(0, 300)}`,
    );
    return null;
  }
  try {
    return JSON.parse(proc.stdout) as OptimizerResult;
  } catch (err) {
    console.warn(`[native-optimizer] 输出解析失败，回退 TS 实现：${String(err)}`);
    return null;
  }
}
