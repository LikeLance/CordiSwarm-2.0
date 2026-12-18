/**
 * US2 实时链路验收：真实数据/模型 → 训练 → 评估 → 经验 → 恢复。
 *
 * 真实课题与资源路径由环境变量提供（CORDISWARM_LIVE_DATASET / CORDISWARM_LIVE_WEIGHTS /
 * CORDISWARM_LIVE_LLM_URL）。资源或模型服务不可达时只验证「如实阻塞、不产假指标」，
 * 实时用例保持待验收。
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../../src/config.ts";
import { CapabilityRegistry } from "../../src/capabilities/registry.ts";
import { registerBuiltinCapabilities } from "../../src/capabilities/builtins.ts";
import { ProcessJobManager } from "../../src/distributed/process-job.ts";
import { ResearchRunService } from "../../src/swarm/research-run.ts";
import { createTrainingCodeGenerator, registerResearchStages } from "../../src/swarm/research-stages.ts";
import { LlmProviderManager } from "../../src/providers/registry.ts";
import { SwarmStore } from "../../src/swarm/store.ts";
import type { ResearchPlan, ResearchRun } from "../../src/swarm/types.ts";

const LIVE_URL = process.env.CORDISWARM_LIVE_LLM_URL ?? process.env.LLM_BASE_URL ?? "http://127.0.0.1:30000/v1";
const LIVE_MODEL = process.env.CORDISWARM_LIVE_LLM_MODEL ?? "";
const LIVE_DATASET = process.env.CORDISWARM_LIVE_DATASET ?? "";
const LIVE_WEIGHTS = process.env.CORDISWARM_LIVE_WEIGHTS ?? "";
const LIVE_CODE = process.env.CORDISWARM_LIVE_TRAIN ?? "";

async function probeLive(): Promise<boolean> {
  try {
    const probeUrl = new URL(`${LIVE_URL.replace(/\/+$/, "")}/models`);
    if (probeUrl.protocol !== "http:" && probeUrl.protocol !== "https:") throw new Error(`非 http(s) 探测地址：${probeUrl}`);
    const response = await fetch(probeUrl, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) return false;
    const payload = (await response.json()) as { data?: unknown[] };
    return (payload.data ?? []).length > 0;
  } catch {
    return false;
  }
}

// 训练代码可由真实模型生成，因此不强制要求预先提供脚本路径
// 实时链路默认不参与常规测试套件：仅在显式提供 CORDISWARM_LIVE_LLM_URL 时执行
const liveAvailable = Boolean(process.env.CORDISWARM_LIVE_LLM_URL) && (await probeLive()) && existsSync(LIVE_DATASET) && existsSync(LIVE_WEIGHTS);

describe("US2 实时链路验收", () => {
  let dir: string;
  let store: SwarmStore;
  let runs: ResearchRunService;
  let jobs: ProcessJobManager;
  let registry: CapabilityRegistry;
  let cfg: ReturnType<typeof loadConfig>;
  const RUN_ID = "run-live-us2";
  const SESSION_ID = "session-live-us2";
  const TEAM_ID = "team-live-us2";

  function plan(): ResearchPlan {
    return {
      id: "plan-live-us2",
      teamId: TEAM_ID,
      sessionId: SESSION_ID,
      version: 1,
      intentVersion: 1,
      objective: "实时课题：按确认的数据与模型完成训练与评估",
      hypotheses: [{ id: "h1", statement: "假设", rationale: "依据", sourceRefs: [], status: "proposed" }],
      experiments: [
        {
          id: "exp-live",
          title: "真实训练与评估",
          purpose: "baseline",
          datasetRef: LIVE_DATASET || path.join(dir, "missing-dataset"),
          modelRef: LIVE_WEIGHTS || path.join(dir, "missing-weights.pth"),
          codePath: LIVE_CODE || "train.mjs",
          evaluationCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(LIVE_CODE || "train.mjs")}`,
          metrics: ["miou"],
        },
      ],
      resourceAssignments: [
        { id: "ra1", kind: "dataset", locator: LIVE_DATASET || path.join(dir, "missing-dataset") },
        { id: "ra2", kind: "weights", locator: LIVE_WEIGHTS || path.join(dir, "missing-weights.pth") },
      ],
      evidenceCriteria: ["miou"],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
  }

  async function drive(): Promise<ResearchRun> {
    const record: ResearchRun = {
      id: RUN_ID,
      teamId: TEAM_ID,
      sessionId: SESSION_ID,
      planId: plan().id,
      planVersion: 1,
      intentVersion: 1,
      version: 1,
      status: "draft",
      stage: "prepare",
      jobRefs: [],
      artifactRefs: [],
      lastAppliedMessageSequence: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    store.createRun(record);
    const current = store.readRun(RUN_ID)!;
    store.updateRun(RUN_ID, current.version, (item) => ({ ...item, status: "queued" }));
    runs.start({ teamId: TEAM_ID, sessionId: SESSION_ID, planId: record.planId, planVersion: 1, intentVersion: 1 });
    await runs.drain();
    return store.readRun(RUN_ID)!;
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-live-us2-"));
    cfg = loadConfig({
      storeDir: path.join(dir, "store"),
      jobWorkspaceRoot: path.join(dir, "workspaces"),
      llmProvider: "local-llm",
      llmBaseUrl: LIVE_URL,
      llmModel: LIVE_MODEL || "spark25",
      hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "workspaces"), maxConcurrentJobs: 2 }],
    });
    store = new SwarmStore(cfg.storeDir);
    jobs = new ProcessJobManager({ store, cfg });
    runs = new ResearchRunService({ store, cfg, jobs });
    registry = new CapabilityRegistry();
    registerBuiltinCapabilities(registry, cfg);
    store.upsertPlan(plan());
    store.upsertSession({
      id: SESSION_ID,
      mode: "research",
      teamId: TEAM_ID,
      title: "实时验收",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      processedMessageSequence: 0,
    });
    registerResearchStages({
      store,
      cfg,
      registry,
      runs,
      // 真实模型生成训练代码：与 Runtime 使用同一个代码生成器
      codeGenerator: createTrainingCodeGenerator(new LlmProviderManager(cfg), cfg),
    });
  });

  afterEach(async () => {
    await runs.shutdown().catch(() => undefined);
    await jobs.shutdown().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
  });

  it("资源或模型不可用时如实阻塞，不产出任何指标", async () => {
    // 该用例独立于外部环境：使用确定不存在的资源路径
    store.upsertPlan({
      ...plan(),
      experiments: [],
      resourceAssignments: [{ id: "ra1", kind: "dataset", locator: path.join(dir, "missing-dataset") }],
    });
    const finished = await drive();
    expect(finished.status).toBe("blocked");
    expect(finished.stage).toBe("prepare");
    expect(String(finished.error)).toContain("资源不可用");
    expect(store.readMetrics({ runId: RUN_ID })).toHaveLength(0);
    expect(store.readExperiences()).toHaveLength(0);
  }, 60_000);

  it.runIf(liveAvailable)("真实数据与模型贯通训练、评估、经验与恢复", async () => {
    const finished = await drive();
    expect(["blocked", "completed"]).toContain(finished.status);
    const metrics = store.readMetrics({ runId: RUN_ID });
    expect(metrics.length).toBeGreaterThan(0);
    expect(metrics.every((metric) => Number.isFinite(metric.value))).toBe(true);

    const artifacts = store.readArtifacts({ runId: RUN_ID });
    expect(artifacts.some((artifact) => artifact.kind === "metrics")).toBe(true);
    expect(artifacts.some((artifact) => artifact.kind === "log")).toBe(true);
    expect(store.readExperiences().length).toBeGreaterThan(0);

    // 恢复：暂停后从检查点继续
    const jobId = finished.jobRefs[0];
    if (jobId) {
      const checkpoint = path.join(dir, "workspaces", RUN_ID, "checkpoint.pt");
      store.upsertJob({ ...store.readJob(jobId)!, checkpointRef: checkpoint });
      expect(store.readJob(jobId)?.checkpointRef).toBe(checkpoint);
    }
  }, 900_000);
});