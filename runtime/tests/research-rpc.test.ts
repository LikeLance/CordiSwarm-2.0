/** server.ts 科研 RPC 契约测试：请求校验、幂等、归属、版本冲突与事件去重。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";
import type { ResearchPlan, Session } from "../src/swarm/types.ts";

interface RpcReply {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
  code?: string;
}

async function waitFor(fn: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (fn()) return true;
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const SESSION_ID = "session-rpc-1";
const TEAM_ID = "team-rpc-1";
const PLAN_ID = "plan-rpc-1";

function makePlan(version: number): ResearchPlan {
  return {
    id: PLAN_ID,
    teamId: TEAM_ID,
    sessionId: SESSION_ID,
    version,
    intentVersion: 1,
    objective: "验证 TGRS 场景分割的边界精度",
    hypotheses: [
      { id: "h1", statement: "多尺度注意力改善边界", rationale: "知识库入口 R001", sourceRefs: [], status: "proposed" },
    ],
    experiments: [
      {
        id: "e1",
        title: "基线对比",
        purpose: "comparison",
        datasetRef: "ds-1",
        modelRef: "weights-1",
        codePath: "train.py",
        evaluationCommand: "python train.py",
        metrics: ["miou"],
      },
    ],
    resourceAssignments: [{ id: "ra1", kind: "dataset", locator: "/data/ds-1" }],
    evidenceCriteria: ["experiment.metrics"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("科研 RPC 契约", () => {
  let dir: string;
  let handle: ServerHandle;

  async function rpc(method: string, params: unknown): Promise<RpcReply> {
    const response = await fetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as RpcReply;
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-rpc-"));
    resetResearchServices();
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "workspaces"), maxConcurrentJobs: 2 }],
      }),
    });
    const store = handle.services.store;
    const session: Session = {
      id: SESSION_ID,
      mode: "research",
      teamId: TEAM_ID,
      title: "科研会话",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    store.upsertSession(session);
    store.createSession({ id: "session-other", title: "另一个会话", mode: "general" });
    store.upsertPlan(makePlan(1));
  });

  afterEach(async () => {
    await handle.close();
    resetResearchServices();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("三个审批按两个并行、一个排队调度，暂停从队列移除，恢复后只执行一次", async () => {
    const { runs, store } = handle.services;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started: string[] = [];
    runs.registerStage("prepare", async ({ run }) => {
      started.push(run.sessionId);
      await gate;
      return { status: "completed" };
    });
    const ids: string[] = [];
    try {
      for (let i=1; i<=3; i++) {
        const sessionId = "session-rpc-" + i;
        const teamId = "team-rpc-" + i;
        const planId = "plan-rpc-" + i;
        if (i > 1) {
          store.upsertSession({ ...store.readSession(SESSION_ID)!, id: sessionId, teamId });
          store.upsertPlan({ ...makePlan(1), id: planId, sessionId, teamId });
        }
        const reply = await rpc("swarm.plan.review", { teamId, planId, version: 1, decision: "approve", clientRequestId: "parallel-" + i });
        expect(reply.ok, reply.error).toBe(true);
        ids.push(String(reply.result?.runId));
      }
      expect(started).toEqual([SESSION_ID, "session-rpc-2"]);
      for (const method of ["agent.session.activity", "agent.session.list"]) {
        const rows = (await rpc(method, {})).result?.sessions as Array<{runId?:string; running:boolean}>;
        expect(rows.filter(s => s.running)).toHaveLength(2);
        expect(rows.find(s => s.runId === ids[2])).toMatchObject({runStatus:"queued", queuePosition:1, running:false});
      }
      const runId = ids[2]!;
      expect((await rpc("swarm.run.results", {runId, sessionId:SESSION_ID})).code).toBe("ACCESS_DENIED");
      for (const action of ["pause", "resume"]) {
        const reply = await rpc("swarm.run.control", {runId, action, expectedVersion:runs.get(runId).version, clientRequestId:action});
        expect(reply.ok, reply.error).toBe(true);
        expect(runs.queuePosition(runId)).toBe(action === "pause" ? null : 1);
      }
    } finally { release(); }
    await runs.drain();
    expect(started).toEqual([SESSION_ID,"session-rpc-2","session-rpc-3"]);
    expect(ids.map(id => runs.get(id).status)).toEqual(["completed","completed","completed"]);
  });

  it("请求校验与缺失资源返回错误码", async () => {
    const missing = await rpc("swarm.plan.review", { planId: PLAN_ID, version: 1, decision: "approve", clientRequestId: "c1" });
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe("INVALID_INPUT");

    const badDecision = await rpc("swarm.plan.review", {
      teamId: TEAM_ID,
      planId: PLAN_ID,
      version: 1,
      decision: "maybe",
      clientRequestId: "c2",
    });
    expect(badDecision.code).toBe("INVALID_INPUT");

    const unknownRun = await rpc("swarm.run.get", { runId: "nope" });
    expect(unknownRun.code).toBe("NOT_FOUND");

    const both = await rpc("swarm.run.events", { runId: "a", sessionId: "b" });
    expect(both.code).toBe("INVALID_INPUT");
    const neither = await rpc("swarm.run.events", {});
    expect(neither.code).toBe("INVALID_INPUT");

    const badAction = await rpc("swarm.run.control", { runId: "r", action: "freeze", expectedVersion: 1, clientRequestId: "c3" });
    expect(badAction.code).toBe("INVALID_INPUT");
  });

  it("未批准的计划不能启动运行，批准后返回唯一 queued 运行", async () => {
    const early = await rpc("swarm.run.start", { teamId: TEAM_ID, planId: PLAN_ID, planVersion: 1, clientRequestId: "s1" });
    expect(early.code).toBe("APPROVAL_REQUIRED");

    const approved = await rpc("swarm.plan.review", {
      teamId: TEAM_ID,
      planId: PLAN_ID,
      version: 1,
      decision: "approve",
      clientRequestId: "review-1",
    });
    expect(approved.ok).toBe(true);
    expect(approved.result?.status).toBe("queued");
    const runId = String(approved.result?.runId);
    expect(runId).not.toBe("");

    const started = await rpc("swarm.run.start", { teamId: TEAM_ID, planId: PLAN_ID, planVersion: 1, clientRequestId: "start-1" });
    expect(started.ok).toBe(true);
    expect(started.result?.runId).toBe(runId);

    const view = await rpc("swarm.run.get", { runId });
    expect(view.ok).toBe(true);
    expect(view.result?.planVersion).toBe(1);
    expect(view.result?.intentVersion).toBe(1);
    expect(["queued", "running", "blocked", "completed"]).toContain(String(view.result?.status));
  });

  it("修改计划（revise）保存反馈并回到 awaiting_approval", async () => {
    const revised = await rpc("swarm.plan.review", {
      teamId: TEAM_ID,
      planId: PLAN_ID,
      version: 1,
      decision: "revise",
      feedback: "补充消融实验",
      clientRequestId: "review-2",
    });
    expect(revised.ok).toBe(true);
    expect(revised.result?.status).toBe("awaiting_approval");
    const approval = revised.result?.approval as { status?: string; feedback?: string } | undefined;
    expect(approval?.status).toBe("rejected");
    expect(approval?.feedback).toBe("补充消融实验");
  });

  it("clientRequestId 幂等：同参数返回原结果，同 ID 不同参数返回 VERSION_CONFLICT", async () => {
    const params = { teamId: TEAM_ID, planId: PLAN_ID, version: 1, decision: "approve", clientRequestId: "same-1" };
    const first = await rpc("swarm.plan.review", params);
    const replay = await rpc("swarm.plan.review", { ...params });
    expect(replay.result).toEqual(first.result);

    const conflict = await rpc("swarm.plan.review", { ...params, decision: "revise" });
    expect(conflict.code).toBe("VERSION_CONFLICT");
  });

  it("陈旧计划版本与陈旧运行版本都返回 VERSION_CONFLICT", async () => {
    handle.services.store.upsertPlan(makePlan(2));
    const stale = await rpc("swarm.plan.review", {
      teamId: TEAM_ID,
      planId: PLAN_ID,
      version: 1,
      decision: "approve",
      clientRequestId: "stale-1",
    });
    expect(stale.code).toBe("VERSION_CONFLICT");

    const approved = await rpc("swarm.plan.review", {
      teamId: TEAM_ID,
      planId: PLAN_ID,
      version: 2,
      decision: "approve",
      clientRequestId: "review-3",
    });
    const runId = String(approved.result?.runId);
    const staleControl = await rpc("swarm.run.control", {
      runId,
      action: "pause",
      expectedVersion: 99,
      clientRequestId: "ctl-1",
    });
    expect(staleControl.code).toBe("VERSION_CONFLICT");
  });

  it("事件按会话序号分页，游标重读不重复", async () => {
    const approved = await rpc("swarm.plan.review", {
      teamId: TEAM_ID,
      planId: PLAN_ID,
      version: 1,
      decision: "approve",
      clientRequestId: "review-4",
    });
    const runId = String(approved.result?.runId);
    await new Promise((resolve) => setTimeout(resolve, 300));

    const page = await rpc("swarm.run.events", { runId, afterSequence: 0, limit: 2 });
    expect(page.ok).toBe(true);
    const events = page.result?.events as Array<{ sequence: number; runId?: string; type: string }>;
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => event.runId === runId)).toBe(true);
    expect(events.map((event) => event.sequence)).toEqual([...events.map((event) => event.sequence)].sort((a, b) => a - b));

    const cursor = Number(page.result?.nextSequence ?? 0);
    const next = await rpc("swarm.run.events", { runId, afterSequence: cursor, limit: 100 });
    const nextEvents = next.result?.events as Array<{ sequence: number }>;
    expect(nextEvents.every((event) => event.sequence > cursor)).toBe(true);
    expect(new Set([...events, ...nextEvents].map((event) => event.sequence)).size).toBe(events.length + nextEvents.length);
  });

  /** 只保留 prepare 阶段的受控处理器；其余阶段停在阶段边界，便于验证控制语义。 */
  function stubLaterStages(): void {
    for (const stage of ["experiment", "evaluate", "learn", "figures", "write", "validate", "deliver"] as const) {
      handle.services.runs.registerStage(stage, async () => ({ error: `测试未接入 ${stage} 阶段` }));
    }
  }

  it("控制命令走真实作业回执，暂停后 resume 回到 queued", async () => {
    stubLaterStages();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    handle.services.runs.registerStage("prepare", async (ctx) => {
      ctx.step("准备资源");
      await gate;
      return { next: "experiment", operation: "准备完成" };
    });

    const approved = await rpc("swarm.plan.review", {
      teamId: TEAM_ID,
      planId: PLAN_ID,
      version: 1,
      decision: "approve",
      clientRequestId: "review-5",
    });
    const runId = String(approved.result?.runId);

    await new Promise((resolve) => setTimeout(resolve, 200));
    const running = await rpc("swarm.run.get", { runId });
    expect(["queued", "running", "blocked"]).toContain(String(running.result?.status));

    const paused = await rpc("swarm.run.control", {
      runId,
      action: "pause",
      expectedVersion: Number(running.result?.version),
      clientRequestId: "ctl-2",
    });
    expect(paused.ok).toBe(true);
    expect(paused.result?.run).toMatchObject({ status: "paused" });

    const resumed = await rpc("swarm.run.control", {
      runId,
      action: "resume",
      expectedVersion: Number((paused.result?.run as { version?: number } | undefined)?.version),
      clientRequestId: "ctl-3",
    });
    expect(resumed.ok).toBe(true);
    expect(resumed.result?.run).toMatchObject({ status: "queued" });

    release();
    const advanced = await waitFor(() => handle.services.store.readRun(runId)?.stage === "experiment");
    expect(advanced).toBe(true);
    const current = await rpc("swarm.run.get", { runId });
    const stopped = await rpc("swarm.run.control", {
      runId,
      action: "stop",
      expectedVersion: Number(current.result?.version),
      clientRequestId: "ctl-4",
    });
    expect(stopped.ok).toBe(true);
    expect(stopped.result?.run).toMatchObject({ status: "stopped" });
    const replay = await rpc("swarm.plan.review", {
      teamId: TEAM_ID, planId: PLAN_ID, version: 1, decision: "approve", clientRequestId: "approve-again"
    });
    expect(replay.result?.status).toBe("stopped");
    expect(await handle.services.runs.recover()).toEqual([]);
    expect(handle.services.runs.get(runId).status).toBe("stopped");
  });

  it("通用产物按会话归属读取，跨会话返回 ACCESS_DENIED", async () => {
    const workspace = path.join(dir, "workspaces", "shared");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(path.join(workspace, "notes.txt"), "第一段内容", "utf8");
    handle.services.store.registerArtifact({
      id: "artifact-1",
      sessionId: SESSION_ID,
      hostId: "local",
      workspacePath: workspace,
      kind: "file",
      relativePath: "notes.txt",
      hash: "hash-1",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    const read = await rpc("swarm.artifact.read", { sessionId: SESSION_ID, artifactId: "artifact-1" });
    expect(read.ok).toBe(true);
    expect(read.result?.content).toContain("第一段内容");

    const denied = await rpc("swarm.artifact.read", { sessionId: "session-other", artifactId: "artifact-1" });
    expect(denied.code).toBe("ACCESS_DENIED");

    const missing = await rpc("swarm.artifact.read", { sessionId: SESSION_ID, artifactId: "artifact-missing" });
    expect(missing.code).toBe("NOT_FOUND");
  });

  it("高风险审批摘要不匹配返回 VERSION_CONFLICT，拒绝后保留拒绝结果", async () => {
    const digest = "digest-destructive-1";
    handle.services.store.upsertApproval({
      id: "approval-danger-1",
      sessionId: SESSION_ID,
      kind: "destructive",
      subjectVersion: 1,
      actionDigest: digest,
      status: "pending",
      summary: "删除原始数据 /data/raw",
      requestedAt: "2026-01-01T00:00:00.000Z",
    });

    const mismatch = await rpc("agent.approval.resolve", {
      sessionId: SESSION_ID,
      approvalId: "approval-danger-1",
      actionDigest: "other-digest",
      decision: "approve",
      clientRequestId: "ap-1",
    });
    expect(mismatch.code).toBe("VERSION_CONFLICT");

    const rejected = await rpc("agent.approval.resolve", {
      sessionId: SESSION_ID,
      approvalId: "approval-danger-1",
      actionDigest: digest,
      decision: "reject",
      clientRequestId: "ap-2",
    });
    expect(rejected.ok).toBe(true);
    expect(rejected.result?.status).toBe("rejected");
    expect(handle.services.store.readApproval("approval-danger-1")?.status).toBe("rejected");

    const foreign = await rpc("agent.approval.resolve", {
      sessionId: "session-other",
      approvalId: "approval-danger-1",
      actionDigest: digest,
      decision: "approve",
      clientRequestId: "ap-3",
    });
    expect(foreign.code).toBe("ACCESS_DENIED");
  });

  it("运行事件流按游标补读并在终态结束", async () => {
    handle.services.runs.registerStage("prepare", async () => ({ status: "completed" }));
    const approved = await rpc("swarm.plan.review", {
      teamId: TEAM_ID,
      planId: PLAN_ID,
      version: 1,
      decision: "approve",
      clientRequestId: "review-6",
    });
    const runId = String(approved.result?.runId);

    const response = await fetch(`http://127.0.0.1:${handle.port}/rpc/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "swarm.run.stream", params: { runId, afterSequence: 0 } }),
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("event: run.status");
    expect(text).toContain(runId);
  });

  it("运行摘要包含最终/最近一次意图拟合与未覆盖差距", async () => {
    const approved = await rpc("swarm.plan.review", {
      teamId: TEAM_ID,
      planId: PLAN_ID,
      version: 1,
      decision: "approve",
      clientRequestId: "review-fit",
    });
    const runId = String(approved.result?.runId);

    handle.services.store.appendAlignment({
      runId,
      round: 2,
      alignment: {
        objective: "验证 TGRS 场景分割的边界精度",
        round: 2,
        status: "adjusting",
        score: 0.75,
        requiredAligned: false,
        fits: [{ criterionId: "c1", description: "指标已记录", status: "aligned", evidence: "3 条指标" }],
        openGaps: ["标准「稿件达到投稿准备完成」未满足"],
        nextActions: ["完成图稿与论文校验"],
      },
    });

    const view = await rpc("swarm.run.get", { runId });
    expect(view.ok).toBe(true);
    const alignment = view.result?.alignment as { round: number; status: string; score: number; final: boolean; openGaps: string[] } | null;
    expect(alignment).not.toBeNull();
    expect(alignment?.round).toBe(2);
    expect(alignment?.status).toBe("adjusting");
    expect(alignment?.score).toBeCloseTo(0.75, 4);
    expect(alignment?.openGaps.join(" ")).toContain("投稿准备完成");

    const sessionView = await rpc("agent.session.get", { sessionId: SESSION_ID });
    const sessionRun = sessionView.result?.run as { alignment?: { status: string } } | null;
    expect(sessionRun?.alignment?.status).toBe("adjusting");
  });
});