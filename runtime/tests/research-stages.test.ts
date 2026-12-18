/** 科研阶段处理器测试：真实作业、证据映射、经验回写、失败策略切换。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { latexCommands } from "./helpers/latex-stub.ts";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { registerBuiltinCapabilities } from "../src/capabilities/builtins.ts";
import { ProcessJobManager } from "../src/distributed/process-job.ts";
import { ResearchRunService, createRunRecord } from "../src/swarm/research-run.ts";
import { registerResearchStages } from "../src/swarm/research-stages.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import type { ResearchPlan, ResearchRun } from "../src/swarm/types.ts";

const RUN_ID = "run-stages-1";
const SESSION_ID = "session-stages-1";
const TEAM_ID = "team-stages-1";
const PLAN_ID = "plan-stages-1";

const TRAIN_SCRIPT = [
  "import { writeFileSync, readFileSync } from 'node:fs';",
  "const strategy = process.env.CORDISWARM_STRATEGY ?? '';",
  "if (readFileSync('mode.txt', 'utf8').trim() === 'fail' && !strategy) {",
  "  console.error('训练失败: 收敛发散');",
  "  process.exit(1);",
  "}",
  "writeFileSync('metrics.json', JSON.stringify({ miou: 0.81, f1: 0.77, loss: 0.22 }));",
  "console.log('training done', strategy);",
].join("\n");

describe("research stages", () => {
  let dir: string;
  let store: SwarmStore;
  let runs: ResearchRunService;
  let registry: CapabilityRegistry;
  let cfg: ReturnType<typeof loadConfig>;
  const jobs: ProcessJobManager[] = [];

  function buildPlan(): ResearchPlan {
    return {
      id: PLAN_ID,
      teamId: TEAM_ID,
      sessionId: SESSION_ID,
      version: 1,
      intentVersion: 1,
      objective: "验证多尺度注意力对遥感分割的提升",
      hypotheses: [{ id: "h1", statement: "多尺度注意力改善边界", rationale: "知识库 R001", sourceRefs: [], status: "proposed" }],
      experiments: [
        {
          id: "exp-baseline",
          title: "基线训练与评估",
          purpose: "baseline",
          datasetRef: path.join(dir, "dataset"),
          modelRef: path.join(dir, "weights.pth"),
          codePath: "train.mjs",
          evaluationCommand: "node train.mjs",
          metrics: ["miou", "f1"],
        },
      ],
      resourceAssignments: [
        { id: "ra1", kind: "dataset", locator: path.join(dir, "dataset") },
        { id: "ra2", kind: "weights", locator: path.join(dir, "weights.pth") },
      ],
      evidenceCriteria: ["miou 不低于 0.78"],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
  }

  function workspaceOf(): string {
    return path.join(dir, "workspaces", RUN_ID);
  }

  async function startRun(plan: ResearchPlan, runId = RUN_ID): Promise<ResearchRun> {
    const run: ResearchRun = {
      id: runId,
      teamId: TEAM_ID,
      sessionId: SESSION_ID,
      planId: PLAN_ID,
      planVersion: plan.version,
      intentVersion: plan.intentVersion,
      version: 1,
      status: "draft",
      stage: "prepare",
      jobRefs: [],
      artifactRefs: [],
      lastAppliedMessageSequence: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    store.createRun(run);
    const current = store.readRun(runId);
    if (!current) throw new Error("运行未创建");
    store.updateRun(runId, current.version, (item) => ({ ...item, status: "queued" }));
    runs.start({ teamId: TEAM_ID, sessionId: SESSION_ID, planId: PLAN_ID, planVersion: plan.version, intentVersion: plan.intentVersion });
    await runs.drain();
    const finished = store.readRun(runId);
    if (!finished) throw new Error("运行丢失");
    return finished;
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-stages-"));
    const latex = latexCommands(dir);
    cfg = loadConfig({
      storeDir: path.join(dir, "store"),
      jobWorkspaceRoot: path.join(dir, "workspaces"),
      latexCommand: latex.latex,
      cjkLatexCommand: latex.cjk,
      cjkFontDir: process.platform === "win32" ? "C:/Windows/Fonts" : "/usr/share/fonts/truetype/dejavu",
      cjkFontFile: process.platform === "win32" ? "msyh.ttc" : "DejaVuSans.ttf",
      hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "workspaces"), maxConcurrentJobs: 2 }],
    });
    store = new SwarmStore(cfg.storeDir);
    const jobManager = new ProcessJobManager({ store, cfg });
    jobs.push(jobManager);
    runs = new ResearchRunService({ store, cfg, jobs: jobManager });
    registry = new CapabilityRegistry();
    registerBuiltinCapabilities(registry, cfg);

    mkdirSync(path.join(dir, "dataset"), { recursive: true });
    writeFileSync(path.join(dir, "dataset", "train.txt"), "sample", "utf8");
    writeFileSync(path.join(dir, "weights.pth"), "weights", "utf8");
    const workspace = workspaceOf();
    mkdirSync(workspace, { recursive: true });
    writeFileSync(path.join(workspace, "train.mjs"), TRAIN_SCRIPT, "utf8");
    writeFileSync(path.join(workspace, "mode.txt"), "ok", "utf8");
  });

  afterEach(async () => {
    await runs.shutdown().catch(() => undefined);
    for (const job of jobs.splice(0)) await job.shutdown().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("prepare → experiment → evaluate → learn 使用真实作业并保存证据", async () => {
    const plan = buildPlan();
    store.upsertPlan(plan);
    store.upsertSession({ id: SESSION_ID, mode: "research", teamId: TEAM_ID, title: "阶段验收", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", processedMessageSequence: 0 });
    store.saveTeams([{
      id: TEAM_ID,
      goal: plan.objective,
      status: "created",
      roles: { explorer: "t1", worker: "t2", validator: "t3" },
      intent: {
        version: 1,
        objective: plan.objective,
        criteria: [
          { id: "c1", description: "评估证据完整", weight: 1, required: true, evidenceKey: "evaluation.complete" },
          { id: "c2", description: "指标已记录", weight: 1, required: true, evidenceKey: "metrics.recorded" },
          { id: "c3", description: "实验日志留档", weight: 1, required: true, evidenceKey: "logs.persisted" },
        ],
        constraints: [],
        evidenceRequirements: ["miou"],
      },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }]);
    registerResearchStages({ store, cfg, registry, runs });

    const finished = await startRun(plan);

    expect(finished.stage).toBe("deliver");
    expect(finished.status).toBe("completed");
    expect(finished.submissionReady).toBe(true);

    const metrics = store.readMetrics({ runId: RUN_ID });
    expect(metrics.map((metric) => metric.metricName).sort()).toEqual(["f1", "loss", "miou"]);
    expect(metrics.every((metric) => metric.datasetRef === path.join(dir, "dataset"))).toBe(true);
    expect(metrics.every((metric) => metric.evaluationCommand.includes("train.mjs"))).toBe(true);
    expect(metrics.every((metric) => metric.evaluationCommand !== plan.experiments[0]?.evaluationCommand)).toBe(true);
    const experimentBoardTask = store.readTeamBoard(TEAM_ID)?.tasks.find((task) => task.id === "exp:exp-baseline");
    expect(experimentBoardTask?.commandsRun?.[0]?.command).toContain("train.mjs");

    const alignments = store.readAlignments(RUN_ID);
    expect(alignments.length).toBeGreaterThanOrEqual(1);
    expect(alignments.some((item) => item.final === true)).toBe(true);

    const experiences = store.readExperiences();
    expect(experiences.length).toBeGreaterThan(0);
    expect(experiences[0].artifactRefs?.length ?? 0).toBeGreaterThan(0);
    expect(experiences[0].planVersion).toBe(1);
    expect(experiences[0].intentVersion).toBe(1);

    const artifacts = store.readArtifacts({ runId: RUN_ID });
    const kinds = artifacts.map((artifact) => artifact.kind);
    expect(kinds).toContain("log");
    expect(kinds).toContain("metrics");
    expect(kinds).toContain("code");
    expect(kinds).toContain("file");
    expect(artifacts.every((artifact) => artifact.planVersion === 1)).toBe(true);
    expect(kinds).toContain("drawio");
    expect(kinds).toContain("figure");
    expect(kinds).toContain("latex");
    expect(kinds).toContain("pdf");
    expect(kinds).toContain("bibliography");
    expect(store.readArtifacts({ runId: RUN_ID }).filter((artifact) => artifact.kind === "drawio").length).toBeGreaterThanOrEqual(2);

    const events = store.readRunEvents(SESSION_ID).events;
    expect(events.some((event) => event.type === "job.status")).toBe(true);
    expect(events.some((event) => event.type === "run.stage" && event.payload.stage === "experiment")).toBe(true);
  }, 120_000);

  it("重建服务后从实验检查点恢复，复用作业及证据", async () => {
    const plan = buildPlan();
    store.upsertPlan(plan);
    registerResearchStages({ store, cfg, registry, runs });
    runs.registerStage("evaluate", async ctx => {
      await runs.control(ctx.run.id, "pause", runs.get(ctx.run.id).version);
      return {};
    });
    const paused = await startRun(plan);
    expect(paused.status).toBe("paused");
    const before = store.readMetrics({runId:RUN_ID});
    expect(before.length).toBeGreaterThan(0);
    await runs.shutdown();
    store = new SwarmStore(cfg.storeDir);
    const manager = new ProcessJobManager({store,cfg});
    jobs.push(manager);
    runs = new ResearchRunService({ store, cfg, jobs: manager });
    registry = new CapabilityRegistry();
    registerBuiltinCapabilities(registry, cfg);
    registerResearchStages({ store, cfg, registry, runs });
    runs.registerStage("learn", async () => ({status:"completed"}));
    expect(await runs.recover()).toHaveLength(0);
    // 模拟检查点已提交、阶段切换尚未写入时退出。
    store.updateRun(RUN_ID, paused.version, r => ({...r,status:"running",stage:"experiment"}));
    await runs.recover();
    await runs.drain();
    expect(runs.get(RUN_ID).status).toBe("completed");
    expect(store.readJobs({runId:RUN_ID}).map(j=>j.id)).toEqual(paused.jobRefs);
    expect(store.readMetrics({runId:RUN_ID})).toEqual(before);
  });

  it("主机只有一个槽位时第二个真实作业等待并在释放后继续", async () => {
    cfg.hosts[0]!.maxConcurrentJobs=1;
    registerResearchStages({store,cfg,registry,runs});
    runs.registerStage("evaluate", async () => ({status:"completed"}));
    const ids = ["a","b"].map(key => {
      const plan = {...buildPlan(),id:PLAN_ID+key,teamId:TEAM_ID+key,sessionId:SESSION_ID+key};
      store.upsertPlan(plan);
      const spec = {teamId:plan.teamId,sessionId:plan.sessionId,planId:plan.id,planVersion:1,intentVersion:1};
      const run = createRunRecord({...spec,stage:"experiment"});
      const folder = path.join(dir,"workspaces",run.id);
      mkdirSync(folder,{recursive:true});
      writeFileSync(path.join(folder,"mode.txt"),"ok");
      writeFileSync(path.join(folder,"train.mjs"),"await new Promise(r => setTimeout(r, 600));\n"+TRAIN_SCRIPT);
      runs.start({...spec,run});
      return run.id;
    });
    let waited = false;
    for (let i=0; i<150 && !waited; i++) {
      waited = ids.some(id=>runs.get(id).activeOperation?.startsWith("等待主机资源"));
      await new Promise(r=>setTimeout(r,25));
    }
    await runs.drain();
    expect(waited).toBe(true);
    expect(ids.map(id=>runs.get(id).status)).toEqual(["completed","completed"]);
    expect(store.readJobs()).toHaveLength(2);
  });

  it("确定性错误立即阻塞，保留日志", async () => {
    const plan = buildPlan();
    store.upsertPlan(plan);
    writeFileSync(path.join(workspaceOf(), "mode.txt"), "fail", "utf8");
    registerResearchStages({ store, cfg, registry, runs });
    const finished = await startRun(plan);
    expect(finished.status).toBe("blocked");
    expect(finished.error).toContain("收敛发散");
    expect(store.readJobs({ runId: RUN_ID })).toHaveLength(1);
    expect(store.readMetrics({ runId: RUN_ID })).toHaveLength(0);
  });

  it("临时故障只重试两次，各次作业独立", async () => {
    const plan = buildPlan();
    store.upsertPlan(plan);
    writeFileSync(path.join(workspaceOf(), "train.mjs"), "console.error('ECONNRESET'); process.exit(1)");
    registerResearchStages({ store, cfg, registry, runs });
    const finished = await startRun(plan);
    expect(finished.status).toBe("blocked");
    expect(store.readJobs({ runId: RUN_ID })).toHaveLength(3);
    const events = store.readRunEvents(SESSION_ID).events;
    expect(events.filter(e => e.payload.action === "retry")).toHaveLength(2);
  }, 15000);

  it("资源缺失时 prepare 阶段如实阻塞", async () => {
    const plan = buildPlan();
    plan.resourceAssignments = [{ id: "ra1", kind: "dataset", locator: path.join(dir, "missing-dataset") }];
    plan.experiments = [];
    store.upsertPlan(plan);
    registerResearchStages({ store, cfg, registry, runs });

    const finished = await startRun(plan);
    expect(finished.status).toBe("blocked");
    expect(finished.stage).toBe("prepare");
    expect(finished.error).toContain("资源不可用");
    expect(store.readMetrics({ runId: RUN_ID })).toHaveLength(0);
  }, 300_000);

  it("URL 资源在 prepare 阶段真实下载并登记来源", async () => {
    const payload = Buffer.from("x,y\n" + Array.from({ length: 50 }, (_, index) => `${(index / 25 - 1).toFixed(2)},${index > 24 ? 1 : 0}`).join("\n"), "utf8");
    const server: Server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/csv", "content-length": String(payload.length) });
      res.end(payload);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const url = `http://127.0.0.1:${port}/remote-dataset.csv`;

    const plan = buildPlan();
    plan.experiments = [];
    plan.resourceAssignments = [{ id: "ra-remote", kind: "dataset", locator: url }];
    store.upsertPlan(plan);
    registerResearchStages({ store, cfg, registry, runs });

    try {
      const finished = await startRun(plan);
      expect(["completed", "blocked"]).toContain(finished.status);

      const downloaded = path.join(dir, "workspaces", RUN_ID, "remote-dataset.csv");
      expect(existsSync(downloaded)).toBe(true);
      expect(readFileSync(downloaded)).toEqual(payload);

      const sources = store.readSources().filter((item) => item.locator === url);
      const available = sources.filter((item) => item.accessStatus === "available");
      expect(available.length).toBeGreaterThan(0);
      expect(available[0].hash?.length).toBeGreaterThan(16);
      expect(sources.some((item) => item.accessStatus === "unavailable")).toBe(true);

      const manifest = JSON.parse(readFileSync(path.join(dir, "workspaces", RUN_ID, "resources.json"), "utf8")) as { entries: Array<{ locator: string; exists: boolean }> };
      expect(manifest.entries.some((entry) => entry.locator === downloaded && entry.exists)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 300_000);
});