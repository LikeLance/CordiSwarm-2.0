import { createCliContext, formatCliResult, type CliContext } from "./cli-context.ts";
import { renderSessionList, runSessionCommand } from "./session-commands.ts";
import { runSkillCommand } from "./skill-commands.ts";
import { runJobCommand } from "./job-commands.ts";
import { runPermissionCommand } from "./permission-commands.ts";
import { runPluginCommand } from "./plugin-commands.ts";
import { runMcpCommand } from "./mcp-commands.ts";
import { runBenchmarkCommand } from "./benchmark-commands.ts";

export { formatCliResult };

/** CLI：日常使用命令面，全部委托同一个 Runtime RPC。 */
export async function runAgentCli(argv: string[]): Promise<number> {
  const ctx: CliContext = createCliContext(argv);
  const { json, positional, client, flag, numberFlag, emit, fail, usage, requestId } = ctx;
  const follow = argv.includes("--follow");

  const group = positional[0];
  const action = positional[1];

  if (group === "agent" && action === "new") {
    const title = flag("--title");
    const reply = await client.call("agent.session.create", title === undefined ? {} : { title });
    if (!reply.ok) return fail(reply);
    emit(reply.result);
    return 0;
  }

  if (group === "agent" && action === "send") {
    const sessionId = positional[2];
    const text = flag("--text") ?? positional.slice(3).join(" ");
    if (!sessionId || !text) return usage("用法：cordiswarm agent send <sessionId> <text> [--json]");
    const reply = await client.call("agent.message.send", { sessionId, text, clientRequestId: requestId() });
    if (!reply.ok) return fail(reply);
    emit(reply.result);
    return 0;
  }

  if (group === "agent" && action === "list") {
    const reply = await client.call("agent.session.list", {
      ...(flag("--workspace") === undefined ? {} : { workspacePath: flag("--workspace") }),
      ...(flag("--query") === undefined ? {} : { query: flag("--query") }),
      ...(numberFlag("--limit") === undefined ? {} : { limit: numberFlag("--limit") }),
      ...(numberFlag("--offset") === undefined ? {} : { offset: numberFlag("--offset") }),
    });
    if (!reply.ok) return fail(reply);
    if (json) emit(reply.result);
    else renderSessionList(reply.result);
    return 0;
  }

  if (group === "agent" && action === "show") {
    const sessionId = positional[2];
    if (!sessionId) return usage("用法：cordiswarm agent show <sessionId> [--json]");
    const after = numberFlag("--after");
    const limit = numberFlag("--limit");
    const reply = await client.call("agent.session.get", {
      sessionId,
      ...(after === undefined ? {} : { afterMessageSequence: after }),
      ...(limit === undefined ? {} : { limit }),
    });
    if (!reply.ok) return fail(reply);
    emit(reply.result);
    return 0;
  }

  if (group === "agent" && (action === "approve" || action === "reject")) {
    const sessionId = positional[2];
    const approvalId = positional[3];
    if (!sessionId || !approvalId) return usage("用法：cordiswarm agent approve|reject <sessionId> <approvalId> --digest <digest> [--json]");
    const reply = await client.call("agent.approval.resolve", {
      sessionId,
      approvalId,
      actionDigest: flag("--digest") ?? "",
      decision: action === "approve" ? "approve" : "reject",
      clientRequestId: requestId(),
    });
    if (!reply.ok) return fail(reply);
    emit(reply.result);
    return 0;
  }

  if (group === "research" && (action === "plan" || action === "start")) {
    const teamId = positional[2];
    const planId = positional[3];
    const version = numberFlag("--version") ?? 1;
    if (!teamId || !planId) return usage("用法：cordiswarm research " + action + " <teamId> <planId> --version N [--json]");
    if (action === "plan") {
      const decision = argv.includes("--revise") ? "revise" : "approve";
      const feedback = flag("--feedback");
      const reply = await client.call("swarm.plan.review", {
        teamId,
        planId,
        version,
        decision,
        ...(feedback === undefined ? {} : { feedback }),
        clientRequestId: requestId(),
      });
      if (!reply.ok) return fail(reply);
      emit(reply.result);
      return 0;
    }
    const reply = await client.call("swarm.run.start", { teamId, planId, planVersion: version, clientRequestId: requestId() });
    if (!reply.ok) return fail(reply);
    emit(reply.result);
    return 0;
  }

  if (group === "research" && action === "status") {
    const runId = positional[2];
    if (!runId) return usage("用法：cordiswarm research status <runId> [--json]");
    const reply = await client.call("swarm.run.get", { runId });
    if (!reply.ok) return fail(reply);
    emit(reply.result);
    return 0;
  }

  if (group === "research" && (action === "pause" || action === "resume" || action === "stop")) {
    const runId = positional[2];
    const version = numberFlag("--version");
    if (!runId || version === undefined) return usage("用法：cordiswarm research " + action + " <runId> --version N [--json]");
    const reply = await client.call("swarm.run.control", {
      runId,
      action,
      expectedVersion: version,
      clientRequestId: requestId(),
    });
    if (!reply.ok) return fail(reply);
    emit(reply.result);
    return 0;
  }

  if (group === "research" && action === "events") {
    const runId = positional[2];
    const sessionId = flag("--session");
    if (!runId && !sessionId) return usage("用法：cordiswarm research events <runId> [--follow] [--json]");
    const after = numberFlag("--after");
    if (follow) {
      const controller = new AbortController();
      const onSignal = (): void => controller.abort();
      process.on("SIGINT", onSignal);
      const cursor = await client.follow({
        ...(runId ? { runId } : { sessionId: sessionId as string }),
        afterSequence: after ?? 0,
        signal: controller.signal,
        onEvent: (event) => {
          if (json) console.log(JSON.stringify(event));
          else console.log(String(event.sequence) + "\t" + event.type + "\t" + JSON.stringify(event.payload));
        },
      });
      process.removeListener("SIGINT", onSignal);
      if (json) console.log(JSON.stringify({ nextSequence: cursor }));
      return 0;
    }
    const limit = numberFlag("--limit");
    const reply = await client.call("swarm.run.events", {
      ...(runId ? { runId } : { sessionId }),
      ...(after === undefined ? {} : { afterSequence: after }),
      ...(limit === undefined ? {} : { limit }),
    });
    if (!reply.ok) return fail(reply);
    emit(reply.result);
    return 0;
  }

  if (group === "research" && action === "artifact") {
    const sessionId = positional[2];
    const artifactId = positional[3];
    if (!sessionId || !artifactId) return usage("用法：cordiswarm research artifact <sessionId> <artifactId> [--json]");
    const offset = numberFlag("--offset");
    const limit = numberFlag("--limit");
    const reply = await client.call("swarm.artifact.read", {
      sessionId,
      artifactId,
      ...(offset === undefined ? {} : { offset }),
      ...(limit === undefined ? {} : { limit }),
    });
    if (!reply.ok) return fail(reply);
    emit(reply.result);
    return 0;
  }

  if (group === "session") return await runSessionCommand(ctx);
  if (group === "skill") return await runSkillCommand(ctx);
  if (group === "job") return await runJobCommand(ctx);
  if (group === "permission") return await runPermissionCommand(ctx);
  if (group === "plugin") return await runPluginCommand(ctx);
  if (group === "mcp") return await runMcpCommand(ctx);
  if (group === "benchmark") return await runBenchmarkCommand(ctx);

  return usage(
    "未知命令。可用：agent new|send|list|show|approve|reject，research plan|start|status|pause|resume|stop|events|artifact，" +
      "session list|show|rename|archive|restore|search|cancel，skill list|read|match|create，job list|read|kill|wait，" +
      "permission get|set，plugin list|mount|unmount，mcp list|tools|call",
  );
}
