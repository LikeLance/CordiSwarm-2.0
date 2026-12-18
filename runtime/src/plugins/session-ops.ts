import type { RuntimeConfig } from "../config.ts";
import type { CapabilityPlugin } from "../capabilities/types.ts";
import { SwarmStore } from "../swarm/store.ts";
import { RuntimeError, shortId } from "../swarm/types.ts";
import type { Session } from "../swarm/types.ts";

/** 内容搜索片段：命中位置前后各取 60 字。 */
const SNIPPET_RADIUS = 60;
/** 单次读取会话消息的上限。 */
const MAX_MESSAGES = 1_000_000;
const ARCHIVED_LIMIT_DEFAULT = 50;
const ARCHIVED_LIMIT_MAX = 200;
const SEARCH_LIMIT_DEFAULT = 20;
const SEARCH_LIMIT_MAX = 100;

/** 列表条数归一化：缺失或非法取默认值，并按上限截断。 */
function positiveLimit(value: unknown, fallback: number, max: number): number {
  const parsed = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(1, Math.min(parsed, max));
}

/** 命中片段：命中词前后各 60 字，折叠空白并在截断处补省略号。 */
function snippetAround(content: string, index: number, length: number): string {
  const start = Math.max(0, index - SNIPPET_RADIUS);
  const end = Math.min(content.length, index + length + SNIPPET_RADIUS);
  const text = content.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${text}${end < content.length ? "…" : ""}`;
}

/**
 * 会话行操作能力 "session-ops"：重命名、分支、归档、恢复与内容搜索。
 *
 * 数据只来自运行时 store：会话索引持有归档状态，会话日志持有标题与消息。
 */
export function createSessionOpsPlugin(cfg: RuntimeConfig): CapabilityPlugin {
  const store = new SwarmStore(cfg.storeDir);

  const requireSession = (sessionId: unknown): Session => {
    if (typeof sessionId !== "string" || sessionId.trim() === "") {
      throw new RuntimeError("INVALID_INPUT", "session.ops 需要 sessionId");
    }
    const session = store.readSession(sessionId);
    if (!session) throw new RuntimeError("NOT_FOUND", `会话不存在：${sessionId}`);
    return session;
  };

  /** 已归档会话的标识集合。 */
  const archivedIds = (): Set<string> =>
    new Set(store.readSessions().filter((session) => session.archivedAt).map((session) => session.id));

  const provider: Record<string, (...params: unknown[]) => unknown> = {
    /** 重命名会话：标题去空白后写入索引与会话日志。 */
    rename: (...params: unknown[]) => {
      const session = requireSession(params[0]);
      const title = typeof params[1] === "string" ? params[1].trim() : "";
      if (title === "") throw new RuntimeError("INVALID_INPUT", "session.ops.rename 需要非空 title");
      const updated: Session = { ...session, title, updatedAt: new Date().toISOString() };
      store.upsertSession(updated);
      store.appendSessionTitle(updated.id, title);
      return { session: updated };
    },

    /** 分支会话：复制到指定消息为止的消息，标题追加「副本」。 */
    fork: (...params: unknown[]) => {
      const session = requireSession(params[0]);
      const messages = store.readMessages(session.id, { limit: MAX_MESSAGES }).messages;
      const messageId = typeof params[1] === "string" ? params[1].trim() : "";
      let count = messages.length;
      if (messageId !== "") {
        const index = messages.findIndex((message) => message.id === messageId);
        if (index < 0) throw new RuntimeError("NOT_FOUND", `消息不存在：${messageId}`);
        count = index + 1;
      }
      const now = new Date().toISOString();
      const forked: Session = {
        id: shortId("sess"),
        mode: session.mode,
        title: `${session.title} 副本`,
        createdAt: now,
        updatedAt: now,
        processedMessageSequence: 0,
        ...(session.presetId === undefined ? {} : { presetId: session.presetId }),
        ...(session.accessMode === undefined ? {} : { accessMode: session.accessMode }),
        ...(session.sandbox === undefined ? {} : { sandbox: session.sandbox }),
        ...(session.approval === undefined ? {} : { approval: session.approval }),
        ...(session.workspaceId === undefined ? {} : { workspaceId: session.workspaceId }),
        ...(session.workspacePath === undefined ? {} : { workspacePath: session.workspacePath }),
      };
      store.upsertSession(forked);
      for (const message of messages.slice(0, count)) {
        store.appendMessage({
          id: shortId("msg"),
          sessionId: forked.id,
          kind: message.kind,
          content: message.content,
          receivedAt: message.receivedAt,
          ...(message.attachments === undefined ? {} : { attachments: message.attachments }),
          ...(message.appliedIntentVersion === undefined
            ? {}
            : { appliedIntentVersion: message.appliedIntentVersion }),
        });
      }
      return { session: forked, messageCount: count };
    },

    /** 归档会话：只写入 archivedAt。 */
    archive: (...params: unknown[]) => {
      const session = requireSession(params[0]);
      const updated: Session = { ...session, archivedAt: new Date().toISOString() };
      store.upsertSession(updated);
      return { session: updated };
    },

    /** 恢复会话：清除 archivedAt。 */
    restore: (...params: unknown[]) => {
      const session = requireSession(params[0]);
      const updated: Session = { ...session };
      delete updated.archivedAt;
      store.upsertSession(updated);
      return { session: updated };
    },

    /** 已归档会话摘要：按更新时间倒序。 */
    archived: (...params: unknown[]) => {
      const limit = positiveLimit(params[0], ARCHIVED_LIMIT_DEFAULT, ARCHIVED_LIMIT_MAX);
      const ids = archivedIds();
      return { sessions: store.listSessionLogs().filter((item) => ids.has(item.id)).slice(0, limit) };
    },

    /** 内容搜索：标题命中返回空片段，消息命中返回命中处前后各 60 字。 */
    search: (...params: unknown[]) => {
      const query = typeof params[0] === "string" ? params[0].trim() : "";
      if (query === "") throw new RuntimeError("INVALID_INPUT", "session.ops.search 需要非空 query");
      const limit = positiveLimit(params[1], SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX);
      const needle = query.toLowerCase();
      const ids = archivedIds();
      const items: Array<{ sessionId: string; teamId?: string; title: string; snippet: string; updatedAt: string }> = [];
      for (const summary of store.listSessionLogs()) {
        if (ids.has(summary.id)) continue;
        if (summary.title.toLowerCase().includes(needle) || (summary.teamId ?? "").toLowerCase().includes(needle)) {
          items.push({ sessionId: summary.id, ...(summary.teamId ? { teamId: summary.teamId } : {}), title: summary.title, snippet: "", updatedAt: summary.updatedAt });
          continue;
        }
        const hit = store
          .readMessages(summary.id, { limit: MAX_MESSAGES })
          .messages.find((message) => message.content.toLowerCase().includes(needle));
        if (!hit) continue;
        items.push({
          sessionId: summary.id,
          ...(summary.teamId ? { teamId: summary.teamId } : {}),
          title: summary.title,
          snippet: snippetAround(hit.content, hit.content.toLowerCase().indexOf(needle), needle.length),
          updatedAt: summary.updatedAt,
        });
      }
      return { items: items.slice(0, limit), hasMore: items.length > limit };
    },
  };

  return {
    name: "session-ops",
    def: {
      service: "session.ops",
      methods: ["rename", "fork", "archive", "restore", "archived", "search"],
      description: "会话行操作：重命名、分支、归档、恢复与内容搜索",
    },
    panel: {
      title: "会话操作",
      description: "会话重命名、分支、归档与内容搜索",
      kind: "summary",
      source: "session.ops.archived",
    },
    provider,
  };
}
