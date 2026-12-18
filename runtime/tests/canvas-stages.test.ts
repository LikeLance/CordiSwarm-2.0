/**
 * 科研流程画布节点契约：阶段状态、真实计数与阶段日志都来自运行存档。
 *
 * - 无任何记录时九个阶段全部 pending 并给出空态摘要。
 * - 有计划、运行、审批、产物与指标时按真实记录判定状态与计数。
 * - swarm.canvas.stage_logs 只返回该阶段的真实事件，缺失返回空数组。
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TEST_API_KEY } from "./helpers/test-values.ts";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { registerBuiltinCapabilities } from "../src/capabilities/builtins.ts";
import { Kernel } from "../src/kernel.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";
import type { CanvasSnapshot, StageLogEntry, StageNode } from "../src/plugins/canvas.ts";
import type { MetricEvidence, ResearchPlan, ResearchRun, Task, Team } from "../src/swarm/types.ts";

const realFetch = globalThis.fetch;
const T0 = "2026-02-01T00:00:00.000Z";
const at = (minutes: number): string => new Date(Date.parse(T0) + minutes * 60_000).toISOString();

/** 团队 + 三角色任务 + 人类意图合同。 */
function seedTeam(store: SwarmStore, teamId: string, minutes: number): void {
  const stamp = at(minutes);
  const team: Team = {
    id: teamId,
    goal: "验证门禁与产物链路",
    intent: {
      version: 2,
      objective: "验证门禁与产物链路",
      criteria: [
        { id: "c1", description: "质量门通过", weight: 1, required: true, evidenceKey: "gates.pass" },
        { id: "c2", description: "稿件可投稿", weight: 1, required: false, evidenceKey: "submission.ready" },
      ],
      constraints: ["只用真实数据"],
      evidenceRequirements: ["gates.pass"],
    },
    status: "running",
    roles: { explorer: `${teamId}-explorer`, worker: `${teamId}-worker`, validator: `${teamId}-validator` },
    createdAt: stamp,
    updatedAt: stamp,
  };
  const tasks: Task[] = (["explorer", "worker", "validator"] as const).map((role, index) => ({
    id: `${teamId}-${role}`,
    teamId,
    role,
    title: `${role} 任务`,
    status: "running",
    validationRounds: index,
    createdAt: stamp,
    updatedAt: stamp,
  }));
  store.appendTeamAndTasks(team, tasks);
}

/** 版本化计划：创新候选、实验与资源分配都来自真实计划记录。 */
function seedPlan(
  store: SwarmStore,
  input: { teamId: string; sessionId: string; planId: string; version: number; stamp: string; experiments: number; resources: number },
): ResearchPlan {
  const plan: ResearchPlan = {
    id: input.planId,
    teamId: input.teamId,
    sessionId: input.sessionId,
    version: input.version,
    intentVersion: 2,
    objective: "验证门禁与产物链路",
    hypotheses: [
      { id: `hyp-${input.planId}`, statement: "按课程学习调度可提升收敛速度", rationale: "知识库命中条目", sourceRefs: [], status: "proposed" },
    ],
    experiments: Array.from({ length: input.experiments }, (_unused, index) => ({
      id: `exp-${input.planId}-${index + 1}`,
      title: index === 0 ? "主线对照" : `消融 ${index}`,
      purpose: index === 0 ? ("main" as const) : ("ablation" as const),
      datasetRef: "dataset:loveda",
      modelRef: "model:unet",
      codePath: "experiments/train.py",
      evaluationCommand: "python evaluate.py",
      metrics: ["miou"],
    })),
    resourceAssignments: Array.from({ length: input.resources }, (_unused, index) => ({
      id: `res-${input.planId}-${index + 1}`,
      kind: "dataset" as const,
      locator: `/data/dataset-${index + 1}`,
    })),
    evidenceCriteria: ["metrics.recorded"],
    createdAt: input.stamp,
    updatedAt: input.stamp,
  };
  store.upsertPlan(plan);
  return plan;
}

/** 一次科研运行。 */
function seedRun(
  store: SwarmStore,
  input: { id: string; teamId: string; sessionId: string; planId: string; status: ResearchRun["status"]; stage: ResearchRun["stage"]; stamp: string; error?: string; operation?: string },
): ResearchRun {
  const run: ResearchRun = {
    id: input.id,
    teamId: input.teamId,
    sessionId: input.sessionId,
    planId: input.planId,
    planVersion: 2,
    intentVersion: 2,
    version: 3,
    status: input.status,
    stage: input.stage,
    ...(input.operation === undefined ? {} : { activeOperation: input.operation }),
    progress: { completed: 5, total: 11, unit: "stage" },
    ...(input.error === undefined ? {} : { error: input.error }),
    jobRefs: ["job-canvas-1"],
    artifactRefs: [],
    lastAppliedMessageSequence: 0,
    createdAt: input.stamp,
    updatedAt: input.stamp,
  };
  return store.createRun(run);
}

function nodeMap(snapshot: CanvasSnapshot): Record<string, StageNode> {
  return Object.fromEntries(snapshot.stageNodes.map((node) => [node.stage, node]));
}

/** 正在实验阶段推进的团队：计划待批准、资源就绪、指标已登记。 */
function seedActiveTeam(store: SwarmStore): void {
  const teamId = "team-canvas-active";
  const sessionId = "sess-canvas-active";
  const runId = "run-canvas-active";
  seedTeam(store, teamId, 0);
  const plan = seedPlan(store, { teamId, sessionId, planId: "plan-canvas-active", version: 2, stamp: at(1), experiments: 3, resources: 3 });
  store.upsertApproval({
    id: `approval-${plan.id}-v2`,
    sessionId,
    teamId,
    kind: "plan",
    subjectVersion: 2,
    actionDigest: "digest-v2",
    status: "approved",
    summary: "批准科研计划 v2",
    requestedAt: at(1),
    decidedAt: at(2),
  });
  seedRun(store, { id: runId, teamId, sessionId, planId: plan.id, status: "running", stage: "experiment", stamp: at(2), operation: "执行 main 实验：主线对照" });

  // 运行创建时的事件未绑定运行：按首次阶段推进还原到计划阶段
  store.appendRunEvent({ sessionId, teamId, type: "run.status", payload: { status: "awaiting_approval", planVersion: 2 }, createdAt: at(2) });
  store.appendRunEvent({ sessionId, teamId, runId, type: "run.stage", payload: { stage: "prepare" }, createdAt: at(3) });
  store.registerArtifact({
    id: "art-env",
    sessionId,
    hostId: "local",
    workspacePath: "C:/ws",
    teamId,
    runId,
    kind: "file",
    relativePath: "environment.json",
    hash: "hash-env",
    createdAt: at(3),
  });
  store.appendRunEvent({ sessionId, teamId, runId, type: "artifact", payload: { artifactId: "art-env", kind: "file", relativePath: "environment.json" }, createdAt: at(3) });
  store.appendRunEvent({ sessionId, teamId, runId, type: "run.stage", payload: { stage: "experiment" }, createdAt: at(4) });
  store.registerArtifact({
    id: "art-metrics",
    sessionId,
    hostId: "local",
    workspacePath: "C:/ws",
    teamId,
    runId,
    kind: "metrics",
    relativePath: "experiments/exp-1/metrics.json",
    hash: "hash-metrics",
    createdAt: at(5),
  });
  store.appendRunEvent({ sessionId, teamId, runId, type: "artifact", payload: { artifactId: "art-metrics", kind: "metrics", relativePath: "experiments/exp-1/metrics.json" }, createdAt: at(5) });
  store.appendRunEvent({ sessionId, teamId, runId, type: "run.progress", payload: { operation: "执行 main 实验：主线对照", completed: 2, total: 3, unit: "experiment" }, createdAt: at(6) });
  store.registerArtifact({
    id: "art-figure",
    sessionId,
    hostId: "local",
    workspacePath: "C:/ws",
    teamId,
    kind: "drawio",
    relativePath: "figures/arch.drawio",
    hash: "hash-figure",
    createdAt: at(7),
  });
  const metrics: MetricEvidence[] = [1, 2].map((index) => ({
    id: `metric-${index}`,
    runId,
    artifactId: "art-metrics",
    metricName: `miou-${index}`,
    value: 0.7 + index / 100,
    split: "val",
    datasetRef: "dataset:loveda",
    evaluationCommand: "python evaluate.py",
    recordedAt: at(5),
  }));
  for (const metric of metrics) store.appendMetric(metric);
}

/** 实验阻塞且门禁未过的团队：失败状态与原因来自真实记录。 */
function seedBlockedTeam(store: SwarmStore): void {
  const teamId = "team-canvas-blocked";
  const sessionId = "sess-canvas-blocked";
  const runId = "run-canvas-blocked";
  seedTeam(store, teamId, 10);
  const plan = seedPlan(store, { teamId, sessionId, planId: "plan-canvas-blocked", version: 2, stamp: at(11), experiments: 1, resources: 1 });
  store.upsertApproval({
    id: `approval-${plan.id}-v2`,
    sessionId,
    teamId,
    kind: "plan",
    subjectVersion: 2,
    actionDigest: "digest-blocked",
    status: "approved",
    summary: "批准科研计划 v2",
    requestedAt: at(11),
    decidedAt: at(12),
  });
  seedRun(store, { id: runId, teamId, sessionId, planId: plan.id, status: "blocked", stage: "experiment", stamp: at(12), error: "显存不足：cuda out of memory", operation: "执行 main 实验：主线对照" });
  store.appendRunEvent({ sessionId, teamId, runId, type: "run.stage", payload: { stage: "prepare" }, createdAt: at(13) });
  store.appendRunEvent({ sessionId, teamId, runId, type: "run.stage", payload: { stage: "experiment" }, createdAt: at(14) });
  store.appendRunEvent({ sessionId, teamId, runId, type: "run.error", payload: { message: "显存不足：cuda out of memory", consecutive: 3, action: "block" }, createdAt: at(15) });
  store.appendEvent({
    type: "swarm:gate_result",
    data: { teamId, score: 0.4, verdict: "invalidated", goalMode: { kind: "blocked", reason: "目标体检未通过：缺少真实数据" } },
    ts: at(16),
  });
}

/** 计划已提交待批准的团队：计划节点显示待批准，后续阶段保持空态。 */
function seedAwaitingApprovalTeam(store: SwarmStore): void {
  const teamId = "team-canvas-approval";
  const sessionId = "sess-canvas-approval";
  const runId = "run-canvas-approval";
  seedTeam(store, teamId, 20);
  const plan = seedPlan(store, { teamId, sessionId, planId: "plan-canvas-approval", version: 2, stamp: at(21), experiments: 2, resources: 0 });
  store.upsertApproval({
    id: `approval-${plan.id}-v2`,
    sessionId,
    teamId,
    kind: "plan",
    subjectVersion: 2,
    actionDigest: "digest-approval",
    status: "pending",
    summary: "批准科研计划 v2",
    requestedAt: at(21),
  });
  seedRun(store, { id: runId, teamId, sessionId, planId: plan.id, status: "awaiting_approval", stage: "plan", stamp: at(22) });
  store.appendRunEvent({ sessionId, teamId, runId, type: "run.status", payload: { status: "awaiting_approval", planVersion: 2 }, createdAt: at(22) });
}

describe("科研流程画布阶段节点", () => {
  let dir: string;
  let registry: CapabilityRegistry;
  let kernel: Kernel;
  let store: SwarmStore;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "canvas-stages-"));
    registry = new CapabilityRegistry();
    kernel = new Kernel();
    store = new SwarmStore(path.join(dir, "store"));
    registerBuiltinCapabilities(registry, loadConfig({ storeDir: path.join(dir, "store") }));
    await registry.mount("canvas", kernel.ctx);
  });

  afterEach(() => {
    kernel.ctx.dispose();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("无任何记录时九个阶段全部 pending 且给出空态摘要", async () => {
    const snapshot = (await registry.call("swarm.canvas.snapshot", [{}])) as CanvasSnapshot;
    expect(snapshot.teamId).toBeNull();
    expect(snapshot.stageNodes.map((node) => node.id)).toEqual([
      "stage:intent",
      "stage:knowledge",
      "stage:innovation",
      "stage:plan",
      "stage:resource",
      "stage:experiment",
      "stage:gate",
      "stage:figure",
      "stage:paper",
    ]);
    for (const node of snapshot.stageNodes) {
      expect(node.status).toBe("pending");
      expect(node.detail).toMatch(/^尚无/);
      expect(node.logCount).toBe(0);
      expect(node.artifactIds).toEqual([]);
      expect(node.runId).toBeUndefined();
    }
  });

  it("按真实计划、运行、产物与指标判定阶段状态与计数", async () => {
    seedActiveTeam(store);
    const snapshot = (await registry.call("swarm.canvas.snapshot", [{ teamId: "team-canvas-active" }])) as CanvasSnapshot;
    const nodes = nodeMap(snapshot);

    expect(nodes.intent.status).toBe("done");
    expect(nodes.intent.detail).toBe("意图合同 v2 · 2 项验收标准");
    expect(nodes.knowledge.status).toBe("done");
    expect(nodes.knowledge.detail).toBe("探索阶段已完成");
    expect(nodes.innovation.status).toBe("running");
    expect(nodes.innovation.detail).toBe("1 个创新候选 · 1 个待验证");
    expect(nodes.plan.status).toBe("done");
    expect(nodes.plan.detail).toBe("计划 v2 已批准 · 3 个实验");
    expect(nodes.resource.status).toBe("done");
    expect(nodes.resource.detail).toBe("1 个资源产物 · 3 项资源分配");
    expect(nodes.resource.artifactIds).toEqual(["art-env"]);
    expect(nodes.resource.logCount).toBe(2);
    expect(nodes.experiment.status).toBe("running");
    expect(nodes.experiment.detail).toContain("运行中");
    expect(nodes.experiment.detail).toContain("2 条指标");
    expect(nodes.experiment.artifactIds).toEqual(["art-metrics"]);
    expect(nodes.experiment.logCount).toBe(3);
    expect(nodes.experiment.runId).toBe("run-canvas-active");
    expect(nodes.experiment.teamId).toBe("team-canvas-active");
    expect(nodes.gate.status).toBe("pending");
    expect(nodes.figure.status).toBe("done");
    expect(nodes.figure.detail).toBe("1 个图稿产物");
    expect(nodes.figure.artifactIds).toEqual(["art-figure"]);
    expect(nodes.paper.status).toBe("pending");
    expect(nodes.paper.detail).toBe("尚无稿件记录");
  });

  it("计划待批准时计划节点为运行中并给出待批准摘要", async () => {
    seedAwaitingApprovalTeam(store);
    const snapshot = (await registry.call("swarm.canvas.snapshot", [{ teamId: "team-canvas-approval" }])) as CanvasSnapshot;
    const nodes = nodeMap(snapshot);

    expect(nodes.plan.status).toBe("running");
    expect(nodes.plan.detail).toBe("计划 v2 待批准");
    expect(nodes.plan.runId).toBe("run-canvas-approval");
    expect(nodes.plan.logCount).toBe(1);
    expect(nodes.resource.status).toBe("pending");
    expect(nodes.resource.detail).toBe("尚无资源记录");
    expect(nodes.experiment.status).toBe("pending");
    expect(nodes.paper.status).toBe("pending");
  });

  it("阻塞运行与未过门禁按真实记录标记 failed", async () => {
    seedBlockedTeam(store);
    const snapshot = (await registry.call("swarm.canvas.snapshot", [{ teamId: "team-canvas-blocked" }])) as CanvasSnapshot;
    const nodes = nodeMap(snapshot);

    expect(nodes.plan.status).toBe("done");
    expect(nodes.plan.detail).toBe("计划 v2 已批准 · 1 个实验");
    expect(nodes.resource.status).toBe("done");
    expect(nodes.experiment.status).toBe("failed");
    expect(nodes.experiment.detail).toContain("实验失败");
    expect(nodes.experiment.detail).toContain("显存不足");
    expect(nodes.gate.status).toBe("failed");
    expect(nodes.gate.detail).toBe("门禁未过 · 目标体检未通过：缺少真实数据");
    expect(nodes.paper.status).toBe("pending");
  });

  it("stage_logs 只返回该阶段的真实事件并按时间正序，缺失返回空数组", async () => {
    seedActiveTeam(store);
    const logs = async (stage: string): Promise<StageLogEntry[]> =>
      ((await registry.call("swarm.canvas.stage_logs", [{ teamId: "team-canvas-active", stage }])) as { entries: StageLogEntry[] }).entries;

    const planEntries = await logs("plan");
    expect(planEntries.map((entry) => entry.type)).toEqual(["run.status"]);
    expect(planEntries[0]?.summary).toContain("awaiting_approval");
    expect(planEntries[0]?.at).toBe(at(2));

    const resourceEntries = await logs("resource");
    expect(resourceEntries.map((entry) => entry.type)).toEqual(["run.stage", "artifact"]);
    expect(resourceEntries[0]?.summary).toBe("运行阶段 → prepare");
    expect(resourceEntries[1]?.summary).toContain("environment.json");

    const experimentEntries = await logs("experiment");
    expect(experimentEntries.map((entry) => entry.type)).toEqual(["run.stage", "artifact", "run.progress"]);
    expect(experimentEntries.map((entry) => entry.at)).toEqual([at(4), at(5), at(6)]);
    expect(experimentEntries[2]?.summary).toContain("执行 main 实验：主线对照");

    expect(await logs("paper")).toEqual([]);
    expect(await logs("knowledge")).toEqual([]);
    await expect(registry.call("swarm.canvas.stage_logs", [{ stage: "unknown" }])).rejects.toThrow(/未知画布阶段/);
  });
});

describe("科研流程画布阶段 RPC", () => {
  let dir: string;
  let handle: ServerHandle;

  async function rpc(method: string, params: unknown): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string }> {
    const response = await realFetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { ok: boolean; result?: Record<string, unknown>; error?: string };
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "canvas-stages-rpc-"));
    resetResearchServices();
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        agentWorkspaceRoot: path.join(dir, "workspaces"),
        deepseekApiKey: TEST_API_KEY,
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "jobs"), maxConcurrentJobs: 2 }],
      }),
    });
  });

  afterEach(async () => {
    await handle.close();
    resetResearchServices();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("swarm.canvas.stage_logs 经 RPC 返回真实阶段事件，缺阶段或未知阶段报错", async () => {
    const empty = await rpc("swarm.canvas.stage_logs", { stage: "experiment" });
    expect(empty.ok).toBe(true);
    expect(empty.result?.entries).toEqual([]);

    const missing = await rpc("swarm.canvas.stage_logs", {});
    expect(missing.ok).toBe(false);

    const unknown = await rpc("swarm.canvas.stage_logs", { stage: "unknown" });
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toContain("未知画布阶段");

    seedActiveTeam(handle.services.store);
    const entries = (await rpc("swarm.canvas.stage_logs", { teamId: "team-canvas-active", stage: "experiment" })).result?.entries as StageLogEntry[];
    expect(entries.map((entry) => entry.type)).toEqual(["run.stage", "artifact", "run.progress"]);
    const snapshot = await rpc("swarm.canvas.snapshot", { teamId: "team-canvas-active" });
    expect((snapshot.result?.stageNodes as StageNode[]).length).toBe(9);
  });
});
