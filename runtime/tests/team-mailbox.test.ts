import { describe, expect, it } from "vitest";
import {
  CAPTAIN_KEY,
  captainInbox,
  createMessage,
  discard,
  formatMailboxPrompt,
  isCurrentMail,
  markClaimed,
  markDelivered,
  markRead,
  pendingDeliveries,
  unreadCount,
} from "../src/swarm/team-mailbox.ts";

const AT = Date.UTC(2026, 8, 21, 6, 0, 0);

describe("团队邮箱", () => {
  it("按任务与代际过滤：旧代际指令不投递", () => {
    const message = createMessage({ teamId: "t", from: CAPTAIN_KEY, to: "阿一", content: "按新口径重跑", taskId: "t2", attemptId: "att-2" }, AT);
    expect(isCurrentMail(message, { taskId: "t2", attemptId: "att-2" })).toBe(true);
    expect(isCurrentMail(message, { taskId: "t2", attemptId: "att-1" })).toBe(false);
    expect(isCurrentMail(message, {})).toBe(false);
    const free = createMessage({ teamId: "t", from: "阿二", to: "阿一", content: "同步进度" }, AT);
    expect(isCurrentMail(free, {})).toBe(true);
  });

  it("待投递候选：已投递、代际不符、丢弃与租约中的消息都不重复投递", () => {
    const base = { teamId: "t", from: CAPTAIN_KEY, to: "阿一", content: "指令" };
    const fresh = createMessage({ ...base, taskId: "t1", attemptId: "att-1" }, AT);
    const delivered = markDelivered(createMessage({ ...base, taskId: "t1", attemptId: "att-1" }, AT), AT);
    const stale = createMessage({ ...base, taskId: "t1", attemptId: "att-9" }, AT);
    const dropped = discard(createMessage({ ...base, taskId: "t1", attemptId: "att-1" }, AT), AT);
    const leased = markClaimed(createMessage({ ...base, taskId: "t1", attemptId: "att-1" }, AT), AT);
    const expired = markClaimed(createMessage({ ...base, taskId: "t1", attemptId: "att-1" }, AT), AT - 120_000);

    const pending = pendingDeliveries([fresh, delivered, stale, dropped, leased, expired], "阿一", { taskId: "t1", attemptId: "att-1" }, AT);
    expect(pending.map((item) => item.id)).toEqual([fresh.id, expired.id]);
  });

  it("回执三态与未读计数", () => {
    const message = createMessage({ teamId: "t", from: CAPTAIN_KEY, to: "阿一", content: "开工" }, AT);
    expect(unreadCount([message], "阿一")).toBe(1);
    const read = markRead(markDelivered(message, AT), AT);
    expect(read.deliveredAt).toBe(AT);
    expect(read.readAt).toBe(AT);
    expect(unreadCount([read], "阿一")).toBe(0);
    expect(captainInbox([read], 5).length).toBe(0);
  });

  it("队长收件箱预览只取未丢消息", () => {
    const kept = createMessage({ teamId: "t", from: "阿一", to: CAPTAIN_KEY, content: "完成需求" }, AT);
    const gone = discard(createMessage({ teamId: "t", from: "阿二", to: CAPTAIN_KEY, content: "作废" }, AT), AT);
    expect(captainInbox([kept, gone], 5).map((item) => item.from)).toEqual(["阿一"]);
  });

  it("提示词注入受单条与总预算约束", () => {
    const long = createMessage({ teamId: "t", from: CAPTAIN_KEY, to: "阿一", content: "甲".repeat(3_000), taskId: "t1", attemptId: "att-1" }, AT);
    const prompt = formatMailboxPrompt("阿一", [long]);
    expect(prompt).toContain("收件人：阿一");
    expect(prompt).toContain("任务 t1");
    expect(prompt.length).toBeLessThanOrEqual(8_400);
  });

  it("空内容被拒绝", () => {
    expect(() => createMessage({ teamId: "t", from: CAPTAIN_KEY, to: "阿一", content: "   " }, AT)).toThrow(/不能为空/);
  });
});
