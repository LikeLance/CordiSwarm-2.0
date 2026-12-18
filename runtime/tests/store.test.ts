/** src/swarm/store.ts（SwarmStore）单元测试。
 *
 * 全部使用临时目录注入 store 参数（不依赖 SWARM_STORE_DIR），
 * beforeEach 用 mkdtemp 建临时目录、afterEach rmSync 清理。
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SwarmStore } from "../src/swarm/store.ts";
import type { Team, Task, Attempt, Outcome, Digest, ResearchRun } from "../src/swarm/types.ts";

function makeTeam(id: string): Team {
  return {
    id,
    goal: `goal-${id}`,
    status: "created",
    roles: { explorer: "e1", worker: "w1", validator: "v1" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeTask(id: string): Task {
  return {
    id,
    teamId: "t1",
    role: "worker",
    title: `task-${id}`,
    status: "idle",
    validationRounds: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeAttempt(id: string): Attempt {
  return {
    id,
    teamId: "t1",
    taskId: "task1",
    role: "worker",
    action: "submit",
    summary: `attempt-${id}`,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeOutcome(id: string): Outcome {
  return {
    id,
    teamId: "t1",
    goal: "g1",
    verdict: "approved",
    score: 0.8,
    summary: "ok",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeDigest(): Digest {
  return {
    generatedAt: "2026-01-01T00:00:00.000Z",
    goals: [
      { goal: "g1", outcomes: 1, approved: 1, invalidated: 0, recent: 1, avgScore: 0.8 },
    ],
  };
}

describe("SwarmStore", () => {
  let dir: string;
  let store: SwarmStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cordis-store-"));
    store = new SwarmStore(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("空 store 各 read 返回默认值", () => {
    expect(store.readEvents()).toEqual([]);
    expect(store.readOutcomes()).toEqual([]);
    expect(store.readTeams()).toEqual([]);
    expect(store.readTasks()).toEqual([]);
    expect(store.readAttempts()).toEqual([]);
    expect(store.readDigest()).toBeNull();
    expect(store.readLessons()).toEqual([]);
  });

  it("appendEvent→readEvents 1 条且 type/data 一致（含自定义 ts）", () => {
    const ts = "2026-06-01T12:00:00.000Z";
    store.appendEvent({ type: "start", data: { n: 42 }, ts });
    const events = store.readEvents();
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("start");
    expect(events[0]).toMatchObject({ data: { n: 42 }, ts });
  });

  it("appendOutcome→readOutcomes 1 条字段一致", () => {
    const o = makeOutcome("o1");
    store.appendOutcome(o);
    const outcomes = store.readOutcomes();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      id: "o1",
      teamId: "t1",
      goal: "g1",
      verdict: "approved",
      score: 0.8,
      summary: "ok",
    });
  });

  it("saveTeams/saveTasks/saveAttempts 后 read 一致；再次 save 覆盖（数量变化）", () => {
    store.saveTeams([makeTeam("t1")]);
    expect(store.readTeams()).toEqual([makeTeam("t1")]);
    store.saveTeams([makeTeam("t1"), makeTeam("t2")]);
    expect(store.readTeams()).toHaveLength(2);

    store.saveTasks([makeTask("task1")]);
    expect(store.readTasks()).toEqual([makeTask("task1")]);
    store.saveTasks([]);
    expect(store.readTasks()).toEqual([]);

    store.saveAttempts([makeAttempt("a1"), makeAttempt("a2")]);
    expect(store.readAttempts()).toHaveLength(2);
    store.saveAttempts([makeAttempt("a1")]);
    expect(store.readAttempts()).toHaveLength(1);
  });

  it("writeDigest→readDigest 往返；appendLesson 2 次→readLessons 2 行", () => {
    store.writeDigest(makeDigest());
    expect(store.readDigest()).toEqual(makeDigest());

    store.appendLesson("| 2026-01-01 | g1 | approved | ok |");
    store.appendLesson("| 2026-01-02 | g2 | invalidated | bad |");
    expect(store.readLessons()).toHaveLength(2);
  });

  it("experimentDir(\"e1\") 返回 join(dir,\"experiments\",\"e1\") 且目录不存在", () => {
    expect(store.experimentDir("e1")).toBe(path.join(dir, "experiments", "e1"));
    expect(existsSync(store.experimentDir("e1"))).toBe(false);
  });
});

function makeRun(id: string, planVersion: number): ResearchRun {
  return {
    id,
    teamId: "t1",
    sessionId: "s1",
    planId: "plan1",
    planVersion,
    intentVersion: 1,
    version: 1,
    status: "queued",
    stage: "prepare",
    jobRefs: [],
    artifactRefs: [],
    lastAppliedMessageSequence: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("SwarmStore 科研会话与运行数据面", () => {
  let dir: string;
  let store: SwarmStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cordis-session-"));
    store = new SwarmStore(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("会话相互隔离：消息、事件与产物只归属各自的 session", () => {
    store.createSession({ id: "s1", title: "通用", mode: "general" });
    store.createSession({ id: "s2", title: "科研", mode: "research" });
    expect(store.readSessions()).toHaveLength(2);

    store.appendMessage({ id: "m1", sessionId: "s1", kind: "user", content: "a", receivedAt: "2026-01-01T00:00:00.000Z" });
    store.appendMessage({ id: "m2", sessionId: "s2", kind: "user", content: "b", receivedAt: "2026-01-01T00:00:00.000Z" });
    store.appendRunEvent({ sessionId: "s1", type: "run.stage", payload: { stage: "explore" } });
    store.appendRunEvent({ sessionId: "s2", type: "run.stage", payload: { stage: "prepare" } });
    store.registerArtifact({
      id: "a1",
      sessionId: "s1",
      hostId: "local",
      workspacePath: dir,
      kind: "file",
      relativePath: "note.txt",
      hash: "h1",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    expect(store.readMessages("s1").messages.map((m) => m.content)).toEqual(["a"]);
    expect(store.readMessages("s2").messages.map((m) => m.content)).toEqual(["b"]);
    expect(store.readRunEvents("s1").events[0].payload).toEqual({ stage: "explore" });
    expect(store.readRunEvents("s2").events[0].payload).toEqual({ stage: "prepare" });
    expect(store.readArtifacts({ sessionId: "s2" })).toEqual([]);
  });

  it("消息序号在会话内单调递增，游标分页按 sequence 升序且 hasMore 准确", () => {
    store.createSession({ id: "s1", title: "t", mode: "general" });
    for (let i = 0; i < 5; i += 1) {
      const message = store.appendMessage({
        id: `m${i}`,
        sessionId: "s1",
        kind: "user",
        content: `内容${i}`,
        receivedAt: "2026-01-01T00:00:00.000Z",
      });
      expect(message.sequence).toBe(i + 1);
    }

    const first = store.readMessages("s1", { limit: 2 });
    expect(first.messages.map((m) => m.sequence)).toEqual([1, 2]);
    expect(first.nextSequence).toBe(2);
    expect(first.hasMore).toBe(true);

    const second = store.readMessages("s1", { afterSequence: first.nextSequence, limit: 2 });
    expect(second.messages.map((m) => m.sequence)).toEqual([3, 4]);
    expect(second.hasMore).toBe(true);

    const third = store.readMessages("s1", { afterSequence: second.nextSequence, limit: 2 });
    expect(third.messages.map((m) => m.sequence)).toEqual([5]);
    expect(third.hasMore).toBe(false);
    expect(third.nextSequence).toBe(5);
    expect(store.lastMessageSequence("s1")).toBe(5);
  });

  it("会话用量按字段累加并可读回", () => {
    expect(store.readSessionStats("s1")).toBeNull();
    store.addSessionStats("s1", { turns: 2, steps: 3, llmMs: 1000, promptTokens: 900, completionTokens: 100, cachedTokens: 700 });
    const second = store.addSessionStats("s1", { turns: 1, steps: 4, llmMs: 500, promptTokens: 100, completionTokens: 50 });
    expect(second).toMatchObject({
      sessionId: "s1",
      turns: 3,
      steps: 7,
      llmMs: 1500,
      promptTokens: 1000,
      completionTokens: 150,
      cachedTokens: 700,
    });
    expect(store.readSessionStats("s1")?.turns).toBe(3);
    expect(store.readSessionStats("s2")).toBeNull();
  });

  it("最新一页与更早一页：tail 取尾部，beforeSequence 向上翻页", () => {
    store.createSession({ id: "s1", title: "t", mode: "general" });
    for (let i = 0; i < 5; i += 1) {
      store.appendMessage({
        id: `m${i}`,
        sessionId: "s1",
        kind: "user",
        content: `内容${i}`,
        receivedAt: "2026-01-01T00:00:00.000Z",
      });
    }

    const latest = store.readMessages("s1", { tail: true, limit: 2 });
    expect(latest.messages.map((m) => m.sequence)).toEqual([4, 5]);
    expect(latest.previousSequence).toBe(4);
    expect(latest.hasMore).toBe(true);

    const earlier = store.readMessages("s1", { beforeSequence: latest.previousSequence, limit: 2 });
    expect(earlier.messages.map((m) => m.sequence)).toEqual([2, 3]);
    expect(earlier.previousSequence).toBe(2);
    expect(earlier.hasMore).toBe(true);

    const oldest = store.readMessages("s1", { beforeSequence: earlier.previousSequence, limit: 2 });
    expect(oldest.messages.map((m) => m.sequence)).toEqual([1]);
    expect(oldest.previousSequence).toBe(1);
    expect(oldest.hasMore).toBe(false);

    const empty = store.readMessages("s-none", { tail: true, limit: 2 });
    expect(empty.messages).toEqual([]);
    expect(empty.previousSequence).toBeUndefined();
    expect(empty.hasMore).toBe(false);
  });

  it("事件序号独立于消息序号，run 过滤只返回该运行的扫描结果", () => {
    store.createSession({ id: "s1", title: "t", mode: "research" });
    store.appendMessage({ id: "m1", sessionId: "s1", kind: "user", content: "x", receivedAt: "2026-01-01T00:00:00.000Z" });
    store.appendRunEvent({ sessionId: "s1", runId: "r1", type: "run.status", payload: { status: "queued" } });
    store.appendRunEvent({ sessionId: "s1", runId: "r2", type: "run.status", payload: { status: "running" } });
    store.appendRunEvent({ sessionId: "s1", runId: "r1", type: "run.progress", payload: { completed: 1, total: 2 } });

    const all = store.readRunEvents("s1");
    expect(all.events.map((e) => e.sequence)).toEqual([1, 2, 3]);
    expect(store.lastMessageSequence("s1")).toBe(1);

    const r1 = store.readRunEvents("s1", { runId: "r1" });
    expect(r1.events.map((e) => e.type)).toEqual(["run.status", "run.progress"]);
    expect(r1.nextSequence).toBe(3);
    expect(r1.hasMore).toBe(false);
  });

  it("请求幂等：同一 clientRequestId 读回原结果，参数变化由 paramsHash 区分", () => {
    const key = "s1:agent.message.send:req-1";
    store.saveRequestReceipt({
      key,
      sessionId: "s1",
      method: "agent.message.send",
      clientRequestId: "req-1",
      paramsHash: "hash-a",
      result: { messageId: "m1", sequence: 1 },
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    const replay = store.readRequestReceipt("s1", "agent.message.send", "req-1");
    expect(replay?.result).toEqual({ messageId: "m1", sequence: 1 });
    expect(replay?.paramsHash).toBe("hash-a");
    expect(store.readRequestReceipt("s1", "agent.message.send", "req-2")).toBeNull();
    expect(store.readRequestReceipt("s1", "agent.session.get", "req-1")).toBeNull();
  });

  it("运行版本冲突与缺失分别返回 VERSION_CONFLICT / NOT_FOUND", () => {
    const run = makeRun("r1", 1);
    store.createRun(run);
    expect(store.readRun("r1")?.version).toBe(1);

    const updated = store.updateRun("r1", 1, (current) => ({ ...current, status: "running" }));
    expect(updated.version).toBe(2);
    expect(updated.status).toBe("running");
    expect(store.readRun("r1")?.status).toBe("running");

    expect(() => store.updateRun("r1", 1, (current) => current)).toThrowError(/版本冲突/);
    try {
      store.updateRun("r1", 1, (current) => current);
    } catch (error) {
      expect((error as { code?: string }).code).toBe("VERSION_CONFLICT");
    }
    try {
      store.updateRun("missing", 1, (current) => current);
    } catch (error) {
      expect((error as { code?: string }).code).toBe("NOT_FOUND");
    }
  });

  it("批准与 queued 运行在同一提交内发布：重复提交返回同一运行", () => {
    const run = makeRun("r1", 2);
    const receipt = {
      key: "s1:swarm.plan.review:req-9",
      sessionId: "s1",
      method: "swarm.plan.review",
      clientRequestId: "req-9",
      paramsHash: "h",
      result: { runId: "r1" },
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    store.commitApprovalAndRun({
      approval: {
        id: "ap1",
        sessionId: "s1",
        teamId: "t1",
        kind: "plan",
        subjectVersion: 2,
        actionDigest: "d",
        status: "approved",
        summary: "批准计划 v2",
        requestedAt: "2026-01-01T00:00:00.000Z",
        decidedAt: "2026-01-01T00:00:00.000Z",
      },
      run,
      receipt,
    });

    const again = store.commitApprovalAndRun({ approval: store.readApproval("ap1")!, run: makeRun("r2", 2) });
    expect(again.run.id).toBe("r1");
    expect(store.readRuns({ teamId: "t1" })).toHaveLength(1);
    expect(store.findRunByPlan("t1", "plan1", 2)?.id).toBe("r1");
    expect(store.readRequestReceipt("s1", "swarm.plan.review", "req-9")?.result).toEqual({ runId: "r1" });
  });

  it("产物路径校验拒绝越界与缺失，符号链接越界同样拒绝", () => {
    mkdirSync(path.join(dir, "ws"), { recursive: true });
    writeFileSync(path.join(dir, "ws", "ok.txt"), "hello", "utf8");
    const base = { workspacePath: path.join(dir, "ws") };

    expect(store.resolveArtifactPath({ ...base, relativePath: "ok.txt" })).toBe(path.join(dir, "ws", "ok.txt"));
    expect(() => store.resolveArtifactPath({ ...base, relativePath: "../outside.txt" })).toThrowError(/越界/);
    expect(() => store.resolveArtifactPath({ ...base, relativePath: "missing.txt" })).toThrowError(/不存在/);

    writeFileSync(path.join(dir, "outside.txt"), "secret", "utf8");
    let symlinkSupported = true;
    try {
      symlinkSync(path.join(dir, "outside.txt"), path.join(dir, "ws", "link.txt"), "file");
    } catch {
      symlinkSupported = false;
    }
    if (symlinkSupported) {
      const linkPath = path.join(dir, "ws", "link.txt");
      // Windows 无特权时 symlinkSync 可能"创建成功"但链接无法解析（existsSync 为 false）。
      // 越界判定依赖链接能被 realpath 解析的环境（Linux CI 覆盖）；链接不可解析时，
      // 实现只可能走到"不存在"——这条路径同样安全（不会读到越界文件），故两种情况都断言实际行为。
      const resolvable = existsSync(linkPath) && realpathSync(linkPath) !== linkPath;
      expect(() => store.resolveArtifactPath({ ...base, relativePath: "link.txt" }))
        .toThrowError(resolvable ? /越界/ : /不存在/);
    }
  });

  it("指标与来源记录可追溯，空 store 返回空集合", () => {
    expect(store.readMetrics()).toEqual([]);
    expect(store.readSources()).toEqual([]);
    store.appendMetric({
      id: "me1",
      runId: "r1",
      experimentId: "e1",
      artifactId: "a1",
      metricName: "auc",
      value: 0.91,
      split: "test",
      datasetRef: "ds1",
      evaluationCommand: "python eval.py",
      recordedAt: "2026-01-01T00:00:00.000Z",
    });
    store.upsertSource({
      id: "src1",
      type: "literature",
      title: "论文",
      locator: "https://example.org/paper",
      retrievedAt: "2026-01-01T00:00:00.000Z",
      accessStatus: "available",
    });
    expect(store.readMetrics({ runId: "r1" })).toHaveLength(1);
    expect(store.readMetrics({ runId: "other" })).toEqual([]);
    expect(store.readSource("src1")?.type).toBe("literature");
  });
});
