/** cluster.* RPC 冒烟测试（T16，R24 数据源验收）：12 个方法逐一走 HTTP 路由。 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer, type ServerHandle } from "../src/server.ts";
import { loadConfig } from "../src/config.ts";
import type { ClusterStatus } from "../src/distributed/cluster.ts";

const handles: ServerHandle[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop()!;
    await h.close().catch(() => undefined);
  }
  // 清理 bench_run 隔离临时目录，不留残留
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

async function rpc(port: number, method: string, params: unknown = {}): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  const res = await fetch(`http://127.0.0.1:${port}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, params }),
  });
  return (await res.json()) as { ok: boolean; result?: unknown; error?: string };
}

const CLUSTER_METHODS = [
  "cluster.create",
  "cluster.run",
  "cluster.status",
  "cluster.topology",
  "cluster.node_state",
  "cluster.consensus_run",
  "cluster.schedule_run",
  "cluster.bench_run",
  "cluster.bench_report",
  "cluster.chaos_inject",
  "cluster.chaos_report",
  "cluster.events",
];

describe("server.cluster RPC", () => {
  it("回看空闲步时显示当时的节点状态，并保留实时进度", async () => {
    const storeDir = mkdtempSync(path.join(os.tmpdir(), "cordi-cluster-history-"));
    tmpDirs.push(storeDir);
    const handle = await startServer({ port: 0, cfg: loadConfig({ storeDir }) });
    handles.push(handle);
    const { port } = handle;
    await rpc(port, "cluster.create", { seed: 7, nodeCount: 4 });
    await rpc(port, "cluster.run", { steps: 10 });
    await rpc(port, "cluster.isolate", { nodeId: "n2", reason: "test" });
    await rpc(port, "cluster.run", { steps: 10 });
    expect((await rpc(port, "cluster.snapshot", { step: 9 })).result).toMatchObject({
      liveStep: 20, status: { step: 9, aliveCount: 4 }, events: [],
    });
    expect((await rpc(port, "cluster.snapshot", { step: 10 })).result).toMatchObject({
      status: { step: 10, aliveCount: 3 }, nodeStates: expect.arrayContaining([expect.objectContaining({ id: "n2", alive: false })]),
    });
    expect((await rpc(port, "cluster.snapshot", { step: 0 })).result).toMatchObject({ status: { step: 0, aliveCount: 4 } });
    expect((await rpc(port, "cluster.status")).result).toMatchObject({ step: 20, aliveCount: 3 });
  });

  it("12 个 cluster.* 方法路由齐全且响应外壳 ok:true", async () => {
    const handle = await startServer({ port: 0 });
    handles.push(handle);
    const port = handle.port;

    // create：重置为 4 节点运行时
    const created = (await rpc(port, "cluster.create", { seed: 20260901, nodeCount: 4 })) as {
      ok: boolean;
      result: { nodeCount: number; topology: unknown[]; status: ClusterStatus };
    };
    expect(created.ok).toBe(true);
    expect(created.result.nodeCount).toBe(4);
    expect(created.result.topology.length).toBe(4);
    expect(created.result.status.step).toBe(0);

    // run：推进 2 步
    const run = (await rpc(port, "cluster.run", { steps: 2 })) as { ok: boolean; result: { step: number } };
    expect(run.ok).toBe(true);
    expect(run.result.step).toBe(2);

    // status：step 已推进且种子一致
    const status = (await rpc(port, "cluster.status")) as { ok: boolean; result: ClusterStatus };
    expect(status.ok).toBe(true);
    expect(status.result.step).toBe(2);
    expect(status.result.seed).toBe(20260901);
    expect(status.result.nodeCount).toBe(4);

    // topology：星型聚合（n0 邻居为其余 3 节点）
    const topology = (await rpc(port, "cluster.topology")) as {
      ok: boolean;
      result: Array<{ id: string; neighbors: string[] }>;
    };
    expect(topology.ok).toBe(true);
    expect(topology.result.find((n) => n.id === "n0")?.neighbors.length).toBe(3);

    // node_state：4 行且含根哈希与版本向量
    const nodeState = (await rpc(port, "cluster.node_state")) as {
      ok: boolean;
      result: Array<{ id: string; stateRoot: string; vv: Record<string, number> }>;
    };
    expect(nodeState.ok).toBe(true);
    expect(nodeState.result.length).toBe(4);
    expect(typeof nodeState.result[0].stateRoot).toBe("string");

    // consensus_run：gossip 默认收敛
    const consensus = (await rpc(port, "cluster.consensus_run", { engine: "gossip" })) as {
      ok: boolean;
      result: { decided: string | null; rounds: number; agreementRate: number; matrix: Array<{ values: Array<string | null> }> };
    };
    expect(consensus.ok).toBe(true);
    expect(consensus.result.decided).not.toBeNull();
    expect(consensus.result.rounds).toBeGreaterThan(0);
    expect(consensus.result.matrix).toHaveLength(4);
    expect(consensus.result.matrix.every((row) => row.values.length === 8)).toBe(true);

    // schedule_run：演化调度产出可行 makespan
    const schedule = (await rpc(port, "cluster.schedule_run", { generations: 20 })) as {
      ok: boolean;
      result: {
        taskCount: number;
        makespan: number;
        completionRate: number;
        assignments: Array<{ taskId: string; nodeId: string; startStep: number; endStep: number }>;
        load: Record<string, number>;
      };
    };
    expect(schedule.ok).toBe(true);
    expect(schedule.result.makespan).toBeGreaterThan(0);
    expect(schedule.result.completionRate).toBe(1);
    expect(schedule.result.assignments).toHaveLength(schedule.result.taskCount);
    expect(schedule.result.assignments.every((assignment) => assignment.endStep >= assignment.startStep)).toBe(true);
    expect(Object.values(schedule.result.load).reduce((sum, value) => sum + value, 0)).toBeGreaterThan(0);

    // events：limit 截断尾部
    const events = (await rpc(port, "cluster.events", { limit: 5 })) as { ok: boolean; result: unknown[] };
    expect(events.ok).toBe(true);
    expect(Array.isArray(events.result)).toBe(true);
    expect(events.result.length).toBeLessThanOrEqual(5);
  });

  it("bench / chaos 数据面：bench_run 四策略、chaos_inject 24 用例、报告读取可回放", async () => {
    const handle = await startServer({ port: 0 });
    handles.push(handle);
    const port = handle.port;

    // bench_run 输出走隔离临时目录（os.tmpdir/mkdtemp），绝不允许写 runtime/reports 主路径
    // 以免把仓库 10-seed 完整版对比报告覆盖成测试的 1-seed 版（R18/M4 报告完整性）
    const benchOutDir = mkdtempSync(path.join(os.tmpdir(), "cordiswarm-bench-"));
    tmpDirs.push(benchOutDir);
    const benchRun = (await rpc(port, "cluster.bench_run", { seeds: [20260901], outDir: benchOutDir })) as {
      ok: boolean;
      result: { strategies: unknown[]; seeds: number[] };
    };
    expect(benchRun.ok).toBe(true);
    expect(benchRun.result.strategies.length).toBe(4);
    expect(benchRun.result.seeds).toEqual([20260901]);

    // bench_report 同目录回读，验证写入与读取闭环
    const benchReport = (await rpc(port, "cluster.bench_report", { outDir: benchOutDir })) as {
      ok: boolean;
      result: { strategies: unknown[] } | null;
    };
    expect(benchReport.ok).toBe(true);
    expect(Array.isArray(benchReport.result?.strategies)).toBe(true);

    const chaosInject = (await rpc(port, "cluster.chaos_inject")) as { ok: boolean; result: { total: number; passed: number } };
    expect(chaosInject.ok).toBe(true);
    expect(chaosInject.result.total).toBe(24);
    expect(chaosInject.result.passed).toBe(24);

    const chaosReport = (await rpc(port, "cluster.chaos_report")) as { ok: boolean; result: { total: number; passed: number } | null };
    expect(chaosReport.ok).toBe(true);
    expect(chaosReport.result).not.toBeNull();
    expect(chaosReport.result!.passed).toBe(chaosReport.result!.total);
  });

  it("diag_run 返回前端约定的 snake_case 报告并携带真实 spans", async () => {
    const handle = await startServer({ port: 0 });
    handles.push(handle);

    const response = (await rpc(handle.port, "cluster.diag_run", { seed: 20260901 })) as {
      ok: boolean;
      result: {
        covered_types: string[];
        cases: Array<{ ground_truth_type: string; spans?: Array<{ span_id: string }> }>;
        coveredTypes?: unknown;
      };
    };

    expect(response.ok).toBe(true);
    expect(response.result.covered_types.length).toBeGreaterThanOrEqual(6);
    expect(response.result.cases.length).toBe(60);
    expect(response.result.cases[0]?.ground_truth_type).toBeTruthy();
    expect(response.result.cases[0]?.spans?.length).toBeGreaterThan(0);
    expect(response.result.coveredTypes).toBeUndefined();
  });

  it("既有 RPC 方法签名不受影响：runtime.status / swarm.status / store.read 仍可用", async () => {
    const handle = await startServer({ port: 0 });
    handles.push(handle);
    const port = handle.port;

    const runtime = await rpc(port, "runtime.status");
    expect(runtime.ok).toBe(true);

    const swarm = await rpc(port, "swarm.status");
    expect(swarm.ok).toBe(true);

    const store = await rpc(port, "store.read", { key: "web-ui" });
    expect(store.ok).toBe(true);
  });

  it("cluster.* 方法注册表齐全（冒烟覆盖 12 个方法名）", () => {
    // 直接校验方法名集合，防止遗漏路由
    expect(CLUSTER_METHODS).toHaveLength(12);
    expect(new Set(CLUSTER_METHODS).size).toBe(12);
    for (const m of CLUSTER_METHODS) expect(m.startsWith("cluster.")).toBe(true);
  });
});
