/** 会话行 / 工作区行操作能力：插件服务契约与 server RPC 出口。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TEST_API_KEY } from "./helpers/test-values.ts";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { registerBuiltinCapabilities } from "../src/capabilities/builtins.ts";
import { Kernel } from "../src/kernel.ts";
import { AgentSessionService } from "../src/swarm/agent-session.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import { RuntimeError } from "../src/swarm/types.ts";
import type { Session, SessionSummary } from "../src/swarm/types.ts";
import { addWorkspaceFolder, listWorkspaces } from "../src/workspace/manager.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";

const previousStoreDir = process.env.SWARM_STORE_DIR;

/** 断言调用以 RuntimeError 失败，并返回该错误以核对错误码。 */
async function expectRuntimeError(call: () => Promise<unknown>, code: string): Promise<RuntimeError> {
  let caught: unknown = null;
  await call().then(
    () => {
      caught = null;
    },
    (error: unknown) => {
      caught = error;
    },
  );
  expect(caught, "应抛出 RuntimeError").toBeInstanceOf(RuntimeError);
  const failure = caught as RuntimeError;
  expect(failure.code).toBe(code);
  return failure;
}

function restoreStoreDir(): void {
  if (previousStoreDir === undefined) delete process.env.SWARM_STORE_DIR;
  else process.env.SWARM_STORE_DIR = previousStoreDir;
}

describe("会话行操作插件服务", () => {
  let dir: string;
  let kernel: Kernel;
  let registry: CapabilityRegistry;
  let service: AgentSessionService;
  let store: SwarmStore;
  const now = new Date().toISOString();

  beforeEach(async () => {
    dir = mkdtempSync(path.join(homedir(), "cordis-session-ops-"));
    process.env.SWARM_STORE_DIR = path.join(dir, "store");
    const cfg = loadConfig();
    kernel = new Kernel();
    registry = new CapabilityRegistry();
    registerBuiltinCapabilities(registry, cfg);
    await registry.mount("session-ops", kernel.ctx);
    store = new SwarmStore(cfg.storeDir);
    service = new AgentSessionService({ cfg, store });
  });

  afterEach(() => {
    kernel.ctx.dispose();
    restoreStoreDir();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("重命名去空白并写入索引与会话日志", async () => {
    const session = service.create({ title: "初始标题" });

    const renamed = (await registry.call("session.ops.rename", [session.id, "  新标题  "])) as { session: Session };
    expect(renamed.session.title).toBe("新标题");
    expect(store.readSession(session.id)?.title).toBe("新标题");
    expect(service.list({}).sessions.find((item) => item.id === session.id)?.title).toBe("新标题");

    const blank = await expectRuntimeError(
      () => registry.call("session.ops.rename", [session.id, "   "]),
      "INVALID_INPUT",
    );
    expect(blank.message).toContain("title");
    await expectRuntimeError(() => registry.call("session.ops.rename", ["sess-missing", "标题"]), "NOT_FOUND");
  });

  it("分支复制到指定消息为止的消息并保留预设、访问模式与工作区", async () => {
    const wsRoot = path.join(dir, "store", "workspaces", "unit-workspace");
    mkdirSync(wsRoot, { recursive: true });
    const ws = addWorkspaceFolder(wsRoot, loadConfig({ storeDir: path.join(dir, "store"), jobWorkspaceRoot: path.join(dir, "store", "workspaces") }));
    const session = service.create({
      title: "分支源",
      presetId: "cordis",
      accessMode: "readonly",
      workspaceId: ws.id,
    });
    for (const [index, content] of ["第一条消息", "第二条消息", "第三条消息"].entries()) {
      store.appendMessage({
        id: `msg-${index + 1}`,
        sessionId: session.id,
        kind: "user",
        content,
        receivedAt: now,
      });
    }

    const forked = (await registry.call("session.ops.fork", [session.id, "msg-2"])) as {
      session: Session;
      messageCount: number;
    };
    expect(forked.messageCount).toBe(2);
    expect(forked.session.id).not.toBe(session.id);
    expect(forked.session.title).toBe("分支源 副本");
    expect(forked.session.presetId).toBe("cordis");
    expect(forked.session.accessMode).toBe("readonly");
    expect(forked.session.workspaceId).toBe(ws.id);
    expect(forked.session.workspacePath).toBe(ws.path);

    const copied = store.readMessages(forked.session.id, { limit: 50 }).messages;
    expect(copied.map((message) => message.content)).toEqual(["第一条消息", "第二条消息"]);
    expect(copied.map((message) => message.sequence)).toEqual([1, 2]);

    const whole = (await registry.call("session.ops.fork", [session.id])) as { messageCount: number };
    expect(whole.messageCount).toBe(3);

    await expectRuntimeError(() => registry.call("session.ops.fork", [session.id, "msg-none"]), "NOT_FOUND");
  });

  it("归档只写 archivedAt，默认列表隐藏，恢复后回到列表", async () => {
    const session = service.create({ title: "待归档会话" });
    store.appendMessage({ id: "msg-1", sessionId: session.id, kind: "user", content: "归档前消息", receivedAt: now });

    const archived = (await registry.call("session.ops.archive", [session.id])) as { session: Session };
    expect(typeof archived.session.archivedAt).toBe("string");
    expect(store.readSession(session.id)?.archivedAt).toBe(archived.session.archivedAt);
    expect(service.list({}).sessions.some((item) => item.id === session.id)).toBe(false);

    const listed = (await registry.call("session.ops.archived", [])) as { sessions: SessionSummary[] };
    expect(listed.sessions.map((item) => item.id)).toEqual([session.id]);
    expect(listed.sessions[0]?.title).toBe("待归档会话");

    const restored = (await registry.call("session.ops.restore", [session.id])) as { session: Session };
    expect(restored.session.archivedAt).toBeUndefined();
    expect(store.readSession(session.id)?.archivedAt).toBeUndefined();
    expect(service.list({}).sessions.some((item) => item.id === session.id)).toBe(true);
    expect(((await registry.call("session.ops.archived", [])) as { sessions: SessionSummary[] }).sessions).toEqual([]);
  });

  it("归档列表按条数上限截断", async () => {
    for (const title of ["归档一", "归档二", "归档三"]) {
      const session = service.create({ title });
      await registry.call("session.ops.archive", [session.id]);
    }
    const listed = (await registry.call("session.ops.archived", [2])) as { sessions: SessionSummary[] };
    expect(listed.sessions).toHaveLength(2);
  });

  it("搜索标题命中返回空片段，消息命中返回前后约 60 字", async () => {
    const byTitle = service.create({ title: "标题命中词的会话" });
    const byBody = service.create({ title: "正文会话" });
    const content = `${"前文".repeat(80)}正文命中词${"后文".repeat(80)}`;
    store.appendMessage({ id: "msg-body", sessionId: byBody.id, kind: "assistant", content, receivedAt: now });

    const search = async (query: string, limit?: number) =>
      (await registry.call("session.ops.search", limit === undefined ? [query] : [query, limit])) as {
        items: Array<{ sessionId: string; title: string; snippet: string; updatedAt: string }>;
        hasMore: boolean;
      };

    const titleHits = await search("标题命中词");
    expect(titleHits.items.map((item) => item.sessionId)).toEqual([byTitle.id]);
    expect(titleHits.items[0]?.snippet).toBe("");
    expect(titleHits.items[0]?.title).toBe("标题命中词的会话");
    expect(typeof titleHits.items[0]?.updatedAt).toBe("string");
    expect(titleHits.hasMore).toBe(false);

    const bodyHits = await search("正文命中词");
    expect(bodyHits.items.map((item) => item.sessionId)).toEqual([byBody.id]);
    const snippet = bodyHits.items[0]?.snippet ?? "";
    expect(snippet).toContain("正文命中词");
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
    expect(snippet.replace(/…/g, "")).toHaveLength(60 + "正文命中词".length + 60);

    const paged = await search("会话", 1);
    expect(paged.items).toHaveLength(1);
    expect(paged.hasMore).toBe(true);

    await registry.call("session.ops.archive", [byBody.id]);
    expect((await search("正文命中词")).items).toEqual([]);

    const blank = await expectRuntimeError(() => registry.call("session.ops.search", ["   "]), "INVALID_INPUT");
    expect(blank.message).toContain("query");
  });

  it("两个操作插件都在插件面板清单中", async () => {
    const panels = registry.panels();
    const sessionPanel = panels.find((panel) => panel.name === "session-ops");
    expect(sessionPanel?.service).toBe("session.ops");
    expect(sessionPanel?.title).toBe("会话操作");
    expect(sessionPanel?.kind).toBe("summary");
    expect(sessionPanel?.source).toBe("session.ops.archived");
    expect(sessionPanel?.methods).toEqual(["rename", "fork", "archive", "restore", "archived", "search"]);
    expect(sessionPanel?.mounted).toBe(true);
    expect((sessionPanel?.description ?? "").length).toBeGreaterThan(0);

    const workspacePanel = panels.find((panel) => panel.name === "workspace-ops");
    expect(workspacePanel?.service).toBe("workspace.ops");
    expect(workspacePanel?.title).toBe("工作区操作");
    expect(workspacePanel?.methods).toEqual(["rename", "remove", "browse"]);
    expect(workspacePanel?.mounted).toBe(false);
    expect((workspacePanel?.description ?? "").length).toBeGreaterThan(0);
  });
});

describe("工作区行操作插件服务", () => {
  let dir: string;
  let kernel: Kernel;
  let registry: CapabilityRegistry;
  let service: AgentSessionService;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(homedir(), "cordis-workspace-ops-"));
    process.env.SWARM_STORE_DIR = path.join(dir, "store");
    const cfg = loadConfig();
    kernel = new Kernel();
    registry = new CapabilityRegistry();
    registerBuiltinCapabilities(registry, cfg);
    await registry.mount("workspace-ops", kernel.ctx);
    service = new AgentSessionService({ cfg });
  });

  afterEach(() => {
    kernel.ctx.dispose();
    restoreStoreDir();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("重命名只改注册表显示名，磁盘路径不变", async () => {
    const wsRoot = path.join(dir, "store", "workspaces", "rename-target");
    mkdirSync(wsRoot, { recursive: true });
    const ws = addWorkspaceFolder(wsRoot, loadConfig({ storeDir: path.join(dir, "store"), jobWorkspaceRoot: path.join(dir, "store", "workspaces") }));

    const renamed = (await registry.call("workspace.ops.rename", [ws.id, "  改名后  "])) as {
      workspace: { id: string; name: string; path: string };
    };
    expect(renamed.workspace.name).toBe("改名后");
    expect(renamed.workspace.path).toBe(ws.path);
    expect(listWorkspaces().find((item) => item.id === ws.id)?.name).toBe("改名后");
    expect(existsSync(wsRoot)).toBe(true);

    await expectRuntimeError(() => registry.call("workspace.ops.rename", [ws.id, "a/b"]), "INVALID_INPUT");
    await expectRuntimeError(() => registry.call("workspace.ops.rename", ["ws-missing", "合法名"]), "NOT_FOUND");
  });

  it("浏览只列一层子目录并给出父路径", async () => {
    const root = path.join(dir, "store", "workspaces", "browse-root");
    mkdirSync(path.join(root, "beta"), { recursive: true });
    mkdirSync(path.join(root, "alpha"));
    writeFileSync(path.join(root, "notes.md"), "# 不是目录\n", "utf8");

    const browsed = (await registry.call("workspace.ops.browse", [root])) as {
      path: string;
      parent: string | null;
      entries: Array<{ name: string; path: string; kind: string }>;
    };
    expect(browsed.path).toBe(root);
    expect(browsed.parent).toBe(path.dirname(root));
    expect(browsed.entries.map((entry) => entry.name)).toEqual(["alpha", "beta"]);
    expect(browsed.entries.map((entry) => entry.path)).toEqual([
      path.join(root, "alpha"),
      path.join(root, "beta"),
    ]);
    expect(browsed.entries.every((entry) => entry.kind === "directory")).toBe(true);
  });

  it("浏览越界与不存在按结构化错误拒绝", async () => {
    await expectRuntimeError(() => registry.call("workspace.ops.browse", ["../.."]), "ACCESS_DENIED");
    await expectRuntimeError(
      () => registry.call("workspace.ops.browse", [path.join(dir, "store", "workspaces", "absent")]),
      "NOT_FOUND",
    );
  });

  it("移除只出注册表，磁盘目录与其下会话都保留", async () => {
    const wsRoot = path.join(dir, "store", "workspaces", "remove-target");
    mkdirSync(wsRoot, { recursive: true });
    const ws = addWorkspaceFolder(wsRoot, loadConfig({ storeDir: path.join(dir, "store"), jobWorkspaceRoot: path.join(dir, "store", "workspaces") }));
    const session = service.create({ title: "工作区会话", workspaceId: ws.id });
    expect(service.list({}).sessions.find((item) => item.id === session.id)?.workspaceId).toBe(ws.id);

    const removed = (await registry.call("workspace.ops.remove", [ws.id])) as { ok: boolean };
    expect(removed.ok).toBe(true);
    expect(listWorkspaces().some((item) => item.id === ws.id)).toBe(false);
    expect(existsSync(wsRoot)).toBe(true);

    const listed = service.list({});
    expect(listed.sessions.find((item) => item.id === session.id)?.workspaceId).toBeNull();
    expect(listed.sessions.some((item) => item.id === session.id)).toBe(true);
    expect(listed.unassigned).toBe(1);

    await expectRuntimeError(() => registry.call("workspace.ops.remove", [ws.id]), "NOT_FOUND");
  });
});

describe("会话行 / 工作区行操作 RPC", () => {
  let dir: string;
  let handle: ServerHandle;
  let store: SwarmStore;
  const now = new Date().toISOString();

  async function rpc(
    method: string,
    params: unknown,
  ): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string; code?: string }> {
    const response = await fetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as {
      ok: boolean;
      result?: Record<string, unknown>;
      error?: string;
      code?: string;
    };
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(homedir(), "cordis-ops-rpc-"));
    process.env.SWARM_STORE_DIR = path.join(dir, "store");
    resetResearchServices();
    handle = await startServer({ port: 0, cfg: loadConfig({ deepseekApiKey: TEST_API_KEY }) });
    store = new SwarmStore(loadConfig().storeDir);
  });

  afterEach(async () => {
    await handle.close();
    resetResearchServices();
    restoreStoreDir();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("session.ops 具名参数经 RPC 完成改名、分支、归档、恢复与搜索", async () => {
    const created = await rpc("agent.session.create", { title: "RPC 会话", presetId: "standard" });
    expect(created.ok).toBe(true);
    const sessionId = String((created.result?.session as { id: string }).id);
    store.appendMessage({ id: "msg-1", sessionId, kind: "user", content: "第一条 RPC 消息", receivedAt: now });
    store.appendMessage({
      id: "msg-2",
      sessionId,
      kind: "assistant",
      content: "第二条 RPC 消息，含目标关键词",
      receivedAt: now,
    });

    const renamed = await rpc("session.ops.rename", { sessionId, title: "  RPC 改名  " });
    expect(renamed.ok).toBe(true);
    expect((renamed.result?.session as { title: string }).title).toBe("RPC 改名");
    const viewed = await rpc("agent.session.get", { sessionId });
    expect((viewed.result?.session as { title: string }).title).toBe("RPC 改名");

    const forked = await rpc("session.ops.fork", { sessionId, messageId: "msg-1" });
    expect(forked.ok).toBe(true);
    expect(forked.result?.messageCount).toBe(1);
    const forkId = String((forked.result?.session as { id: string }).id);
    expect((forked.result?.session as { title: string }).title).toBe("RPC 改名 副本");
    expect(store.readMessages(forkId, { limit: 10 }).messages.map((message) => message.content)).toEqual([
      "第一条 RPC 消息",
    ]);

    const missingTitle = await rpc("session.ops.rename", { sessionId });
    expect(missingTitle.ok).toBe(false);
    expect(missingTitle.code).toBe("INVALID_INPUT");

    const searched = await rpc("session.ops.search", { query: "目标关键词", limit: 5 });
    expect(searched.ok).toBe(true);
    const items = searched.result?.items as Array<{ sessionId: string; title: string; snippet: string }>;
    expect(items.map((item) => item.sessionId)).toEqual([sessionId]);
    expect(items[0]?.snippet).toContain("目标关键词");

    const archived = await rpc("session.ops.archive", { sessionId });
    expect(archived.ok).toBe(true);
    expect(typeof (archived.result?.session as { archivedAt?: string }).archivedAt).toBe("string");
    const hidden = await rpc("agent.session.list", {});
    expect((hidden.result?.sessions as Array<{ id: string }>).some((item) => item.id === sessionId)).toBe(false);

    const archivedList = await rpc("session.ops.archived", { limit: 10 });
    expect(archivedList.ok).toBe(true);
    expect((archivedList.result?.sessions as Array<{ id: string }>).map((item) => item.id)).toContain(sessionId);

    const restored = await rpc("session.ops.restore", { sessionId });
    expect(restored.ok).toBe(true);
    expect((restored.result?.session as { archivedAt?: string }).archivedAt).toBeUndefined();
    const relisted = await rpc("agent.session.list", {});
    expect((relisted.result?.sessions as Array<{ id: string }>).some((item) => item.id === sessionId)).toBe(true);

    const mounted = await rpc("capability.list", {});
    expect(mounted.result as unknown as string[]).toContain("session-ops");
  });

  it("workspace.ops 具名参数经 RPC 完成改名、浏览与移除", async () => {
    const wsRoot = path.join(dir, "store", "workspaces", "rpc-workspace");
    mkdirSync(path.join(wsRoot, "alpha"), { recursive: true });
    mkdirSync(path.join(wsRoot, "beta"));
    writeFileSync(path.join(wsRoot, "notes.md"), "# 不是目录\n", "utf8");

    const added = await rpc("workspace.add", { path: wsRoot });
    expect(added.ok).toBe(true);
    const workspaceId = String(added.result?.id);

    const renamed = await rpc("workspace.ops.rename", { workspaceId, name: "  RPC 改名工作区  " });
    expect(renamed.ok).toBe(true);
    const workspace = renamed.result?.workspace as { id: string; name: string; path: string };
    expect(workspace.name).toBe("RPC 改名工作区");
    expect(workspace.path).toBe(wsRoot);
    expect(existsSync(wsRoot)).toBe(true);

    const workspaceList = await rpc("workspace.list", {});
    expect(
      (workspaceList.result?.items as Array<{ id: string; name: string }>).some(
        (item) => item.id === workspaceId && item.name === "RPC 改名工作区",
      ),
    ).toBe(true);

    const browsed = await rpc("workspace.ops.browse", { path: wsRoot });
    expect(browsed.ok).toBe(true);
    expect(browsed.result?.path).toBe(wsRoot);
    expect((browsed.result?.entries as Array<{ name: string }>).map((entry) => entry.name)).toEqual([
      "alpha",
      "beta",
    ]);
    expect((browsed.result?.entries as Array<{ kind: string }>).every((entry) => entry.kind === "directory")).toBe(
      true,
    );

    const absent = await rpc("workspace.ops.browse", { path: path.join(dir, "store", "workspaces", "absent") });
    expect(absent.ok).toBe(false);
    expect(absent.code).toBe("NOT_FOUND");

    const escaped = await rpc("workspace.ops.browse", { path: "../.." });
    expect(escaped.ok).toBe(false);
    expect(escaped.code).toBe("ACCESS_DENIED");

    const created = await rpc("agent.session.create", { title: "工作区会话", workspaceId });
    expect(created.ok).toBe(true);
    const sessionId = String((created.result?.session as { id: string }).id);

    const removed = await rpc("workspace.ops.remove", { workspaceId });
    expect(removed.ok).toBe(true);
    expect(removed.result?.ok).toBe(true);
    expect(existsSync(wsRoot)).toBe(true);

    const afterRemove = await rpc("agent.session.list", {});
    const row = (afterRemove.result?.sessions as Array<{ id: string; workspaceId: string | null }>).find(
      (item) => item.id === sessionId,
    );
    expect(row?.workspaceId).toBeNull();
    expect(afterRemove.result?.unassigned).toBe(1);
    expect(
      (afterRemove.result?.workspaces as Array<{ id: string }>).some((item) => item.id === workspaceId),
    ).toBe(false);

    const removedAgain = await rpc("workspace.ops.remove", { workspaceId });
    expect(removedAgain.ok).toBe(false);
    expect(removedAgain.code).toBe("NOT_FOUND");

    const mounted = await rpc("capability.list", {});
    expect(mounted.result as unknown as string[]).toContain("workspace-ops");
  });

  it("capability.panels 列出两个操作插件的中文面板与可用摘要源", async () => {
    const response = await rpc("capability.panels", {});
    expect(response.ok).toBe(true);
    const panels = response.result?.panels as Array<{
      name: string;
      title: string;
      description: string;
      kind: string;
      service: string;
      source: string | null;
      mounted: boolean;
    }>;

    const sessionPanel = panels.find((panel) => panel.name === "session-ops");
    expect(sessionPanel?.title).toBe("会话操作");
    expect(sessionPanel?.service).toBe("session.ops");
    expect(sessionPanel?.kind).toBe("summary");
    expect(sessionPanel?.source).toBe("session.ops.archived");
    expect(sessionPanel?.mounted).toBe(false);
    expect((sessionPanel?.description ?? "").length).toBeGreaterThan(0);

    const workspacePanel = panels.find((panel) => panel.name === "workspace-ops");
    expect(workspacePanel?.title).toBe("工作区操作");
    expect(workspacePanel?.service).toBe("workspace.ops");
    expect(workspacePanel?.mounted).toBe(false);
    expect((workspacePanel?.description ?? "").length).toBeGreaterThan(0);

    const summary = await rpc("session.ops.archived", {});
    expect(summary.ok).toBe(true);
    expect(summary.result?.sessions).toEqual([]);
  });
});
