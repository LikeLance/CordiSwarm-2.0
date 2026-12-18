import { oneLine, type CliContext } from "./cli-context.ts";

/** MCP 工具调用结果的单块渲染：文本块直出，其余按 JSON 打印。 */
function renderContentBlock(block: unknown): void {
  if (typeof block === "string") {
    console.log(block);
    return;
  }
  if (block !== null && typeof block === "object" && typeof (block as { text?: unknown }).text === "string") {
    console.log((block as { text: string }).text);
    return;
  }
  console.log(JSON.stringify(block));
}

/** mcp 子命令：服务器清单、工具列举与工具调用。 */
export async function runMcpCommand(ctx: CliContext): Promise<number> {
  const action = ctx.positional[1];

  if (action === "list") {
    const reply = await ctx.client.call("mcp.list", {});
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    const servers = (reply.result as { servers?: Array<Record<string, unknown>> } | undefined)?.servers ?? [];
    if (servers.length === 0) console.log("没有配置 MCP 服务器");
    for (const server of servers) {
      console.log([server.id, server.transport, server.status, server.toolCount, oneLine(server.target)].map((item) => String(item ?? "")).join("\t"));
    }
    console.log("共 " + servers.length + " 个 MCP 服务器");
    return 0;
  }

  if (action === "tools") {
    const serverId = ctx.positional[2];
    const reply = await ctx.client.call("mcp.tools", serverId === undefined ? {} : { serverId });
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    const tools = (reply.result as { tools?: Array<Record<string, unknown>> } | undefined)?.tools ?? [];
    if (tools.length === 0) console.log("没有可用工具");
    for (const tool of tools) {
      console.log([tool.serverId, tool.name, oneLine(tool.description)].map((item) => String(item ?? "")).join("\t"));
    }
    console.log("共 " + tools.length + " 个工具");
    return 0;
  }

  if (action === "call") {
    const serverId = ctx.positional[2];
    const tool = ctx.positional[3];
    if (!serverId || !tool) {
      return ctx.usage("用法：cordiswarm mcp call <serverId> <tool> [--args JSON] [--json]");
    }
    const rawArgs = ctx.flag("--args");
    let args: unknown = {};
    if (rawArgs !== undefined) {
      try {
        args = JSON.parse(rawArgs) as unknown;
      } catch (error) {
        return ctx.usage("--args 必须是合法 JSON：" + (error instanceof Error ? error.message : String(error)));
      }
    }
    const reply = await ctx.client.call("mcp.call", { serverId, tool, arguments: args });
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    const blocks = (reply.result as { result?: unknown[] } | undefined)?.result ?? [];
    for (const block of blocks) renderContentBlock(block);
    return 0;
  }

  return ctx.usage("用法：cordiswarm mcp list|tools|call [--json]");
}
