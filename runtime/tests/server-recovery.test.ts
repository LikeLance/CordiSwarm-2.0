/** server.ts 恢复相关 RPC 冒烟（u-e36 U11）：cluster.checkpoint / suspend / resume /
 * isolate / circuit_status / recovery / recovery_report 路由可调用且返回结构正确；
 * 既有 cluster.* RPC 签名不受影响。 */

import { afterEach, describe, expect, it } from "vitest";
import { startServer, type ServerHandle } from "../src/server.ts";

const handles: ServerHandle[] = [];

afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop()!;
    await h.close().catch(() => undefined);
  }
});

/** POST /rpc 便捷封装：返回 { ok, result | error } */
async function rpc(port: number, method: string, params: unknown): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  const res = await fetch(`http://127.0.0.1:${port}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, params }),
  });
  return (await res.json()) as { ok: boolean; result?: unknown; error?: string };
}

/** 三步注册步骤清单（与 setupSuspendedTask 同构：t-a done / t-b running / 无事务 pending） */
const STEPS = [
  { stepId: "task-1:0", nodeId: "n1", txId: "t-a" },
  { stepId: "task-1:1", nodeId: "n2", txId: "t-b" },
  { stepId: "task-1:2", nodeId: "n3", op: { key: "k-direct", value: "dv", mode: "set" } },
];

describe("server 恢复相关 cluster.* RPC（u-e36 U11）", () => {
  it("cluster.checkpoint 注册任务并捕获检查点", async () => {
    const handle = await startServer({ port: 0 });
    handles.push(handle);
    const port = handle.port;

    const create = await rpc(port, "cluster.create", { seed: 20260901, nodeCount: 4 });
    expect(create.ok).toBe(true);

    const cp = await rpc(port, "cluster.checkpoint", { taskId: "task-1", steps: STEPS });
    expect(cp.ok).toBe(true);
    const r = cp.result as { cpId: string; captureStep: number; hash: string; ok: boolean; detail: string };
    expect(r.cpId).toMatch(/^cp-task-1-\d+$/);
    expect(r.captureStep).toBe(0);
    expect(r.hash).toMatch(/^0x[0-9a-f]{8}$/);
    expect(r.ok).toBe(true);
  });

  it("cluster.suspend → cluster.resume 链路（挂起落检查点 + 续传 + 校验）", async () => {
    const handle = await startServer({ port: 0 });
    handles.push(handle);
    const port = handle.port;

    await rpc(port, "cluster.create", { seed: 20260901, nodeCount: 4 });
    const susp = await rpc(port, "cluster.suspend", { taskId: "task-1", steps: STEPS });
    expect(susp.ok).toBe(true);
    const s = susp.result as { status: string; cpId: string; captureStep: number };
    expect(s.status).toBe("suspended");
    expect(s.cpId).toMatch(/^cp-task-1-/);

    const res = await rpc(port, "cluster.resume", { taskId: "task-1" });
    expect(res.ok).toBe(true);
    const rr = res.result as { resumed: boolean; sideEffectFree: boolean; consistent: boolean; boundaryDelta: { pending: number } };
    expect(rr.resumed).toBe(true);
    expect(rr.sideEffectFree).toBe(true);
    expect(rr.consistent).toBe(true);
    expect(typeof rr.boundaryDelta.pending).toBe("number");
  });

  it("cluster.isolate + cluster.recovery（agent-fail L2 分级恢复）", async () => {
    const handle = await startServer({ port: 0 });
    handles.push(handle);
    const port = handle.port;

    await rpc(port, "cluster.create", { seed: 20260901, nodeCount: 4 });
    const susp = await rpc(port, "cluster.suspend", { taskId: "task-1", steps: STEPS });
    expect(susp.ok).toBe(true);

    const iso = await rpc(port, "cluster.isolate", { nodeId: "n2", reason: "agent-fail:3" });
    expect(iso.ok).toBe(true);
    const ev = iso.result as { nodeId: string; step: number; reason: string };
    expect(ev.nodeId).toBe("n2");
    expect(typeof ev.step).toBe("number");
    expect(ev.reason).toBe("agent-fail:3");

    const rec = await rpc(port, "cluster.recovery", { kind: "agent-fail", targets: ["n2"], step: 1 });
    expect(rec.ok).toBe(true);
    const rep = rec.result as {
      tier: number;
      isolatedAgents: string[];
      sideEffectFree: boolean;
      resumeSuccessRate: number;
      isolateLatencySteps: number;
      perfImpactPct: number;
      checkpointId?: string;
    };
    expect(rep.tier).toBe(2);
    expect(rep.isolatedAgents).toContain("n2");
    expect(rep.sideEffectFree).toBe(true);
    expect(rep.resumeSuccessRate).toBeGreaterThanOrEqual(0.99);
    expect(rep.isolateLatencySteps).toBeLessThanOrEqual(8);
    expect(rep.perfImpactPct).toBeLessThan(2);
    expect(rep.checkpointId).toMatch(/^cp-task-1-/);
  });

  it("cluster.circuit_status 返回熔断状态映射", async () => {
    const handle = await startServer({ port: 0 });
    handles.push(handle);
    const port = handle.port;

    await rpc(port, "cluster.create", { seed: 20260901, nodeCount: 4 });
    const cs = await rpc(port, "cluster.circuit_status", {});
    expect(cs.ok).toBe(true);
    const r = cs.result as { targets: string[]; states: Record<string, string> };
    expect(Array.isArray(r.targets)).toBe(true);
    expect(typeof r.states).toBe("object");
  });

  it("cluster.recovery_report 读取落盘报告（未生成时返回 null）", async () => {
    const handle = await startServer({ port: 0 });
    handles.push(handle);
    const port = handle.port;

    await rpc(port, "cluster.create", { seed: 20260901, nodeCount: 4 });
    const rp = await rpc(port, "cluster.recovery_report", {});
    expect(rp.ok).toBe(true);
    const r = rp.result as null | { total?: number; cases?: unknown[] };
    expect(r === null || typeof r.total === "number").toBe(true);
  });

  it("既有 cluster.* RPC 签名不受影响（cluster.status 仍可用）", async () => {
    const handle = await startServer({ port: 0 });
    handles.push(handle);
    const port = handle.port;

    await rpc(port, "cluster.create", { seed: 20260901, nodeCount: 4 });
    const st = await rpc(port, "cluster.status", {});
    expect(st.ok).toBe(true);
    const s = st.result as { step: number; nodeCount: number; digest: string };
    expect(s.step).toBe(0);
    expect(s.nodeCount).toBe(4);
    expect(typeof s.digest).toBe("string");
  });

  it("参数校验：缺 taskId / 非法 kind 抛中文错误", async () => {
    const handle = await startServer({ port: 0 });
    handles.push(handle);
    const port = handle.port;

    await rpc(port, "cluster.create", { seed: 20260901, nodeCount: 4 });
    const badCp = await rpc(port, "cluster.checkpoint", {});
    expect(badCp.ok).toBe(false);
    expect(String(badCp.error)).toMatch(/taskId/);

    const badRec = await rpc(port, "cluster.recovery", { kind: "nope", targets: ["n2"] });
    expect(badRec.ok).toBe(false);
    expect(String(badRec.error)).toMatch(/kind ∈/);
  });
});
