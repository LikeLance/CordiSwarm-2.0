/** 会话画布与集群协同的 Cordis 插件契约：服务注册、挂载生命周期与 RPC 入口。 */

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
import type { Task, Team } from "../src/swarm/types.ts";

const realFetch = globalThis.fetch;

/** 写入一个真实团队、三个角色任务、一次行动与一个产物。 */
function seedTeam(store: SwarmStore, teamId: string): void {
  const now = "2026-01-01T00:00:00.000Z";
  const team: Team = {
    id: teamId,
    goal: "验证批量大小对损失收敛的影响",
    status: "converged",
    roles: { explorer: `${teamId}-explorer`, worker: `${teamId}-worker`, validator: `${teamId}-validator` },
    createdAt: now,
    updatedAt: "2026-01-01T00:10:00.000Z",
  };
  const tasks: Task[] = (["explorer", "worker", "validator"] as const).map((role, index) => ({
    id: `${teamId}-${role}`,
    teamId,
    role,
    title: `${role} 任务`,
    status: "approved",
    validationRounds: index,
    result: `${role} 已完成`,
    createdAt: now,
    updatedAt: now,
  }));
  store.appendTeamAndTasks(team, tasks);
  store.appendAttempt({
    id: "att-1",
    teamId,
    taskId: `${teamId}-explorer`,
    role: "explorer",
    action: "advance",
    summary: "检索知识库并形成候选",
    createdAt: now,
  });
  store.registerArtifact({
    id: "art-1",
    sessionId: "sess-canvas",
    hostId: "local",
    workspacePath: "/tmp/ws",
    teamId,
    kind: "metrics",
    relativePath: "experiments/exp-1/metrics.json",
    hash: "deadbeef",
    createdAt: now,
  });
}

describe("canvas / cluster Cordis 插件", () => {
  let dir: string;
  let registry: CapabilityRegistry;
  let kernel: Kernel;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-plugins-"));
    registry = new CapabilityRegistry();
    kernel = new Kernel();
    registerBuiltinCapabilities(registry, loadConfig({ storeDir: path.join(dir, "store") }));
  });

  afterEach(() => {
    kernel.ctx.dispose();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("canvas 插件从真实存档产出画布快照，空存档保持空态", async () => {
    await registry.mount("canvas", kernel.ctx);
    const empty = (await registry.call("swarm.canvas.snapshot", [{}])) as { teamId: string | null; nodes: unknown[] };
    expect(empty.teamId).toBeNull();
    expect(empty.nodes).toEqual([]);

    seedTeam(new SwarmStore(path.join(dir, "store")), "team-canvas");

    const snapshot = (await registry.call("swarm.canvas.snapshot", [{}])) as {
      teamId: string | null;
      goal: string | null;
      nodes: Array<{ id: string; role: string; status: string; artifactRefs: string[] }>;
      artifacts: Array<{ id: string; kind: string }>;
      attempts: Array<{ action: string }>;
    };
    expect(snapshot.teamId).toBe("team-canvas");
    expect(snapshot.goal).toContain("批量大小");
    expect(snapshot.nodes.map((node) => node.role)).toEqual(["explorer", "worker", "validator"]);
    expect(snapshot.nodes[0]?.artifactRefs).toEqual(["art-1"]);
    expect(snapshot.artifacts.map((artifact) => artifact.kind)).toEqual(["metrics"]);
    expect(snapshot.attempts.map((attempt) => attempt.action)).toEqual(["advance"]);
    expect(registry.list()).toContain("canvas");
  });

  it("cluster 插件持有运行时：服务调用同一实例，卸载后重建", async () => {
    const mounted: unknown[] = [];
    kernel.ctx.cordis.events.on("cluster.mounted", (payload: unknown) => mounted.push(payload));
    await registry.mount("cluster", kernel.ctx);
    expect(mounted).toHaveLength(1);

    const created = (await registry.call("cluster.runtime.create", [{ seed: 11, nodeCount: 4 }])) as {
      seed: number;
      nodeCount: number;
    };
    expect(created.seed).toBe(11);
    expect(created.nodeCount).toBe(4);

    const status = (await registry.call("cluster.runtime.status", [])) as { nodeCount: number; seed: number };
    expect(status.nodeCount).toBe(4);
    expect(status.seed).toBe(11);

    const run = (await registry.call("cluster.runtime.run", [2])) as { step: number; delivered: number; dropped: number };
    expect(typeof run.step).toBe("number");
    expect(run.delivered).toBeGreaterThanOrEqual(0);

    const before = await registry.call("cluster.runtime.snapshot", []);
    await registry.call("cluster.runtime.publishMembers", [{ team: "a" }]);
    const published = await registry.call("cluster.runtime.snapshot", []);
    expect(published).toMatchObject({ status: { step: 3 }, events: expect.arrayContaining([expect.objectContaining({ step: 3 })]) });
    await registry.call("cluster.runtime.publishMembers", [{ team: "b" }]);
    expect(await registry.call("cluster.runtime.snapshot", [2])).toEqual({ ...before as object, liveStep: 4 });
    expect(await registry.call("cluster.runtime.snapshot", [3])).toEqual({ ...published as object, liveStep: 4 });

    await registry.unmount("cluster");
    expect(registry.list()).not.toContain("cluster");
    await registry.mount("cluster", kernel.ctx);
    const recreated = (await registry.call("cluster.runtime.instance", [])) as { seed: number };
    expect(recreated.seed).not.toBe(11);
    expect(await registry.call("cluster.runtime.snapshot", [2])).toMatchObject({ liveStep: 0, events: [] });
  });
});

describe("canvas / cluster RPC", () => {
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
    dir = mkdtempSync(path.join(tmpdir(), "cordis-plugins-rpc-"));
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

  it("cluster.* 经插件服务返回真实运行时状态", async () => {
    const created = await rpc("cluster.create", { seed: 5, nodeCount: 4 });
    expect(created.ok).toBe(true);
    expect(created.result?.nodeCount).toBe(4);

    const status = await rpc("cluster.status", {});
    expect(status.ok).toBe(true);
    expect(status.result).toBeTruthy();

    const topology = await rpc("cluster.topology", {});
    expect(topology.ok).toBe(true);

    const listed = await rpc("capability.list", {});
    expect(listed.result).toContain("cluster");
  });

  it("swarm.canvas.snapshot 返回真实存档快照并在无团队时保持空态", async () => {
    const empty = await rpc("swarm.canvas.snapshot", {});
    expect(empty.ok).toBe(true);
    expect(empty.result?.teamId).toBeNull();

    seedTeam(handle.services.store, "team-rpc-canvas");
    const snapshot = await rpc("swarm.canvas.snapshot", { teamId: "team-rpc-canvas" });
    expect(snapshot.ok).toBe(true);
    expect(snapshot.result?.teamId).toBe("team-rpc-canvas");
    expect((snapshot.result?.nodes as unknown[]).length).toBe(3);

    const listed = await rpc("capability.list", {});
    expect(listed.result).toContain("canvas");
  });
});
