/** swarm/goal-mode.ts 单元测试：语义完成 / 资源硬限 / 继续。 */

import { describe, expect, it } from "vitest";
import { evaluateGoalMode } from "../src/swarm/goal-mode.ts";

describe("evaluateGoalMode", () => {
  it("approved → complete（语义完成）", () => {
    const d = evaluateGoalMode({
      status: "approved",
      score: 0.9,
      rounds: 1,
      roundsMax: 2,
      scoreThreshold: 0.6,
    });
    expect(d.kind).toBe("complete");
    expect(d.semanticCompletion).toBe(true);
    expect(d.hardLimitReached).toBe(false);
  });

  it("needs_revision 且未达硬限 → continue", () => {
    const d = evaluateGoalMode({
      status: "needs_revision",
      score: 0.4,
      rounds: 1,
      roundsMax: 2,
      scoreThreshold: 0.6,
    });
    expect(d.kind).toBe("continue");
    expect(d.semanticCompletion).toBe(false);
    expect(d.hardLimitReached).toBe(false);
  });

  it("invalidated → blocked（hardLimitKind=invalidated）", () => {
    const d = evaluateGoalMode({
      status: "invalidated",
      score: 0.4,
      rounds: 2,
      roundsMax: 2,
      scoreThreshold: 0.6,
    });
    expect(d.kind).toBe("blocked");
    expect(d.hardLimitReached).toBe(true);
    expect(d.hardLimitKind).toBe("invalidated");
  });

  it("needs_revision 且轮次耗尽 → blocked（hardLimitKind=rounds）", () => {
    const d = evaluateGoalMode({
      status: "needs_revision",
      score: 0.4,
      rounds: 2,
      roundsMax: 2,
      scoreThreshold: 0.6,
    });
    expect(d.kind).toBe("blocked");
    expect(d.hardLimitReached).toBe(true);
    expect(d.hardLimitKind).toBe("rounds");
  });
});
