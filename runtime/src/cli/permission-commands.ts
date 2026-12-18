import type { CliContext } from "./cli-context.ts";

/** permission 子命令：读取与调整会话沙箱模式、审批策略。 */
export async function runPermissionCommand(ctx: CliContext): Promise<number> {
  const action = ctx.positional[1];
  const sessionId = ctx.positional[2];

  if (action === "get") {
    if (!sessionId) return ctx.usage("用法：cordiswarm permission get <sessionId> [--json]");
    const reply = await ctx.client.call("permission.get", { sessionId });
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    const policy = reply.result as
      | { sandbox?: string; approval?: string; presets?: Array<{ id?: string; label?: string; description?: string }> }
      | undefined;
    console.log("沙箱 " + (policy?.sandbox ?? "") + "，审批 " + (policy?.approval ?? ""));
    for (const preset of policy?.presets ?? []) {
      console.log(["预设 " + (preset.id ?? ""), preset.label, preset.description].map((item) => String(item ?? "")).join("\t"));
    }
    return 0;
  }

  if (action === "set") {
    const sandbox = ctx.flag("--sandbox");
    const approval = ctx.flag("--approval");
    if (!sessionId || (sandbox === undefined && approval === undefined)) {
      return ctx.usage("用法：cordiswarm permission set <sessionId> --sandbox <mode> | --approval <policy> [--json]");
    }
    const reply = await ctx.client.call("permission.set", {
      sessionId,
      ...(sandbox === undefined ? {} : { sandbox }),
      ...(approval === undefined ? {} : { approval }),
    });
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    const permission = (reply.result as { permission?: { sandbox?: string; approval?: string } } | undefined)?.permission;
    console.log("沙箱 " + (permission?.sandbox ?? "") + "，审批 " + (permission?.approval ?? ""));
    return 0;
  }

  return ctx.usage("用法：cordiswarm permission get|set [--json]");
}
