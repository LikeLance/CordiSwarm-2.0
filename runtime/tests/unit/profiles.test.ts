import { describe, expect, it } from "vitest";
import { auditForbidden } from "../../src/distributed/determinism.ts";
import {
  BUILTIN_PROFILES,
  buildTeam,
  profileCoverage,
  teamOutcomeDigest,
  type AgentProfile,
} from "../../src/distributed/profiles.ts";

describe("内置 profile 覆盖率（R01）", () => {
  it("内置 ≥4 份 profile", () => {
    expect(BUILTIN_PROFILES.length).toBeGreaterThanOrEqual(4);
  });

  it("覆盖 ≥3 类人设", () => {
    const personas = new Set(BUILTIN_PROFILES.map((p) => p.persona));
    expect(personas.size).toBeGreaterThanOrEqual(3);
  });

  it("覆盖 ≥3 组互异工具集", () => {
    const coverage = profileCoverage([...BUILTIN_PROFILES]);
    expect(coverage.toolsetCount).toBeGreaterThanOrEqual(3);
  });

  it("每份 profile 的工具集非空且策略非空", () => {
    for (const p of BUILTIN_PROFILES) {
      expect(p.tools.length).toBeGreaterThan(0);
      expect(p.policy.length).toBeGreaterThan(0);
    }
  });
});

describe("buildTeam（R01 逐 agent 断言）", () => {
  it("成员数量与 profile 数量一致，且逐项展开 persona/tools/policy", () => {
    const team = buildTeam([...BUILTIN_PROFILES], 20260901);
    expect(team).toHaveLength(BUILTIN_PROFILES.length);
    for (const m of team) {
      // persona 可重复（如两个「执行者」），按 persona+tools+policy 全匹配定位来源 profile
      const matched = BUILTIN_PROFILES.some(
        (p) => p.persona === m.persona && p.tools.join(",") === m.tools.join(",") && p.policy === m.policy,
      );
      expect(matched).toBe(true);
    }
  });

  it("节点 id 形如 n0…n(k-1) 且角色由 persona 映射", () => {
    const team = buildTeam([...BUILTIN_PROFILES], 20260902);
    team.forEach((m, i) => expect(m.id).toBe(`n${i}`));
    const explorer = team.find((m) => m.persona === "探索者");
    const validator = team.find((m) => m.persona === "验证者");
    const aggregator = team.find((m) => m.persona === "聚合者");
    expect(explorer?.role).toBe("explorer");
    expect(validator?.role).toBe("validator");
    expect(aggregator?.role).toBe("aggregator");
  });

  it("同 (profile 组合, seed) 两次运行 outcome 哈希相同", () => {
    const run = (seed: number): string =>
      teamOutcomeDigest(buildTeam([...BUILTIN_PROFILES], seed));
    expect(run(20260903)).toBe(run(20260903));
    expect(run(20260903)).toBe(run(20260903)); // 幂等复现
  });

  it("不同 seed 只改变排序，成员集合不变（确定性打散）", () => {
    const teamA = buildTeam([...BUILTIN_PROFILES], 20260904);
    const teamB = buildTeam([...BUILTIN_PROFILES], 20260905);
    const idsA = teamA.map((m) => `${m.persona}:${m.tools.join(",")}`).sort();
    const idsB = teamB.map((m) => `${m.persona}:${m.tools.join(",")}`).sort();
    expect(idsA).toEqual(idsB);
  });

  it("buildTeam 不触碰真实时钟与全局随机源（确定性纪律）", () => {
    const audit = auditForbidden(() => {
      buildTeam([...BUILTIN_PROFILES], 20260906);
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });
});

describe("buildTeam 参数校验", () => {
  it("空 profile 列表抛中文错误", () => {
    expect(() => buildTeam([], 1)).toThrow(/非空 AgentProfile/);
  });

  it("重复 profile id 抛中文错误", () => {
    const dup: AgentProfile[] = [
      { id: "a", persona: "探索者", tools: ["x"], policy: "p" },
      { id: "a", persona: "执行者", tools: ["y"], policy: "q" },
    ];
    expect(() => buildTeam(dup, 1)).toThrow(/id 互不重复/);
  });

  it("非法 seed 抛中文错误", () => {
    expect(() => buildTeam([...BUILTIN_PROFILES], -1)).toThrow(/seed/);
  });

  it("缺 persona / tools / policy 字段时抛中文错误", () => {
    const bad: AgentProfile[] = [{ id: "a", persona: "", tools: ["x"], policy: "p" }];
    expect(() => buildTeam(bad, 1)).toThrow(/persona/);
    const bad2: AgentProfile[] = [{ id: "a", persona: "探索者", tools: [], policy: "p" }];
    expect(() => buildTeam(bad2, 1)).toThrow(/tools/);
  });

  it("未知 persona 映射为 worker", () => {
    const team = buildTeam([
      { id: "known", persona: "探索者", tools: ["search"], policy: "p" },
      { id: "future", persona: "新角色", tools: ["future"], policy: "q" },
    ], 1);
    expect(team.find((m) => m.persona === "新角色")?.role).toBe("worker");
  });
});
