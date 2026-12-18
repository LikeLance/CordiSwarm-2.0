/** M3 测试组 C：SwarmCoordinator 集成测试。
 *
 * 强制 DeterministicBrain（即便用户环境已设 DEEPSEEK_API_KEY 也不参与），
 * 使用独立临时 storeDir 隔离持久化。
 */

import { describe, beforeEach, afterEach, it, expect } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SwarmCoordinator } from "../src/swarm/coordinator.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import { DeterministicBrain } from "../src/swarm/brain.ts";
import { loadConfig } from "../src/config.ts";
import { buildTasks } from "../src/swarm/team.ts";
import type { TeamRunSummary } from "../src/swarm/types.ts";

describe("SwarmCoordinator 集成", () => {
  let tmp: string;
  let store: SwarmStore;
  let coordinator: SwarmCoordinator;

  beforeEach(() => {
    tmp = mkdtempSync(path.join(tmpdir(), "team-c-"));
    store = new SwarmStore(tmp);
    coordinator = new SwarmCoordinator({
      cfg: loadConfig({ storeDir: tmp }),
      store,
      brain: new DeterministicBrain(),
    });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("createTeam 建 3 任务且 roles 映射正确", async () => {
    const { team, tasks } = await coordinator.createTeam(
      "医学影像二分类统计报告验证",
    );

    expect(team.id).toBeTruthy();
    expect(team.status).toBe("created");
    expect(tasks.length).toBe(3);
    expect(tasks.every((t) => t.status === "idle")).toBe(true);

    const roles = ["explorer", "worker", "validator"] as const;
    for (const role of roles) {
      expect(team.roles[role]).toBeTruthy();
      const t = tasks.find((x) => x.role === role);
      expect(t).toBeDefined();
      expect(team.roles[role]).toBe(t!.id);
    }

    const persisted = store.readTeams();
    expect(persisted.some((t) => t.id === team.id)).toBe(true);
    expect(team.intent?.criteria.length).toBeGreaterThan(0);
  });

  it("自定义人类意图随团队进入运行摘要", async () => {
    const { team } = await coordinator.createTeam("自定义目标", {
      intent: {
        objective: "自定义目标",
        criteria: [
          { id: "gate", description: "实验通过质量门", evidenceKey: "gates.pass", required: true },
        ],
        constraints: ["结论可复核"],
        evidenceRequirements: ["experiment.gates"],
      },
    });
    const summary = await coordinator.dispatch(team.id);
    expect(summary.alignment?.objective).toBe("自定义目标");
    expect(summary.alignment?.fits[0]?.evidenceKey).toBe("gates.pass");
  });

  it("dispatch 端到端闭环收敛（approved 或 invalidated 均为合法结局）", async () => {
    const { team } = await coordinator.createTeam(
      "医学影像二分类统计报告验证",
    );
    const s: TeamRunSummary = await coordinator.dispatch(team.id);

    // 闭环必须合法收敛（verdict 由合成实验 AUC 决定，二者均合法）
    expect(["approved", "invalidated"]).toContain(s.verdict);

    // experiment：AUC 落在约定带内、predictions 落盘、verdict 与门禁一致
    expect(s.experiment).toBeDefined();
    const exp = s.experiment!;
    expect(exp.metrics.auc).toBeGreaterThanOrEqual(0.6);
    expect(exp.metrics.auc).toBeLessThanOrEqual(0.95);
    expect(exp.gates.pass).toBe(s.verdict === "approved");
    expect(existsSync(exp.predictions)).toBe(true);

    // attempts：至少 3 条且覆盖三角色
    expect(s.attempts.length).toBeGreaterThanOrEqual(3);
    const attemptRoles = new Set(s.attempts.map((a) => a.role));
    expect(attemptRoles.has("explorer")).toBe(true);
    expect(attemptRoles.has("worker")).toBe(true);
    expect(attemptRoles.has("validator")).toBe(true);

    // tasks：3 个任务均非 idle（explorer=running/worker=awaiting_review/validator 终态）
    expect(s.tasks.filter((t) => t.teamId === team.id).length).toBe(3);
    for (const t of s.tasks) {
      expect(t.status).not.toBe("idle");
    }

    expect(s.digest.goals.length).toBeGreaterThanOrEqual(1);

    // 团队已收敛
    const storedTeam = store.readTeams().find((t) => t.id === team.id);
    expect(storedTeam?.status).toBe("converged");
  });

  it("status() 快照包含该团队", async () => {
    const { team } = await coordinator.createTeam(
      "医学影像二分类统计报告验证",
    );
    await coordinator.dispatch(team.id);

    const st = await coordinator.status();
    expect(st.teams.some((t) => t.id === team.id)).toBe(true);
    expect(st.tasks.length).toBeGreaterThan(0);
    expect(st.attempts.length).toBeGreaterThan(0);
  });

  it("evolution() 返回 outcome 与 digest", async () => {
    const { team } = await coordinator.createTeam(
      "医学影像二分类统计报告验证",
    );
    await coordinator.dispatch(team.id);

    const evo = await coordinator.evolution();
    expect(evo.outcomes.length).toBeGreaterThanOrEqual(1);
    expect(store.readDigest()).not.toBeNull();
  });

  it("dispatch 返回 Goal Mode / 反馈计数并沉淀跨任务经验", async () => {
    const { team } = await coordinator.createTeam(
      "医学影像二分类统计报告验证",
    );
    const s: TeamRunSummary = await coordinator.dispatch(team.id);

    // Goal Mode：语义完成与资源硬限二选一，且与 verdict 一致
    expect(s.goalMode).toBeDefined();
    expect(["complete", "blocked"]).toContain(s.goalMode!.kind);
    if (s.verdict === "approved") expect(s.goalMode!.kind).toBe("complete");
    else expect(s.goalMode!.kind).toBe("blocked");

    // 反馈计数：闭环摘要存在且为数字
    expect(typeof s.feedbackCount).toBe("number");

    // 自省沉淀：无论通过/未通过，至少一条经验可检索
    const experiences = await coordinator.experiences();
    expect(experiences.length).toBeGreaterThanOrEqual(1);
    expect(experiences[0].goal).toBe(team.goal);
  });

  it("dispatch 未知团队抛错", async () => {
    await expect(coordinator.dispatch("team-missing")).rejects.toThrow();
  });

  it("相同 teamId 与目标复现实验 seed；不同 teamId 保持独立", async () => {
    const goal = "验证医学影像分类模型的对比实验";
    const fixedTeamId = "team-repro-fixed";
    const dirs = [
      mkdtempSync(path.join(tmpdir(), "team-repro-a-")),
      mkdtempSync(path.join(tmpdir(), "team-repro-b-")),
      mkdtempSync(path.join(tmpdir(), "team-repro-c-")),
    ];
    try {
      const build = (dir: string, teamId: string) => {
        const store = new SwarmStore(dir);
        const coordinator = new SwarmCoordinator({
          cfg: loadConfig({ storeDir: dir, experimentSamples: 24, bootstrapIterations: 80 }),
          store,
          brain: new DeterministicBrain(),
        });
        const ts = "2026-09-10T00:00:00.000Z";
        const tasks = buildTasks(teamId, goal, ts);
        store.appendTeamAndTasks(
          {
            id: teamId,
            goal,
            status: "created",
            roles: { explorer: tasks[0]!.id, worker: tasks[1]!.id, validator: tasks[2]!.id },
            createdAt: ts,
            updatedAt: ts,
          },
          tasks,
        );
        return { store, coordinator, teamId };
      };

      const a = build(dirs[0], fixedTeamId);
      const b = build(dirs[1], fixedTeamId);
      const c = build(dirs[2], "team-repro-other");
      const [first, second, third] = await Promise.all([
        a.coordinator.dispatch(a.teamId),
        b.coordinator.dispatch(b.teamId),
        c.coordinator.dispatch(c.teamId),
      ]);

      // 相同 teamId + 相同目标：seed 与指标逐位复现
      expect(first.experiment?.metrics).toEqual(second.experiment?.metrics);
      const seedOf = (dir: string): number | undefined =>
        a.store.dir === dir
          ? first.experiment?.id
            ? a.store.readArchive().experiments.find((item) => item.id === first.experiment?.id)?.input?.seed
            : undefined
          : undefined;
      void seedOf;
      const firstSeed = a.store.readArchive().experiments[0]?.input?.seed;
      const secondSeed = b.store.readArchive().experiments[0]?.input?.seed;
      const thirdSeed = c.store.readArchive().experiments[0]?.input?.seed;
      expect(firstSeed).toBe(secondSeed);
      expect(thirdSeed).not.toBe(firstSeed);
      expect(third.experiment?.metrics).toBeDefined();
    } finally {
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    }
  });
});