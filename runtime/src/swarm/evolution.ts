import type { SwarmStore } from "./store.ts";
import type { Digest, Outcome } from "./types.ts";
import { nowIso } from "../shared/ids.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** 教训条目中 goal / summary 的截断长度 */
const GOAL_MAX_LEN = 40;
const SUMMARY_MAX_LEN = 60;
/** recent 统计窗口(天) */
const RECENT_DAYS = 7;

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) : s;
}

/** 判断 createdAt(YYYY-MM-DD...)是否早于 n 天前（不含当天窗口【n 天】） */
function olderThanDays(createdAt: string, days: number, now: Date): boolean {
  const datePart = createdAt.slice(0, 10);
  const y = Number(datePart.slice(0, 4));
  const m = Number(datePart.slice(5, 7)) - 1;
  const d = Number(datePart.slice(8, 10));
  if (Number.isNaN(y) || Number.isNaN(m) || Number.isNaN(d)) return false;
  const created = new Date(y, m, d).getTime();
  const cutoff = now.getTime() - days * DAY_MS;
  // 早于窗口起点即视为过期
  return created < cutoff;
}

/**
 * M3 Task 5 进化记忆：基于结果(outcome)汇出摘要(digest)与教训(lessons)。
 * 时间衰减体现在 digest 的 recent 字段（仅统计 7 天内），
 * 便于按目标创建时间倒序展示，供蜂群后续决策参考。
 */
export class Evolution {
  private readonly store: SwarmStore;

  constructor(store: SwarmStore) {
    this.store = store;
  }

  /** 落库一条最终结果（事件说明由 coordinator 负责追加，此处仅落库） */
  recordOutcome(o: Outcome): void {
    this.store.appendOutcome(o);
  }

  /** 读取全部 outcomes → 按 goal 聚合，按创建时间倒序，写回 digest.json */
  digest(): Digest {
    const outcomes = this.store.readOutcomes();
    const generatedAt = nowIso();

    const groups = new Map<string, Outcome[]>();
    for (const o of outcomes) {
      const g = groups.get(o.goal) ?? [];
      g.push(o);
      groups.set(o.goal, g);
    }

    const now = new Date();
    const rows: Array<Digest["goals"][number] & { latest: string }> = [];
    for (const [goal, list] of groups) {
      let approved = 0;
      let invalidated = 0;
      let recent = 0;
      let scoreSum = 0;
      let latest = "";
      for (const o of list) {
        if (o.verdict === "approved") approved++;
        else if (o.verdict === "invalidated") invalidated++;
        scoreSum += o.score;
        if (o.createdAt > latest) latest = o.createdAt;
        if (!olderThanDays(o.createdAt, RECENT_DAYS, now)) recent++;
      }
      const avgScore =
        list.length > 0 ? Number((scoreSum / list.length).toFixed(4)) : 0;
      rows.push({
        goal,
        outcomes: list.length,
        approved,
        invalidated,
        recent,
        avgScore,
        latest,
      });
    }

    rows.sort((a, b) => (b.latest < a.latest ? -1 : b.latest > a.latest ? 1 : 0));

    const digest: Digest = {
      generatedAt,
      goals: rows.map(({ latest: _latest, ...rest }) => ({ ...rest })),
    };
    this.store.writeDigest(digest);
    return digest;
  }

  /**
   * 生成教训条目并追加到 lessons.md（已有相同行不重复写）。
   * 仅针对 verdict ∈ {invalidated, partial} 的结果生成条目。
   */
  lessons(): string[] {
    const outcomes = this.store.readOutcomes();
    const existing = new Set(this.store.readLessons());

    const lines = outcomes
      .filter((o) => o.verdict === "invalidated" || o.verdict === "partial")
      .map((o) => {
        const date = o.createdAt.slice(0, 10);
        return `| ${date} | ${truncate(o.goal, GOAL_MAX_LEN)} | ${o.verdict} | ${truncate(o.summary, SUMMARY_MAX_LEN)} |`;
      });

    for (const line of lines) {
      if (existing.has(line)) continue;
      this.store.appendLesson(line);
      existing.add(line);
    }

    return this.store.readLessons();
  }

  /** 读取全部结果、摘要与教训（供 RPC swarm.evolution 使用） */
  readAll(): { outcomes: Outcome[]; digest: Digest; lessons: string[] } {
    return {
      outcomes: this.store.readOutcomes(),
      digest: this.store.readDigest() ?? { generatedAt: "", goals: [] },
      lessons: this.store.readLessons(),
    };
  }
}
