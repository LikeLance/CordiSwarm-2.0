/** CLI 子命令契约测试：进程内假 RPC 端点，断言方法名/参数、输出格式与失败退出码。 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { runAgentCli } from "../src/cli/agent-cli.ts";

/** 假端点收到的一次 RPC 调用。 */
interface RpcCall {
  method: string;
  params: Record<string, unknown>;
}

/** 各方法的真实回包形状（取自对应 Cordis 插件的 provider 返回值）。 */
const RESULTS: Record<string, unknown> = {
  "agent.session.list": {
    sessions: [
      {
        id: "s1",
        updatedAt: "2026-01-01T00:00:00.000Z",
        title: "会话一",
        workspacePath: "/w",
        lastMessage: { preview: "你好" },
      },
    ],
    total: 1,
  },
  "agent.session.get": {
    session: { id: "s1", title: "会话一", updatedAt: "2026-01-01T00:00:00.000Z" },
    messages: [{ sequence: 1, kind: "user", content: "你好" }],
    lastSequence: 1,
  },
  "session.ops.rename": { session: { id: "s1", title: "新标题" } },
  "session.ops.archive": { session: { id: "s1", archivedAt: "2026-01-02T00:00:00.000Z" } },
  "session.ops.restore": { session: { id: "s1" } },
  "session.ops.search": {
    items: [{ sessionId: "s1", title: "会话一", snippet: "…你好…", updatedAt: "2026-01-01T00:00:00.000Z" }],
    hasMore: false,
  },
  "agent.session.cancel": { cancelled: true },
  "skill.list": {
    skills: [{ id: "skill-a", name: "技能甲", description: "技能说明", tags: ["x", "y"], bytes: 12, updatedAt: "2026-01-01T00:00:00.000Z" }],
  },
  "skill.read": {
    skill: { id: "skill-a", name: "技能甲", description: "技能说明", tags: ["x"], bytes: 12, updatedAt: "2026-01-01T00:00:00.000Z", content: "技能正文" },
  },
  "skill.match": { skills: [{ id: "skill-a", name: "技能甲", description: "技能说明", score: 3, excerpt: "…技能正文…" }] },
  "skill.create": {
    skill: { id: "skill-a", name: "新技能", description: "说明", tags: ["a", "b"], bytes: 4, updatedAt: "2026-01-01T00:00:00.000Z", content: "正文" },
  },
  "jobs.console.list": {
    jobs: [
      {
        id: "j1",
        kind: "process",
        label: "python train.py",
        status: "running",
        sessionId: "s1",
        startedAt: "2026-01-01T00:00:00.000Z",
        outputBytes: 20,
      },
    ],
  },
  "jobs.console.read": { content: "epoch 1\n", nextOffset: 8, hasMore: true, bytes: 20 },
  "jobs.console.kill": { killed: true },
  "jobs.console.wait": { status: "succeeded", timedOut: false },
  "permission.get": {
    sandbox: "workspace-write",
    approval: "ask",
    presets: [{ id: "workspace-write", label: "工作区免审批", description: "允许在会话工作区内写入与执行命令。" }],
  },
  "permission.set": { permission: { sandbox: "read-only", approval: "never" } },
  "capability.list": ["agents", "jobs"],
  "capability.mount": ["agents", "jobs", "kb-recipes"],
  "capability.unmount": ["agents", "jobs"],
  "mcp.list": {
    servers: [{ id: "srv", name: "本地服务器", transport: "stdio", target: "node server.js", status: "ready", toolCount: 1 }],
  },
  "mcp.tools": { tools: [{ serverId: "srv", name: "echo", description: "回显工具", inputSchema: {} }] },
  "mcp.call": { result: [{ type: "text", text: "回显：hi" }] },
};

describe("cordiswarm CLI 子命令", () => {
  let server: Server;
  let baseUrl: string;
  let calls: RpcCall[];
  let logs: string[];
  let errors: string[];
  let handler: (call: RpcCall) => { status?: number; body: unknown };

  beforeEach(async () => {
    calls = [];
    logs = [];
    errors = [];
    handler = (call) => ({ body: { ok: true, result: RESULTS[call.method] ?? {} } });
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const call = JSON.parse(Buffer.concat(chunks).toString("utf8")) as RpcCall;
        calls.push(call);
        const reply = handler(call);
        response.writeHead(reply.status ?? 200, { "content-type": "application/json" });
        response.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    baseUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map((item) => String(item)).join(" "));
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** 执行 CLI 命令并指向进程内假端点。 */
  async function cli(args: string[]): Promise<number> {
    return await runAgentCli([...args, "--url", baseUrl]);
  }

  function lastCall(): RpcCall {
    return calls[calls.length - 1] as RpcCall;
  }

  function lastJson(): Record<string, unknown> {
    return JSON.parse(logs[logs.length - 1] ?? "{}") as Record<string, unknown>;
  }

  function output(): string {
    return logs.join("\n");
  }

  function reset(): void {
    logs = [];
    errors = [];
  }

  it("session 子命令经 agent.session.* 与 session.ops.* 调用", async () => {
    expect(await cli(["session", "list", "--workspace", "w1", "--query", "目标", "--limit", "5", "--offset", "2"])).toBe(0);
    expect(lastCall()).toEqual({ method: "agent.session.list", params: { workspaceId: "w1", query: "目标", limit: 5, offset: 2 } });
    expect(output()).toContain("s1");
    expect(output()).toContain("会话一");
    expect(output()).toContain("共 1 个会话");

    reset();
    expect(await cli(["session", "show", "s1", "--after", "3", "--limit", "10"])).toBe(0);
    expect(lastCall()).toEqual({ method: "agent.session.get", params: { sessionId: "s1", afterMessageSequence: 3, limit: 10 } });
    expect(output()).toContain("消息 1 条，最后序列 1");
    expect(output()).toContain("你好");

    reset();
    expect(await cli(["session", "show", "s1", "--json"])).toBe(0);
    expect(lastJson().session).toEqual({ id: "s1", title: "会话一", updatedAt: "2026-01-01T00:00:00.000Z" });

    reset();
    expect(await cli(["session", "rename", "s1", "新标题"])).toBe(0);
    expect(lastCall()).toEqual({ method: "session.ops.rename", params: { sessionId: "s1", title: "新标题" } });
    expect(output()).toContain("已重命名 s1 → 新标题");

    reset();
    expect(await cli(["session", "archive", "s1"])).toBe(0);
    expect(lastCall()).toEqual({ method: "session.ops.archive", params: { sessionId: "s1" } });
    expect(output()).toContain("已归档 s1");

    reset();
    expect(await cli(["session", "restore", "s1"])).toBe(0);
    expect(lastCall()).toEqual({ method: "session.ops.restore", params: { sessionId: "s1" } });
    expect(output()).toContain("已恢复 s1");

    reset();
    expect(await cli(["session", "search", "目标", "--limit", "3"])).toBe(0);
    expect(lastCall()).toEqual({ method: "session.ops.search", params: { query: "目标", limit: 3 } });
    expect(output()).toContain("命中 1 条");

    reset();
    expect(await cli(["session", "cancel", "s1"])).toBe(0);
    expect(lastCall()).toEqual({ method: "agent.session.cancel", params: { sessionId: "s1" } });
    expect(output()).toContain("已取消当前轮次");
  });

  it("skill 子命令经 skill.* 调用并输出人读摘要", async () => {
    expect(await cli(["skill", "list"])).toBe(0);
    expect(lastCall()).toEqual({ method: "skill.list", params: {} });
    expect(output()).toContain("skill-a");
    expect(output()).toContain("共 1 个技能");

    reset();
    expect(await cli(["skill", "read", "skill-a"])).toBe(0);
    expect(lastCall()).toEqual({ method: "skill.read", params: { skillId: "skill-a" } });
    expect(output()).toContain("说明：技能说明");
    expect(output()).toContain("标签：x");
    expect(output()).toContain("技能正文");

    reset();
    expect(await cli(["skill", "match", "关键词", "--limit", "2", "--json"])).toBe(0);
    expect(lastCall()).toEqual({ method: "skill.match", params: { query: "关键词", limit: 2 } });
    expect((lastJson().skills as Array<{ id: string }>)[0].id).toBe("skill-a");

    reset();
    expect(await cli(["skill", "create", "新技能", "--content", "正文", "--description", "说明", "--tags", "a,b"])).toBe(0);
    expect(lastCall()).toEqual({
      method: "skill.create",
      params: { name: "新技能", description: "说明", content: "正文", tags: ["a", "b"] },
    });
    expect(output()).toContain("已创建技能 skill-a");

    reset();
    expect(await cli(["skill", "create", "缺少正文"])).toBe(1);
    expect(errors.join(" ")).toContain("用法：cordiswarm skill create");
    expect(calls.length).toBe(4);
  });

  it("job 子命令经 jobs.console.* 调用", async () => {
    expect(await cli(["job", "list", "--status", "running", "--session", "s1", "--limit", "4"])).toBe(0);
    expect(lastCall()).toEqual({ method: "jobs.console.list", params: { status: "running", sessionId: "s1", limit: 4 } });
    expect(output()).toContain("j1");
    expect(output()).toContain("共 1 个作业");

    reset();
    expect(await cli(["job", "list"])).toBe(0);
    expect(lastCall()).toEqual({ method: "jobs.console.list", params: {} });

    reset();
    expect(await cli(["job", "read", "j1", "--offset", "10", "--limit", "20"])).toBe(0);
    expect(lastCall()).toEqual({ method: "jobs.console.read", params: { jobId: "j1", offset: 10, limit: 20 } });
    expect(output()).toContain("epoch 1");
    expect(output()).toContain("已读至 8/20 字节");

    reset();
    expect(await cli(["job", "kill", "j1"])).toBe(0);
    expect(lastCall()).toEqual({ method: "jobs.console.kill", params: { jobId: "j1" } });
    expect(output()).toContain("作业已终止");

    reset();
    expect(await cli(["job", "wait", "j1", "--timeout", "500"])).toBe(0);
    expect(lastCall()).toEqual({ method: "jobs.console.wait", params: { jobId: "j1", timeoutMs: 500 } });
    expect(output()).toContain("状态 succeeded");
  });

  it("permission 子命令经 permission.* 调用", async () => {
    expect(await cli(["permission", "get", "s1"])).toBe(0);
    expect(lastCall()).toEqual({ method: "permission.get", params: { sessionId: "s1" } });
    expect(output()).toContain("沙箱 workspace-write，审批 ask");
    expect(output()).toContain("预设 workspace-write");

    reset();
    expect(await cli(["permission", "set", "s1", "--sandbox", "read-only", "--approval", "never"])).toBe(0);
    expect(lastCall()).toEqual({ method: "permission.set", params: { sessionId: "s1", sandbox: "read-only", approval: "never" } });
    expect(output()).toContain("沙箱 read-only，审批 never");

    reset();
    expect(await cli(["permission", "set", "s1"])).toBe(1);
    expect(errors.join(" ")).toContain("用法：cordiswarm permission set");
  });

  it("plugin 子命令经 capability.* 调用", async () => {
    expect(await cli(["plugin", "list"])).toBe(0);
    expect(lastCall()).toEqual({ method: "capability.list", params: {} });
    expect(output()).toContain("共 2 个已挂载能力");

    reset();
    expect(await cli(["plugin", "mount", "kb-recipes", "--json"])).toBe(0);
    expect(lastCall()).toEqual({ method: "capability.mount", params: { name: "kb-recipes" } });
    expect(lastJson()).toEqual(["agents", "jobs", "kb-recipes"]);

    reset();
    expect(await cli(["plugin", "unmount", "kb-recipes"])).toBe(0);
    expect(lastCall()).toEqual({ method: "capability.unmount", params: { name: "kb-recipes" } });
    expect(output()).toContain("已卸载 kb-recipes");
    expect(output()).toContain("共 2 个已挂载能力");
  });

  it("mcp 子命令经 mcp.* 调用", async () => {
    expect(await cli(["mcp", "list"])).toBe(0);
    expect(lastCall()).toEqual({ method: "mcp.list", params: {} });
    expect(output()).toContain("srv");
    expect(output()).toContain("共 1 个 MCP 服务器");

    reset();
    expect(await cli(["mcp", "tools", "srv"])).toBe(0);
    expect(lastCall()).toEqual({ method: "mcp.tools", params: { serverId: "srv" } });
    expect(output()).toContain("echo");
    expect(output()).toContain("共 1 个工具");

    reset();
    expect(await cli(["mcp", "tools"])).toBe(0);
    expect(lastCall()).toEqual({ method: "mcp.tools", params: {} });

    reset();
    expect(await cli(["mcp", "call", "srv", "echo", "--args", "{\"text\":\"hi\"}"])).toBe(0);
    expect(lastCall()).toEqual({ method: "mcp.call", params: { serverId: "srv", tool: "echo", arguments: { text: "hi" } } });
    expect(output()).toContain("回显：hi");

    reset();
    expect(await cli(["mcp", "call", "srv", "echo", "--args", "{bad"])).toBe(1);
    expect(errors.join(" ")).toContain("--args 必须是合法 JSON");
    expect(calls.length).toBe(4);
  });

  it("RPC 失败与 HTTP 失败以非零码退出并打印真实错误", async () => {
    handler = (call) =>
      call.method === "session.ops.archive"
        ? { body: { ok: false, code: "NOT_FOUND", error: "会话不存在：s1" } }
        : { body: { ok: true, result: RESULTS[call.method] ?? {} } };
    expect(await cli(["session", "archive", "s1"])).toBe(1);
    expect(errors.join(" ")).toContain("[cordiswarm] 失败：会话不存在：s1（NOT_FOUND）");
    expect(logs.length).toBe(0);

    reset();
    handler = () => ({ status: 500, body: { ok: false } });
    expect(await cli(["skill", "list", "--json"])).toBe(1);
    expect(errors.join(" ")).toContain("HTTP 500");

    reset();
    expect(await cli(["mcp", "list", "--json"])).toBe(1);
    expect(errors.join(" ")).toContain("HTTP 500");
  });

  it("未知子命令打印用法并以非零码退出", async () => {
    expect(await cli(["session"])).toBe(1);
    expect(errors.join(" ")).toContain("用法：cordiswarm session list|show|rename|archive|restore|search|cancel");
    expect(await cli(["skill", "unknown"])).toBe(1);
    expect(await cli(["job"])).toBe(1);
    expect(await cli(["permission"])).toBe(1);
    expect(await cli(["plugin"])).toBe(1);
    expect(await cli(["mcp"])).toBe(1);
    expect(calls.length).toBe(0);
  });
});
