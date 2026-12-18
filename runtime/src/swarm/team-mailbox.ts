/**
 * 团队成员邮箱（持久化投递 + 代际过滤）。
 *
 * 复刻 dsh-agent-teams 的邮箱语义：
 * - 消息先落库再投递，投递走租约（deliveryClaimedAt）避免重复唤醒；
 * - 只有进入接收方当前执行代际（taskId/attemptId）的消息才被投递，
 *   旧代际的指令不再唤醒成员，但仍保留审计；
 * - 丢弃的消息不唤醒任何人。
 */
import { RuntimeError, shortId } from "./types.ts";

/** 队长在邮箱里的固定身份。 */
export const CAPTAIN_KEY = "captain";
/** 崩溃的投递租约超过该时长后可被重新投递。 */
export const DELIVERY_LEASE_MS = 60_000;
/** 单条消息注入提示词的上限。 */
export const MESSAGE_CHARS = 1_500;
/** 一次注入提示词的消息总预算。 */
export const MESSAGES_TOTAL_CHARS = 8_000;
/** 收件箱预览的正文长度。 */
export const INBOX_PREVIEW_CHARS = 80;

/** 一条团队消息。 */
export interface BoardMessage {
  id: string;
  teamId: string;
  /** 发送方：captain 或成员名。 */
  from: string;
  to: string;
  content: string;
  ts: number;
  /** 指令所属任务与代际：只投递给匹配的当前代际。 */
  taskId?: string;
  attemptId?: string;
  /** 投递租约开始时间。 */
  deliveryClaimedAt?: number;
  /** 已被接收方的实时入口接收。 */
  deliveredAt?: number;
  /** 已被接收方消费。 */
  readAt?: number;
  /** 已作废：保留审计，不再唤醒。 */
  discardedAt?: number;
}

/** 接收方当前执行代际。 */
export interface MailGeneration {
  taskId?: string;
  attemptId?: string;
}

/** 新建一条消息（不落库，由调用方持久化）。 */
export function createMessage(
  input: { teamId: string; from: string; to: string; content: string; taskId?: string; attemptId?: string },
  now = Date.now(),
): BoardMessage {
  const content = input.content.trim();
  if (content === "") throw new RuntimeError("INVALID_INPUT", "消息内容不能为空");
  if (input.from.trim() === "" || input.to.trim() === "") throw new RuntimeError("INVALID_INPUT", "消息需要 from 与 to");
  return {
    id: shortId("msg"),
    teamId: input.teamId,
    from: input.from,
    to: input.to,
    content,
    ts: now,
    ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
  };
}

/**
 * 消息是否属于接收方的当前执行代际：
 * 未指定代际的历史消息恒为当前；指定了任务或代际的消息必须与之一致；已丢弃的都不是。
 */
export function isCurrentMail(message: BoardMessage, generation: MailGeneration): boolean {
  if (message.discardedAt !== undefined) return false;
  if (message.taskId !== undefined && message.taskId !== generation.taskId) return false;
  if (message.attemptId !== undefined && message.attemptId !== generation.attemptId) return false;
  return true;
}

/** 该接收方此刻可投递的消息：当前代际、未投递、且无有效租约。 */
export function pendingDeliveries(
  messages: readonly BoardMessage[],
  recipient: string,
  generation: MailGeneration,
  now = Date.now(),
): BoardMessage[] {
  return messages.filter((message) => {
    if (message.to !== recipient) return false;
    if (message.deliveredAt !== undefined) return false;
    if (!isCurrentMail(message, generation)) return false;
    if (message.deliveryClaimedAt !== undefined && now - message.deliveryClaimedAt < DELIVERY_LEASE_MS) return false;
    return true;
  });
}

/** 未读消息数（已丢失的不计）。 */
export function unreadCount(messages: readonly BoardMessage[], recipient: string): number {
  return messages.filter((message) => message.to === recipient && message.readAt === undefined && message.discardedAt === undefined).length;
}

/** 队长收件箱预览：最近的若干条未丢消息，正文按摘要截断，不回传原文。 */
export function captainInbox(messages: readonly BoardMessage[], limit = 5): BoardMessage[] {
  return messages
    .filter((message) => message.to === CAPTAIN_KEY && message.discardedAt === undefined)
    .slice(-limit)
    .map((message) => summarizeMessage(message));
}

/** 消息摘要：超长正文截断到预览长度。 */
export function summarizeMessage(message: BoardMessage): BoardMessage {
  const content = message.content.length > INBOX_PREVIEW_CHARS
    ? `${message.content.slice(0, INBOX_PREVIEW_CHARS)}…`
    : message.content;
  return content === message.content ? message : { ...message, content };
}

export function markClaimed(message: BoardMessage, now = Date.now()): BoardMessage {
  return { ...message, deliveryClaimedAt: now };
}

export function markDelivered(message: BoardMessage, now = Date.now()): BoardMessage {
  return { ...message, deliveredAt: now, deliveryClaimedAt: undefined };
}

export function markRead(message: BoardMessage, now = Date.now()): BoardMessage {
  return { ...message, readAt: now, deliveredAt: message.deliveredAt ?? now };
}

export function discard(message: BoardMessage, now = Date.now()): BoardMessage {
  return { ...message, discardedAt: now };
}

/** 把待投递消息格式化为注入提示词：逐条截断并受总预算约束。 */
export function formatMailboxPrompt(recipient: string, messages: readonly BoardMessage[]): string {
  const lines: string[] = [`收件人：${recipient}`];
  let used = 0;
  for (const message of messages) {
    if (used >= MESSAGES_TOTAL_CHARS) break;
    const text = message.content.length > MESSAGE_CHARS ? `${message.content.slice(0, MESSAGE_CHARS)}…` : message.content;
    const room = MESSAGES_TOTAL_CHARS - used;
    const clipped = text.length > room ? `${text.slice(0, room)}…` : text;
    used += clipped.length;
    const scope = message.taskId === undefined ? "" : `（任务 ${message.taskId}${message.attemptId === undefined ? "" : ` / 代际 ${message.attemptId}`}）`;
    lines.push(`- 来自 ${message.from}${scope}：${clipped}`);
  }
  return lines.join("\n");
}
