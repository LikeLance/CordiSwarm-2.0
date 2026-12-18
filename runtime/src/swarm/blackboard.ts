import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../config.ts";
import type { SwarmStore } from "./store.ts";
import type { Attempt, BlackboardSnapshot, Task } from "./types.ts";

/**
 * M3 Task 5 黑板快照：汇聚知识侧(只读文件系统)与状态侧(store)。
 *
 * 知识侧不调用 Python，仅按目录/文件约定统计条目数、原则数、配方数；
 * 相关文件缺失时按 0 处理，不抛错。
 */
export async function gatherBlackboard(opts: {
  knowledgeDir?: string;
  store: SwarmStore;
  tasks?: Task[];
  attempts?: Attempt[];
}): Promise<BlackboardSnapshot> {
  const knowledgeDir = opts.knowledgeDir ?? loadConfig().knowledgeDir;
  const graphDir = path.join(knowledgeDir, "graph");
  const recipesDir = path.join(knowledgeDir, "recipes");

  let entryCount = 0;
  let principles = 0;
  let recipes = 0;

  if (existsSync(graphDir)) {
    try {
      entryCount = readdirSync(graphDir).filter((f) => /^NP.*\.json$/i.test(f)).length;
    } catch {
      // 目录读取失败按 0 处理
    }
    try {
      const p = path.join(graphDir, "principles.json");
      if (existsSync(p)) {
        const data = JSON.parse(readFileSync(p, "utf8")) as { principles?: unknown };
        if (Array.isArray(data?.principles)) principles = data.principles.length;
      }
    } catch {
      // 解析失败按 0 处理
    }
  }

  if (existsSync(recipesDir)) {
    try {
      recipes = readdirSync(recipesDir).filter((f) => /^R.*\.json$/i.test(f)).length;
    } catch {
      // 目录读取失败按 0 处理
    }
  }

  const tasks = opts.tasks ?? opts.store.readTasks();
  const attempts = opts.attempts ?? opts.store.readAttempts();
  const recentEvents = opts.store
    .readEvents(20)
    .map((e) => (typeof e.type === "string" ? e.type : JSON.stringify(e)));

  const snapshot: BlackboardSnapshot = {
    knowledge: { entryCount, principles, recipes },
    tasks,
    attempts,
    recentEvents,
  };
  return snapshot;
}