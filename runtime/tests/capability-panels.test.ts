/** 插件面板清单与侧栏 dock 面板的契约：插件声明、注册表暴露与 RPC 出口。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TEST_API_KEY } from "./helpers/test-values.ts";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { registerBuiltinCapabilities } from "../src/capabilities/builtins.ts";
import { Kernel } from "../src/kernel.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";
import type { CapabilityPlugin } from "../src/capabilities/types.ts";

/** 内置能力按注册顺序排列的名称。 */
const BUILTIN_NAMES = [
  "agent-tools", "user-memory",
  "kb-engine",
  "kb-prescan",
  "kb-principles",
  "kb-recipes",
  "checkers",
  "experiment-runner",
  "research-resources",
  "paper-artifacts",
  "canvas",
  "cluster",
  "session-ops",
  "agent-teams",
  "workspace-ops",
  "skill",
  "context",
  "jobs",
  "mcp",
  "resource-fetch",
  "figure",
  "permission",
  "knowledge-feedback",
  "web",
  "skill-import",
  "hooks",
  "dsh-compat",
];

describe("插件面板清单", () => {
  let dir: string;
  let registry: CapabilityRegistry;
  let kernel: Kernel;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-panels-"));
    registry = new CapabilityRegistry();
    kernel = new Kernel();
    registerBuiltinCapabilities(registry, loadConfig({ storeDir: path.join(dir, "store") }));
  });

  afterEach(() => {
    kernel.ctx.dispose();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("注册后清单含全部内置能力，graph 面板带摘要服务，且全部未挂载", () => {
    const panels = registry.panels();

    expect(panels.map((panel) => panel.name)).toEqual(BUILTIN_NAMES);

    const canvas = panels.find((panel) => panel.name === "canvas");
    expect(canvas?.title).toBe("会话画布");
    expect(canvas?.kind).toBe("graph");
    expect(canvas?.service).toBe("swarm.canvas");
    expect(canvas?.source).toBe("swarm.canvas.snapshot");
    expect(canvas?.methods).toEqual(["snapshot", "stage_logs"]);

    const cluster = panels.find((panel) => panel.name === "cluster");
    expect(cluster?.title).toBe("集群协同");
    expect(cluster?.kind).toBe("graph");
    expect(cluster?.service).toBe("cluster.runtime");
    expect(cluster?.source).toBe("cluster.runtime.status");
    expect(cluster?.methods).toContain("status");

    expect(panels.every((panel) => panel.mounted === false)).toBe(true);
    expect(panels.every((panel) => panel.description.length > 0)).toBe(true);
  });

  it("未声明 panel 的插件以服务名兜底并归为 summary", () => {
    const plain = new CapabilityRegistry();
    const plugin: CapabilityPlugin = {
      name: "plain",
      def: { service: "demo.plain", methods: ["ping"], description: "示例服务" },
      provider: { ping: () => "pong" },
    };
    plain.register(plugin);

    const [panel] = plain.panels();
    expect(panel?.name).toBe("plain");
    expect(panel?.title).toBe("demo.plain");
    expect(panel?.kind).toBe("summary");
    expect(panel?.source).toBeNull();
    expect(panel?.mounted).toBe(false);
  });

  it("挂载 canvas 后仅 canvas 面板标记为已挂载", async () => {
    await registry.mount("canvas", kernel.ctx);

    const panels = registry.panels();
    expect(panels.find((panel) => panel.name === "canvas")?.mounted).toBe(true);
    expect(panels.find((panel) => panel.name === "cluster")?.mounted).toBe(false);
  });

  it("dockPanes 只列声明 dock 的插件，按 order 升序并附插件名", () => {
    const panes = registry.dockPanes();

    // 面板随插件声明扩充：守结构（升序、关键面板与字段），不写死全量清单
    const orders = panes.map((pane) => pane.order);
    expect(orders).toEqual([...orders].sort((a, b) => a - b));
    const ids = panes.map((pane) => pane.id);
    for (const id of ["workflow-run", "session-plan", "tasks", "agent-teams", "context", "jobs", "lessons", "canvas", "web"]) {
      expect(ids).toContain(id);
    }
    const tasks = panes.find((pane) => pane.id === "tasks");
    expect(tasks?.plugin).toBe("cluster");
    expect(tasks?.kind).toBe("team");
    expect(tasks?.source).toBe("swarm.team.members");
    const workflowRun = panes.find((pane) => pane.id === "workflow-run");
    expect(workflowRun?.plugin).toBe("agent-teams");
    expect(workflowRun?.kind).toBe("workflow-run");
    expect(workflowRun?.source).toBe("swarm.run.summary");
    expect(workflowRun?.params).toEqual({ sessionId: "$session" });
    const sessionPlan = panes.find((pane) => pane.id === "session-plan");
    expect(sessionPlan?.kind).toBe("plan-full");
    expect(sessionPlan?.source).toBe("agent.session.get");
    expect(sessionPlan?.params).toEqual({ sessionId: "$session" });
  });
});

describe("插件面板 RPC", () => {
  let dir: string;
  let handle: ServerHandle;

  async function rpc(
    method: string,
    params: unknown,
  ): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string }> {
    const response = await fetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { ok: boolean; result?: Record<string, unknown>; error?: string };
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-panels-rpc-"));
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

  it("capability.panels 返回内置插件的面板清单", async () => {
    const response = await rpc("capability.panels", {});
    expect(response.ok).toBe(true);

    const panels = response.result?.panels as Array<{
      name: string;
      title: string;
      kind: string;
      service: string;
      source: string | null;
      mounted: boolean;
    }>;
    expect(panels.map((panel) => panel.name)).toEqual(BUILTIN_NAMES);

    const canvas = panels.find((panel) => panel.name === "canvas");
    expect(canvas?.title).toBe("会话画布");
    expect(canvas?.kind).toBe("graph");
    expect(canvas?.source).toBe("swarm.canvas.snapshot");
    expect(canvas?.mounted).toBe(false);

    const cluster = panels.find((panel) => panel.name === "cluster");
    expect(cluster?.title).toBe("集群协同");
    expect(cluster?.kind).toBe("graph");
    expect(cluster?.source).toBe("cluster.runtime.status");
    expect(cluster?.mounted).toBe(false);
  });

  it("capability.dock 返回各插件贡献的侧栏面板且按 order 升序", async () => {
    const response = await rpc("capability.dock", {});
    expect(response.ok).toBe(true);

    const panes = response.result?.panes as Array<Record<string, unknown>>;
    // 面板清单随插件声明扩充：守升序与关键面板，不写死全量列表
    const orders = panes.map((pane) => Number(pane.order));
    expect(orders).toEqual([...orders].sort((a, b) => a - b));
    const byId = new Map(panes.map((pane) => [String(pane.id), pane]));
    expect([...byId.keys()]).toEqual(
      expect.arrayContaining(["workflow-run", "session-plan", "tasks", "agent-teams", "context", "jobs", "lessons", "canvas", "web"]),
    );
    expect(byId.get("tasks")?.plugin).toBe("cluster");
    expect(byId.get("tasks")?.kind).toBe("team");
    expect(byId.get("tasks")?.source).toBe("swarm.team.members");
    expect(byId.get("web")?.kind).toBe("list");
    expect(byId.get("workflow-run")?.plugin).toBe("agent-teams");
    expect(byId.get("workflow-run")?.source).toBe("swarm.run.summary");
    expect(byId.get("workflow-run")?.params).toEqual({ sessionId: "$session" });
    expect(byId.get("session-plan")?.source).toBe("agent.session.get");
    expect(byId.get("session-plan")?.params).toEqual({ sessionId: "$session" });
  });
});
