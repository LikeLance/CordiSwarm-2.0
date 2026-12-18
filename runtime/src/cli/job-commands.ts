import { oneLine, type CliContext } from "./cli-context.ts";

/** job 子命令：作业列表、日志增量读取、终止与等待落定。 */
export async function runJobCommand(ctx: CliContext): Promise<number> {
  const action = ctx.positional[1];

  if (action === "list") {
    const status = ctx.flag("--status");
    const sessionId = ctx.flag("--session");
    const limit = ctx.numberFlag("--limit");
    const reply = await ctx.client.call("jobs.console.list", {
      ...(status === undefined ? {} : { status }),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(limit === undefined ? {} : { limit }),
    });
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    const jobs = (reply.result as { jobs?: Array<Record<string, unknown>> } | undefined)?.jobs ?? [];
    if (jobs.length === 0) console.log("没有作业");
    for (const job of jobs) {
      console.log([job.id, job.status, job.kind, job.startedAt, job.outputBytes, oneLine(job.label)].map((item) => String(item ?? "")).join("\t"));
    }
    console.log("共 " + jobs.length + " 个作业");
    return 0;
  }

  if (action === "read") {
    const jobId = ctx.positional[2];
    if (!jobId) return ctx.usage("用法：cordiswarm job read <jobId> [--offset N] [--limit N] [--json]");
    const offset = ctx.numberFlag("--offset");
    const limit = ctx.numberFlag("--limit");
    const reply = await ctx.client.call("jobs.console.read", {
      jobId,
      ...(offset === undefined ? {} : { offset }),
      ...(limit === undefined ? {} : { limit }),
    });
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    const page = reply.result as { content?: string; nextOffset?: number; hasMore?: boolean; bytes?: number } | undefined;
    const content = String(page?.content ?? "");
    if (content !== "") console.log(content.replace(/\r?\n$/, ""));
    console.log("已读至 " + (page?.nextOffset ?? 0) + "/" + (page?.bytes ?? 0) + " 字节" + (page?.hasMore === true ? "（还有更多）" : ""));
    return 0;
  }

  if (action === "kill") {
    const jobId = ctx.positional[2];
    if (!jobId) return ctx.usage("用法：cordiswarm job kill <jobId> [--json]");
    const reply = await ctx.client.call("jobs.console.kill", { jobId });
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    console.log((reply.result as { killed?: boolean } | undefined)?.killed === true ? "作业已终止" : "作业已落定，无需终止");
    return 0;
  }

  if (action === "wait") {
    const jobId = ctx.positional[2];
    if (!jobId) return ctx.usage("用法：cordiswarm job wait <jobId> [--timeout MS] [--json]");
    const timeoutMs = ctx.numberFlag("--timeout");
    const reply = await ctx.client.call("jobs.console.wait", {
      jobId,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    const waited = reply.result as { status?: string; timedOut?: boolean } | undefined;
    console.log("状态 " + (waited?.status ?? "") + (waited?.timedOut === true ? "（等待超时）" : ""));
    return 0;
  }

  return ctx.usage("用法：cordiswarm job list|read|kill|wait [--json]");
}
