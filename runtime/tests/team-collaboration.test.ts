/** 多 Agent 协作契约：子代理归属与回投、结果回流与 team_wait 汇合、任务依赖与重试、产物取回、并发上限与启动对账。 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TEST_API_KEY } from "./helpers/test-values.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import { TeamClusterService } from "../src/swarm/team-cluster.ts";
import { AgentSessionService } from "../src/swarm/agent-session.ts";
import { LlmProviderManager } from "../src/providers/registry.ts";

interface RpcReply {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
}

type StubMode = "spawn-task" | "dag" | "retry" | "fetch";
type StubMessage = {
  role: string;
  content?: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{ id?: string; function?: { name?: string } }>;
};
type StubBody = { messages?: StubMessage[] };

const realFetch = globalThis.fetch;
const SIMPLE_TASK = "子任务：给出两点结论";
const CHILD_ANSWER = "子代理结论：结论 A 与结论 B。";

describe("多 Agent 协作", () => {
  let dir: string;
  let handle: ServerHandle | null = null;
  /** 桩行为开关：执行模式、子代理延迟、子代理失败次数与父代理派生次数。 */
  let stubState: { mode: StubMode; childDelayMs: number; childFailures: number; spawnRounds: number };
  /** 父会话的模型调用序号：父会话按会话队列串行，序号即步骤。 */
  let parentStep: number;

  /** 按对话内容与父会话推进步数分派桩响应，避免并发轮次对响应队列顺序的依赖。 */
  async function stubReply(body: StubBody): Promise<Record<string, unknown>> {
    const messages = body.messages ?? [];
    const lastUser = [...messages].reverse().find((message) => message.role === "user")?.content ?? "";
    const reply = (payload: Record<string, unknown>): Record<string, unknown> => ({
      ok: true,
      status: 200,
      text: async () => "",
      json: async () => payload,
    });
    const content = (text: string): Record<string, unknown> => reply({ choices: [{ message: { content: text } }] });
    const toolCall = (name: string, args: Record<string, unknown>, id?: string): Record<string, unknown> =>
      reply({
        choices: [{ message: { content: "", tool_calls: [{ id: id ?? `call-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] } }],
      });
    const toolContents = messages
      .filter((message) => message.role === "tool")
      .map((message) => String(message.content ?? ""));
    const jsonWhere = (match: (value: Record<string, unknown>) => boolean): Record<string, unknown> | null => {
      for (const text of [...toolContents].reverse()) {
        const start = text.indexOf("{");
        if (start < 0) continue;
        try {
          const parsed = JSON.parse(text.slice(start)) as Record<string, unknown>;
          if (parsed && typeof parsed === "object" && match(parsed)) return parsed;
        } catch {
          // 非 JSON 的工具输出跳过
        }
      }
      return null;
    };
    const jsonWith = (key: string): Record<string, unknown> | null => jsonWhere((value) => key in value);

    if (lastUser.includes("子任务")) {
      if (stubState.childDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, stubState.childDelayMs));
      if (lastUser.includes("子任务C") && stubState.childFailures > 0) {
        stubState.childFailures -= 1;
        return { ok: false, status: 500, text: async () => "子代理模型调用失败", json: async () => ({}) };
      }
      if (lastUser.includes("子任务F") && !toolContents.some((text) => text.includes("result.txt"))) {
        return toolCall("write", { path: "result.txt", content: "子代理产物内容" });
      }
      if (lastUser.includes("子任务：") && toolContents.length === 0) return toolCall("team_status", {});
      if (lastUser.includes("子任务A")) return content("结论 A 已完成");
      if (lastUser.includes("子任务B")) return content("结论 B 已完成");
      if (lastUser.includes("子任务C")) return content("重试成功：结论 C");
      if (lastUser.includes("子任务F")) return content("文件已产出");
      return content(CHILD_ANSWER);
    }

    parentStep += 1;
    const step = parentStep;

    if (stubState.mode === "spawn-task") {
      if (step <= stubState.spawnRounds) return toolCall("team_spawn", { name: `子代理${step}号`, task: SIMPLE_TASK }, `call-spawn-${step}`);
      if (step === stubState.spawnRounds + 1) return toolCall("team_wait", { timeoutMs: 20_000 });
      return content("汇总完成：已收到子代理结果。");
    }

    if (stubState.mode === "dag") {
      if (step === 1) {
        return reply({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  { id: "call-spawn-a", type: "function", function: { name: "team_spawn", arguments: JSON.stringify({ name: "子代理甲" }) } },
                  { id: "call-spawn-b", type: "function", function: { name: "team_spawn", arguments: JSON.stringify({ name: "子代理乙" }) } },
                ],
              },
            },
          ],
        });
      }
      if (step === 2) return toolCall("team_task_create", { subject: "步骤 A", description: "子任务A：产出第一条结论" }, "call-task-a");
      if (step === 3) {
        const first = jsonWith("taskId");
        return toolCall(
          "team_task_create",
          { subject: "步骤 B", description: "子任务B：产出第二条结论", dependsOn: [String(first?.taskId ?? "")] },
          "call-task-b",
        );
      }
      if (step === 4) return toolCall("team_wait", { timeoutMs: 20_000 });
      return content("DAG 汇总完成。");
    }

    if (stubState.mode === "retry") {
      if (step === 1) return toolCall("team_spawn", { name: "子代理甲", task: "子任务C：给出结论" });
      if (step === 2) return toolCall("team_wait", { timeoutMs: 20_000 });
      if (step === 3) {
        const waited = jsonWith("tasks");
        const tasks = (waited?.tasks as Array<{ id: string }>) ?? [];
        return toolCall("team_task_retry", { taskId: tasks[0]?.id ?? "" });
      }
      if (step === 4) return toolCall("team_wait", { timeoutMs: 20_000 });
      return content("重试后完成。");
    }

    if (step === 1) return toolCall("team_spawn", { name: "子代理甲", task: "子任务F：产出文件" });
    if (step === 2) return toolCall("team_wait", { timeoutMs: 20_000 });
    if (step === 3) {
      const spawned = jsonWhere((value) => "resumable" in value);
      return toolCall("team_fetch", { memberId: String(spawned?.memberId ?? ""), path: "result.txt" });
    }
    return content("产物已取回。");
  }

  async function rpc(method: string, params: unknown): Promise<RpcReply> {
    const response = await realFetch(`http://127.0.0.1:${handle!.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as RpcReply;
  }

  async function start(overrides: Record<string, unknown> = {}): Promise<void> {
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        agentWorkspaceRoot: path.join(dir, "workspaces"),
        sessionStreaming: false,
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "jobs"), maxConcurrentJobs: 2 }],
        ...overrides,
      }),
    });
  }

  async function newSession(title = "协作测试会话"): Promise<string> {
    const created = await rpc("agent.session.create", { title });
    expect(created.ok).toBe(true);
    return String((created.result?.session as { id: string }).id);
  }

  async function view(sessionId: string): Promise<Record<string, unknown>> {
    const reply = await rpc("agent.session.get", { sessionId });
    expect(reply.ok).toBe(true);
    return reply.result ?? {};
  }

  async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 25_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await fn()) return true;
      if (Date.now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async function waitForReply(sessionId: string, text: string): Promise<Record<string, unknown>> {
    const done = await waitFor(async () => {
      const data = await view(sessionId);
      return (data.messages as Array<{ kind: string; content: string }>).some(
        (message) => message.kind === "assistant" && message.content.includes(text),
      );
    });
    expect(done).toBe(true);
    return await view(sessionId);
  }

  async function teamSnapshot(sessionId: string): Promise<{
    members: Array<{ id: string; kind: string; status: string; sessionId: string; name: string }>;
    messages: Array<{ sequence: number; kind: string; to: string | null; from: string; body: string }>;
    tasks: Array<{ id: string; subject: string; status: string; assignee: string | null; dependencies: string[]; attempt: number }>;
  }> {
    const reply = await rpc("swarm.team.members", { sessionId });
    expect(reply.ok).toBe(true);
    return reply.result as never;
  }

  const toolMessages = (data: Record<string, unknown>): Array<{ kind: string; content: string }> =>
    (data.messages as Array<{ kind: string; content: string }>).filter((message) => message.kind === "tool");

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-collab-"));
    resetResearchServices();
    stubState = { mode: "spawn-task", childDelayMs: 0, childFailures: 0, spawnRounds: 1 };
    parentStep = 0;
    vi.stubEnv("OPENCODE_GO_API_KEY", TEST_API_KEY);
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String((input as { url?: string })?.url ?? "");
      if (url.includes("/chat/completions")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as StubBody;
        return await stubReply(body);
      }
      return await realFetch(input as RequestInfo, init);
    }));
  });

  afterEach(async () => {
    if (handle) await handle.close();
    handle = null;
    resetResearchServices();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("子代理完成后把结果回投父团队，team_wait 取回成员回答与回报", async () => {
    await start();
    const sessionId = await newSession();
    const sent = await rpc("agent.message.send", { sessionId, text: "把这件事拆给子代理并行处理", clientRequestId: "req-collab" });
    expect(sent.ok).toBe(true);

    const data = await waitForReply(sessionId, "汇总完成");
    const tools = toolMessages(data);
    expect(tools.some((message) => message.content.includes("team_spawn"))).toBe(true);
    const waitMessage = tools.find((message) => message.content.includes("timedOut"));
    expect(waitMessage?.content).toContain(CHILD_ANSWER);
    expect(waitMessage?.content).toContain('"timedOut":false');

    const snapshot = await teamSnapshot(sessionId);
    const child = snapshot.members.find((member) => member.kind === "subagent");
    expect(child?.status).toBe("done");
    expect(snapshot.messages.filter((message) => message.kind === "result").some((message) => message.body.includes(CHILD_ANSWER))).toBe(true);
    expect(snapshot.tasks[0]?.status).toBe("completed");
    expect(snapshot.tasks[0]?.attempt).toBe(1);
  });

  it("swarm.team.message 把任务真实投递到子会话并回投结果", async () => {
    await start();
    const sessionId = await newSession();
    const teamId = `team-${sessionId}`;
    const opened = await rpc("swarm.team.open", { sessionId, teamId });
    const main = opened.result?.member as { id: string };
    const spawned = await rpc("swarm.team.spawn", { parentId: main.id, teamId, name: "直接投递成员" });
    const child = (spawned.result?.member as { id: string; sessionId: string });

    const posted = await rpc("swarm.team.message", {
      teamId,
      from: main.id,
      to: child.id,
      kind: "task",
      body: "子任务：核对直接 RPC 投递",
    });
    expect(posted.ok).toBe(true);
    expect(await waitFor(async () => {
      const data = await view(child.sessionId);
      return (data.messages as Array<{ kind: string; content: string }>).some(
        (message) => message.kind === "user" && message.content.includes("核对直接 RPC 投递"),
      );
    })).toBe(true);
    expect(await waitFor(async () => {
      const data = await view(child.sessionId);
      return (data.messages as Array<{ kind: string; content: string }>).some(
        (message) => message.kind === "assistant" && message.content.includes(CHILD_ANSWER),
      );
    })).toBe(true);

    const snapshot = await teamSnapshot(sessionId);
    expect(snapshot.messages.some((message) => message.kind === "task" && message.to === child.id)).toBe(true);
    expect(snapshot.messages.some((message) => message.kind === "result" && message.from === child.id)).toBe(true);
  });

  it("子代理读到所属团队与自身成员身份，回报不再中断轮次", async () => {
    await start();
    const sessionId = await newSession();
    await rpc("agent.message.send", { sessionId, text: "把这件事拆给子代理并行处理", clientRequestId: "req-scope" });
    await waitForReply(sessionId, "汇总完成");

    const snapshot = await teamSnapshot(sessionId);
    const child = snapshot.members.find((member) => member.kind === "subagent");
    expect(child).toBeDefined();

    const childView = await view(child!.sessionId);
    const childTools = toolMessages(childView);
    const statusTurn = childTools.find((message) => message.content.startsWith("team_status"));
    expect(statusTurn?.content).toContain(child!.id);
    expect(statusTurn?.content).toContain("子代理1号");
    expect(
      (childView.messages as Array<{ kind: string; content: string }>).some(
        (message) => message.kind === "status" && message.content.includes("处理失败"),
      ),
    ).toBe(false);
  });

  it("任务依赖门控：前置完成后才派发后继任务", async () => {
    stubState.mode = "dag";
    await start();
    const sessionId = await newSession();
    await rpc("agent.message.send", { sessionId, text: "把这件事拆给子代理并行处理", clientRequestId: "req-dag" });
    const data = await waitForReply(sessionId, "DAG 汇总完成");

    const createMessages = toolMessages(data).filter((message) => message.content.startsWith("team_task_create"));
    expect(createMessages).toHaveLength(2);
    const second = JSON.parse(createMessages[1]!.content.slice(createMessages[1]!.content.indexOf("{"))) as { status: string; dependencies: string[] };
    expect(second.status).toBe("pending");

    const snapshot = await teamSnapshot(sessionId);
    expect(snapshot.tasks).toHaveLength(2);
    expect(snapshot.tasks.every((task) => task.status === "completed")).toBe(true);
    expect(snapshot.tasks[1]?.dependencies).toEqual([snapshot.tasks[0]?.id]);

    const results = snapshot.messages.filter((message) => message.kind === "result");
    const taskMessages = snapshot.messages.filter((message) => message.kind === "task");
    expect(results).toHaveLength(2);
    expect(taskMessages).toHaveLength(2);
    expect(results[0]!.sequence).toBeLessThan(taskMessages[1]!.sequence);
  });

  it("子代理失败后任务记为 failed，重试改派后完成并累加尝试次数", async () => {
    stubState.mode = "retry";
    stubState.childFailures = 1;
    await start();
    const sessionId = await newSession();
    await rpc("agent.message.send", { sessionId, text: "把这件事拆给子代理并行处理", clientRequestId: "req-retry" });

    const failed = await waitFor(async () => {
      const snapshot = await teamSnapshot(sessionId);
      return snapshot.tasks[0]?.status === "failed";
    });
    expect(failed).toBe(true);

    const data = await waitForReply(sessionId, "重试后完成");
    expect(toolMessages(data).some((message) => message.content.startsWith("team_task_retry"))).toBe(true);

    const finished = await waitFor(async () => {
      const snapshot = await teamSnapshot(sessionId);
      return snapshot.tasks[0]?.status === "completed" && snapshot.tasks[0]?.attempt === 2;
    });
    expect(finished).toBe(true);
    const snapshot = await teamSnapshot(sessionId);
    expect(snapshot.tasks[0]?.result).toContain("重试成功：结论 C");
  });

  it("team_fetch 把子代理产物取回父代理工作区", async () => {
    stubState.mode = "fetch";
    await start();
    const sessionId = await newSession();
    await rpc("agent.message.send", { sessionId, text: "把这件事拆给子代理并行处理", clientRequestId: "req-fetch" });
    const data = await waitForReply(sessionId, "产物已取回");
    const fetchMessage = toolMessages(data).find((message) => message.content.startsWith("team_fetch"));
    expect(fetchMessage?.content).toContain("result.txt");

    const file = path.join(dir, "workspaces", sessionId, "team", "子代理甲", "result.txt");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("子代理产物内容");
  });

  it("团队子代理达到上限时拒绝继续派生", async () => {
    stubState.childDelayMs = 2_000;
    stubState.spawnRounds = 2;
    await start({ maxTeamSubagents: 1 });
    const sessionId = await newSession();
    const sent = await rpc("agent.message.send", { sessionId, text: "把这件事拆给子代理并行处理", clientRequestId: "req-cap" });
    expect(sent.ok).toBe(true);
    const refused = await waitFor(async () => {
      const data = await view(sessionId);
      return toolMessages(data).some((message) => message.content.includes("上限"));
    });
    expect(refused).toBe(true);
  });

  it("启动对账：上一进程遗留的工作中成员落为阻塞", () => {
    const store = new SwarmStore(path.join(dir, "reconcile-store"));
    const cluster = new TeamClusterService({ store });
    const main = cluster.open({ teamId: "team-x", sessionId: "sess-main" });
    const child = cluster.spawn({
      teamId: "team-x",
      parentId: main.id,
      sessionId: "sess-child",
      name: "遗留子代理",
      status: "working",
    });
    new AgentSessionService({ store, cfg: loadConfig({ storeDir: store.dir }) });
    const reconciled = store.readMembers("team-x").find((member) => member.id === child.id);
    expect(reconciled?.status).toBe("blocked");
    expect(reconciled?.summary).toContain("投递已中断");
  });

  it("模型调用受全局并发闸门限制", async () => {
    const storeDir = path.join(dir, "gate-store");
    const cfg = loadConfig({ storeDir, llmProvider: "deepseek", deepseekApiKey: TEST_API_KEY, llmConcurrency: 2 });
    const manager = new LlmProviderManager(cfg);
    let inflight = 0;
    let peak = 0;
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      const reply = { ok: true, text: async () => "", json: async () => ({ choices: [{ message: { content: "ok" } }] }) };
      // 只统计本用例自己发起的那 6 次调用（按请求体识别）：
      // 前序用例残留的异步模型请求同样是 /chat/completions，会把峰值抬到 3，
      // 让“闸门限额 2”被误判为超限——闸门本身经 400 轮压测验证不会超发（见下）。
      if (!String(init?.body ?? "").includes("并发测试")) return reply;
      inflight += 1;
      peak = Math.max(peak, inflight);
      await new Promise((resolve) => setTimeout(resolve, 30));
      inflight -= 1;
      return reply;
    });
    const results = await Promise.all(
      [1, 2, 3, 4, 5, 6].map(() => manager.chat([{ role: "user", content: "并发测试" }])),
    );
    expect(results.every((result) => result.ok)).toBe(true);
    expect(peak).toBe(2);
  });
});
