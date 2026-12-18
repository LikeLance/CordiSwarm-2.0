/** Agent 团队集群契约：成员树、成员状态、团队内通信、版本向量合并与集群状态发布。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TEST_API_KEY } from "./helpers/test-values.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import {
  countMembers,
  mergeMemberStateDoc,
  memberStateDoc,
  TeamClusterService,
} from "../src/swarm/team-cluster.ts";
import { createClusterPlugin } from "../src/plugins/cluster.ts";
import { AgentSessionService } from "../src/swarm/agent-session.ts";

const realFetch = globalThis.fetch;

describe("Agent 团队集群", () => {
  let dir: string;
  let store: SwarmStore;
  let cluster: TeamClusterService;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-team-cluster-"));
    store = new SwarmStore(path.join(dir, "store"));
    cluster = new TeamClusterService({ store });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("建团生成主代理成员，重复建团返回同一成员", () => {
    const main = cluster.open({ teamId: "team-a", sessionId: "sess-main", name: "SSH 连接配置信息" });
    expect(main.kind).toBe("main");
    expect(main.parentId).toBeNull();
    expect(main.resumable).toBe(true);
    const again = cluster.open({ teamId: "team-a", sessionId: "sess-other" });
    expect(again.id).toBe(main.id);
    expect(store.readMembers("team-a")).toHaveLength(1);
  });

  it("派生子代理形成成员树，上级缺失时拒绝", () => {
    const main = cluster.open({ teamId: "team-a", sessionId: "sess-main" });
    const child = cluster.spawn({
      teamId: "team-a",
      parentId: main.id,
      sessionId: "sess-child",
      name: "DSH UI 对齐清单研究",
      description: "你在 CordiSwarm 仓库工作",
      resumable: true,
      taskTitle: "对齐清单",
    });
    expect(child.kind).toBe("subagent");
    expect(child.parentId).toBe(main.id);
    expect(child.status).toBe("idle");
    expect(child.vv["team-a"]).toBe(1);
    expect(() =>
      cluster.spawn({ teamId: "team-a", parentId: "member-missing", sessionId: "s", name: "x" }),
    ).toThrowError(/上级成员不存在/);
  });

  it("状态更新递增版本向量并进入计数", () => {
    const main = cluster.open({ teamId: "team-a", sessionId: "sess-main" });
    const child = cluster.spawn({ teamId: "team-a", parentId: main.id, sessionId: "sess-child", name: "子代理" });
    const working = cluster.setStatus({ memberId: child.id, status: "working", summary: "正在读取源码" });
    expect(working.status).toBe("working");
    expect(working.summary).toBe("正在读取源码");
    expect(working.vv[child.id]).toBe(1);
    const counts = countMembers(store.readMembers("team-a"));
    expect(counts).toEqual({ total: 2, subagents: 1, working: 1, idle: 1, blocked: 0, done: 0 });
  });

  it("任务消息把接收方置为工作中，结果消息置回空闲", () => {
    const main = cluster.open({ teamId: "team-a", sessionId: "sess-main" });
    const child = cluster.spawn({ teamId: "team-a", parentId: main.id, sessionId: "sess-child", name: "子代理" });
    cluster.post({ teamId: "team-a", from: main.id, to: child.id, kind: "task", body: "分析左栏结构" });
    expect(store.readMembers("team-a").find((m) => m.id === child.id)?.status).toBe("working");
    cluster.post({ teamId: "team-a", from: child.id, to: main.id, kind: "result", body: "左栏 280px" });
    expect(store.readMembers("team-a").find((m) => m.id === child.id)?.status).toBe("working");
    expect(store.readMembers("team-a").find((m) => m.id === main.id)?.status).toBe("idle");
    const snapshot = cluster.snapshot({ teamId: "team-a" });
    expect(snapshot.messages.map((m) => m.kind)).toEqual(["task", "result"]);
    expect(snapshot.messages.map((m) => m.sequence)).toEqual([1, 2]);
    expect(snapshot.messages[0].body).toBe("分析左栏结构");
  });

  it("一次性成员拒绝续接，可续接成员回到工作中", () => {
    const main = cluster.open({ teamId: "team-a", sessionId: "sess-main" });
    const once = cluster.spawn({ teamId: "team-a", parentId: main.id, sessionId: "sess-1", name: "一次性" });
    const resumable = cluster.spawn({
      teamId: "team-a",
      parentId: main.id,
      sessionId: "sess-2",
      name: "可续接",
      resumable: true,
    });
    expect(() => cluster.resume({ memberId: once.id })).toThrowError(/不可续接/);
    expect(cluster.resume({ memberId: resumable.id }).status).toBe("working");
  });

  it("快照列出成员、计数与最近消息", () => {
    const main = cluster.open({ teamId: "team-a", sessionId: "sess-main" });
    cluster.spawn({ teamId: "team-a", parentId: main.id, sessionId: "sess-1", name: "子代理一", resumable: true });
    cluster.spawn({ teamId: "team-a", parentId: main.id, sessionId: "sess-2", name: "子代理二" });
    cluster.post({ teamId: "team-a", from: main.id, kind: "note", body: "广播到黑板" });
    const snapshot = cluster.snapshot({ teamId: "team-a" });
    expect(snapshot.members).toHaveLength(3);
    expect(snapshot.counts.total).toBe(3);
    expect(snapshot.messages).toHaveLength(1);
    expect(snapshot.messages[0].to).toBeNull();
    expect(cluster.list()[0].teamId).toBe("team-a");
  });

  it("成员树与可续接状态跨存储重开保留", () => {
    const main = cluster.open({ teamId: "team-a", sessionId: "sess-main" });
    const child = cluster.spawn({
      teamId: "team-a",
      parentId: main.id,
      sessionId: "sess-child",
      name: "持久化核查",
      resumable: true,
    });
    cluster.setStatus({ memberId: child.id, status: "done", summary: "第一轮结束" });
    const reopened = new TeamClusterService({ store: new SwarmStore(path.join(dir, "store")) });
    const snapshot = reopened.snapshot({ teamId: "team-a" });
    expect(snapshot.members.map((member) => member.name)).toEqual(["主代理", "持久化核查"]);
    expect(snapshot.members.find((member) => member.id === child.id)?.status).toBe("done");
    expect(reopened.resume({ memberId: child.id }).status).toBe("working");
  });

  it("成员状态文档按版本向量合并，并发时取较新写入", () => {
    const main = cluster.open({ teamId: "team-a", sessionId: "sess-main" });
    const local = memberStateDoc([main]);
    const remote = memberStateDoc([{ ...main, status: "working", summary: "远端", updatedAt: "2099-01-01T00:00:00.000Z" }]);
    const merged = mergeMemberStateDoc(local, remote, "n1");
    expect(merged[main.id].status).toBe("working");
    expect(merged[main.id].vv.n1).toBe(1);
  });

  it("成员状态发布到自研集群后全部节点一致", () => {
    const plugin = createClusterPlugin();
    const provider = plugin.provider as Record<string, (...params: unknown[]) => unknown>;
    const created = provider.create({ seed: 7, nodeCount: 4 }) as { status: { consistent: boolean } };
    expect(created.status.consistent).toBe(true);
    const main = cluster.open({ teamId: "team-a", sessionId: "sess-main" });
    cluster.spawn({ teamId: "team-a", parentId: main.id, sessionId: "sess-1", name: "子代理" });
    const published = provider.publishMembers(memberStateDoc(store.readMembers("team-a"))) as {
      writer: string;
      nodes: number;
      consistent: boolean;
    };
    expect(published.writer).toBe("n0");
    expect(published.nodes).toBe(4);
    expect(published.consistent).toBe(true);
    const runtime = provider.instance() as { nodes: Array<{ state: Record<string, unknown> }> };
    for (const node of runtime.nodes) {
      expect(Object.keys(node.state["agent-team"] as Record<string, unknown>)).toHaveLength(2);
    }
  });
});

describe("Agent 团队集群工具", () => {
  let dir: string;
  let store: SwarmStore;
  let sessions: AgentSessionService;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-team-tools-"));
    const cfg = loadConfig({
      storeDir: path.join(dir, "store"),
      agentWorkspaceRoot: path.join(dir, "agent-workspace"),
      deepseekApiKey: TEST_API_KEY,
      hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "jobs"), maxConcurrentJobs: 2 }],
    });
    store = new SwarmStore(cfg.storeDir);
    sessions = new AgentSessionService({ store, cfg });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("team_spawn 工具创建子代理成员与真实子会话", async () => {
    const parent = sessions.create({ title: "主会话", presetId: "standard" });
    const turn = await sessions.executeTool(parent.id, {
      id: "call-1",
      name: "team_spawn",
      arguments: JSON.stringify({ name: "左栏分析", task: "分析左栏结构", resumable: true }),
    });
    expect(turn.ok).toBe(true);
    const payload = JSON.parse(turn.content) as { memberId: string; sessionId: string; name: string };
    expect(payload.name).toBe("左栏分析");
    expect(store.readSession(payload.sessionId)?.title).toBe("左栏分析");

    const snapshot = new TeamClusterService({ store }).snapshot({ teamId: `team-${parent.id}` });
    expect(snapshot.counts.total).toBe(2);
    expect(snapshot.counts.subagents).toBe(1);
    expect(snapshot.members.find((member) => member.id === payload.memberId)?.resumable).toBe(true);
    expect(snapshot.messages[0]?.body).toBe("分析左栏结构");
  });

  it("team_message 工具把任务投递给成员并留下消息", async () => {
    const parent = sessions.create({ title: "主会话", presetId: "standard" });
    const spawned = await sessions.executeTool(parent.id, {
      id: "call-1",
      name: "team_spawn",
      arguments: JSON.stringify({ name: "会话页分析", task: "分析会话页", resumable: true }),
    });
    const memberId = (JSON.parse(spawned.content) as { memberId: string }).memberId;
    const posted = await sessions.executeTool(parent.id, {
      id: "call-2",
      name: "team_message",
      arguments: JSON.stringify({ memberId, body: "补充：对照 tool 行几何" }),
    });
    expect(posted.ok).toBe(true);
    const snapshot = new TeamClusterService({ store }).snapshot({ teamId: `team-${parent.id}` });
    expect(snapshot.messages.map((message) => message.body)).toContain("补充：对照 tool 行几何");
  });

  it("team_status 工具返回真实成员与计数", async () => {
    const parent = sessions.create({ title: "主会话", presetId: "standard" });
    await sessions.executeTool(parent.id, {
      id: "call-1",
      name: "team_spawn",
      arguments: JSON.stringify({ name: "后端字段核对", task: "核对 RPC 字段" }),
    });
    const status = await sessions.executeTool(parent.id, { id: "call-2", name: "team_status", arguments: "{}" });
    expect(status.ok).toBe(true);
    const payload = JSON.parse(status.content) as { counts: { total: number; subagents: number }; members: Array<{ name: string }> };
    expect(payload.counts.total).toBe(2);
    expect(payload.counts.subagents).toBe(1);
    expect(payload.members.map((member) => member.name)).toContain("后端字段核对");
  });
});

describe("Agent 团队集群 RPC", () => {
  let dir: string;
  let handle: ServerHandle;

  async function rpc(
    method: string,
    params: unknown,
  ): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string }> {
    const response = await realFetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { ok: boolean; result?: Record<string, unknown>; error?: string };
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-team-rpc-"));
    resetResearchServices();
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        agentWorkspaceRoot: path.join(dir, "agent-workspace"),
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

  it("派生子代理创建真实子会话并可在成员树中查询", async () => {
    const parent = await rpc("agent.session.create", { title: "主会话", presetId: "standard" });
    const sessionId = String((parent.result?.session as { id: string }).id);
    const opened = await rpc("swarm.team.open", { sessionId, name: "主代理" });
    expect(opened.ok).toBe(true);
    const mainId = String((opened.result?.member as { id: string }).id);

    const spawned = await rpc("swarm.team.spawn", {
      parentId: mainId,
      name: "DSH composer 控件规格",
      description: "你在 CordiSwarm 仓库工作",
      resumable: true,
      presetId: "minimal",
    });
    expect(spawned.ok).toBe(true);
    const childSession = spawned.result?.session as { id: string; presetId?: string; title?: string };
    expect(childSession.presetId).toBe("minimal");
    expect(childSession.title).toBe("DSH composer 控件规格");

    const members = await rpc("swarm.team.members", { teamId: `team-${sessionId}` });
    const snapshot = members.result as unknown as { members: unknown[]; counts: { total: number } };
    expect(snapshot.members).toHaveLength(2);
    expect(snapshot.counts.total).toBe(2);

    const childId = String((spawned.result?.member as { id: string }).id);
    const status = await rpc("swarm.team.member_status", { memberId: childId, status: "working", summary: "分析中" });
    expect((status.result?.member as { status: string }).status).toBe("working");
    const resumed = await rpc("swarm.team.resume", { memberId: childId });
    expect(resumed.ok).toBe(true);

    const bySession = await rpc("swarm.team.members", { sessionId });
    expect((bySession.result as unknown as { counts: { total: number } }).counts.total).toBe(2);
    expect((bySession.result as unknown as { teamId: string }).teamId).toBe(`team-${sessionId}`);
    const childMembers = await rpc("swarm.team.members", { sessionId: childSession.id });
    expect((childMembers.result as unknown as { teamId: string }).teamId).toBe(`team-${sessionId}`);
    const childTopology = await rpc("a2a.topology", { sessionId: childSession.id });
    expect((childTopology.result as unknown as { nodes: unknown[] }).nodes).toHaveLength(2);

    const other = await rpc("agent.session.create", { title: "另一团队", presetId: "standard" });
    const otherSessionId = String((other.result?.session as { id: string }).id);
    expect((await rpc("swarm.team.open", { sessionId: otherSessionId, name: "另一主代理" })).ok).toBe(true);
    const scopedAgain = await rpc("swarm.team.members", { sessionId });
    expect((scopedAgain.result as unknown as { teamId: string }).teamId).toBe(`team-${sessionId}`);
    expect((scopedAgain.result as unknown as { counts: { total: number } }).counts.total).toBe(2);
    const crossTeam = await rpc("swarm.team.members", { sessionId, teamId: `team-${otherSessionId}` });
    expect(crossTeam.ok).toBe(false);
    expect(crossTeam.error).toContain("不属于该会话");

    const listed = await rpc("swarm.team.list", {});
    expect((listed.result?.teams as Array<{ teamId: string }>).map((team) => team.teamId)).toEqual(
      expect.arrayContaining([`team-${sessionId}`, `team-${otherSessionId}`]),
    );

    const published = await rpc("swarm.team.publish", { sessionId });
    expect(published.ok).toBe(true);
    expect((published.result as { consistent: boolean }).consistent).toBe(true);
  });
});
