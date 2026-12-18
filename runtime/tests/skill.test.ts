/** 技能库能力：插件服务契约、Agent 工具接入与 RPC 出口。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TEST_API_KEY } from "./helpers/test-values.ts";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { registerBuiltinCapabilities } from "../src/capabilities/builtins.ts";
import { Kernel } from "../src/kernel.ts";
import { AGENT_TOOL_DEFINITIONS, AgentSessionService } from "../src/swarm/agent-session.ts";
import { RuntimeError } from "../src/swarm/types.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";
import type { Skill, SkillHit, SkillSummary } from "../src/plugins/skill.ts";

interface RpcReply {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
  code?: string;
}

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

describe("技能目录配置", () => {
  const previousEnv = process.env.CORDISWARM_SKILLS_DIR;

  afterEach(() => {
    if (previousEnv === undefined) delete process.env.CORDISWARM_SKILLS_DIR;
    else process.env.CORDISWARM_SKILLS_DIR = previousEnv;
  });

  it("默认落在仓库 knowledge/skills，可被覆盖配置与环境变量改写", () => {
    delete process.env.CORDISWARM_SKILLS_DIR;
    const repo = path.join(tmpdir(), "cordis-skills-repo");
    expect(loadConfig({ repoRoot: repo }).skillsDir).toBe(path.join(repo, "knowledge", "skills"));

    const custom = path.join(tmpdir(), "cordis-skills-custom");
    expect(loadConfig({ repoRoot: repo, skillsDir: custom }).skillsDir).toBe(custom);

    process.env.CORDISWARM_SKILLS_DIR = custom;
    expect(loadConfig({ repoRoot: repo }).skillsDir).toBe(custom);
  });
});

describe("技能库插件服务", () => {
  let dir: string;
  let skillsDir: string;
  let kernel: Kernel;
  let registry: CapabilityRegistry;

  const call = <T>(method: string, params: unknown[] = []): Promise<T> =>
    registry.call(method, params) as Promise<T>;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-skill-"));
    skillsDir = path.join(dir, "skills");
    kernel = new Kernel();
    registry = new CapabilityRegistry();
    registerBuiltinCapabilities(registry, loadConfig({ storeDir: path.join(dir, "store"), skillsDir }));
    await registry.mount("skill", kernel.ctx);
  });

  afterEach(() => {
    kernel.ctx.dispose();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("技能目录不存在时是空技能库，不建目录也不报错", async () => {
    const listed = await call<{ skills: SkillSummary[] }>("skill.registry.list");
    expect(listed.skills).toEqual([]);
    expect(existsSync(skillsDir)).toBe(false);

    const matched = await call<{ skills: SkillHit[] }>("skill.registry.match", ["任意关键词"]);
    expect(matched.skills).toEqual([]);
    expect(existsSync(skillsDir)).toBe(false);
  });

  it("创建→列表→读取→匹配→更新→删除走真实技能文件", async () => {
    const content = "第一步：收集文献\n第二步：归纳主题";
    const created = await call<{ skill: Skill }>("skill.registry.create", [
      "文献综述流程",
      "把散乱笔记整理成综述",
      content,
      ["综述", "写作"],
    ]);
    expect(created.skill.id).toBe("文献综述流程");
    expect(created.skill.name).toBe("文献综述流程");
    expect(created.skill.description).toBe("把散乱笔记整理成综述");
    expect(created.skill.tags).toEqual(["综述", "写作"]);
    expect(created.skill.content).toBe(content);
    expect(created.skill.bytes).toBeGreaterThan(0);
    expect(created.skill.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const file = path.join(skillsDir, "文献综述流程.md");
    expect(existsSync(file)).toBe(true);
    const raw = readFileSync(file, "utf8");
    expect(raw).toBe(
      "---\nname: 文献综述流程\ndescription: 把散乱笔记整理成综述\ntags: [综述, 写作]\n---\n\n" + content,
    );
    expect(created.skill.bytes).toBe(Buffer.byteLength(raw));

    const listed = await call<{ skills: SkillSummary[] }>("skill.registry.list");
    expect(listed.skills).toHaveLength(1);
    const summary = listed.skills[0]!;
    expect(summary.id).toBe("文献综述流程");
    expect(summary.name).toBe("文献综述流程");
    expect(summary.description).toBe("把散乱笔记整理成综述");
    expect(summary.tags).toEqual(["综述", "写作"]);
    expect(summary.bytes).toBe(Buffer.byteLength(raw));
    expect(summary.updatedAt).toBe(created.skill.updatedAt);
    expect("content" in summary).toBe(false);

    const read = await call<{ skill: Skill }>("skill.registry.read", ["文献综述流程"]);
    expect(read.skill.content).toBe(content);
    expect(read.skill.name).toBe("文献综述流程");

    // 第二个技能只在正文命中：名称命中的技能分数更高，排在前面
    await call("skill.registry.create", ["笔记整理方法", "整理零散笔记", "写综述前先做笔记整理", []]);
    const ranked = await call<{ skills: SkillHit[] }>("skill.registry.match", ["综述"]);
    expect(ranked.skills.map((hit) => hit.id)).toEqual(["文献综述流程", "笔记整理方法"]);
    expect(ranked.skills[0]!.score).toBeGreaterThan(ranked.skills[1]!.score);
    expect(ranked.skills[0]!.excerpt).toContain("综述");
    expect(ranked.skills[0]!.name).toBe("文献综述流程");
    expect(ranked.skills[0]!.description).toBe("把散乱笔记整理成综述");

    const bodyHit = await call<{ skills: SkillHit[] }>("skill.registry.match", ["归纳"]);
    expect(bodyHit.skills.map((hit) => hit.id)).toEqual(["文献综述流程"]);
    expect(bodyHit.skills[0]!.excerpt).toContain("归纳");

    expect((await call<{ skills: SkillHit[] }>("skill.registry.match", ["量子色动力学"])).skills).toEqual([]);

    const limited = await call<{ skills: SkillHit[] }>("skill.registry.match", ["综述", 1]);
    expect(limited.skills.map((hit) => hit.id)).toEqual(["文献综述流程"]);

    const updated = await call<{ skill: Skill }>("skill.registry.update", [
      "文献综述流程",
      { description: "新的说明", content: "更新后的正文", tags: ["综述"] },
    ]);
    expect(updated.skill.id).toBe("文献综述流程");
    expect(updated.skill.name).toBe("文献综述流程");
    expect(updated.skill.description).toBe("新的说明");
    expect(updated.skill.content).toBe("更新后的正文");
    expect(updated.skill.tags).toEqual(["综述"]);
    expect(readFileSync(file, "utf8")).toContain("name: 文献综述流程");
    expect(readFileSync(file, "utf8")).toContain("更新后的正文");

    const partial = await call<{ skill: Skill }>("skill.registry.update", ["文献综述流程", { tags: ["改写"] }]);
    expect(partial.skill.content).toBe("更新后的正文");
    expect(partial.skill.description).toBe("新的说明");
    expect(partial.skill.tags).toEqual(["改写"]);

    const removed = await call<{ ok: true; path: string }>("skill.registry.remove", ["文献综述流程"]);
    expect(removed.ok).toBe(true);
    expect(removed.path).toBe(file);
    expect(existsSync(file)).toBe(false);
    const afterRemove = await call<{ skills: SkillSummary[] }>("skill.registry.list");
    expect(afterRemove.skills.map((item) => item.id)).toEqual(["笔记整理方法"]);
  });

  it("手写技能文件按前置元信息解析，非技能文件不进入列表", async () => {
    mkdirSync(skillsDir, { recursive: true });
    writeFileSync(
      path.join(skillsDir, "manual.md"),
      '---\nname: 手工技能\ndescription: "含: 冒号"\ntags: [手工, 测试]\n---\n\n手写正文\n',
      "utf8",
    );
    writeFileSync(path.join(skillsDir, "notes.txt"), "不是技能\n", "utf8");

    const listed = await call<{ skills: SkillSummary[] }>("skill.registry.list");
    expect(listed.skills.map((item) => item.id)).toEqual(["manual"]);

    const read = await call<{ skill: Skill }>("skill.registry.read", ["manual"]);
    expect(read.skill.name).toBe("手工技能");
    expect(read.skill.description).toBe("含: 冒号");
    expect(read.skill.tags).toEqual(["手工", "测试"]);
    expect(read.skill.content).toBe("手写正文\n");
  });

  it("越界与不存在按结构化错误拒绝，目录外文件不受影响", async () => {
    const outside = path.join(dir, "secret.md");
    writeFileSync(outside, "目录外内容", "utf8");
    await call("skill.registry.create", ["会话纪要", "记录会话结论", "正文", []]);

    await expectRuntimeError(() => call("skill.registry.read", ["missing"]), "NOT_FOUND");
    await expectRuntimeError(() => call("skill.registry.update", ["missing", { description: "x" }]), "NOT_FOUND");
    await expectRuntimeError(() => call("skill.registry.remove", ["missing"]), "NOT_FOUND");

    await expectRuntimeError(() => call("skill.registry.read", ["../secret"]), "ACCESS_DENIED");
    await expectRuntimeError(() => call("skill.registry.remove", ["../secret"]), "ACCESS_DENIED");
    await expectRuntimeError(() => call("skill.registry.update", ["..\\secret", { description: "x" }]), "ACCESS_DENIED");
    await expectRuntimeError(() => call("skill.registry.read", ["/etc/passwd"]), "ACCESS_DENIED");
    expect(existsSync(outside)).toBe(true);
    expect(readFileSync(outside, "utf8")).toBe("目录外内容");

    await expectRuntimeError(() => call("skill.registry.read", [""]), "INVALID_INPUT");
    await expectRuntimeError(() => call("skill.registry.match", ["   "]), "INVALID_INPUT");
    await expectRuntimeError(() => call("skill.registry.create", ["", "说明", "正文"]), "INVALID_INPUT");
    await expectRuntimeError(() => call("skill.registry.create", ["会话纪要", "重复", "正文"]), "INVALID_INPUT");
    await expectRuntimeError(() => call("skill.registry.update", ["会话纪要", { name: "改名" }]), "INVALID_INPUT");
    await expectRuntimeError(() => call("skill.registry.update", ["会话纪要", { tags: "综述" }]), "INVALID_INPUT");

    const kept = await call<{ skill: Skill }>("skill.registry.read", ["会话纪要"]);
    expect(kept.skill.name).toBe("会话纪要");
    expect(kept.skill.description).toBe("记录会话结论");
  });
});

describe("skill Agent 工具", () => {
  let dir: string;
  let skillsDir: string;
  let kernel: Kernel;
  let registry: CapabilityRegistry;
  let service: AgentSessionService;
  let sessionId: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-skill-tool-"));
    skillsDir = path.join(dir, "skills");
    kernel = new Kernel();
    registry = new CapabilityRegistry();
    const cfg = loadConfig({
      storeDir: path.join(dir, "store"),
      agentWorkspaceRoot: path.join(dir, "workspaces"),
      skillsDir,
    });
    registerBuiltinCapabilities(registry, cfg);
    service = new AgentSessionService({ cfg, registry });
    sessionId = service.create({ title: "技能工具会话" }).id;
  });

  afterEach(() => {
    kernel.ctx.dispose();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("skill 工具按需挂载插件，用 skillId 取正文、用 query 取候选", async () => {
    expect(AGENT_TOOL_DEFINITIONS.find((tool) => tool.name === "skill")).toBeDefined();
    mkdirSync(skillsDir, { recursive: true });
    writeFileSync(
      path.join(skillsDir, "检索增强生成流程.md"),
      "---\nname: 检索增强生成流程\ndescription: RAG 检索增强\ntags: [rag]\n---\n\n先检索再生成\n",
      "utf8",
    );
    expect(registry.isMounted("skill")).toBe(false);

    const read = await service.executeTool(sessionId, {
      id: "call-1",
      name: "skill",
      arguments: JSON.stringify({ skillId: "检索增强生成流程" }),
    });
    expect(read.ok).toBe(true);
    expect(registry.isMounted("skill")).toBe(true);
    expect(read.content).toContain("先检索再生成");
    expect(read.content).toContain("检索增强生成流程");

    const matched = await service.executeTool(sessionId, {
      id: "call-2",
      name: "skill",
      arguments: JSON.stringify({ query: "RAG" }),
    });
    expect(matched.ok).toBe(true);
    expect(matched.content).toContain("检索增强生成流程");
    expect(matched.content).toContain("score");

    const noHit = await service.executeTool(sessionId, {
      id: "call-3",
      name: "skill",
      arguments: JSON.stringify({ query: "量子色动力学" }),
    });
    expect(noHit.ok).toBe(true);
    expect(noHit.content).toContain('"skills":[]');

    const missing = await service.executeTool(sessionId, {
      id: "call-4",
      name: "skill",
      arguments: JSON.stringify({ skillId: "absent" }),
    });
    expect(missing.ok).toBe(false);
    expect(missing.content).toContain("技能不存在");
  });
});

describe("技能库 RPC", () => {
  let dir: string;
  let skillsDir: string;
  let handle: ServerHandle;

  async function rpc(method: string, params: unknown): Promise<RpcReply> {
    const response = await fetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as RpcReply;
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-skill-rpc-"));
    skillsDir = path.join(dir, "skills");
    resetResearchServices();
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        agentWorkspaceRoot: path.join(dir, "workspaces"),
        skillsDir,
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

  it("skill.* 具名参数完成建、列、读、配、改、删", async () => {
    const created = await rpc("skill.create", {
      name: "RPC 技能",
      description: "RPC 说明",
      content: "RPC 正文",
      tags: ["rpc"],
    });
    expect(created.ok).toBe(true);
    const skill = created.result?.skill as Skill;
    expect(skill.id).toBe("rpc-技能");
    expect(skill.tags).toEqual(["rpc"]);
    expect(existsSync(path.join(skillsDir, "rpc-技能.md"))).toBe(true);

    const listed = await rpc("skill.list", {});
    expect(listed.ok).toBe(true);
    expect((listed.result?.skills as SkillSummary[]).map((item) => item.id)).toEqual(["rpc-技能"]);

    const read = await rpc("skill.read", { skillId: "rpc-技能" });
    expect(read.ok).toBe(true);
    expect((read.result?.skill as Skill).content).toBe("RPC 正文");

    const matched = await rpc("skill.match", { query: "RPC 说明", limit: 5 });
    expect(matched.ok).toBe(true);
    const hits = matched.result?.skills as SkillHit[];
    expect(hits.map((hit) => hit.id)).toEqual(["rpc-技能"]);
    expect(hits[0]?.score).toBeGreaterThan(0);

    const updated = await rpc("skill.update", {
      skillId: "rpc-技能",
      patch: { tags: ["rpc", "更新"], content: "RPC 更新后的正文" },
    });
    expect(updated.ok).toBe(true);
    expect((updated.result?.skill as Skill).tags).toEqual(["rpc", "更新"]);
    expect((updated.result?.skill as Skill).name).toBe("RPC 技能");
    expect((updated.result?.skill as Skill).content).toBe("RPC 更新后的正文");

    const removed = await rpc("skill.remove", { skillId: "rpc-技能" });
    expect(removed.ok).toBe(true);
    expect(removed.result?.ok).toBe(true);
    expect(removed.result?.path).toBe(path.join(skillsDir, "rpc-技能.md"));
    expect(existsSync(path.join(skillsDir, "rpc-技能.md"))).toBe(false);

    const gone = await rpc("skill.read", { skillId: "rpc-技能" });
    expect(gone.ok).toBe(false);
    expect(gone.code).toBe("NOT_FOUND");

    const noName = await rpc("skill.create", { description: "x", content: "y" });
    expect(noName.ok).toBe(false);
    expect(noName.code).toBe("INVALID_INPUT");

    const escaped = await rpc("skill.remove", { skillId: "../secret" });
    expect(escaped.ok).toBe(false);
    expect(escaped.code).toBe("ACCESS_DENIED");

    const mounted = await rpc("capability.list", {});
    expect(mounted.result as unknown as string[]).toContain("skill");
  });

  it("capability.panels 暴露技能库面板与摘要来源", async () => {
    const response = await rpc("capability.panels", {});
    expect(response.ok).toBe(true);
    const panel = (response.result?.panels as Array<{
      name: string;
      title: string;
      description: string;
      kind: string;
      service: string;
      source: string | null;
      mounted: boolean;
    }>).find((item) => item.name === "skill");
    expect(panel?.title).toBe("技能库");
    expect(panel?.description).toBe("可插拔的科研流程与配方");
    expect(panel?.kind).toBe("summary");
    expect(panel?.service).toBe("skill.registry");
    expect(panel?.source).toBe("skill.list");
    expect(panel?.mounted).toBe(false);

    const summary = await rpc("skill.list", {});
    expect(summary.ok).toBe(true);
    expect(summary.result?.skills).toEqual([]);
  });
});
