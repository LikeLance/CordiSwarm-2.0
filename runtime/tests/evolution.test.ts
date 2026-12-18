/** src/swarm/evolution.ts（Evolution）单元测试。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SwarmStore } from "../src/swarm/store.ts";
import { Evolution } from "../src/swarm/evolution.ts";
import { nowIso } from "../src/shared/ids.ts";
import type { Outcome } from "../src/swarm/types.ts";

function makeOutcome(
  goal: string,
  verdict: Outcome["verdict"],
  createdAt: string,
  score = 0.9,
): Outcome {
  return {
    id: `o-${goal}`,
    teamId: "t1",
    goal,
    verdict,
    score,
    summary: `summary ${goal}`,
    createdAt,
  };
}

describe("Evolution", () => {
  let dir: string;
  let store: SwarmStore;
  let evo: Evolution;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cordis-evo-"));
    store = new SwarmStore(dir);
    evo = new Evolution(store);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("空 store：digest().goals=[]；readAll 的 digest.goals 与 lessons 为空", () => {
    const d = evo.digest();
    expect(d.goals).toEqual([]);

    const all = evo.readAll();
    expect(all.digest.goals).toEqual([]);
    expect(all.lessons).toEqual([]);
  });

  it("recordOutcome(approved,A)+recordOutcome(invalidated,B) → digest 聚合并统计 recent", () => {
    const createdAt = nowIso();
    evo.recordOutcome(makeOutcome("A", "approved", createdAt));
    evo.recordOutcome(makeOutcome("B", "invalidated", createdAt, 0.4));

    const d = evo.digest();
    expect(d.goals).toHaveLength(2);

    const goalA = d.goals.find((g) => g.goal === "A");
    const goalB = d.goals.find((g) => g.goal === "B");
    expect(goalA).toBeDefined();
    expect(goalB).toBeDefined();

    expect(goalA!.approved).toBe(1);
    expect(goalA!.recent).toBeGreaterThanOrEqual(1);

    expect(goalB!.invalidated).toBe(1);
    expect(goalB!.recent).toBeGreaterThanOrEqual(1);

    expect(Number.isFinite(goalA!.avgScore)).toBe(true);
    expect(Number.isFinite(goalB!.avgScore)).toBe(true);
  });

  it("lessons() 仅对 invalidated 生成为 1 条且幂等去重", () => {
    const createdAt = nowIso();
    evo.recordOutcome(makeOutcome("A", "approved", createdAt));
    evo.recordOutcome(makeOutcome("B", "invalidated", createdAt, 0.4));

    const once = evo.lessons();
    expect(once).toHaveLength(1);
    expect(once[0]).toContain("invalidated");
    // 已存在不重复追加
    expect(evo.lessons()).toHaveLength(1);
  });

  it("writeDigest 可经 readDigest 读回且 generatedAt 非空", () => {
    const d = evo.digest();
    expect(d.generatedAt.length).toBeGreaterThan(0);

    const back = store.readDigest();
    expect(back).not.toBeNull();
    expect(back!.generatedAt.length).toBeGreaterThan(0);
    expect(back!.goals.length).toBeGreaterThanOrEqual(0);
  });
});
