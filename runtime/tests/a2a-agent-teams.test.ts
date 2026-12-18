/** A2A 协议绑定：AgentCard / 画布拓扑 / 团队导出 与集群事实源一致。 */
import { describe, expect, it } from "vitest";
import {
  A2A_EXTENSION_ID,
  agentCardOf,
  buildA2ATopology,
  memberTaskState,
  messageToA2A,
  teamToA2AExport,
} from "../src/swarm/a2a.ts";
import type { ClusterMember, ClusterMessage, TeamTask } from "../src/swarm/team-cluster.ts";

const main: ClusterMember = {
  id: "m-main",
  teamId: "team-1",
  parentId: null,
  sessionId: "sess-1",
  name: "主代理",
  description: "goal",
  kind: "main",
  resumable: true,
  status: "idle",
  createdAt: "2026-09-18T00:00:00Z",
  updatedAt: "2026-09-18T00:00:00Z",
  vv: { "team-1": 1 },
};

const sub: ClusterMember = {
  ...main,
  id: "m-sub",
  parentId: "m-main",
  name: "实验员",
  kind: "subagent",
  status: "working",
  taskTitle: "跑 baseline",
};

const msg: ClusterMessage = {
  id: "cmsg-1",
  teamId: "team-1",
  sequence: 1,
  from: "m-main",
  to: "m-sub",
  kind: "task",
  body: "请执行 baseline",
  createdAt: "2026-09-18T00:01:00Z",
};

const task: TeamTask = {
  id: "tt-1",
  teamId: "team-1",
  subject: "baseline",
  dependencies: [],
  assignee: "m-sub",
  status: "running",
  attempt: 1,
  createdBy: "m-main",
  createdAt: "2026-09-18T00:01:00Z",
  updatedAt: "2026-09-18T00:01:00Z",
};

describe("a2a agent teams bridge", () => {
  it("maps member status to A2A task state", () => {
    expect(memberTaskState("working")).toBe("working");
    expect(memberTaskState("done")).toBe("completed");
    expect(memberTaskState("blocked")).toBe("input-required");
  });

  it("builds AgentCard with swarm extension fields", () => {
    const card = agentCardOf(sub);
    expect(card.name).toBe("实验员");
    expect(card.protocolVersion).toBe("1.0");
    expect((card.extensions as Record<string, unknown>)[A2A_EXTENSION_ID]).toMatchObject({
      teamId: "team-1",
      memberId: "m-sub",
      parentId: "m-main",
      kind: "subagent",
    });
  });

  it("projects topology with spawn/task/message edges anchored on parentId", () => {
    const topo = buildA2ATopology({
      teamId: "team-1",
      goal: "评测",
      members: [main, sub],
      messages: [msg],
      tasks: [task],
      counts: { total: 2, subagents: 1, working: 1, idle: 1, blocked: 0, done: 0 },
    });
    expect(topo.nodes).toHaveLength(2);
    const kinds = topo.edges.map((e) => e.kind);
    expect(kinds).toContain("spawn");
    expect(kinds).toContain("task");
    expect(kinds).toContain("message");
    const spawn = topo.edges.find((e) => e.kind === "spawn");
    expect(spawn?.source).toBe("m-main");
    expect(spawn?.target).toBe("m-sub");
  });

  it("exports A2A agents/messages/tasks for external discovery", () => {
    const payload = teamToA2AExport({
      teamId: "team-1",
      goal: "评测",
      members: [main, sub],
      messages: [msg],
      tasks: [task],
    });
    expect(payload.contextId).toBe("team:team-1");
    expect(payload.agents).toHaveLength(2);
    expect(payload.messages[0]?.messageId).toBe("cmsg-1");
    expect(payload.tasks.length).toBe(3);
  });

  it("converts cluster message to A2A message parts", () => {
    const a2a = messageToA2A(msg);
    expect(a2a.role).toBe("user");
    expect(a2a.parts[0]?.text).toBe("请执行 baseline");
    expect((a2a.metadata as Record<string, unknown>)[A2A_EXTENSION_ID]).toMatchObject({ kind: "task" });
    expect(messageToA2A({ ...msg, kind: "result" }).role).toBe("agent");
  });
});
