/** 并发回归测试的工作进程：对同一 store 目录重复执行读改写（upsertTask）。
 *
 * 由 tests/store-concurrency.test.ts 以子进程方式拉起，用 node --experimental-strip-types
 * 直接执行 TS，避免额外构建步骤。约定：argv[2]=store 目录，argv[3]=写入次数。
 */

import { SwarmStore } from "../../src/swarm/store.ts";
import type { Task } from "../../src/swarm/types.ts";

const dir = process.argv[2];
const count = Number(process.argv[3] ?? "25");
if (!dir) {
  process.stderr.write("worker: 缺少 store 目录参数\n");
  process.exit(2);
}

function makeTask(id: string): Task {
  return {
    id,
    teamId: "t1",
    role: "worker",
    title: `task-${id}`,
    status: "idle",
    validationRounds: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

const store = new SwarmStore(dir);
const tag = String(process.pid);
for (let i = 0; i < count; i += 1) {
  store.upsertTask(makeTask(`w-${tag}-${i}`));
}
process.stdout.write(String(count));
