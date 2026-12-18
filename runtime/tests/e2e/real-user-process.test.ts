/** 真实用户进程级闭环：启动编译后的 runtime → HTTP/RPC → 持久化 → 重启恢复。
 *
 * 这组测试不注入 startServer、SwarmCoordinator 或 DeterministicBrain，
 * 直接启动用户实际运行的 dist/server.js，通过网络请求验证控制面行为。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import os from "node:os";
import path from "node:path";

interface RpcReply<T = unknown> {
  ok: boolean;
  result?: T;
  error?: string;
}

interface ProcessServer {
  child: ChildProcessWithoutNullStreams;
  baseUrl: string;
}

interface ArchiveLike {
  teams: Array<{ id: string; goal: string }>;
  tasks: Array<{ teamId: string; role: string; status: string }>;
  attempts: Array<{ teamId: string }>;
  experiments: Array<{ id: string; valid: boolean; predictionCount: number }>;
  integrity: { ok: boolean };
  latest: { teamId: string | null; experiment: { id: string } | null };
}

interface ClusterStatusLike {
  seed: number;
  nodeCount: number;
  step: number;
}

const runtimeDir = process.cwd();
const serverEntry = path.join(runtimeDir, "dist", "server.js");

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs = 5000): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
      resolve();
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function startRealServer(storeDir: string): Promise<ProcessServer> {
  if (!existsSync(serverEntry)) {
    throw new Error(`缺少 ${serverEntry}，请先执行 runtime build`);
  }

  const child = spawn(process.execPath, [serverEntry], {
    cwd: runtimeDir,
    env: {
      ...process.env,
      RUNTIME_PORT: "0",
      SWARM_STORE_DIR: storeDir,
      PYTHON_BIN: process.env.PYTHON_BIN ?? "python3",
      DEEPSEEK_API_KEY: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  return await new Promise<ProcessServer>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`runtime 启动超时 stdout=${stdout} stderr=${stderr}`));
    }, 10000);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const match = stdout.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve({ child, baseUrl: match[1] });
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      if (child.exitCode !== null && !stdout.includes("listening on")) {
        clearTimeout(timer);
        reject(new Error(`runtime 提前退出 code=${code} signal=${signal} stdout=${stdout} stderr=${stderr}`));
      }
    });
  });
}

async function stopRealServer(server: ProcessServer | undefined): Promise<void> {
  if (!server) return;
  if (server.child.exitCode === null) server.child.kill("SIGTERM");
  await waitForExit(server.child);
}

async function rpc<T>(baseUrl: string, method: string, params: unknown = {}): Promise<RpcReply<T>> {
  const response = await fetch(`${baseUrl}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, params }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as RpcReply<T>;
}

function resultOf<T>(reply: RpcReply<T>): T {
  expect(reply.ok, reply.error ?? "RPC 返回 ok=false").toBe(true);
  expect(reply.result).toBeDefined();
  return reply.result as T;
}

describe("真实用户进程级使用场景", () => {
  let storeDir: string;
  let server: ProcessServer | undefined;

  beforeAll(async () => {
    storeDir = mkdtempSync(path.join(os.tmpdir(), "cordiswarm-real-user-"));
    server = await startRealServer(storeDir);
  });

  afterAll(async () => {
    await stopRealServer(server);
    rmSync(storeDir, { recursive: true, force: true });
  });

  it("用户启动 runtime 后可通过 HTTP 完成健康检查、持久化和蜂群闭环", async () => {
    const health = await fetch(`${server!.baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok" });

    const options = await fetch(`${server!.baseUrl}/rpc`, { method: "OPTIONS" });
    expect(options.status).toBe(204);
    expect(options.headers.get("access-control-allow-origin")).toBe("*");

    const status = resultOf(await rpc<{ swarmReady: boolean; registered: Array<{ name: string }> }>(server!.baseUrl, "runtime.status"));
    expect(status.swarmReady).toBe(true);
    expect(status.registered.map((item) => item.name)).toEqual(
      expect.arrayContaining(["kb-engine", "kb-recipes", "experiment-runner"]),
    );

    const session = { theme: "dark", selectedProject: "CordiSwarm", activeTab: "cluster" };
    const written = resultOf(await rpc<{ ok: boolean; file: string }>(server!.baseUrl, "store.write", {
      key: "real-user-session",
      value: session,
    }));
    expect(written.ok).toBe(true);
    expect(written.file).toContain("real-user-session.json");
    expect(resultOf(await rpc<{ value: unknown }>(server!.baseUrl, "store.read", { key: "real-user-session" })).value).toEqual(session);

    const traversal = await rpc(server!.baseUrl, "store.read", { key: "../escape" });
    expect(traversal.ok).toBe(false);
    expect(traversal.error).toMatch(/store\.read/);

    const goal = "真实用户场景：完成医学影像研究闭环并保存可复核结果";
    const created = resultOf(await rpc<{
      team: { id: string; goal: string; status: string };
      tasks: Array<{ id: string; role: string; status: string }>;
    }>(server!.baseUrl, "swarm.create_team", { goal }));
    expect(created.team.goal).toBe(goal);
    expect(created.team.status).toBe("created");
    expect(created.tasks.map((task) => task.role)).toEqual(expect.arrayContaining(["explorer", "worker", "validator"]));

    const dispatched = resultOf(await rpc<{
      team: { id: string; status: string };
      tasks: Array<{ role: string; status: string }>;
      verdict: "approved" | "invalidated";
      experiment?: { id: string; metrics: { auc: number; n: number }; gates: { pass: boolean } };
    }>(server!.baseUrl, "swarm.dispatch", { teamId: created.team.id }));
    expect(dispatched.team.status).toBe("converged");
    expect(dispatched.tasks).toHaveLength(3);
    expect(dispatched.tasks.every((task) => ["approved", "invalidated"].includes(task.status))).toBe(true);
    expect(["approved", "invalidated"]).toContain(dispatched.verdict);
    expect(dispatched.experiment?.id).toBeTruthy();
    expect(dispatched.experiment?.metrics.n).toBeGreaterThan(0);

    const archive = resultOf(await rpc<ArchiveLike>(server!.baseUrl, "swarm.archive"));
    expect(archive.integrity.ok).toBe(true);
    expect(archive.teams.some((team) => team.id === created.team.id && team.goal === goal)).toBe(true);
    expect(archive.tasks.filter((task) => task.teamId === created.team.id)).toHaveLength(3);
    expect(archive.attempts.some((attempt) => attempt.teamId === created.team.id)).toBe(true);
    expect(archive.experiments.some((experiment) => experiment.id === dispatched.experiment?.id && experiment.valid)).toBe(true);
    expect(archive.latest.teamId).toBe(created.team.id);
  });

  it("用户打开集群工作台后可创建集群、推进运行、执行共识并读取事件", async () => {
    const created = resultOf(await rpc<{ nodeCount: number; status: ClusterStatusLike }>(server!.baseUrl, "cluster.create", {
      seed: 20260908,
      nodeCount: 4,
    }));
    expect(created.nodeCount).toBe(4);
    expect(created.status.step).toBe(0);

    const run = resultOf(await rpc<{ step: number; delivered: number; dropped: number }>(server!.baseUrl, "cluster.run", { steps: 3 }));
    expect(run.step).toBe(3);
    expect(run.delivered).toBeGreaterThanOrEqual(0);
    expect(run.dropped).toBeGreaterThanOrEqual(0);

    const status = resultOf(await rpc<ClusterStatusLike>(server!.baseUrl, "cluster.status"));
    expect(status.seed).toBe(20260908);
    expect(status.nodeCount).toBe(4);
    expect(status.step).toBe(3);

    const schedule = resultOf(await rpc<{
      taskCount: number;
      makespan: number;
      completionRate: number;
      assignments: unknown[];
    }>(server!.baseUrl, "cluster.schedule_run", { seed: 20260908, generations: 8 }));
    expect(schedule.makespan).toBeGreaterThan(0);
    expect(schedule.completionRate).toBe(1);
    expect(schedule.assignments).toHaveLength(schedule.taskCount);

    const consensus = resultOf(await rpc<{ decided: string | null; rounds: number; matrix: unknown[] }>(server!.baseUrl, "cluster.consensus_run", {
      engine: "gossip",
      f: 1,
    }));
    expect(consensus.decided).not.toBeNull();
    expect(consensus.rounds).toBeGreaterThan(0);
    expect(consensus.matrix).toHaveLength(4);

    const events = resultOf(await rpc<unknown[]>(server!.baseUrl, "cluster.events", { limit: 20 }));
    expect(Array.isArray(events)).toBe(true);
    expect(events.length).toBeLessThanOrEqual(20);
  });

  it("服务重启后仍能读取同一用户会话和蜂群存档", async () => {
    const before = resultOf(await rpc<ArchiveLike>(server!.baseUrl, "swarm.archive"));
    const persistedGoal = before.teams[0]?.goal;
    expect(persistedGoal).toBeTruthy();

    await stopRealServer(server);
    server = await startRealServer(storeDir);

    expect(resultOf(await rpc<{ value: unknown }>(server.baseUrl, "store.read", { key: "real-user-session" })).value).toEqual({
      theme: "dark",
      selectedProject: "CordiSwarm",
      activeTab: "cluster",
    });
    const after = resultOf(await rpc<ArchiveLike>(server.baseUrl, "swarm.archive"));
    expect(after.integrity.ok).toBe(true);
    expect(after.teams.some((team) => team.goal === persistedGoal)).toBe(true);
    expect(after.latest.teamId).toBe(before.latest.teamId);
  });
});
