/**
 * 调度优化器 golden 输出工具（对拍用，Node ≥22 直跑、type stripping）：
 * 从 stdin 读取 { instance, options }，以 TS 实现跑 optimizer，
 * 输出与 native/swarm-optimizer 相同契约的 JSON（同 seed 应逐位一致）。
 *
 * 用法：node native/scripts/optimizer-golden.mjs < instance.json > out.json
 */
import { readFileSync } from "node:fs";
import { SwarmSchedulerOptimizer } from "../../runtime/src/distributed/optimizer/evolutionary.ts";

const input = JSON.parse(readFileSync(0, "utf8"));

const o = input.options ?? {};
const optimizer = new SwarmSchedulerOptimizer({
  instance: input.instance,
  seed: input.instance.seed,
  population: o.population,
  generations: o.generations,
  localWeight: o.localWeight,
  globalWeight: o.globalWeight,
  asyncInterval: o.asyncInterval,
});

const result = optimizer.optimize();
console.log(JSON.stringify(result, null, 2));
