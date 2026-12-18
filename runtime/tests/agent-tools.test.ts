/** src/plugins/agent-tools.ts 测试：工作区路径边界、审批规则与真实命令/知识检索。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { registerBuiltinCapabilities } from "../src/capabilities/builtins.ts";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { createAgentToolsPlugin, toolActionDigest } from "../src/plugins/agent-tools.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import { createApproval, decideApproval } from "../src/swarm/approval.ts";
import type { ResearchArtifact } from "../src/swarm/types.ts";

const SESSION = "session-tools-1";

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

async function asyncErrorCode(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe("agent-tools 能力", () => {
  let dir: string;
  let store: SwarmStore;
  let tools: ReturnType<typeof createAgentToolsPlugin>["provider"];

  function approve(digest: string, sessionId = SESSION, decision: "approve" | "reject" = "approve"): void {
    const approval = createApproval({
      id: `approval-${digest.slice(0, 8)}`,
      sessionId,
      kind: "destructive",
      subjectVersion: 1,
      summary: "高风险动作",
      digest,
    });
    store.upsertApproval(decideApproval(approval, { decision }));
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-tools-"));
    store = new SwarmStore(path.join(dir, "store"));
    const cfg = loadConfig({
      storeDir: path.join(dir, "store"),
      agentWorkspaceRoot: path.join(dir, "workspaces"),
    });
    tools = createAgentToolsPlugin(cfg).provider;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("新建文件写入并登记产物，读取与列目录返回真实内容", () => {
    const written = tools.write(SESSION, "notes/a.txt", "第一行\n第二行");
    expect(written.overwritten).toBe(false);
    expect(written.artifact.sessionId).toBe(SESSION);
    expect(written.artifact.kind).toBe("file");

    const read = tools.read(SESSION, "notes/a.txt");
    expect(read.content).toContain("第一行");
    expect(read.totalBytes).toBeGreaterThan(0);
    expect(read.hasMore).toBe(false);

    const entries = tools.list(SESSION, "notes");
    expect(entries.map((entry) => entry.name)).toEqual(["a.txt"]);
  });

  it("路径越界与绝对路径被拒绝，会话之间互不可见", () => {
    expect(errorCode(() => tools.read(SESSION, "../outside.txt"))).toBe("ACCESS_DENIED");
    expect(errorCode(() => tools.write(SESSION, "../outside.txt", "x"))).toBe("ACCESS_DENIED");
    expect(errorCode(() => tools.read(SESSION, path.join(dir, "abs.txt")))).toBe("ACCESS_DENIED");
    expect(errorCode(() => tools.read("", "a.txt"))).toBe("INVALID_INPUT");

    tools.write(SESSION, "only-mine.txt", "内容");
    expect(errorCode(() => tools.read("session-tools-2", "only-mine.txt"))).toBe("NOT_FOUND");
  });

  it("覆盖已有文件必须绑定内容审批，摘要不匹配需要重新确认", () => {
    tools.write(SESSION, "data.txt", "v1");
    const target = path.join(dir, "workspaces", SESSION, "data.txt");

    expect(errorCode(() => tools.write(SESSION, "data.txt", "v2"))).toBe("APPROVAL_REQUIRED");

    const digest = toolActionDigest({ kind: "write", relativePath: "data.txt", content: "v2" });
    const stale = toolActionDigest({ kind: "write", relativePath: "data.txt", content: "v3" });
    approve(stale);
    expect(errorCode(() => tools.write(SESSION, "data.txt", "v2", { sessionId: SESSION, approvalDigest: digest }))).toBe("APPROVAL_REQUIRED");

    approve(digest);
    const updated = tools.write(SESSION, "data.txt", "v2", { sessionId: SESSION, approvalDigest: digest });
    expect(updated.overwritten).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("v2");
  });

  it("删除文件需要审批：缺失、被拒与已批准三种结果区分", () => {
    tools.write(SESSION, "temp.txt", "待删除");
    const digest = toolActionDigest({ kind: "delete", relativePath: "temp.txt" });

    expect(errorCode(() => tools.remove(SESSION, "temp.txt", { sessionId: SESSION }))).toBe("APPROVAL_REQUIRED");
    expect(errorCode(() => tools.remove(SESSION, "temp.txt", { sessionId: SESSION, approvalDigest: "other" }))).toBe("APPROVAL_REQUIRED");

    approve(digest, SESSION, "reject");
    expect(errorCode(() => tools.remove(SESSION, "temp.txt", { sessionId: SESSION, approvalDigest: digest }))).toBe("ACCESS_DENIED");

    approve("unused-digest");
    const approvedDigest = toolActionDigest({ kind: "delete", relativePath: "temp.txt" });
    store.upsertApproval(
      decideApproval(
        createApproval({
          id: "approval-delete",
          sessionId: SESSION,
          kind: "destructive",
          subjectVersion: 1,
          summary: "删除",
          digest: approvedDigest,
        }),
        { decision: "approve" },
      ),
    );
    expect(tools.remove(SESSION, "temp.txt", { sessionId: SESSION, approvalDigest: approvedDigest })).toEqual({ removed: "temp.txt" });
    expect(existsSync(path.join(dir, "workspaces", SESSION, "temp.txt"))).toBe(false);
  });

  it("参数化命令执行真实子进程，命令或参数变化后审批失效", async () => {
    const script = path.join(dir, "hello.mjs");
    writeFileSync(script, "console.log('hello-tool');", "utf8");
    const args = [script];

    expect(
      await asyncErrorCode(() => tools.command(SESSION, process.execPath, args, { sessionId: SESSION })),
    ).toBe("APPROVAL_REQUIRED");

    const digest = toolActionDigest({ kind: "command", command: process.execPath, args, relativePath: ".", hostId: "local" });
    approve(digest);
    const result = await tools.command(SESSION, process.execPath, args, { sessionId: SESSION, approvalDigest: digest });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("hello-tool");

    const otherArgs = [script, "--extra"];
    expect(
      await asyncErrorCode(() => tools.command(SESSION, process.execPath, otherArgs, { sessionId: SESSION, approvalDigest: digest })),
    ).toBe("APPROVAL_REQUIRED");

    const failed = await tools.command(SESSION, process.execPath, ["-e", "process.exit(2)"], {
      sessionId: SESSION,
      approvalDigest: toolActionDigest({ kind: "command", command: process.execPath, args: ["-e", "process.exit(2)"], relativePath: ".", hostId: "local" }),
    }).catch((error: unknown) => error as { code?: string });
    expect((failed as { code?: string }).code).toBe("APPROVAL_REQUIRED");
  });

  it("产物访问按会话归属，跨会话返回 ACCESS_DENIED", () => {
    const written = tools.write(SESSION, "product.txt", "产物内容");
    const artifactId = (written.artifact as ResearchArtifact).id;

    const read = tools.artifact(SESSION, artifactId);
    expect(read.content).toBe("产物内容");
    expect(asyncErrorCode(async () => tools.artifact("session-tools-2", artifactId))).toBeDefined();
    expect(errorCode(() => tools.artifact("session-tools-2", artifactId))).toBe("ACCESS_DENIED");
    expect(errorCode(() => tools.artifact(SESSION, "missing-artifact"))).toBe("NOT_FOUND");
  });

  it("知识检索使用真实知识库并保存可追溯来源", async () => {
    const result = await tools.knowledge(SESSION, "bootstrap 置信区间 医学影像分类");
    expect(typeof result.matches.hit).toBe("boolean");
    expect(result.source.type).toBe("knowledge");
    expect(result.source.retrievedAt).toBeTruthy();
    expect(store.readSource(result.source.id)?.locator).toBe(result.source.locator);
  });

  it("能力在内置登记表中注册", () => {
    const registry = new CapabilityRegistry();
    registerBuiltinCapabilities(registry, loadConfig({ storeDir: path.join(dir, "store") }));
    const names = registry.describe().map((item) => item.name);
    expect(names).toContain("agent-tools");
    const def = registry.describe().find((item) => item.name === "agent-tools")?.def;
    expect(def?.service).toBe("agent.tools");
    expect(def?.methods).toContain("command");
  });
});
