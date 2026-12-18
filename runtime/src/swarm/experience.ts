import { nowIso, shortId } from "../shared/ids.ts";
import type { Experience } from "./types.ts";
import type { SwarmStore } from "./store.ts";

/**
 * 自我反思：
 * 每次闭环结束后从结果(Outcome)提取一条经验(Experience)，做校验/去重后沉淀；
 * 下个任务开始时按目标检索 top-k 经验，注入大脑输入，实现跨任务复用。
 */

/** 校验一条经验是否可沉淀 */
export function validateExperience(exp: Experience): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (typeof exp.id !== "string" || exp.id.length === 0) reasons.push("id 不能为空");
  if (typeof exp.goal !== "string" || exp.goal.length === 0) reasons.push("goal 不能为空");
  if (typeof exp.reflection !== "string" || exp.reflection.trim().length === 0) {
    reasons.push("reflection 不能为空");
  }
  if (!["approved", "invalidated", "partial"].includes(exp.verdict)) {
    reasons.push(`verdict 非法: ${String(exp.verdict)}`);
  }
  if (typeof exp.score !== "number" || !Number.isFinite(exp.score)) {
    reasons.push("score 必须是有限数字");
  }
  if (!Array.isArray(exp.tags)) reasons.push("tags 必须是数组");
  return { ok: reasons.length === 0, reasons };
}

/**
 * 去重判定：与既有经验同 (goal, verdict, reflection) 或同 outcomeId 或同 id 视为重复，
 * 返回 null 表示应跳过。
 */
export function dedupExperience(
  existing: Experience[],
  candidate: Experience,
): Experience | null {
  for (const e of existing) {
    if (e.id === candidate.id) return null;
    if (candidate.outcomeId && e.outcomeId === candidate.outcomeId) return null;
    if (
      e.goal === candidate.goal &&
      e.verdict === candidate.verdict &&
      e.reflection === candidate.reflection
    ) {
      return null;
    }
  }
  return candidate;
}

/** 从一次运行结果构建经验条目 */
export function reflectFromRun(input: {
  goal: string;
  teamId?: string;
  outcomeId?: string;
  verdict: Experience["verdict"];
  score: number;
  summary: string;
  experimentId?: string;
  tags?: string[];
  /** 产生该经验的真实产物。 */
  artifactRefs?: string[];
  intentVersion?: number;
  planVersion?: number;
}): Experience {
  return {
    id: shortId("exp"),
    goal: input.goal,
    teamId: input.teamId,
    outcomeId: input.outcomeId,
    experimentId: input.experimentId,
    verdict: input.verdict,
    score: input.score,
    reflection: input.summary,
    tags: input.tags ?? [],
    createdAt: nowIso(),
    ...(input.artifactRefs === undefined ? {} : { artifactRefs: input.artifactRefs }),
    ...(input.intentVersion === undefined ? {} : { intentVersion: input.intentVersion }),
    ...(input.planVersion === undefined ? {} : { planVersion: input.planVersion }),
  };
}

/** 简单确定性分词（用于检索打分） */
function tokenize(s: string): string[] {
  const lower = s.toLowerCase();
  return Array.from(new Set(lower.split(/[^a-z0-9\u4e00-\u9fff]+/).filter(Boolean)));
}

/**
 * 检索与 query 最相关的 top-k 经验。
 * 打分：goal 命中 2 分、tags 命中 1 分、reflection 命中 1 分、其余文本命中 0.5 分；
 * 同分按 createdAt 降序（最新优先）。无命中时回退到最新 limit 条。
 */
export function retrieveExperiences(
  store: SwarmStore,
  query: string,
  limit = 3,
): Experience[] {
  const all = store.readExperiences();
  if (all.length === 0) return [];

  const tokens = tokenize(query);
  if (tokens.length === 0) {
    return all.slice(-limit).reverse();
  }

  const scored = all
    .map((exp) => {
      let score = 0;
      const goalText = exp.goal.toLowerCase();
      const tagsText = exp.tags.join(" ").toLowerCase();
      const reflectionText = exp.reflection.toLowerCase();
      for (const t of tokens) {
        if (goalText.includes(t)) score += 2;
        if (tagsText.includes(t)) score += 1;
        if (reflectionText.includes(t)) score += 1;
      }
      return { exp, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.exp.createdAt.localeCompare(a.exp.createdAt))
    .map((x) => x.exp)
    .slice(0, limit);

  if (scored.length > 0) return scored;
  // 兜底：无精确命中时按最新返回，避免过于空泛
  return all.slice(-limit).reverse();
}

/** 经验存储：封装 SwarmStore 的 experiences.jsonl 读写 + 校验/去重 */
export class ExperienceStore {
  private readonly store: SwarmStore;

  constructor(store: SwarmStore) {
    this.store = store;
  }

  /** 沉淀一条经验：校验 + 去重，成功返回 true */
  record(exp: Experience): boolean {
    const v = validateExperience(exp);
    if (!v.ok) return false;
    const deduped = dedupExperience(this.store.readExperiences(), exp);
    if (!deduped) return false;
    this.store.appendExperience(deduped);
    return true;
  }

  /** 从一次运行结果沉淀；重复/非法则返回 null */
  recordFromRun(input: Parameters<typeof reflectFromRun>[0]): Experience | null {
    const exp = reflectFromRun(input);
    return this.record(exp) ? exp : null;
  }

  /** 列出全部经验（按落库顺序） */
  list(): Experience[] {
    return this.store.readExperiences();
  }

  /** 按 query 检索 top-k */
  retrieve(query: string, limit = 3): Experience[] {
    return retrieveExperiences(this.store, query, limit);
  }
}

export default ExperienceStore;
