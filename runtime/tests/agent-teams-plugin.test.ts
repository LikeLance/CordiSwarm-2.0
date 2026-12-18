import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { createAgentTeamsPlugin } from "../src/plugins/agent-teams.ts";
import type { CapabilityPlugin } from "../src/capabilities/types.ts";

let dir = "";
let plugin: CapabilityPlugin;

/** 直接调用插件方法，模拟 RPC 转发。 */
function call(method: string, params: unknown = {}): Record<string, unknown> {
  const fn = plugin.provider[method];
  if (!fn) throw new Error(`方法不存在：${method}`);
  return fn(params) as Record<string, unknown>;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "agent-teams-"));
  plugin = createAgentTeamsPlugin(loadConfig({ storeDir: path.join(dir, "store"), repoRoot: process.cwd() }));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("Agent Teams 插件", () => {
  it("声明服务与面板", () => {
    expect(plugin.name).toBe("agent-teams");
    expect(plugin.def.service).toBe("agent.teams");
    expect(plugin.def.methods).toContain("taskComplete");
    expect(plugin.panel?.source).toBe("agent.teams.snapshot");
    expect(plugin.panel?.kind).toBe("agent-teams");
    // dock 面板按 id 查找：顺序由 order 决定，新增面板不影响本断言
    expect(plugin.def.dock?.find((pane) => pane.id === "agent-teams")).toMatchObject({
      id: "agent-teams",
      kind: "agent-teams",
      source: "agent.teams.snapshot",
      defaultOpen: true,
    });
    expect(plugin.def.dock?.find((pane) => pane.id === "workflow-run")).toMatchObject({
      kind: "workflow-run",
      source: "swarm.run.summary",
    });
    expect(plugin.def.dock?.find((pane) => pane.id === "session-plan")).toMatchObject({
      kind: "plan-full",
      source: "agent.session.get",
      params: { sessionId: "$session" },
    });
  });

  it("未挂载时经 ensureServiceMounted 懒挂载即可调用快照", async () => {
    const { CapabilityRegistry } = await import("../src/capabilities/registry.ts");
    const { registerBuiltinCapabilities } = await import("../src/capabilities/builtins.ts");
    const registry = new CapabilityRegistry();
    registerBuiltinCapabilities(registry, loadConfig({ storeDir: path.join(dir, "store"), repoRoot: process.cwd() }));
    await registry.ensureServiceMounted("agent.teams");
    const result = (await registry.call("agent.teams.snapshot", [{ teamId: "team1" }])) as { teams: unknown[] };
    expect(Array.isArray(result.teams)).toBe(true);
  });

  it("快照按当前队长会话过滤团队", () => {
    call("create", { teamId: "team-a", captainSessionId: "session-a" });
    call("create", { teamId: "team-b", captainSessionId: "session-b" });
    const result = call("snapshot", { captainSessionId: "session-a" }) as { teams: Array<{ teamId: string }> };
    expect(result.teams.map((team) => team.teamId)).toEqual(["team-a"]);
  });

  it("建队 → 批准 → 建任务 → 领取 → 门禁拒绝 → 合规完成 → 快照投影", () => {
    call("create", {
      teamId: "team1",
      name: "分割评测",
      captainSessionId: "sess1",
      members: [{ name: "阿一", role: "执行者", provider: "deepseek", model: "deepseek-flash" }],
      tasks: [{ subject: "需求定义", kind: "requirements", objective: "确定评测口径", acceptance: ["口径可复算"] }],
    });
    expect((call("approve", { teamId: "team1" }).board as { phase: string }).phase).toBe("running");

    const added = call("taskAdd", {
      teamId: "team1",
      subject: "实现评测脚本",
      kind: "implementation",
      acceptance: ["脚本可跑"],
    });
    const implId = (added.task as { id: string }).id;

    const claimed = call("taskClaim", { teamId: "team1", taskId: implId, member: "阿一" });
    const attemptId = claimed.attemptId as string;
    call("taskStart", { teamId: "team1", taskId: implId, attemptId });

    expect(() => call("taskComplete", { teamId: "team1", taskId: implId, attemptId })).toThrow(/未通过门禁/);
    const completed = call("taskComplete", {
      teamId: "team1",
      taskId: implId,
      attemptId,
      output: "脚本已落地",
      changedPaths: ["runtime/src/a.ts"],
    });
    expect((completed.task as { status: string }).status).toBe("completed");
    expect((completed.next as { action: string }).action).toBe("done");

    const snapshot = call("snapshot", { teamId: "team1", workspace: "CordiSwarm" });
    const teams = snapshot.teams as Array<Record<string, unknown>>;
    expect(teams).toHaveLength(1);
    expect(teams[0]!.name).toBe("分割评测");
    const members = teams[0]!.members as Array<Record<string, unknown>>;
    expect(members[0]!.name).toBe("阿一");
    expect(members[0]!.model).toBe("deepseek-flash");
    const tasks = teams[0]!.tasks as Array<Record<string, unknown>>;
    expect(tasks.map((task) => task.state)).toEqual(["open", "completed"]);
    expect((teams[0]!.progress as { done: number }).done).toBe(1);
  });

  it("改派撤销旧代际，旧凭据的结算与消息都被丢弃", () => {
    call("create", {
      teamId: "team1",
      captainSessionId: "sess1",
      members: [{ name: "阿一" }, { name: "阿二" }],
      tasks: [{ subject: "实现" }],
    });
    const first = call("taskClaim", { teamId: "team1", taskId: "t1", member: "阿一" });
    const staleAttempt = first.attemptId as string;

    const reassigned = call("taskReassign", { teamId: "team1", taskId: "t1", member: "阿二" });
    expect(reassigned.revokedAttemptId).toBe(staleAttempt);

    const stale = call("taskComplete", { teamId: "team1", taskId: "t1", attemptId: staleAttempt, output: "旧结果" });
    expect(stale.stale).toBe(true);
    expect((stale.task as { output?: string }).output).toBeUndefined();

    call("taskHandoffSettle", { teamId: "team1", taskId: "t1" });
    const second = call("taskClaim", { teamId: "team1", taskId: "t1", member: "阿二" });
    expect(second.attemptId).not.toBe(staleAttempt);

    call("messageSend", { teamId: "team1", from: "captain", to: "阿二", content: "用新口径", taskId: "t1", attemptId: second.attemptId });
    call("messageSend", { teamId: "team1", from: "captain", to: "阿二", content: "旧代际指令", taskId: "t1", attemptId: staleAttempt });
    const pending = call("messagePending", { teamId: "team1", recipient: "阿二" });
    const messages = pending.messages as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(1);
    expect(messages[0]!.content).toBe("用新口径");
  });

  it("消息投递回执：租约 → 已投递 → 已读，作废不再唤醒", () => {
    call("create", { teamId: "team1", captainSessionId: "sess1", members: [{ name: "阿一" }], tasks: [{ subject: "工作" }] });
    const sent = call("messageSend", { teamId: "team1", from: "captain", to: "阿一", content: "接手 t1" });
    const id = (sent.message as { id: string }).id;

    expect((call("messagePending", { teamId: "team1", recipient: "阿一" }).messages as unknown[])).toHaveLength(1);
    expect((call("messagePending", { teamId: "team1", recipient: "阿一" }).messages as unknown[])).toHaveLength(0);
    call("messageDelivered", { messageId: id });
    call("messageRead", { messageId: id });

    const dropped = call("messageSend", { teamId: "team1", from: "captain", to: "阿一", content: "作废指令" });
    call("messageDiscard", { messageId: (dropped.message as { id: string }).id });
    expect((call("messagePending", { teamId: "team1", recipient: "阿一" }).messages as unknown[])).toHaveLength(0);

    const snapshot = call("snapshot", { teamId: "team1" }).teams as Array<Record<string, unknown>>;
    expect(snapshot[0]!.messageCount).toBe(2);
    expect((snapshot[0]!.captainInbox as unknown[])).toHaveLength(0);
  });

  it("暂停与恢复经插件生效", () => {
    call("create", { teamId: "team1", captainSessionId: "sess1", members: [{ name: "阿一" }], tasks: [{ subject: "实现" }] });
    const claimed = call("taskClaim", { teamId: "team1", taskId: "t1", member: "阿一" });
    call("halt", { teamId: "team1" });
    expect((call("snapshot", { teamId: "team1" }).teams as Array<Record<string, unknown>>)[0]!.halted).toBe(true);
    call("resume", { teamId: "team1" });
    const again = call("taskClaim", { teamId: "team1", taskId: "t1", member: "阿一" });
    expect(again.attemptId).not.toBe(claimed.attemptId);
  });

  it("契约不合规的任务与非法成员被拒绝", () => {
    call("create", { teamId: "team1", captainSessionId: "sess1", members: [{ name: "阿一" }] });
    expect(() => call("taskAdd", { teamId: "team1", subject: "评审", kind: "review" })).toThrow(/缺少契约字段/);
    expect(() => call("taskClaim", { teamId: "team1", taskId: "t1", member: "不存在" })).toThrow(/成员不存在/);
    expect(() => call("messageSend", { teamId: "team1", from: "captain", to: "幽灵", content: "在吗" })).toThrow(/收件人不存在/);
  });
});
