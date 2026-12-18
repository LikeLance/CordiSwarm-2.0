import { oneLine, type CliContext } from "./cli-context.ts";

/** 标签旗标：逗号分隔，去空白并忽略空项。 */
function tagsFlag(ctx: CliContext): string[] | undefined {
  const raw = ctx.flag("--tags");
  if (raw === undefined) return undefined;
  const tags = raw.split(",").map((item) => item.trim()).filter((item) => item !== "");
  return tags.length === 0 ? undefined : tags;
}

/** skill 子命令：技能清单、正文读取、关键词匹配与新建。 */
export async function runSkillCommand(ctx: CliContext): Promise<number> {
  const action = ctx.positional[1];

  if (action === "list") {
    const reply = await ctx.client.call("skill.list", {});
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    const skills = (reply.result as { skills?: Array<Record<string, unknown>> } | undefined)?.skills ?? [];
    if (skills.length === 0) console.log("技能库为空");
    for (const skill of skills) {
      const tags = Array.isArray(skill.tags) ? (skill.tags as unknown[]).map(String).join(",") : "";
      console.log([skill.id, skill.name, tags, oneLine(skill.description)].map((item) => String(item ?? "")).join("\t"));
    }
    console.log("共 " + skills.length + " 个技能");
    return 0;
  }

  if (action === "read") {
    const skillId = ctx.positional[2];
    if (!skillId) return ctx.usage("用法：cordiswarm skill read <skillId> [--json]");
    const reply = await ctx.client.call("skill.read", { skillId });
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    const skill = (reply.result as { skill?: { id?: string; name?: string; description?: string; tags?: string[]; content?: string } } | undefined)?.skill;
    console.log((skill?.id ?? skillId) + "\t" + (skill?.name ?? ""));
    console.log("说明：" + (skill?.description ?? ""));
    console.log("标签：" + (skill?.tags ?? []).join(","));
    console.log(String(skill?.content ?? ""));
    return 0;
  }

  if (action === "match") {
    const query = ctx.positional[2] ?? ctx.flag("--query");
    if (!query) return ctx.usage("用法：cordiswarm skill match <query> [--limit N] [--json]");
    const limit = ctx.numberFlag("--limit");
    const reply = await ctx.client.call("skill.match", {
      query,
      ...(limit === undefined ? {} : { limit }),
    });
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    const hits = (reply.result as { skills?: Array<Record<string, unknown>> } | undefined)?.skills ?? [];
    if (hits.length === 0) console.log("没有匹配的技能");
    for (const hit of hits) {
      console.log([hit.id, hit.score, hit.name, oneLine(hit.excerpt)].map((item) => String(item ?? "")).join("\t"));
    }
    console.log("匹配 " + hits.length + " 个技能");
    return 0;
  }

  if (action === "create") {
    const name = ctx.positional[2];
    const content = ctx.flag("--content");
    if (!name || content === undefined) {
      return ctx.usage("用法：cordiswarm skill create <name> --content <正文> [--description <说明>] [--tags a,b] [--json]");
    }
    const tags = tagsFlag(ctx);
    const reply = await ctx.client.call("skill.create", {
      name,
      description: ctx.flag("--description") ?? "",
      content,
      ...(tags === undefined ? {} : { tags }),
    });
    if (!reply.ok) return ctx.fail(reply);
    if (ctx.json) {
      ctx.emit(reply.result);
      return 0;
    }
    const skill = (reply.result as { skill?: { id?: string } } | undefined)?.skill;
    console.log("已创建技能 " + (skill?.id ?? name));
    return 0;
  }

  return ctx.usage("用法：cordiswarm skill list|read|match|create [--json]");
}
