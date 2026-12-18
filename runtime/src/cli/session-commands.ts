import { oneLine, type CliContext } from "./cli-context.ts";

/** 会话列表的人读渲染：agent list 与 session list 共用同一格式。 */
export function renderSessionList(result: unknown): void {
  const listed = result as { sessions?: Array<Record<string, unknown>>; total?: number } | undefined;
  const sessions = listed?.sessions ?? [];
  if (sessions.length === 0) console.log("没有历史会话");
  for (const session of sessions) {
    const preview = (session.lastMessage as { preview?: string } | null)?.preview ?? "";
    console.log(
      [session.id, session.updatedAt, session.title, session.workspacePath ?? "-", preview]
        .map((item) => String(item ?? ""))
        .join("\t"),
    );
  }
  console.log("共 " + (listed?.total ?? sessions.length) + " 个会话");
}

/** session 子命令：会话列表、详情、重命名、归档、恢复、搜索与取消。 */
export async function runSessionCommand(ctx: CliContext): Promise<number> {
  const action = ctx.positional[1];

  if (action === "list") {
    const workspace = ctx.flag("--workspace");
    const query = ctx.flag("--query");
    const limit = ctx.numberFlag("--limit");
    const offset = ctx.numberFlag("--offset");
    const reply = await ctx.client.call("agent.session.list", {
      ...(workspace === undefined ? {} : { workspaceId: workspace }),
      ...(query === undefined ? {} : { query }),
      ...(limit === undefined ? {} : { limit }),
      ...(offset === undefined ? {} : { offset }),
    });
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    renderSessionList(reply.result);
    return 0;
  }

  if (action === "show") {
    const sessionId = ctx.positional[2];
    if (!sessionId) return ctx.usage("用法：cordiswarm session show <sessionId> [--after N] [--limit N] [--json]");
    const after = ctx.numberFlag("--after");
    const limit = ctx.numberFlag("--limit");
    const reply = await ctx.client.call("agent.session.get", {
      sessionId,
      ...(after === undefined ? {} : { afterMessageSequence: after }),
      ...(limit === undefined ? {} : { limit }),
    });
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    const view = reply.result as
      | {
          session?: { id?: string; title?: string; updatedAt?: string; workspacePath?: string };
          messages?: Array<{ sequence?: number; kind?: string; content?: string }>;
          lastSequence?: number;
        }
      | undefined;
    const session = view?.session ?? {};
    console.log([session.id, session.title, session.updatedAt, session.workspacePath ?? "-"].map((item) => String(item ?? "")).join("\t"));
    const messages = view?.messages ?? [];
    for (const message of messages) {
      console.log([message.sequence, message.kind, oneLine(message.content)].map((item) => String(item ?? "")).join("\t"));
    }
    console.log("消息 " + messages.length + " 条，最后序列 " + (view?.lastSequence ?? 0));
    return 0;
  }

  if (action === "rename") {
    const sessionId = ctx.positional[2];
    const title = ctx.positional[3] ?? ctx.flag("--title");
    if (!sessionId || !title) return ctx.usage("用法：cordiswarm session rename <sessionId> <title> [--json]");
    const reply = await ctx.client.call("session.ops.rename", { sessionId, title });
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    const session = (reply.result as { session?: { id?: string; title?: string } } | undefined)?.session;
    console.log("已重命名 " + (session?.id ?? sessionId) + " → " + (session?.title ?? title));
    return 0;
  }

  if (action === "archive" || action === "restore") {
    const sessionId = ctx.positional[2];
    if (!sessionId) return ctx.usage("用法：cordiswarm session " + action + " <sessionId> [--json]");
    const reply = await ctx.client.call(action === "archive" ? "session.ops.archive" : "session.ops.restore", { sessionId });
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    const session = (reply.result as { session?: { id?: string } } | undefined)?.session;
    console.log((action === "archive" ? "已归档 " : "已恢复 ") + (session?.id ?? sessionId));
    return 0;
  }

  if (action === "search") {
    const query = ctx.positional[2] ?? ctx.flag("--query");
    if (!query) return ctx.usage("用法：cordiswarm session search <query> [--limit N] [--json]");
    const limit = ctx.numberFlag("--limit");
    const reply = await ctx.client.call("session.ops.search", {
      query,
      ...(limit === undefined ? {} : { limit }),
    });
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    const found = reply.result as
      | { items?: Array<{ sessionId?: string; title?: string; snippet?: string }>; hasMore?: boolean }
      | undefined;
    const items = found?.items ?? [];
    if (items.length === 0) console.log("没有命中");
    for (const item of items) {
      console.log([item.sessionId, item.title, oneLine(item.snippet)].map((entry) => String(entry ?? "")).join("\t"));
    }
    console.log("命中 " + items.length + " 条" + (found?.hasMore === true ? "（还有更多）" : ""));
    return 0;
  }

  if (action === "cancel") {
    const sessionId = ctx.positional[2];
    if (!sessionId) return ctx.usage("用法：cordiswarm session cancel <sessionId> [--json]");
    const reply = await ctx.client.call("agent.session.cancel", { sessionId });
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    const cancelled = (reply.result as { cancelled?: boolean } | undefined)?.cancelled === true;
    console.log(cancelled ? "已取消当前轮次" : "没有正在进行的轮次");
    return 0;
  }

  return ctx.usage("用法：cordiswarm session list|show|rename|archive|restore|search|cancel [--json]");
}
