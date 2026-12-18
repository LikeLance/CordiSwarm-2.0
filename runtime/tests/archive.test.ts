import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { Evolution } from "../src/swarm/evolution.ts";
import { ExperienceStore } from "../src/swarm/experience.ts";
import { runExperiment } from "../src/swarm/synthetic-experiment.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import { buildTasks } from "../src/swarm/team.ts";
import type { Outcome, Team } from "../src/swarm/types.ts";

describe("SwarmStore.readArchive", () => {
  let dir: string;
  let store: SwarmStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-archive-"));
    store = new SwarmStore(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("读取真实运行产物并核对输入、输出和实验中间文件", async () => {
    const teamId = "team-archive-1";
    const tasks = buildTasks(teamId, "archive goal", "2026-09-04T00:00:00.000Z");
    const team: Team = {
      id: teamId,
      goal: "archive goal",
      status: "converged",
      roles: {
        explorer: tasks[0]!.id,
        worker: tasks[1]!.id,
        validator: tasks[2]!.id,
      },
      createdAt: "2026-09-04T00:00:00.000Z",
      updatedAt: "2026-09-04T00:00:01.000Z",
    };
    const completedTasks = tasks.map((task) => ({ ...task, status: "approved" as const }));
    const outcome: Outcome = {
      id: "out-archive-1",
      teamId,
      goal: team.goal,
      verdict: "approved",
      score: 0.85,
      summary: "真实存档单测结果",
      createdAt: "2026-09-04T00:00:02.000Z",
    };

    store.saveTeams([team]);
    store.saveTasks(completedTasks);
    store.saveAttempts([
      {
        id: "att-archive-1",
        teamId,
        taskId: completedTasks[0]!.id,
        role: "explorer",
        action: "advance",
        summary: "从真实知识目录读取候选方向",
        createdAt: "2026-09-04T00:00:00.500Z",
      },
    ]);
    store.appendEvent({ type: "swarm:team_created", data: { teamId, goal: team.goal }, ts: "2026-09-04T00:00:00.100Z" });
    const experiment = await runExperiment("exp-archive-1", {
      store,
      samples: 24,
      iterations: 80,
      seed: 20260904,
    });
    store.appendEvent({
      type: "swarm:experiment_done",
      data: { teamId, experiment: { id: "exp-archive-1", metrics: experiment.metrics, gates: experiment.gates } },
      ts: "2026-09-04T00:00:01.500Z",
    });
    store.appendOutcome(outcome);
    store.appendExperience({
      id: "exp-memory-archive-1",
      goal: team.goal,
      teamId,
      outcomeId: outcome.id,
      experimentId: "exp-archive-1",
      verdict: outcome.verdict,
      score: outcome.score,
      reflection: outcome.summary,
      tags: ["test"],
      createdAt: "2026-09-04T00:00:02.100Z",
    });
    new Evolution(store).digest();

    const archive = store.readArchive({ knowledgeDir: loadConfig().knowledgeDir, predictionSampleSize: 5 });
    const artifact = archive.experiments.find((item) => item.id === "exp-archive-1");

    expect(archive.integrity.ok).toBe(true);
    expect(archive.teams[0]?.goal).toBe(team.goal);
    expect(archive.tasks.filter((task) => task.teamId === teamId)).toHaveLength(3);
    expect(archive.outcomes[0]?.id).toBe(outcome.id);
    expect(archive.experiences[0]).toMatchObject({ outcomeId: outcome.id, experimentId: "exp-archive-1" });
    expect(artifact?.valid).toBe(true);
    expect(artifact?.metrics).toEqual(experiment.metrics);
    expect(artifact?.gates).toEqual(experiment.gates);
    expect(artifact?.predictionCount).toBe(experiment.metrics.n);
    expect(artifact?.predictionSample).toHaveLength(5);
    expect(artifact?.input).toEqual({ id: "exp-archive-1", samples: 24, iterations: 80, seed: 20260904, aucMin: 0.7, ciLowerMin: 0.6 });
    expect(artifact?.inputPath).toBe("experiments/exp-archive-1/input.json");
    expect(artifact?.metricsPath).toBe("experiments/exp-archive-1/metrics.json");
    expect(artifact?.predictionsPath).toBe("experiments/exp-archive-1/predictions.csv");
    expect(JSON.parse(readFileSync(path.join(dir, "experiments", "exp-archive-1", "input.json"), "utf8"))).toEqual(artifact?.input);
    expect(existsSync(path.join(dir, "experiments", "exp-archive-1", "metrics.json"))).toBe(true);
    expect(readFileSync(path.join(dir, "experiments", "exp-archive-1", "predictions.csv"), "utf8")).toContain("sample_id,pred,true");
  });

  it("预测文件行数或指标被篡改时给出失败完整性结果", async () => {
    await runExperiment("exp-tampered", { store, samples: 12, iterations: 40, seed: 7 });
    const csvPath = path.join(dir, "experiments", "exp-tampered", "predictions.csv");
    const lines = readFileSync(csvPath, "utf8").trimEnd().split("\n");
    writeFileSync(csvPath, `${lines.slice(0, -1).join("\n")}\n`, "utf8");

    const archive = store.readArchive({ knowledgeDir: loadConfig().knowledgeDir });
    const artifact = archive.experiments.find((item) => item.id === "exp-tampered");

    expect(archive.integrity.ok).toBe(false);
    expect(artifact?.valid).toBe(false);
    expect(artifact?.issues.join(" ")).toContain("预测行数");
    expect(archive.integrity.issues.join(" ")).toContain("实验 exp-tampered");
  });

  it("门禁字段缺失时保留未返回状态并标记实验无效", async () => {
    await runExperiment("exp-missing-gates", { store, samples: 12, iterations: 40, seed: 8 });
    const metricsPath = path.join(dir, "experiments", "exp-missing-gates", "metrics.json");
    const metrics = JSON.parse(readFileSync(metricsPath, "utf8")) as Record<string, unknown>;
    delete metrics.gates;
    writeFileSync(metricsPath, JSON.stringify(metrics, null, 2), "utf8");

    const archive = store.readArchive({ knowledgeDir: path.join(dir, "knowledge") });
    const artifact = archive.experiments.find((item) => item.id === "exp-missing-gates");

    expect(artifact?.gates).toBeNull();
    expect(artifact?.valid).toBe(false);
    expect(artifact?.issues.join(" ")).toContain("gates 字段缺失");
  });

  it("角色任务非法状态进入存档完整性问题", () => {
    const teamId = "team-invalid-status";
    const tasks = buildTasks(teamId, "invalid status", "2026-09-04T00:00:00.000Z");
    tasks[0] = { ...tasks[0]!, status: "unknown" as never };
    store.saveTeams([{
      id: teamId,
      goal: "invalid status",
      status: "created",
      roles: { explorer: tasks[0]!.id, worker: tasks[1]!.id, validator: tasks[2]!.id },
      createdAt: "2026-09-04T00:00:00.000Z",
      updatedAt: "2026-09-04T00:00:00.000Z",
    }]);
    store.saveTasks(tasks);

    const archive = store.readArchive({ knowledgeDir: path.join(dir, "knowledge") });

    expect(archive.integrity.ok).toBe(false);
    expect(archive.integrity.issues.join(" ")).toContain("status 非法 unknown");
  });

  it("空目录保持可用空状态，已有核心文件时缺失文件会被标记", () => {
    expect(store.readArchive({ knowledgeDir: path.join(dir, "knowledge") }).integrity.ok).toBe(true);
    writeFileSync(path.join(dir, "teams.json"), "[]", "utf8");
    const archive = store.readArchive({ knowledgeDir: path.join(dir, "knowledge") });
    expect(archive.integrity.ok).toBe(false);
    expect(archive.integrity.issues.join(" ")).toContain("tasks.json");
  });
});

function writeLegacyCore(dir: string): void {
  writeFileSync(path.join(dir, "teams.json"), "[]", "utf8");
  writeFileSync(path.join(dir, "tasks.json"), "[]", "utf8");
  writeFileSync(path.join(dir, "attempts.json"), "[]", "utf8");
  writeFileSync(path.join(dir, "events.jsonl"), "", "utf8");
  writeFileSync(path.join(dir, "outcomes.jsonl"), "", "utf8");
  writeFileSync(path.join(dir, "experiences.jsonl"), "", "utf8");
  writeFileSync(path.join(dir, "digest.json"), JSON.stringify({ generatedAt: "2026-01-01T00:00:00.000Z", goals: [] }), "utf8");
}

describe("SwarmStore 旧归档兼容", () => {
  let dir: string;
  let store: SwarmStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-legacy-"));
    store = new SwarmStore(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("只有旧归档文件时新数据面返回空集合，readArchive 仍判定完整", () => {
    const teamId = "team-legacy-1";
    const tasks = buildTasks(teamId, "legacy goal", "2026-01-01T00:00:00.000Z");
    const team: Team = {
      id: teamId,
      goal: "legacy goal",
      status: "converged",
      roles: { explorer: tasks[0]!.id, worker: tasks[1]!.id, validator: tasks[2]!.id },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:01.000Z",
    };
    store.saveTeams([team]);
    store.saveTasks(tasks.map((task) => ({ ...task, status: "approved" as const })));
    store.saveAttempts([]);
    store.appendEvent({ type: "legacy", data: { n: 1 } });
    store.appendOutcome({
      id: "out-legacy-1",
      teamId,
      goal: team.goal,
      verdict: "approved",
      score: 0.9,
      summary: "legacy ok",
      createdAt: "2026-01-01T00:00:02.000Z",
    });
    store.appendExperience({
      id: "exp-legacy-1",
      goal: team.goal,
      teamId,
      outcomeId: "out-legacy-1",
      verdict: "approved",
      score: 0.9,
      reflection: "旧经验",
      tags: ["legacy"],
      createdAt: "2026-01-01T00:00:03.000Z",
    });

    store.writeDigest({
      generatedAt: "2026-01-01T00:00:04.000Z",
      goals: [{ goal: team.goal, outcomes: 1, approved: 1, invalidated: 0, recent: 1, avgScore: 0.9 }],
    });

    expect(store.readSessions()).toEqual([]);
    expect(store.readRuns()).toEqual([]);
    expect(store.readApprovals()).toEqual([]);
    expect(store.readArtifacts()).toEqual([]);
    expect(store.readPlans()).toEqual([]);
    expect(store.readJobs()).toEqual([]);
    expect(store.readMessages("missing")).toEqual({ messages: [], nextSequence: 0, hasMore: false });
    expect(store.readRunEvents("missing")).toEqual({ events: [], nextSequence: 0, hasMore: false });

    const archive = store.readArchive({ knowledgeDir: path.join(dir, "knowledge") });
    expect(archive.teams.map((item) => item.id)).toEqual([teamId]);
    expect(archive.outcomes).toHaveLength(1);
    expect(archive.experiences[0]?.artifactRefs).toBeUndefined();
    expect(archive.integrity.ok).toBe(true);
  });

  it("旧经验记录缺少新增字段时仍按原版本读入", () => {
    const legacy = {
      id: "exp-legacy-2",
      goal: "g",
      verdict: "partial",
      score: 0.5,
      reflection: "缺少 artifactRefs/intentVersion/planVersion",
      tags: [],
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    writeLegacyCore(dir);
    writeFileSync(path.join(dir, "experiences.jsonl"), JSON.stringify(legacy) + "\n", "utf8");
    const archive = store.readArchive({ knowledgeDir: path.join(dir, "knowledge") });
    expect(archive.experiences).toHaveLength(1);
    expect(archive.experiences[0]?.reflection).toContain("缺少");
  });

  it("新增数据面文件不影响旧存档读取", () => {
    writeLegacyCore(dir);
    store.createSession({ id: "s1", title: "t", mode: "research" });
    store.appendMessage({ id: "m1", sessionId: "s1", kind: "user", content: "hi", receivedAt: "2026-01-01T00:00:00.000Z" });
    store.appendRunEvent({ sessionId: "s1", type: "run.status", payload: { status: "queued" } });

    const archive = store.readArchive({ knowledgeDir: path.join(dir, "knowledge") });
    expect(archive.integrity.ok).toBe(true);
    expect(archive.events).toEqual([]);
  });
});