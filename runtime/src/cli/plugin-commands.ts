import type { CliContext } from "./cli-context.ts";

/** 已挂载能力名列表：capability.list/mount/unmount 都返回该形状。 */
function mountedNames(result: unknown): string[] {
  return Array.isArray(result) ? result.map((item) => String(item)) : [];
}

/** plugin 子命令：能力清单与挂载/卸载。 */
export async function runPluginCommand(ctx: CliContext): Promise<number> {
  const action = ctx.positional[1];

  if (action === "list") {
    const reply = await ctx.client.call("capability.list", {});
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    const names = mountedNames(reply.result);
    if (names.length === 0) console.log("没有已挂载能力");
    for (const name of names) console.log(name);
    console.log("共 " + names.length + " 个已挂载能力");
    return 0;
  }

  if (action === "mount" || action === "unmount") {
    const name = ctx.positional[2];
    if (!name) return ctx.usage("用法：cordiswarm plugin " + action + " <name> [--json]");
    const reply = await ctx.client.call(action === "mount" ? "capability.mount" : "capability.unmount", { name });
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    console.log((action === "mount" ? "已挂载 " : "已卸载 ") + name);
    console.log("共 " + mountedNames(reply.result).length + " 个已挂载能力");
    return 0;
  }

  return ctx.usage("用法：cordiswarm plugin list|mount|unmount [--json]");
}
