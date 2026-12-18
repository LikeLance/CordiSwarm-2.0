/** 团队任务层契约：依赖门控、自动指派、尝试记录、重试改派与快照取数。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SwarmStore } from "../src/swarm/store.ts";
import { TeamClusterService } from "../src/swarm/team-cluster.ts";
import type { ClusterMember } from "../src/swarm/team-cluster.ts";

describe("团队任务层", () => {
  let dir: string;
  let store: SwarmStore;
  let cluster: TeamClusterService;
  let main: ClusterMember;
  let workerA: ClusterMember;
  let workerB: ClusterMember;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-team-tasks-"));
    store = new SwarmStore(path.join(dir, "store"));
    cluster = new TeamClusterService({ store });
    main = cluster.open({ teamId: "team-1", sessionId: "sess-main" });
    workerA = cluster.spawn({ teamId: "team-1", parentId: main.id, sessionId: "sess-a", name: "甲" });
    workerB = cluster.spawn({ teamId: "team-1", parentId: main.id, sessionId: "sess-b", name: "乙" });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("依赖未完成的任务保持 pending，前置完成后刷新为 ready 并落到空闲成员", () => {
    const first = cluster.createTask({ teamId: "team-1", createdBy: main.id, subject: "步骤一", assignee: workerA.id });
    expect(first.status).toBe("ready");
    const second = cluster.createTask({ teamId: "team-1", createdBy: main.id, subject: "步骤二", dependencies: [first.id] });
    expect(second.status).toBe("pending");
    expect(second.assignee).toBeNull();

    cluster.startTask(first.id);
    cluster.settleTask({ taskId: first.id, status: "completed", result: "步骤一完成" });
    const promoted = cluster.tasks("team-1").find((task) => task.id === second.id);
    expect(promoted?.status).toBe("ready");
    expect(promoted?.assignee).toBe(workerB.id);
    expect(cluster.readyTasks("team-1").map((task) => task.id)).toEqual([second.id]);
  });

  it("尝试记录随开始与收口落库，重试改派后累加尝试次数", () => {
    const task = cluster.createTask({ teamId: "team-1", createdBy: main.id, subject: "步骤", assignee: workerA.id });
    cluster.startTask(task.id);
    cluster.settleTask({ taskId: task.id, status: "failed", result: "第一次失败" });
    expect(cluster.tasks("team-1")[0]?.status).toBe("failed");

    const retried = cluster.retryTask({ taskId: task.id, memberId: workerB.id });
    expect(retried.status).toBe("ready");
    expect(retried.assignee).toBe(workerB.id);

    cluster.startTask(task.id);
    cluster.settleTask({ taskId: task.id, status: "completed", result: "第二次成功" });
    expect(cluster.taskAttempts(task.id).map((attempt) => [attempt.attempt, attempt.status, attempt.memberId])).toEqual([
      [1, "failed", workerA.id],
      [2, "completed", workerB.id],
    ]);
    expect(cluster.tasks("team-1")[0]?.result).toBe("第二次成功");
  });

  it("依赖不存在、创建者或负责成员不属于团队时拒绝建任务", () => {
    expect(() =>
      cluster.createTask({ teamId: "team-1", createdBy: main.id, subject: "步骤", dependencies: ["task-nope"] }),
    ).toThrow(/依赖任务不存在/);
    expect(() => cluster.createTask({ teamId: "team-1", createdBy: "member-nope", subject: "步骤" })).toThrow(/创建者不属于该团队/);
    expect(() =>
      cluster.createTask({ teamId: "team-1", createdBy: main.id, subject: "步骤", assignee: "member-nope" }),
    ).toThrow(/负责成员不属于该团队/);
  });

  it("团队快照带出任务视图，供界面与工具取数", () => {
    cluster.createTask({ teamId: "team-1", createdBy: main.id, subject: "步骤", assignee: workerA.id });
    const snapshot = cluster.snapshot({ teamId: "team-1" });
    expect(snapshot.tasks).toHaveLength(1);
    expect(snapshot.tasks[0]?.subject).toBe("步骤");
    expect(snapshot.tasks[0]?.status).toBe("ready");
  });
});
