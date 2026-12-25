/** AgentSessionService 契约测试：路由、澄清、计划审批、运行中补充、幂等与隔离。 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";
import { analyzeResearchGoal } from "../src/swarm/agent-session.ts";

interface RpcReply {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
  code?: string;
}

const VAGUE = "帮我做一个遥感图像分割的实验";
const COMPLETE =
  "研究遥感影像分割实验，数据集用 /data/loveda，权重用 /models/segformer.pth，指标 mIoU，验收标准 mIoU 不低于 0.78，目标期刊 TGRS";
const NEW_DIRECTION =
  "改为研究扩散模型超分辨率重建实验，数据集 /data/sr，权重 /models/sr.pth，指标 PSNR，验收标准 PSNR 不低于 0.9";

const realFetch = globalThis.fetch;

describe("AgentSessionService", () => {
  let dir: string;
  let handle: ServerHandle;
  let llmQueue: Array<Record<string, unknown>>;

  async function rpc(method: string, params: unknown): Promise<RpcReply> {
    const response = await realFetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as RpcReply;
  }

  async function newSession(): Promise<string> {
    const created = await rpc("agent.session.create", { title: "测试会话" });
    expect(created.ok).toBe(true);
    return String((created.result?.session as { id: string }).id);
  }

  async function send(sessionId: string, text: string, clientRequestId: string): Promise<RpcReply> {
    return rpc("agent.message.send", { sessionId, text, clientRequestId });
  }

  async function view(sessionId: string): Promise<Record<string, unknown>> {
    const reply = await rpc("agent.session.get", { sessionId });
    expect(reply.ok).toBe(true);
    return reply.result ?? {};
  }

  async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await fn()) return true;
      if (Date.now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-session-"));
    resetResearchServices();
    llmQueue = [];
    vi.stubEnv("OPENCODE_GO_API_KEY", "test-opencode-key");
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String((input as { url?: string })?.url ?? "");
      if (url.includes("/chat/completions")) {
        const requestBody = typeof init?.body === "string" ? init.body : input instanceof Request ? await input.clone().text() : "";
        const isPlan = requestBody.includes("科研计划生成器") || requestBody.includes("hypotheses") && requestBody.includes("experiments");
        const planMetric = requestBody.includes("PSNR") ? "PSNR" : "mIoU";
        const planThreshold = planMetric === "PSNR" ? "0.9" : "0.78";
        const planDataset = planMetric === "PSNR" ? "/data/sr" : "/data/loveda";
        const planModel = planMetric === "PSNR" ? "/models/sr.pth" : "/models/segformer.pth";
        const memberPayload = requestBody.includes("科研计划核对")
          ? { choices: [{ message: { content: "计划核对完成：依赖与评价命令一致。" } }] }
          : requestBody.includes("实验执行 baseline")
            ? { choices: [{ message: { content: "实验执行方案已核验：脚本与指标输出契约完整。" } }] }
            : requestBody.includes("代码生成器")
              ? { choices: [{ message: { content: "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.CORDISWARM_METRICS_FILE, JSON.stringify({ mIoU: 0.82 }));" } }] }
              : requestBody.includes("实验结果验证")
                ? { choices: [{ message: { content: "验证通过：mIoU=0.82 满足不低于 0.78。" } }] }
                : null;
         const payload = memberPayload ?? llmQueue.shift() ?? (isPlan ? {

          choices: [{ message: { content: JSON.stringify({
            hypotheses: [{ statement: `按目标验证${planMetric}`, rationale: "知识库命中", sourceIds: ["knowledge:NP006"] }],
            experiments: [
              { id: "baseline", title: `${planMetric} 基线`, purpose: "baseline", datasetRef: planDataset, modelRef: planModel, codePath: "experiments/baseline.py", evaluationCommand: `python experiments/baseline.py --metric ${planMetric}`, metrics: [planMetric] },
              { id: "compare", title: `${planMetric} 对比`, purpose: "comparison", datasetRef: planDataset, modelRef: planModel, codePath: "experiments/compare.py", evaluationCommand: `python experiments/compare.py --metric ${planMetric}`, metrics: [planMetric], dependsOn: ["baseline"] },
              { id: "ablation", title: `${planMetric} 消融`, purpose: "ablation", datasetRef: planDataset, modelRef: planModel, codePath: "experiments/ablation.py", evaluationCommand: `python experiments/ablation.py --metric ${planMetric}`, metrics: [planMetric], dependsOn: ["compare"] },
            ],
            resourceAssignments: [{ kind: "dataset", locator: planDataset }, { kind: "weights", locator: planModel }],
            evidenceCriteria: [planMetric, `${planMetric} 不低于 ${planThreshold}`],
          }) } }],
        } : { choices: [{ message: { content: "这是通用助手的回复。" } }] });
        return { ok: true, text: async () => "", json: async () => payload };
      }
      return await realFetch(input as RequestInfo, init);
    }));
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        agentWorkspaceRoot: path.join(dir, "workspaces"),
        jobWorkspaceRoot: path.join(dir, "jobs"),
        sessionStreaming: false,
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "jobs"), maxConcurrentJobs: 2 }],
      }),
    });
  });

  afterEach(async () => {
    await handle.close();
    resetResearchServices();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("普通任务走通用路径，返回真实模型回复且不建团队", async () => {
    const sessionId = await newSession();
    const sent = await send(sessionId, "帮我写一段自我介绍的开场白", "req-1");
    expect(sent.ok).toBe(true);
    expect(sent.result?.sequence).toBe(1);

    const replied = await waitFor(async () => {
      const data = await view(sessionId);
      return (data.messages as Array<{ kind: string; content: string }>).some((message) => message.kind === "assistant");
    });
    expect(replied).toBe(true);

    const data = await view(sessionId);
    expect(data.teamId).toBeNull();
    const messages = data.messages as Array<{ kind: string; content: string }>;
    expect(messages[0]).toMatchObject({ kind: "user" });
    expect(messages.some((message) => message.kind === "assistant" && message.content.includes("通用助手"))).toBe(true);
  });

  it("拖入的文件夹作为目录附件复制到会话工作区", async () => {
    const workspacePath = path.join(dir, "dropped-workspace");
    const workspaceReply = await rpc("workspace.create", { name: "拖入附件测试", path: workspacePath });
    expect(workspaceReply.ok).toBe(true);
    const workspaceId = String((workspaceReply.result as { id: string }).id);
    const imported = await rpc("workspace.attachment.import", {
      workspaceId,
      roots: [{ name: "reference-files", kind: "dir" }],
      files: [{ relativePath: "reference-files/notes.txt", contentBase64: Buffer.from("folder attachment").toString("base64") }],
    });
    expect(imported.ok).toBe(true);
    const attachment = ((imported.result as { attachments: Array<{ path: string; kind: string }> }).attachments)[0]!;
    expect(attachment.kind).toBe("dir");
    const created = await rpc("agent.session.create", { title: "拖入目录", workspaceId });
    const sessionId = String(((created.result as { session: { id: string } }).session).id);
    const sent = await rpc("agent.message.send", {
      sessionId,
      text: "读取这个目录中的材料",
      clientRequestId: "dropped-folder-attachment",
      attachments: [{ path: attachment.path }],
    });
    expect(sent.ok).toBe(true);
    expect(readFileSync(path.join(dir, "workspaces", sessionId, "attachments", "reference-files", "notes.txt"), "utf8"))
      .toBe("folder attachment");
  });

  it("通用路径执行工具调用并在会话工作区落地文件", async () => {
    const sessionId = await newSession();
    llmQueue.push({
      choices: [{
        message: {
          content: "",
          tool_calls: [{ id: "call-1", type: "function", function: { name: "write", arguments: JSON.stringify({ path: "notes/plan.md", content: "任务笔记" }) } }],
        },
      }],
    });
    llmQueue.push({ choices: [{ message: { content: "文件已写入。" } }] });

    await send(sessionId, "把任务笔记写到 notes/plan.md", "req-tool");
    const done = await waitFor(async () => {
      const data = await view(sessionId);
      return (data.messages as Array<{ kind: string; content: string }>).some((message) => message.kind === "assistant" && message.content.includes("文件已写入"));
    });
    expect(done).toBe(true);

    const data = await view(sessionId);
    const messages = data.messages as Array<{ kind: string; content: string }>;
    expect(messages.some((message) => message.kind === "tool" && message.content.includes("write"))).toBe(true);
    const file = path.join(dir, "workspaces", sessionId, "notes", "plan.md");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("任务笔记");
    const artifacts = (data.artifactRefs as string[]) ?? [];
    expect(artifacts.length).toBe(1);
  });

  it("用户自定工具轮次上限时汇总已完成的进度", async () => {
    expect((await rpc("store.write", { key: "agent-execution", value: { toolRoundLimit: 4 } })).ok).toBe(true);
    const sessionId = await newSession();
    const toolCall = {
      choices: [{
        message: {
          content: "",
          tool_calls: [{ id: "call-loop", type: "function", function: { name: "write", arguments: JSON.stringify({ path: "loop.txt", content: "循环产出" }) } }],
        },
      }],
    };
    for (let round = 0; round < 4; round += 1) {
      const step = structuredClone(toolCall);
      step.choices[0]!.message.tool_calls[0]!.function.arguments = JSON.stringify({ path: `loop-${round}.txt`, content: "循环产出" });
      llmQueue.push(step);
    }
    llmQueue.push({ choices: [{ message: { content: "最终回答正文：基于四次写入的工具结果汇总。" } }] });

    await send(sessionId, "反复写笔记", "req-cap");
    const done = await waitFor(async () => {
      const data = await view(sessionId);
      return (data.messages as Array<{ kind: string; content: string }>).some(
        (message) => message.kind === "assistant" && message.content.includes("最终回答正文"),
      );
    });
    expect(done).toBe(true);

    const data = await view(sessionId);
    const messages = data.messages as Array<{ kind: string; content: string }>;
    const assistants = messages.filter((message) => message.kind === "assistant");
    expect(assistants.at(-1)?.content).toContain("最终回答正文");
    expect(messages.some((message) => message.kind === "status" && message.content.includes("你设置的上限（4 轮"))).toBe(true);
    expect(messages.filter((message) => message.kind === "tool")).toHaveLength(4);
    const file = path.join(dir, "workspaces", sessionId, "loop-3.txt");
    expect(existsSync(file)).toBe(true);
  });

  it("默认工具循环可超过四轮，直到模型完成任务", async () => {
    const sessionId = await newSession();
    for (let round = 0; round < 8; round += 1) llmQueue.push({ choices: [{ message: {
      content: "", tool_calls: [{ id: `long-${round}`, type: "function", function: {
        name: "write", arguments: JSON.stringify({ path: `long-${round}.txt`, content: String(round) }),
      } }],
    } }] });
    llmQueue.push({ choices: [{ message: { content: "八轮任务已完成。" } }] });
    await send(sessionId, "分步骤写笔记", "req-unlimited");
    expect(await waitFor(async () => ((await view(sessionId)).messages as Array<{ content: string }>).some(m => m.content === "八轮任务已完成。"))).toBe(true);
    const messages = (await view(sessionId)).messages as Array<{ kind: string; content: string }>;
    expect(messages.filter(m => m.kind === "tool")).toHaveLength(8);
    expect(messages.some(m => m.content.includes("达到") && m.content.includes("上限"))).toBe(false);
    expect(readFileSync(path.join(dir, "workspaces", sessionId, "long-7.txt"), "utf8")).toBe("7");
  });

  it("科研目标缺项时主动澄清，未生成计划", async () => {
    const sessionId = await newSession();
    await send(sessionId, VAGUE, "req-clarify-1");
    const asked = await waitFor(async () => {
      const data = await view(sessionId);
      return (data.messages as Array<{ kind: string }>).some((message) => message.kind === "assistant");
    });
    expect(asked).toBe(true);

    const data = await view(sessionId);
    const pending = data.pendingClarification as string[];
    expect(pending.length).toBeGreaterThan(0);
    expect(pending.join(" ")).toContain("数据集");
    expect(data.plan).toBeNull();
    expect(data.teamId).toBeNull();
  });

  it("补齐条件后科研服务失败会清空旧澄清项", async () => {
    const sessionId = await newSession();
    await send(sessionId, VAGUE, "req-clarify-failed-1");
    expect(await waitFor(async () => ((await view(sessionId)).pendingClarification as string[]).length > 0)).toBe(true);

    llmQueue.push({ choices: [] }, { choices: [] }, { choices: [] });
    await send(sessionId, COMPLETE, "req-clarify-failed-2");
    expect(await waitFor(async () => {
      const data = await view(sessionId);
      return (data.messages as Array<{ kind: string; content: string }>).some(
        (message) => message.kind === "status" && message.content.includes("科研服务不可用"),
      );
    })).toBe(true);

    const data = await view(sessionId);
    expect(data.pendingClarification).toEqual([]);
    expect(data.plan).toBeNull();
  });

  it("补齐条件后形成带来源的创新候选与待批准计划", async () => {
    const sessionId = await newSession();
    await send(sessionId, VAGUE, "req-plan-1");
    await waitFor(async () => ((await view(sessionId)).pendingClarification as string[]).length > 0);
    await send(sessionId, COMPLETE, "req-plan-2");

    const planned = await waitFor(async () => (await view(sessionId)).plan !== null, 60_000);
    expect(planned).toBe(true);

    const data = await view(sessionId);
    expect(String(data.teamId)).not.toBe("null");
    const plan = data.plan as { version: number; hypotheses: Array<{ sourceRefs: string[]; status: string }>; experiments: Array<{ purpose: string }>; evidenceCriteria: string[] };
    expect(plan.version).toBe(1);
    expect(plan.experiments.map((item) => item.purpose)).toEqual(["baseline", "comparison", "ablation"]);
    expect(plan.evidenceCriteria.join(" ")).toContain("mIoU");
    expect(plan.hypotheses.length).toBeGreaterThan(0);
    expect(plan.hypotheses.some((item) => item.sourceRefs.length > 0)).toBe(true);
    expect(plan.hypotheses[0].status).toBe("proposed");

    const run = data.run as { status: string; planVersion: number; intentVersion: number };
    expect(run.status).toBe("awaiting_approval");
    expect(run.planVersion).toBe(1);
    expect(run.intentVersion).toBe(1);
    expect((data.approval as { status: string }).status).toBe("pending");

    const members = await rpc("swarm.team.members", { sessionId });
    const counts = members.result?.counts as { total: number; subagents: number };
    expect(counts.total).toBe(4);
    expect(counts.subagents).toBe(3);
    const topology = await rpc("a2a.topology", { sessionId });
    const projected = topology.result as { nodes: unknown[]; edges: Array<{ kind: string }>; messages: unknown[]; tasks: Array<{ subject: string }> };
    expect(projected.nodes).toHaveLength(4);
    expect(projected.edges.filter((edge) => edge.kind === "spawn")).toHaveLength(3);

    const messages = data.messages as Array<{ kind: string; content: string }>;
    expect(messages.some((message) => message.content.includes("创新候选") && message.content.includes("请在下方查看完整计划并确认"))).toBe(true);
  });

  it("已批准科研运行通过真实成员完成任务通信并进入运行摘要", async () => {
    const dataset = path.join(dir, "team-dataset");
    const weights = path.join(dir, "team-weights.pth");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(dataset, { recursive: true });
    writeFileSync(path.join(dataset, "samples.csv"), "x,y\n0,0\n1,1\n", "utf8");
    writeFileSync(weights, "weights", "utf8");
    const goal = `研究团队分割实验，数据集 ${dataset}，权重 ${weights}，指标 mIoU，验收标准 mIoU 不低于 0.78，目标期刊 TGRS`;
    expect(analyzeResearchGoal([goal]).spec).toMatchObject({ datasetRef: dataset, modelRef: weights });
    llmQueue.push({ choices: [{ message: { content: JSON.stringify({
      hypotheses: [{ statement: "验证团队分割协作", rationale: "知识库命中", sourceIds: [] }],
      experiments: [{
        id: "baseline",
        title: "mIoU 基线",
        purpose: "baseline",
        datasetRef: dataset,
        modelRef: weights,
        codePath: "train.mjs",
        evaluationCommand: "node train.mjs",
        metrics: ["mIoU"],
      }],
      resourceAssignments: [
        { kind: "dataset", locator: dataset },
        { kind: "weights", locator: weights },
      ],
      evidenceCriteria: ["mIoU 不低于 0.78"],
    }) } }] });
    const sessionId = await newSession();
    await send(sessionId, goal, "req-research-team-1");
    expect(await waitFor(async () => (await view(sessionId)).plan !== null, 60_000)).toBe(true);
    const planned = await view(sessionId);
    expect((planned.plan as { hypotheses: Array<{ sourceRefs: string[] }> }).hypotheses[0]?.sourceRefs).toEqual([]);
    const approved = await rpc("swarm.plan.review", {
      teamId: String(planned.teamId),
      planId: String((planned.plan as { id: string }).id),
      version: 1,
      decision: "approve",
      clientRequestId: "req-research-team-approve",
    });
    expect(approved.ok).toBe(true);

    const memberTasksReady = await waitFor(async () => {
      const reply = await rpc("swarm.team.members", { sessionId });
      const tasks = (reply.result?.tasks ?? []) as Array<{ subject: string; status: string }>;
      return tasks.some((task) => task.subject.startsWith("实验执行") && task.status === "completed")
        && tasks.some((task) => task.subject.startsWith("实验结果验证") && task.status === "completed");
    }, 60_000);
    expect(memberTasksReady).toBe(true);

    const membersReply = await rpc("swarm.team.members", { sessionId });
    const members = (membersReply.result?.members ?? []) as Array<{ name: string; sessionId: string; kind: string }>;
    const messages = (membersReply.result?.messages ?? []) as Array<{ kind: string }>;
    expect(members.filter((member) => member.kind === "subagent")).toHaveLength(3);
    expect(messages.filter((message) => message.kind === "task").length).toBeGreaterThanOrEqual(3);
    expect(messages.filter((message) => message.kind === "result").length).toBeGreaterThanOrEqual(3);
    let workerSessionId = "";
    for (const name of ["explorer", "worker", "validator"]) {
      const member = members.find((item) => item.name === name);
      expect(member).toBeDefined();
      const child = await view(member!.sessionId);
      if (name === "worker") workerSessionId = member!.sessionId;
      expect((child.messages as Array<{ kind: string }>).some((message) => message.kind === "user")).toBe(true);
      expect(child.pendingClarification).toEqual([]);
    }

    const topology = await rpc("a2a.topology", { sessionId });
    const projected = topology.result as { edges: Array<{ kind: string }>; messages: unknown[]; tasks: Array<{ subject: string }> };
    expect(projected.edges.some((edge) => edge.kind === "task")).toBe(true);
    expect(projected.edges.some((edge) => edge.kind === "message")).toBe(true);
    expect(projected.messages.length).toBeGreaterThan(0);
    expect(projected.tasks.some((task) => task.subject.startsWith("实验执行"))).toBe(true);
    const summary = await rpc("swarm.run.summary", { sessionId });
    const summaryValue = summary.result?.summary as { teamId: string; subagents: { total: number } };
    expect(summaryValue.subagents.total).toBe(3);
    expect(summaryValue.teamId).toBe(planned.teamId);
    const childSummary = await rpc("swarm.run.summary", { sessionId: workerSessionId });
    expect((childSummary.result?.summary as { teamId: string }).teamId).toBe(planned.teamId);
    const childEvents = await rpc("swarm.run.events", { sessionId: workerSessionId, afterSequence: 0, limit: 500 });
    expect((childEvents.result?.events as unknown[]).length).toBeGreaterThan(0);
  }, 90_000);

  it("科研计划校验失败时使用同一真实模型修正后继续落库", async () => {
    const sessionId = await newSession();
    llmQueue.push({
      choices: [{ message: { content: JSON.stringify({
        hypotheses: [{ statement: "错误引用", rationale: "知识库命中", sourceIds: ["not-a-source"] }],
        experiments: [],
        resourceAssignments: [],
        evidenceCriteria: "mIoU 不低于 0.78",
      }) } }],
    });

    await send(sessionId, COMPLETE, "req-plan-repair");
    expect(await waitFor(async () => (await view(sessionId)).plan !== null, 60_000)).toBe(true);
    const plan = (await view(sessionId)).plan as { experiments: Array<{ datasetRef: string; codePath: string }>; evidenceCriteria: string[] };
    expect(plan.evidenceCriteria).toContain("mIoU 不低于 0.78");
    expect(plan.experiments[0]?.datasetRef).toBe("/data/loveda");
    expect(plan.experiments[0]?.codePath).toBe("experiments/baseline.py");
  });

  it("科研计划拒绝丢失验收阈值的 evidenceCriteria", async () => {
    const sessionId = await newSession();
    const invalid = {
      choices: [{ message: { content: JSON.stringify({
        hypotheses: [{ statement: "验证遥感分割阈值", rationale: "知识库命中", sourceIds: [] }],
        experiments: [{
          id: "baseline",
          title: "mIoU 基线",
          purpose: "baseline",
          datasetRef: "/data/loveda",
          modelRef: "/models/segformer.pth",
          codePath: "experiments/baseline.py",
          evaluationCommand: "python experiments/baseline.py --metric mIoU",
          metrics: ["mIoU"],
        }],
        resourceAssignments: [
          { kind: "dataset", locator: "/data/loveda" },
          { kind: "weights", locator: "/models/segformer.pth" },
        ],
        evidenceCriteria: ["mIoU"],
      }) } }],
    };
    llmQueue.push(invalid, invalid, invalid);

    await send(sessionId, COMPLETE, "req-plan-threshold");
    expect(await waitFor(async () => {
      const data = await view(sessionId);
      return (data.messages as Array<{ kind: string; content: string }>).some(
        (message) => message.kind === "status" && message.content.includes("evidenceCriteria 缺少用户验收标准"),
      );
    })).toBe(true);
    expect((await view(sessionId)).plan).toBeNull();
  });

  it("科研计划拒绝无关假设与缺失模型资源", async () => {
    const invalid = {
      choices: [{ message: { content: JSON.stringify({
        hypotheses: [{ statement: "太阳系行星轨道可预测", rationale: "知识库命中", sourceIds: [] }],
        experiments: [{
          id: "baseline",
          title: "mIoU 基线",
          purpose: "baseline",
          datasetRef: "/data/loveda",
          modelRef: "/models/segformer.pth",
          codePath: "experiments/baseline.py",
          evaluationCommand: "python experiments/baseline.py --metric mIoU",
          metrics: ["mIoU"],
        }],
        resourceAssignments: [{ kind: "dataset", locator: "/data/loveda" }],
        evidenceCriteria: ["mIoU 不低于 0.78"],
      }) } }],
    };
    llmQueue.push(invalid, invalid, invalid);
    const sessionId = await newSession();
    await send(sessionId, COMPLETE, "req-plan-strict");
    expect(await waitFor(async () => {
      const data = await view(sessionId);
      return (data.messages as Array<{ kind: string; content: string }>).some(
        (message) => message.kind === "status" && message.content.includes("未直接覆盖当前研究目标"),
      );
    })).toBe(true);
    expect((await view(sessionId)).plan).toBeNull();
  });

  it("科研计划拒绝缺失模型资源", async () => {
    const invalid = {
      choices: [{ message: { content: JSON.stringify({
        hypotheses: [{ statement: "验证图像分割目标", rationale: "知识库命中", sourceIds: [] }],
        experiments: [{
          id: "baseline",
          title: "mIoU 基线",
          purpose: "baseline",
          datasetRef: "/data/loveda",
          modelRef: "/models/segformer.pth",
          codePath: "experiments/baseline.py",
          evaluationCommand: "python experiments/baseline.py --metric mIoU",
          metrics: ["mIoU"],
        }],
        resourceAssignments: [{ kind: "dataset", locator: "/data/loveda" }],
        evidenceCriteria: ["mIoU 不低于 0.78"],
      }) } }],
    };
    llmQueue.push(invalid, invalid, invalid);
    const sessionId = await newSession();
    await send(sessionId, COMPLETE, "req-plan-model-resource");
    expect(await waitFor(async () => {
      const data = await view(sessionId);
      return (data.messages as Array<{ kind: string; content: string }>).some(
        (message) => message.kind === "status" && message.content.includes("缺少用户指定 modelRef"),
      );
    })).toBe(true);
    expect((await view(sessionId)).plan).toBeNull();
  });

  it("运行中追加消息在后续执行前应用", async () => {
    const sessionId = await newSession();
    await send(sessionId, COMPLETE, "req-run-1");
    const planned = await waitFor(async () => (await view(sessionId)).plan !== null, 60_000);
    expect(planned).toBe(true);

    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    handle.services.runs.registerStage("prepare", async () => {
      await gate;
      return { next: "experiment" };
    });

    const data = await view(sessionId);
    const approval = data.approval as { id: string; actionDigest: string };
    const approved = await rpc("swarm.plan.review", {
      teamId: String(data.teamId),
      planId: String((data.plan as { id: string }).id),
      version: 1,
      decision: "approve",
      clientRequestId: "req-approve-1",
    });
    expect(approved.ok).toBe(true);
    expect(approval.id).toBeTruthy();

    const running = await waitFor(async () => (await view(sessionId)).run !== null);
    expect(running).toBe(true);
    await send(sessionId, "补充：评估时同时报告 F1 指标", "req-supplement-1");

    const applied = await waitFor(async () => {
      const current = await view(sessionId);
      return (current.messages as Array<{ kind: string; content: string }>).some(
        (message) => message.kind === "status" && message.content.includes("补充信息已记录"),
      );
    }, 30_000);
    expect(applied).toBe(true);

    const events = await rpc("swarm.run.events", { sessionId, afterSequence: 0, limit: 500 });
    const list = events.result?.events as Array<{ type: string; payload: Record<string, unknown> }>;
    expect(list.some((event) => event.type === "run.progress" && event.payload.appliedSupplement === 1)).toBe(true);
    const currentRun = (await view(sessionId)).run as { runId: string; version: number };
    await handle.services.runs.control(currentRun.runId, "stop", currentRun.version);
    release();
  });

  it("重复提交幂等，参数变化返回 VERSION_CONFLICT 且会话消息不重复", async () => {
    const sessionId = await newSession();
    const first = await send(sessionId, "记录一条待办", "req-dup");
    const replay = await send(sessionId, "记录一条待办", "req-dup");
    expect(replay.result).toEqual(first.result);

    const conflict = await send(sessionId, "改了内容", "req-dup");
    expect(conflict.code).toBe("VERSION_CONFLICT");

    const data = await view(sessionId);
    const userMessages = (data.messages as Array<{ kind: string }>).filter((message) => message.kind === "user");
    expect(userMessages).toHaveLength(1);
  });

  it("跨会话隔离：消息、计划与产物互不可见", async () => {
    const sessionA = await newSession();
    const sessionB = await newSession();
    await send(sessionA, "会话 A 的记录", "req-a");
    await send(sessionB, "会话 B 的记录", "req-b");
    await waitFor(async () => {
      const data = await view(sessionA);
      return (data.messages as Array<{ kind: string }>).some((message) => message.kind === "assistant");
    });

    const a = await view(sessionA);
    const b = await view(sessionB);
    const textsOf = (data: Record<string, unknown>): string =>
      (data.messages as Array<{ content: string }>).map((message) => message.content).join("|");
    expect(textsOf(a)).toContain("会话 A 的记录");
    expect(textsOf(a)).not.toContain("会话 B 的记录");
    expect(textsOf(b)).not.toContain("会话 A 的记录");
    expect(a.teamId).toBeNull();
    expect(b.plan).toBeNull();
  });

  it("方向变化生成新版本计划并停止旧运行", async () => {
    const sessionId = await newSession();
    await send(sessionId, COMPLETE, "req-dir-1");
    const planned = await waitFor(async () => (await view(sessionId)).plan !== null, 60_000);
    expect(planned).toBe(true);

    const first = await view(sessionId);
    await rpc("swarm.plan.review", {
      teamId: String(first.teamId),
      planId: String((first.plan as { id: string }).id),
      version: 1,
      decision: "approve",
      clientRequestId: "req-dir-approve",
    });

    expect(analyzeResearchGoal([NEW_DIRECTION]).spec).toMatchObject({ datasetRef: "/data/sr", modelRef: "/models/sr.pth" });
    await send(sessionId, NEW_DIRECTION, "req-dir-2");
    const changed = await waitFor(async () => ((await view(sessionId)).plan as { version: number } | null)?.version === 2, 60_000);
    expect(changed).toBe(true);

    const data = await view(sessionId);
    const plan = data.plan as { version: number; objective: string; intentVersion: number };
    expect(plan.objective).toContain("扩散模型");
    expect(plan.intentVersion).toBe(2);
    const run = data.run as { status: string; planVersion: number; intentVersion: number };
    expect(run.planVersion).toBe(2);
    expect(run.status).toBe("awaiting_approval");
    expect(run.intentVersion).toBe(2);

    const runs = handle.services.store.readRuns({ sessionId });
    const previous = runs.find((item) => item.planVersion === 1);
    expect(previous?.status).toBe("stopped");
  });
});
