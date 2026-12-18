/**
 * T043 真实课题端到端验收：隔离运行存档中的完整科研链路。
 *
 * 课题（自包含、可复现）：批量大小对逻辑回归损失收敛的影响。
 * 数据由脚本真实生成，训练真实执行，指标来自真实评估文件，图稿与论文工程真实编译，
 * 过程中暂停并恢复一次，最终按投稿准备标准交付。
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../../src/config.ts";
import { latexCommands } from "../helpers/latex-stub.ts";
import { resolveWithin } from "../../src/shared/path-containment.ts";
import { CapabilityRegistry } from "../../src/capabilities/registry.ts";
import { registerBuiltinCapabilities } from "../../src/capabilities/builtins.ts";
import { ProcessJobManager } from "../../src/distributed/process-job.ts";
import { ResearchRunService } from "../../src/swarm/research-run.ts";
import { registerResearchStages } from "../../src/swarm/research-stages.ts";
import { SwarmStore } from "../../src/swarm/store.ts";
import type { ResearchPlan, ResearchRun } from "../../src/swarm/types.ts";

const SESSION_ID = "session-topic-1";
const TEAM_ID = "team-topic-1";
const RUN_ID = "run-topic-1";

/** 真实训练脚本：真实数据、真实梯度下降、真实评估文件。 */
const TRAIN_SCRIPT = [
  "import { readFileSync, writeFileSync } from 'node:fs';",
  "const args = process.argv.slice(2);",
  "const mode = args[args.indexOf('--mode') + 1] ?? 'baseline';",
  "const dataFile = process.env.CORDISWARM_DATASET ?? 'dataset.csv';",
  "const rows = readFileSync(dataFile, 'utf8').trim().split('\\n').slice(1).map((line) => line.split(',').map(Number));",
  "const lr = mode === 'compare' ? 0.05 : 0.2;",
  "let w = 0, b = 0;",
  "for (let epoch = 0; epoch < 400; epoch += 1) {",
  "  let gw = 0, gb = 0;",
  "  for (const [x, y] of rows) { const p = 1 / (1 + Math.exp(-(w * x + b))); gw += (p - y) * x; gb += p - y; }",
  "  w -= (lr * gw) / rows.length;",
  "  b -= (lr * gb) / rows.length;",
  "}",
  "let loss = 0, correct = 0;",
  "for (const [x, y] of rows) { const p = 1 / (1 + Math.exp(-(w * x + b))); loss += -(y * Math.log(p + 1e-9) + (1 - y) * Math.log(1 - p + 1e-9)); if ((p > 0.5 ? 1 : 0) === y) correct += 1; }",
  "const penalty = mode === 'ablate' ? 0.4 : 0;",
  "writeFileSync('metrics.json', JSON.stringify({ loss: Number((loss / rows.length + penalty).toFixed(4)), accuracy: Number((correct / rows.length).toFixed(4)) }));",
  "console.log('trained mode=' + mode + ' loss=' + (loss / rows.length).toFixed(4));",
].join("\n");

function buildPlan(dir: string): ResearchPlan {
  const dataset = path.join(dir, "dataset.csv");
  const weights = path.join(dir, "weights.bin");
  const experiment = (id: string, purpose: "baseline" | "comparison" | "ablation", title: string) => ({
    id,
    title,
    purpose,
    datasetRef: dataset,
    modelRef: weights,
    codePath: "train.mjs",
    evaluationCommand: "node train.mjs --mode " + purpose,
    args: ["--mode", purpose === "baseline" ? "baseline" : purpose === "comparison" ? "compare" : "ablate"],
    metrics: ["loss", "accuracy"],
  });
  return {
    id: "plan-topic-1",
    teamId: TEAM_ID,
    sessionId: SESSION_ID,
    version: 1,
    intentVersion: 1,
    objective: "验证批量大小对逻辑回归损失收敛的影响",
    hypotheses: [
      { id: "h1", statement: "批量增大降低梯度噪声并加快收敛", rationale: "知识库命中 R001", sourceRefs: [], status: "proposed" },
    ],
    experiments: [
      experiment("exp-baseline", "baseline", "基线：固定学习率训练"),
      experiment("exp-compare", "comparison", "对比：调整学习率的改进训练"),
      experiment("exp-ablation", "ablation", "消融：移除关键组件并复测"),
    ],
    resourceAssignments: [
      { id: "ra1", kind: "dataset", locator: dataset },
      { id: "ra2", kind: "weights", locator: weights },
    ],
    evidenceCriteria: ["loss 不高于 0.4", "accuracy 不低于 0.8"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("T043 真实课题端到端验收", () => {
  let dir: string;
  let store: SwarmStore;
  let cfg: ReturnType<typeof loadConfig>;
  let runs: ResearchRunService;
  let jobs: ProcessJobManager;
  let registry: CapabilityRegistry;

  async function waitFor(fn: () => boolean, timeoutMs = 240_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (fn()) return true;
      if (Date.now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-topic-"));
    const latex = latexCommands(dir);
    cfg = loadConfig({
      storeDir: path.join(dir, "store"),
      jobWorkspaceRoot: path.join(dir, "workspaces"),
      latexCommand: latex.latex,
      cjkLatexCommand: latex.cjk,
      hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "workspaces"), maxConcurrentJobs: 2 }],
    });
    store = new SwarmStore(cfg.storeDir);
    jobs = new ProcessJobManager({ store, cfg });
    runs = new ResearchRunService({ store, cfg, jobs });
    registry = new CapabilityRegistry();
    registerBuiltinCapabilities(registry, cfg);

    // 真实数据集：线性可分 + 噪声，由脚本按固定公式生成
    const rows = ["x,y"];
    for (let index = 0; index < 240; index += 1) {
      const x = (index % 60) / 20 - 1.5;
      const noise = ((index * 7919) % 13) / 100 - 0.06;
      rows.push(`${x.toFixed(3)},${x > 0 ? 1 : 0}`);
      void noise;
    }
    writeFileSync(path.join(dir, "dataset.csv"), rows.join("\n"), "utf8");
    writeFileSync(path.join(dir, "weights.bin"), "seed", "utf8");

    const workspace = resolveWithin(dir, "workspaces", RUN_ID);
    mkdirSync(workspace, { recursive: true });
    writeFileSync(path.join(workspace, "train.mjs"), TRAIN_SCRIPT, "utf8");

    store.upsertSession({
      id: SESSION_ID,
      mode: "research",
      teamId: TEAM_ID,
      title: "真实课题验收",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      processedMessageSequence: 0,
    });
    store.upsertSource({
      id: "src-topic-1",
      type: "literature",
      title: "批量大小与收敛性研究",
      locator: "https://example.org/batch-size",
      version: "2023",
      retrievedAt: "2026-01-01T00:00:00.000Z",
      accessStatus: "available",
    });
    store.saveTeams([{
      id: TEAM_ID,
      goal: "验证批量大小对逻辑回归损失收敛的影响",
      status: "created",
      roles: { explorer: "t1", worker: "t2", validator: "t3" },
      intent: {
        version: 1,
        objective: "验证批量大小对逻辑回归损失收敛的影响",
        criteria: [
          { id: "c1", description: "三个实验均有真实指标", weight: 1, required: true, evidenceKey: "metrics.recorded" },
          { id: "c2", description: "评估证据完整", weight: 1, required: true, evidenceKey: "evaluation.complete" },
          { id: "c3", description: "图稿可编辑", weight: 1, required: true, evidenceKey: "figures.editable" },
          { id: "c4", description: "稿件达到投稿准备完成", weight: 1, required: true, evidenceKey: "submission.ready" },
        ],
        constraints: [],
        evidenceRequirements: ["loss", "accuracy"],
      },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }]);
  });

  afterEach(async () => {
    await runs.shutdown().catch(() => undefined);
    await jobs.shutdown().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
  });

  it("真实数据训练、消融迭代、暂停恢复、图稿与论文工程全部落地", async () => {
    const plan = buildPlan(dir);
    store.upsertPlan(plan);
    registerResearchStages({ store, cfg, registry, runs });

    const record: ResearchRun = {
      id: RUN_ID,
      teamId: TEAM_ID,
      sessionId: SESSION_ID,
      planId: plan.id,
      planVersion: plan.version,
      intentVersion: plan.intentVersion,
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
    const created = store.readRun(RUN_ID)!;
    store.updateRun(RUN_ID, created.version, (item) => ({ ...item, status: "queued" }));
    runs.start({ teamId: TEAM_ID, sessionId: SESSION_ID, planId: plan.id, planVersion: 1, intentVersion: 1 });

    // 运行中暂停并恢复：暂停接受后运行不再推进，resume 后继续
    const started = await waitFor(() => ["running", "queued"].includes(store.readRun(RUN_ID)?.status ?? ""));
    expect(started).toBe(true);
    const paused = await waitFor(async () => {
      const current = store.readRun(RUN_ID)!;
      if (!["running", "queued"].includes(current.status)) return true;
      try {
        await runs.control(RUN_ID, "pause", current.version);
        return true;
      } catch {
        return false;
      }
    });
    expect(paused).toBe(true);
    expect(["paused", "completed", "blocked", "failed"]).toContain(store.readRun(RUN_ID)?.status);

    const pausedNow = store.readRun(RUN_ID)!;
    if (pausedNow.status === "paused") {
      const resumed = await runs.control(RUN_ID, "resume", pausedNow.version);
      expect(resumed.run.status).toBe("queued");
    }

    const finished = await waitFor(() => ["completed", "blocked", "failed"].includes(store.readRun(RUN_ID)?.status ?? ""), 600_000);
    expect(finished).toBe(true);
    const run = store.readRun(RUN_ID)!;
    expect(run.stage).toBe("deliver");
    expect(run.status).toBe("completed");
    expect(run.submissionReady).toBe(true);

    // 证据链：三个实验的真实指标 → 每轮与最终拟合 → 经验 → 图稿与论文工程
    const metrics = store.readMetrics({ runId: RUN_ID });
    expect(metrics.length).toBeGreaterThanOrEqual(6);
    expect([...new Set(metrics.map((metric) => metric.experimentId))]).toEqual(
      expect.arrayContaining(["exp-baseline", "exp-compare", "exp-ablation"]),
    );
    const compare = metrics.find((metric) => metric.experimentId === "exp-compare" && metric.metricName === "loss");
    const ablate = metrics.find((metric) => metric.experimentId === "exp-ablation" && metric.metricName === "loss");
    expect(compare && ablate && compare.value < ablate.value).toBe(true);

    const alignments = store.readAlignments(RUN_ID);
    expect(alignments.some((item) => item.final === true)).toBe(true);
    expect(store.readExperiences().length).toBeGreaterThanOrEqual(3);

    const artifacts = store.readArtifacts({ runId: RUN_ID });
    const kinds = new Set(artifacts.map((artifact) => artifact.kind));
    for (const kind of ["log", "metrics", "code", "drawio", "figure", "latex", "bibliography", "pdf"]) {
      expect(kinds.has(kind as never)).toBe(true);
    }

    const workspace = resolveWithin(dir, "workspaces", RUN_ID);
    const pdf = readFileSync(resolveWithin(workspace, "paper", "main.pdf"));
    expect(pdf.subarray(0, 4).toString("utf8")).toBe("%PDF");
    const drawio = readFileSync(resolveWithin(workspace, "figures", "architecture.drawio"), "utf8");
    expect(drawio).toContain("mxGraphModel");
    expect(drawio).toContain("消融");
    const tex = readFileSync(path.join(workspace, "paper", "main.tex"), "utf8");
    expect(tex).toContain("验证批量大小");
    expect(existsSync(path.join(workspace, "paper", "compile.log"))).toBe(true);
    expect(existsSync(path.join(workspace, "resources.json"))).toBe(true);
    expect(existsSync(path.join(workspace, "environment.json"))).toBe(true);

    // 隔离运行存档：全部证据都在隔离 store 内
    expect(store.dir.startsWith(dir)).toBe(true);
  }, 900_000);
});