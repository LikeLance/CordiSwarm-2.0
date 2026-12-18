/** M3 测试组 C：RPC 服务（POST /rpc）集成测试。
 *
 * startServer 注入带独立 storeDir 的 coordinator，强制 DeterministicBrain
 * （避免 DEEPSEEK_API_KEY 干扰）。使用 Node 24 内置 fetch。
 */

import { describe, beforeEach, afterEach, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startServer, type ServerHandle } from "../src/server.ts";
import { SwarmCoordinator } from "../src/swarm/coordinator.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import { DeterministicBrain } from "../src/swarm/brain.ts";
import { loadConfig } from "../src/config.ts";
import { resetResearchServices } from "../src/server.ts";

interface RpcReply {
  ok: boolean;
  result?: unknown;
  error?: string;
}

describe("server-swarm POST /rpc", () => {
  let tmp: string;
  let handle: ServerHandle;
  let port: number;

  beforeEach(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "swarm-srv-"));
    const store = new SwarmStore(tmp);
    const coordinator = new SwarmCoordinator({
      cfg: loadConfig({ storeDir: tmp }),
      store,
      brain: new DeterministicBrain(),
    });
    handle = await startServer({ port: 0, coordinator });
    port = handle.port;
  });

  afterEach(async () => {
    await handle.close().catch(() => undefined);
    rmSync(tmp, { recursive: true, force: true });
  });

  async function rpc(method: string, params?: unknown): Promise<RpcReply> {
    const res = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params: params ?? {} }),
    });
    return (await res.json()) as RpcReply;
  }

  it("runtime.status → ok:true 且 swarmReady===true", async () => {
    const r = (await rpc("runtime.status", {})) as RpcReply & {
      result?: { swarmReady?: boolean };
    };
    expect(r.ok).toBe(true);
    expect(r.error).toBeUndefined();
    expect(r.result?.swarmReady).toBe(true);
  });

  it("swarm.capabilities → 含 3 角色与 transitions", async () => {
    const r = (await rpc("swarm.capabilities", {})) as RpcReply & {
      result?: { roles?: string[]; transitions?: unknown[] };
    };
    expect(r.ok).toBe(true);
    expect(r.result?.roles).toEqual(["explorer", "worker", "validator"]);
    expect(r.result?.roles?.length).toBe(3);
    expect(Array.isArray(r.result?.transitions)).toBe(true);
    expect(r.result?.transitions!.length).toBeGreaterThan(0);
  });

  it("swarm.create_team → ok:true 且 team.id 非空", async () => {
    const r = (await rpc("swarm.create_team", {
      goal: "测试目标",
    })) as RpcReply & { result?: { team?: { id?: string } } };
    expect(r.ok).toBe(true);
    expect(r.result?.team?.id).toBeTruthy();
  });

  it("swarm.dispatch → ok:true 且 verdict 合法收敛", async () => {
    const created = (await rpc("swarm.create_team", {
      goal: "测试目标",
    })) as RpcReply & { result?: { team?: { id?: string } } };
    const id = created.result!.team!.id!;
    expect(id).toBeTruthy();

    const r = (await rpc("swarm.dispatch", { teamId: id })) as RpcReply & {
      result?: { verdict?: string };
    };
    expect(r.ok).toBe(true);
    // 合成实验 AUC 由随机 teamId 决定，approved/invalidated 均为合法收敛结局
    expect(["approved", "invalidated"]).toContain(r.result?.verdict);
  });

  it("swarm.status → ok:true 且 teams.length>=1", async () => {
    await rpc("swarm.create_team", { goal: "测试目标" });

    const r = (await rpc("swarm.status", {})) as RpcReply & {
      result?: { teams?: unknown[] };
    };
    expect(r.ok).toBe(true);
    expect(Array.isArray(r.result?.teams)).toBe(true);
    expect(r.result?.teams!.length).toBeGreaterThanOrEqual(1);
  });

  it("close() 后端口释放：再次 fetch 失败", async () => {
    const tmp2 = mkdtempSync(path.join(tmpdir(), "swarm-rel-"));
    const store2 = new SwarmStore(tmp2);
    const coord2 = new SwarmCoordinator({
      cfg: loadConfig({ storeDir: tmp2 }),
      store: store2,
      brain: new DeterministicBrain(),
    });
    const h2 = await startServer({ port: 0, coordinator: coord2 });
    const port2 = h2.port;
    await h2.close();

    await expect(
      fetch(`http://127.0.0.1:${port2}/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method: "runtime.status", params: {} }),
      }),
    ).rejects.toThrow();

    rmSync(tmp2, { recursive: true, force: true });
  });
});

describe("server 共享会话与科研计划 RPC（隔离 store）", () => {
  let tmp: string;
  let handle: ServerHandle;

  beforeEach(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "swarm-session-"));
    resetResearchServices();
    const store = new SwarmStore(tmp);
    const coordinator = new SwarmCoordinator({
      cfg: loadConfig({ storeDir: tmp, agentWorkspaceRoot: path.join(tmp, "sessions") }),
      store,
      brain: new DeterministicBrain(),
    });
    handle = await startServer({ port: 0, coordinator });
  });

  afterEach(async () => {
    await handle.close().catch(() => undefined);
    resetResearchServices();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function rpc(method: string, params: unknown): Promise<RpcReply & { code?: string }> {
    const res = await fetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    return (await res.json()) as RpcReply & { code?: string };
  }

  async function waitFor(fn: () => Promise<boolean>, timeoutMs = 20_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await fn()) return true;
      if (Date.now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  it("agent.session.create → agent.message.send → agent.session.get 全链路落在隔离 store", async () => {
    const created = await rpc("agent.session.create", { title: "隔离会话" });
    expect(created.ok).toBe(true);
    const sessionId = (created.result as { session: { id: string } }).session.id;

    const sent = await rpc("agent.message.send", { sessionId, text: "帮我写一段会议开场白", clientRequestId: "iso-1" });
    expect(sent.ok).toBe(true);
    expect((sent.result as { sequence: number }).sequence).toBe(1);

    const replied = await waitFor(async () => {
      const view = await rpc("agent.session.get", { sessionId });
      const messages = (view.result as { messages: Array<{ kind: string }> }).messages;
      return messages.some((message) => message.kind !== "user");
    });
    expect(replied).toBe(true);

    const view = await rpc("agent.session.get", { sessionId });
    const result = view.result as { messages: Array<{ kind: string; content: string }>; teamId: string | null; plan: unknown };
    expect(result.messages[0]).toMatchObject({ kind: "user", content: "帮我写一段会议开场白" });
    expect(result.teamId).toBeNull();
    expect(result.plan).toBeNull();
    const followUp = result.messages.find((message) => message.kind !== "user");
    expect(followUp?.content ?? "").not.toContain("已完成研究");
    expect(handle.services.store.dir).toBe(tmp);
  });

  it("科研目标缺项时先澄清，不创建团队与计划", async () => {
    const created = await rpc("agent.session.create", { title: "科研会话" });
    const sessionId = (created.result as { session: { id: string } }).session.id;
    await rpc("agent.message.send", { sessionId, text: "帮我训练一个遥感分割模型", clientRequestId: "iso-2" });

    const asked = await waitFor(async () => {
      const view = await rpc("agent.session.get", { sessionId });
      return (view.result as { pendingClarification: string[] }).pendingClarification.length > 0;
    });
    expect(asked).toBe(true);

    const view = await rpc("agent.session.get", { sessionId });
    const result = view.result as { pendingClarification: string[]; teamId: string | null; plan: unknown };
    expect(result.pendingClarification.join(" ")).toContain("数据集");
    expect(result.teamId).toBeNull();
    expect(result.plan).toBeNull();
    expect(handle.services.store.readTeams()).toEqual([]);
  });
});
