/** swarm/experience.ts 单元测试：校验 / 去重 / 沉淀 / 检索。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SwarmStore } from "../src/swarm/store.ts";
import {
  ExperienceStore,
  validateExperience,
  dedupExperience,
  reflectFromRun,
} from "../src/swarm/experience.ts";
import type { Experience } from "../src/swarm/types.ts";

function makeExp(partial: Partial<Experience> = {}): Experience {
  return {
    id: "e1",
    goal: "医学影像二分类",
    verdict: "approved",
    score: 0.9,
    reflection: "门禁通过",
    tags: ["approved", "harness"],
    createdAt: "2026-01-01T00:00:00.000Z",
    ...partial,
  };
}

describe("validateExperience", () => {
  it("合法经验通过", () => {
    expect(validateExperience(makeExp()).ok).toBe(true);
  });

  it("空 reflection / 非法 verdict 拒绝", () => {
    const r = validateExperience(makeExp({ reflection: "  " }));
    expect(r.ok).toBe(false);
    expect(r.reasons.some((x) => x.includes("reflection"))).toBe(true);

    const v = validateExperience(makeExp({ verdict: "weird" as Experience["verdict"] }));
    expect(v.ok).toBe(false);
  });
});

describe("dedupExperience", () => {
  it("同 (goal,verdict,reflection) 判定重复", () => {
    const existing = [makeExp()];
    const candidate = makeExp({ id: "e2", goal: "医学影像二分类", verdict: "approved", reflection: "门禁通过" });
    expect(dedupExperience(existing, candidate)).toBeNull();
  });

  it("同 outcomeId 判定重复", () => {
    const existing = [makeExp({ outcomeId: "o1" })];
    const candidate = makeExp({ id: "e2", outcomeId: "o1", reflection: "不同" });
    expect(dedupExperience(existing, candidate)).toBeNull();
  });

  it("不同经验可保留", () => {
    const existing = [makeExp()];
    const candidate = makeExp({ id: "e2", reflection: "不同" });
    expect(dedupExperience(existing, candidate)).toBe(candidate);
  });
});

describe("ExperienceStore", () => {
  let dir: string;
  let store: SwarmStore;
  let expStore: ExperienceStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cordis-exp-"));
    store = new SwarmStore(dir);
    expStore = new ExperienceStore(store);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("recordFromRun 沉淀一条经验并可由 list 读回", () => {
    const e = expStore.recordFromRun({
      goal: "g1",
      teamId: "t1",
      verdict: "approved",
      score: 0.9,
      summary: "summary",
      experimentId: "e1",
    });
    expect(e).not.toBeNull();
    const all = expStore.list();
    expect(all).toHaveLength(1);
    expect(all[0].goal).toBe("g1");
  });

  it("重复经验不重复落库", () => {
    expStore.recordFromRun({ goal: "g1", verdict: "approved", score: 0.9, summary: "s" });
    expStore.recordFromRun({ goal: "g1", verdict: "approved", score: 0.9, summary: "s" });
    expect(expStore.list()).toHaveLength(1);
  });

  it("retrieve 按 query 命中 top-k", () => {
    expStore.recordFromRun({
      goal: "医学影像二分类",
      verdict: "approved",
      score: 0.9,
      summary: "AUC 通过门禁",
      tags: ["auc"],
    });
    expStore.recordFromRun({
      goal: "自然语言生成",
      verdict: "invalidated",
      score: 0.3,
      summary: "BLEU 未通过",
      tags: ["nlp"],
    });
    const hits = expStore.retrieve("影像 分类", 3);
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0].goal).toContain("影像");
  });
});

describe("reflectFromRun", () => {
  it("生成合法经验（含 id/createdAt）", () => {
    const e = reflectFromRun({
      goal: "g",
      teamId: "t",
      verdict: "approved",
      score: 0.8,
      summary: "ok",
      experimentId: "x",
      tags: ["z"],
    });
    expect(e.id).toBeTruthy();
    expect(e.createdAt).toBeTruthy();
    expect(validateExperience(e).ok).toBe(true);
  });
});
