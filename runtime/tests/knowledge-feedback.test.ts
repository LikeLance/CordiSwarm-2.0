/** plugins/knowledge-feedback.ts 测试：真实失败提取、经验沉淀与检索（全部使用隔离临时目录）。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig, type RuntimeConfig } from "../src/config.ts";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import {
  createKnowledgeFeedbackPlugin,
  type FailureLesson,
  type SuggestItem,
} from "../src/plugins/knowledge-feedback.ts";
import type { Experience, IntentAlignment, ResearchPlan, ResearchRun, Team } from "../src/swarm/types.ts";

const TEAM_A = "team-kf-a";
const TEAM_B = "team-kf-b";
const SESSION_ID = "session-kf-1";
const PLAN_A = "plan-kf-a";
const PLAN_B = "plan-kf-b";
const RUN_FAILED = "run-kf-failed";
const RUN_STOPPED = "run-kf-stopped";
const RUN_METRIC_MISSING = "run-kf-metric-missing";
const RUN_CLEAN = "run-kf-clean";
const GOAL_A = "验证多尺度注意力对遥感分割的提升";
const GOAL_B = "图神经网络节点分类鲁棒性";
const AT = "2026-09-01T10:00:00.000Z";

/** collect 返回的失败项；provider 走位置参数，这里给出测试用的方法签名。 */
interface FeedbackApi {
  collect(options?: { sessionId?: string; runId?: string; limit?: number }): Promise<{ lessons: FailureLesson[] }>;
  distill(input: { runId: string; lesson: FailureLesson }): Promise<{ experience: Experience; lessonLine: string }>;
  suggest(input: { query: string; limit?: number }): Promise<{ items: SuggestItem[] }>;
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2), "utf8");
}

/** 仓库知识库 lessons.md 的当前内容（缺失返回 null），用于核对测试不写生产路径。 */
function readRepoLessons(): string | null {
  const file = path.join(loadConfig().repoRoot, "knowledge", "lessons.md");
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

function makeTeam(id: string, goal: string, status: Team["status"]): Team {
  return {
    id,
    goal,
    status,
    roles: { explorer: id + "-e", worker: id + "-w", validator: id + "-v" },
    createdAt: AT,
    updatedAt: AT,
  };
}

function makePlan(id: string, teamId: string, objective: string, sessionId = SESSION_ID): ResearchPlan {
  return {
    id,
    teamId,
    sessionId,
    version: 1,
    intentVersion: 1,
    objective,
    hypotheses: [],
    experiments: [],
    resourceAssignments: [],
    evidenceCriteria: [],
    createdAt: AT,
    updatedAt: AT,
  };
}

function makeRun(id: string, teamId: string, planId: string, patch: Partial<ResearchRun> = {}): ResearchRun {
  return {
    id,
    teamId,
    sessionId: SESSION_ID,
    planId,
    planVersion: 1,
    intentVersion: 1,
    version: 1,
    status: "running",
    stage: "experiment",
    jobRefs: [],
    artifactRefs: [],
    lastAppliedMessageSequence: 0,
    createdAt: AT,
    updatedAt: AT,
    ...patch,
  };
}

/** 失败运行的一轮意图拟合：质量门与证据链两项未过。 */
function failedAlignment(runId: string): IntentAlignment {
  return {
    objective: GOAL_A,
    round: 1,
    status: "adjusting",
    score: 0.5,
    requiredAligned: false,
    fits: [
      {
        criterionId: "quality-gate",
        description: "实验结果满足质量门，并且结论与门禁证据一致",
        evidenceKey: "gates.pass",
        status: "gap",
        score: 0,
        evidence: "gates.pass=false",
        gap: "标准「实验结果满足质量门」未满足",
        nextAction: "围绕 gates.pass 调整下一轮执行，并重新提交证据",
      },
      {
        criterionId: "traceable-evidence",
        description: "实验产物完整、可读取、可复核",
        evidenceKey: "experiment.valid",
        status: "aligned",
        score: 1,
        evidence: "实验产物完整",
        nextAction: "保持当前证据链并进入下一项",
      },
    ],
    openGaps: ["标准「实验结果满足质量门」未满足"],
    nextActions: ["围绕 gates.pass 调整下一轮执行，并重新提交证据"],
  };
}

/** 审计报告：运行时审计未通过 + W4 审计声明 P0/P1。 */
function seedAuditFiles(dir: string): void {
  writeJson(path.join(dir, "runtime", "reports", "audit-report.json"), {
    generatedAt: "2026-09-01T09:00:00.000Z",
    ok: false,
    rounds: 30,
    summary: { rounds: 30, completed: 28, crashes: 2 },
    checks: [
      { id: "no-crash", label: "稳定性：全部轮次完整收敛", pass: false, detail: "rounds=30, completed=28, crashes=2" },
      { id: "verdict-legal", label: "verdict 合法性", pass: true, detail: "approved=28, invalidated=2" },
    ],
  });
  writeJson(path.join(dir, ".neural-paper", "reviews", "audit", "audit-result.json"), {
    generatedAt: "2026-09-01T09:30:00.000Z",
    verdict: "revise",
    p0: ["复现实验未标注随机 seed"],
    p1: [{ message: "图 2 缺少坐标轴单位" }],
  });
}

describe("knowledge-feedback 失败回流", () => {
  let dir: string;
  let cfg: RuntimeConfig;
  let store: SwarmStore;
  let api: FeedbackApi;
  let repoLessonsBefore: string | null = null;

  beforeEach(() => {
    repoLessonsBefore = readRepoLessons();
    dir = mkdtempSync(path.join(tmpdir(), "cordis-knowledge-feedback-"));
    cfg = loadConfig({
      repoRoot: dir,
      storeDir: path.join(dir, "store"),
      knowledgeDir: path.join(dir, "knowledge"),
      agentWorkspaceRoot: path.join(dir, "workspaces"),
    });
    store = new SwarmStore(cfg.storeDir);
    api = createKnowledgeFeedbackPlugin(cfg).provider as unknown as FeedbackApi;

    store.upsertTeam(makeTeam(TEAM_A, GOAL_A, "failed"));
    store.upsertTeam(makeTeam(TEAM_B, GOAL_B, "failed"));
    store.upsertPlan(makePlan(PLAN_A, TEAM_A, GOAL_A));
    store.upsertPlan(makePlan(PLAN_B, TEAM_B, GOAL_B));

    store.upsertRun(
      makeRun(RUN_FAILED, TEAM_A, PLAN_A, {
        status: "failed",
        stage: "experiment",
        error: "训练失败: 收敛发散",
        artifactRefs: ["artifact-log-1"],
        progress: { completed: 1, total: 3, unit: "experiment" },
      }),
    );
    store.upsertRun(
      makeRun(RUN_STOPPED, TEAM_B, PLAN_B, {
        status: "stopped",
        stage: "experiment",
        error: "显存不足，训练中断",
      }),
    );
    store.upsertRun(makeRun(RUN_METRIC_MISSING, TEAM_A, PLAN_A, { status: "running", stage: "validate" }));

    store.appendRunEvent({
      sessionId: SESSION_ID,
      runId: RUN_FAILED,
      type: "run.error",
      payload: { experimentId: "exp-baseline", fingerprint: "exit=1 训练失败", consecutive: 2, action: "switch_strategy" },
    });
    store.appendAlignment({ runId: RUN_FAILED, round: 1, alignment: failedAlignment(RUN_FAILED) });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("collect 提取运行失败、run.error、门禁未过与指标缺失", async () => {
    const { lessons } = await api.collect({});
    const codes = lessons.map((item) => item.code);
    expect(codes).toContain("RUN_FAILED");
    expect(codes).toContain("RUN_STOPPED");
    expect(codes).toContain("RUN_ERROR");
    expect(codes).toContain("GATE_NOT_PASSED");
    expect(codes).toContain("METRIC_MISSING");

    const failed = lessons.find((item) => item.code === "RUN_FAILED");
    expect(failed).toMatchObject({ runId: RUN_FAILED, stage: "experiment", message: "训练失败: 收敛发散", at: AT });
    expect(failed?.evidence).toContain("artifactRef=artifact-log-1");
    expect(failed?.evidence).toContain("progress=1/3experiment");

    const stopped = lessons.find((item) => item.code === "RUN_STOPPED");
    expect(stopped).toMatchObject({ runId: RUN_STOPPED, message: "显存不足，训练中断" });

    const error = lessons.find((item) => item.code === "RUN_ERROR");
    expect(error?.runId).toBe(RUN_FAILED);
    expect(error?.message).toContain("exp-baseline");
    expect(error?.message).toContain("exit=1 训练失败");
    expect(error?.evidence).toContain("action=switch_strategy");

    const gate = lessons.find((item) => item.code === "GATE_NOT_PASSED");
    expect(gate?.runId).toBe(RUN_FAILED);
    expect(gate?.message).toContain("标准「实验结果满足质量门」未满足");
    expect(gate?.evidence).toContain("quality-gate:gap");
    expect(gate?.evidence).toContain("score=0.5");

    const missing = lessons.find((item) => item.code === "METRIC_MISSING");
    expect(missing).toMatchObject({ runId: RUN_METRIC_MISSING, stage: "validate" });
    expect(missing?.message).toContain("validate");

    // 运行已失败时不再重复报指标缺失
    expect(lessons.filter((item) => item.code === "METRIC_MISSING")).toHaveLength(1);
  });

  it("collect 支持按 runId / sessionId 收敛并限制条数", async () => {
    const byRun = await api.collect({ runId: RUN_FAILED });
    expect(byRun.lessons.length).toBeGreaterThan(0);
    expect(byRun.lessons.every((item) => item.runId === RUN_FAILED)).toBe(true);
    expect(byRun.lessons.some((item) => item.code === "METRIC_MISSING")).toBe(false);

    const limited = await api.collect({ limit: 2 });
    expect(limited.lessons).toHaveLength(2);

    const bySession = await api.collect({ sessionId: SESSION_ID });
    expect(bySession.lessons.every((item) => item.runId !== "")).toBe(true);
  });

  it("collect 提取审计 P0/P1 与运行时审计未通过项，且只在全局收集时返回", async () => {
    seedAuditFiles(dir);
    const { lessons } = await api.collect({});
    const codes = lessons.map((item) => item.code);
    expect(codes).toContain("AUDIT_FAIL");
    expect(codes).toContain("AUDIT_P0");
    expect(codes).toContain("AUDIT_P1");

    const p0 = lessons.find((item) => item.code === "AUDIT_P0");
    expect(p0).toMatchObject({ runId: "", stage: "validate", message: "复现实验未标注随机 seed" });
    expect(p0?.evidence).toContain("report=.neural-paper/reviews/audit/audit-result.json");

    const p1 = lessons.find((item) => item.code === "AUDIT_P1");
    expect(p1?.message).toBe("图 2 缺少坐标轴单位");

    const auditFail = lessons.find((item) => item.code === "AUDIT_FAIL");
    expect(auditFail?.message).toContain("稳定性：全部轮次完整收敛");
    expect(auditFail?.evidence).toContain("check=no-crash");

    const scoped = await api.collect({ sessionId: SESSION_ID });
    expect(scoped.lessons.some((item) => item.code.startsWith("AUDIT_"))).toBe(false);
  });

  it("collect runId 不存在 → NOT_FOUND", async () => {
    await expect(api.collect({ runId: "run-missing" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("distill 沉淀经验到 store 并写入 knowledge/lessons.md", async () => {
    const { lessons } = await api.collect({ runId: RUN_FAILED });
    const lesson = lessons.find((item) => item.code === "RUN_FAILED");
    expect(lesson).toBeDefined();

    const { experience, lessonLine } = await api.distill({ runId: RUN_FAILED, lesson: lesson! });
    expect(experience.goal).toBe(GOAL_A);
    expect(experience.teamId).toBe(TEAM_A);
    expect(experience.verdict).toBe("invalidated");
    expect(experience.score).toBe(0.5);
    expect(experience.tags).toEqual(["RUN_FAILED", "experiment"]);
    expect(experience.artifactRefs).toEqual(["artifact-log-1"]);
    expect(experience.intentVersion).toBe(1);
    expect(experience.planVersion).toBe(1);
    expect(experience.reflection).toContain("训练失败: 收敛发散");
    expect(experience.reflection).toContain("RUN_FAILED");
    expect(experience.reflection).toContain("证据：");

    const persisted = store.readExperiences();
    expect(persisted).toHaveLength(1);
    expect(persisted[0].id).toBe(experience.id);

    expect(store.readLessons()).toContain(lessonLine);
    const lessonFile = path.join(dir, "knowledge", "lessons.md");
    expect(existsSync(lessonFile)).toBe(true);
    const lines = readFileSync(lessonFile, "utf8").split("\n").filter(Boolean);
    expect(lines).toEqual([lessonLine]);
    expect(lessonLine).toContain(RUN_FAILED);
    expect(lessonLine).toContain("训练失败: 收敛发散");
    expect(lessonLine).toContain(experience.id);

    // 隔离：不写生产 store，也不写仓库知识库
    expect(existsSync(path.join(dir, "runtime", "store"))).toBe(false);
    expect(readRepoLessons()).toBe(repoLessonsBefore);
  });

  it("distill 把审计失败项绑定到运行；lesson.runId 不一致 → INVALID_INPUT", async () => {
    seedAuditFiles(dir);
    const { lessons } = await api.collect({});
    const auditLesson = lessons.find((item) => item.code === "AUDIT_P0")!;
    const { experience, lessonLine } = await api.distill({ runId: RUN_FAILED, lesson: auditLesson });
    expect(experience.reflection).toContain("复现实验未标注随机 seed");
    expect(experience.tags).toEqual(["AUDIT_P0", "validate"]);
    expect(lessonLine).toContain("仓库");

    const mismatch = lessons.find((item) => item.code === "RUN_STOPPED")!;
    await expect(api.distill({ runId: RUN_FAILED, lesson: mismatch })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  });

  it("distill runId 不存在 → NOT_FOUND", async () => {
    const { lessons } = await api.collect({ runId: RUN_STOPPED });
    await expect(api.distill({ runId: "run-missing", lesson: lessons[0] })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("suggest 按关键词命中已沉淀经验", async () => {
    const failed = (await api.collect({ runId: RUN_FAILED })).lessons.find((item) => item.code === "RUN_FAILED")!;
    const stopped = (await api.collect({ runId: RUN_STOPPED })).lessons.find((item) => item.code === "RUN_STOPPED")!;
    await api.distill({ runId: RUN_FAILED, lesson: failed });
    await api.distill({ runId: RUN_STOPPED, lesson: stopped });

    const hit = await api.suggest({ query: "显存不足" });
    expect(hit.items[0].goal).toBe(GOAL_B);
    expect(hit.items[0].verdict).toBe("partial");
    expect(hit.items[0].reflection).toContain("显存不足，训练中断");
    expect(Object.keys(hit.items[0]).sort()).toEqual(["goal", "id", "reflection", "score", "tags", "verdict"]);

    const other = await api.suggest({ query: "遥感分割", limit: 1 });
    expect(other.items).toHaveLength(1);
    expect(other.items[0].goal).toBe(GOAL_A);

    await expect(api.suggest({ query: "   " })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("插件以 knowledge.feedback.collect|distill|suggest 暴露服务", async () => {
    const plugin = createKnowledgeFeedbackPlugin(cfg);
    expect(plugin.name).toBe("knowledge-feedback");
    expect(plugin.def.service).toBe("knowledge.feedback");
    expect(plugin.def.methods).toEqual(["collect", "distill", "suggest"]);

    const registry = new CapabilityRegistry();
    registry.register(plugin);
    await registry.mount("knowledge-feedback");
    const result = (await registry.call("knowledge.feedback.collect", [{ runId: RUN_FAILED }])) as {
      lessons: FailureLesson[];
    };
    expect(result.lessons.some((item) => item.code === "RUN_FAILED")).toBe(true);
  });
});

describe("knowledge-feedback 无失败", () => {
  let dir: string;
  let cfg: RuntimeConfig;
  let store: SwarmStore;
  let api: FeedbackApi;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-knowledge-feedback-clean-"));
    cfg = loadConfig({
      repoRoot: dir,
      storeDir: path.join(dir, "store"),
      knowledgeDir: path.join(dir, "knowledge"),
      agentWorkspaceRoot: path.join(dir, "workspaces"),
    });
    store = new SwarmStore(cfg.storeDir);
    api = createKnowledgeFeedbackPlugin(cfg).provider as unknown as FeedbackApi;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("空 store 返回空数组", async () => {
    const { lessons } = await api.collect({});
    expect(lessons).toEqual([]);
  });

  it("已完成且有指标、拟合通过的运行不产生失败项", async () => {
    store.upsertTeam(makeTeam(TEAM_A, GOAL_A, "converged"));
    store.upsertPlan(makePlan(PLAN_A, TEAM_A, GOAL_A));
    store.upsertRun(
      makeRun(RUN_CLEAN, TEAM_A, PLAN_A, {
        status: "completed",
        stage: "deliver",
        progress: { completed: 3, total: 3, unit: "experiment" },
        artifactRefs: ["artifact-final-1"],
      }),
    );
    store.appendAlignment({
      runId: RUN_CLEAN,
      round: 1,
      alignment: {
        objective: GOAL_A,
        round: 1,
        status: "aligned",
        score: 1,
        requiredAligned: true,
        fits: [
          {
            criterionId: "quality-gate",
            description: "实验结果满足质量门",
            evidenceKey: "gates.pass",
            status: "aligned",
            score: 1,
            evidence: "gates.pass=true",
            nextAction: "保持当前证据链并进入下一项",
          },
        ],
        openGaps: [],
        nextActions: [],
      },
    });
    store.appendMetric({
      id: "metric-1",
      runId: RUN_CLEAN,
      artifactId: "artifact-final-1",
      metricName: "auc",
      value: 0.93,
      split: "test",
      datasetRef: "dataset-kf",
      evaluationCommand: "node eval.mjs",
      recordedAt: AT,
    });

    const { lessons } = await api.collect({});
    expect(lessons).toEqual([]);
  });
});
