import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { RuntimeConfig } from "../config.ts";
import type { CapabilityPlugin, Provider } from "../capabilities/types.ts";
import { RuntimeError } from "../swarm/types.ts";

/**
 * 技能导入能力 "skill-import"：把 DeepSeek Harness 技能目录转成 CordiSwarm 技能文件。
 *
 * - DSH 布局：技能根目录下是 `<name>/SKILL.md` 目录包或 `<name>.md` 平铺文件；前置元信息
 *   必填 name（kebab-case）与 description，可选 whenToUse/metadata/disable-model-invocation/
 *   user-invocable。来源：deepseek-harness packages/skill/skill-filesystem/src/index.ts
 *   （discoverRoot 719-747、parseSkillFile 793-835）、packages/skill/skill/src/index.ts（SKILL_NAME 21）。
 * - 转换：name/description/tags 写入 CordiSwarm 前置元信息，其余字段整体保留到 `x-dsh:` 命名空间。
 * - 写盘：id 由 name 生成 slug，落到 cfg.skillsDir/<id>.md，与 plugins/skill.ts 同语义。
 */

/** 扫描结果条目：DSH 技能摘要 + 兼容性结论。 */
export interface SkillImportCandidate {
  /** CordiSwarm 技能 id（name 生成的 slug），也是目标文件名 */
  id: string;
  /** DSH 前置元信息 name */
  name: string;
  /** DSH 前置元信息 description */
  description: string;
  /** DSH 技能文件绝对路径 */
  sourcePath: string;
  bytes: number;
  /** 必填字段齐全、name 合法、前置元信息可解析 */
  compatible: boolean;
  /** 兼容性问题与保留说明，按发现顺序 */
  issues: string[];
}

/** 导入成功条目。 */
export interface ImportedSkill {
  id: string;
  name: string;
  sourcePath: string;
  /** 写入后的 CordiSwarm 技能文件绝对路径 */
  path: string;
}

/** 跳过条目：兼容性问题阻断导入。 */
export interface SkippedSkill {
  id: string;
  name: string;
  sourcePath: string;
  issues: string[];
}

/** 冲突条目：目标文件已存在且未 overwrite。 */
export interface ConflictSkill {
  id: string;
  name: string;
  sourcePath: string;
  path: string;
}

/** 导入结果：写入、跳过、冲突三组。 */
export interface ImportOutcome {
  imported: ImportedSkill[];
  skipped: SkippedSkill[];
  conflicts: ConflictSkill[];
}

/** 转换预览：DSH 原文与转换后的 CordiSwarm 文本。 */
export interface SkillImportPreview {
  before: string;
  after: string;
}

/** DSH 目录包内固定文件名 */
const DSH_SKILL_FILE = "SKILL.md";
/** DSH 技能名语法：packages/skill/skill/src/index.ts SKILL_NAME */
const DSH_SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** 前置元信息块：与 plugins/skill.ts 同一表达式，保证写回后可被 skill 插件读回 */
const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const SLUG_MAX = 64;
/** 未识别字段的命名空间键 */
const X_DSH = "x-dsh";

interface YamlLine {
  indent: number;
  text: string;
}

/** 一个已解析的 DSH 技能：摘要 + 正文 + 保留字段 + 阻断标记。 */
interface DshSkill {
  candidate: SkillImportCandidate;
  raw: string;
  content: string;
  tags: string[];
  unknown: Record<string, unknown>;
  blocking: boolean;
}

/** 技能 id：由 name 生成安全 slug；纯符号名无法生成时按无效输入拒绝。 */
function slugify(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX);
  if (slug === "") throw new RuntimeError("INVALID_INPUT", `技能名无法生成 id：${name}`);
  return slug;
}

/** 同语义 slug，不可生成时返回空串供调用方回退。 */
function safeSlug(value: string): string {
  try {
    return slugify(value);
  } catch {
    return "";
  }
}

/** id 兜底：名称与条目名都无法生成 slug 时，用码位十六进制表示。 */
function hexId(value: string): string {
  const hex = Array.from(value)
    .map((char) => (char.codePointAt(0) ?? 0).toString(16))
    .join("")
    .slice(0, 48);
  return `skill-${hex === "" ? "unnamed" : hex}`;
}

/** YAML 标量：普通字符直接写，含特殊字符时用双引号转义。 */
function yamlScalar(value: string): string {
  return /^[\w\u4e00-\u9fff][\w\u4e00-\u9fff .,()、，。：/+-]*$/.test(value) ? value : JSON.stringify(value);
}

/** 去引号：双引号走 JSON 反转义，单引号按 YAML 规则折叠。 */
function unquote(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return String(JSON.parse(value));
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

/** 前置元信息拆成非空行：记录缩进与去空白文本，跳过注释。 */
function yamlLines(source: string): YamlLine[] {
  const lines: YamlLine[] = [];
  for (const raw of source.split(/\r?\n/)) {
    if (raw.trim() === "" || /^\s*#/.test(raw)) continue;
    lines.push({ indent: raw.length - raw.trimStart().length, text: raw.trim() });
  }
  return lines;
}

/** 行内数组/映射的分片：按逗号切分，引号内的逗号不切。 */
function splitFlow(inner: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote = "";
  for (const char of inner) {
    if (quote !== "") {
      current += char;
      if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === ",") {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part !== "");
}

/** YAML 标量：引号、行内数组/映射、布尔、数字、纯文本。 */
function parseYamlScalar(value: string): unknown {
  const text = value.trim();
  if (text === "") return "";
  if (text.startsWith("[") && text.endsWith("]")) {
    return splitFlow(text.slice(1, -1)).map((item) => parseYamlScalar(item));
  }
  if (text.startsWith("{") && text.endsWith("}")) {
    const map: Record<string, unknown> = {};
    for (const part of splitFlow(text.slice(1, -1))) {
      const colon = part.indexOf(":");
      if (colon <= 0) continue;
      map[unquote(part.slice(0, colon))] = parseYamlScalar(part.slice(colon + 1));
    }
    return map;
  }
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return unquote(text);
  }
  switch (text.toLowerCase()) {
    case "true":
    case "yes":
    case "on":
      return true;
    case "false":
    case "no":
    case "off":
      return false;
    case "null":
    case "~":
      return null;
    default:
      break;
  }
  if (/^-?\d+$/.test(text) || /^-?\d+\.\d+$/.test(text)) return Number(text);
  return text;
}

/** 块序列：`- 值` 与 `- 键: 值` 两种形态。 */
function parseYamlSequence(lines: YamlLine[], start: number, indent: number): { value: unknown[]; next: number } {
  const value: unknown[] = [];
  let index = start;
  while (index < lines.length && lines[index]!.indent === indent && /^-\s|^-$/.test(lines[index]!.text)) {
    const text = lines[index]!.text.replace(/^-\s*/, "");
    index += 1;
    if (text === "") {
      const next = lines[index];
      if (next !== undefined && next.indent > indent) {
        const parsed = /^-\s|^-$/.test(next.text)
          ? parseYamlSequence(lines, index, next.indent)
          : parseYamlMapping(lines, index, next.indent);
        value.push(parsed.value);
        index = parsed.next;
      } else {
        value.push("");
      }
      continue;
    }
    if (/^[^:\s][^:]*:(\s|$)/.test(text)) {
      value.push(parseYamlMapping([{ indent: 0, text }], 0, 0).value);
      continue;
    }
    value.push(parseYamlScalar(text));
  }
  return { value, next: index };
}

/** 缩进映射：`键: 值`、`键:` 下的嵌套映射/序列、块标量。 */
function parseYamlMapping(lines: YamlLine[], start: number, indent: number): { value: Record<string, unknown>; next: number } {
  const value: Record<string, unknown> = {};
  let index = start;
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.indent !== indent || /^-\s|^-$/.test(line.text)) break;
    const colon = line.text.indexOf(":");
    if (colon <= 0) throw new Error(`前置元信息行不是键值：${line.text}`);
    const key = unquote(line.text.slice(0, colon));
    const inline = line.text.slice(colon + 1).trim();
    index += 1;
    if (inline === "") {
      const next = lines[index];
      if (next !== undefined && next.indent > indent) {
        const parsed = /^-\s|^-$/.test(next.text)
          ? parseYamlSequence(lines, index, next.indent)
          : parseYamlMapping(lines, index, next.indent);
        value[key] = parsed.value;
        index = parsed.next;
      } else {
        value[key] = "";
      }
      continue;
    }
    if (/^[|>][-+]?\d*$/.test(inline)) {
      const collected: string[] = [];
      while (index < lines.length && lines[index]!.indent > indent) {
        collected.push(lines[index]!.text);
        index += 1;
      }
      value[key] = collected.join(inline.startsWith(">") ? " " : "\n");
      continue;
    }
    value[key] = parseYamlScalar(inline);
  }
  return { value, next: index };
}

/** 读取一个 DSH 技能文件：解析前置元信息并把未识别字段收集到 unknown。 */
function readDshSkill(absolutePath: string, idHint: string): DshSkill {
  const raw = readFileSync(absolutePath, "utf8");
  const bytes = statSync(absolutePath).size;
  const issues: string[] = [];
  const unknown: Record<string, unknown> = {};
  let blocking = false;
  let data: Record<string, unknown> = {};
  const match = FRONT_MATTER.exec(raw);
  if (match === null) {
    issues.push("缺少 YAML 前置元信息");
    blocking = true;
  } else {
    try {
      data = parseYamlMapping(yamlLines(match[1] ?? ""), 0, 0).value;
    } catch (error) {
      issues.push(`前置元信息解析失败：${error instanceof Error ? error.message : String(error)}`);
      blocking = true;
    }
  }

  const nameRaw = data["name"];
  const descriptionRaw = data["description"];
  const name = typeof nameRaw === "string" ? nameRaw.trim() : "";
  const description = typeof descriptionRaw === "string" ? descriptionRaw.trim() : "";
  if (name === "") {
    issues.push(nameRaw === undefined ? "缺少必填字段 name" : "name 必须是非空字符串");
    blocking = true;
  } else if (!DSH_SKILL_NAME.test(name)) {
    issues.push(`name 不符合 DSH 技能名规范：${name}`);
    blocking = true;
  }
  if (description === "") {
    issues.push(descriptionRaw === undefined ? "缺少必填字段 description" : "description 必须是非空字符串");
    blocking = true;
  }

  let tags: string[] = [];
  let tagsMapped = false;
  const tagsRaw = data["tags"];
  if (Array.isArray(tagsRaw) || typeof tagsRaw === "string") {
    const items = Array.isArray(tagsRaw) ? tagsRaw : tagsRaw.split(",");
    if (items.every((item) => typeof item === "string")) {
      tags = [...new Set((items as string[]).map((item) => item.trim()).filter((item) => item !== ""))];
      tagsMapped = true;
    } else {
      issues.push("tags 含非字符串项，未映射为技能标签");
    }
  } else if (tagsRaw !== undefined) {
    issues.push("tags 不是字符串数组，未映射为技能标签");
  }

  for (const [key, value] of Object.entries(data)) {
    if (key === "name" || key === "description") continue;
    if (key === "tags" && tagsMapped) continue;
    unknown[key] = value;
  }
  const preserved = Object.keys(unknown);
  if (preserved.length > 0) issues.push(`未识别字段保留到 ${X_DSH}：${preserved.join("、")}`);

  const id = safeSlug(name) || safeSlug(idHint) || hexId(idHint === "" ? name : idHint);
  const content = match === null ? raw.trim() : raw.slice(match[0].length).replace(/^\r?\n/, "").trim();

  return {
    candidate: { id, name, description, sourcePath: absolutePath, bytes, compatible: !blocking, issues },
    raw,
    content,
    tags,
    unknown,
    blocking,
  };
}

/** 序列化 CordiSwarm 技能文件：skill 插件同款前置元信息 + `x-dsh` 命名空间 + 空行 + 正文。 */
function serializeImported(skill: DshSkill): string {
  const tags = `[${skill.tags.map((tag) => yamlScalar(tag)).join(", ")}]`;
  const preserved = Object.keys(skill.unknown).length > 0 ? `\n${X_DSH}: ${JSON.stringify(skill.unknown)}` : "";
  return `---\nname: ${yamlScalar(skill.candidate.name)}\ndescription: ${yamlScalar(skill.candidate.description)}\ntags: ${tags}${preserved}\n---\n\n${skill.content}`;
}

/** 扫描一个 DSH 技能根目录：目录包取 SKILL.md，平铺取 .md 文件。 */
function scanDshDir(dir: string): DshSkill[] {
  const found: DshSkill[] = [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const file = path.join(full, DSH_SKILL_FILE);
      if (!existsSync(file) || !statSync(file).isFile()) continue;
      found.push(readDshSkill(file, entry.name));
      continue;
    }
    if (!entry.name.endsWith(".md") || !statSync(full).isFile()) continue;
    found.push(readDshSkill(full, path.basename(entry.name, ".md")));
  }
  return found.sort((a, b) => a.candidate.id.localeCompare(b.candidate.id));
}

/** 参数对象：非对象按无效输入拒绝。 */
function requireObject(value: unknown, message: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new RuntimeError("INVALID_INPUT", message);
  }
  return value as Record<string, unknown>;
}

/** dir 参数：必须是非空字符串且指向已存在目录。 */
function requireDir(value: unknown): string {
  const dir = typeof value === "string" ? value.trim() : "";
  if (dir === "") throw new RuntimeError("INVALID_INPUT", "skill.import 需要 dir（DSH 技能目录）");
  const absolute = path.resolve(dir);
  if (!existsSync(absolute)) throw new RuntimeError("NOT_FOUND", `DSH 技能目录不存在：${absolute}`);
  if (!statSync(absolute).isDirectory()) throw new RuntimeError("INVALID_INPUT", `DSH 技能目录不是目录：${absolute}`);
  return absolute;
}

/** ids 参数：字符串数组，去重保序；缺省表示全部技能。 */
function requireIds(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new RuntimeError("INVALID_INPUT", "skill.import.import 的 ids 必须是字符串数组");
  }
  return [...new Set((value as string[]).map((item) => item.trim()).filter((item) => item !== ""))];
}

/** 按 id 选出目标技能；ids 缺省时取全部扫描结果。 */
function selectSkills(dir: string, ids: string[] | undefined): DshSkill[] {
  const scanned = scanDshDir(dir);
  if (ids === undefined) return scanned;
  const byId = new Map(scanned.map((skill) => [skill.candidate.id, skill]));
  return ids.map((id) => {
    const hit = byId.get(id);
    if (hit === undefined) throw new RuntimeError("NOT_FOUND", `技能未找到：${id}`);
    return hit;
  });
}

/**
 * 技能导入能力 "skill-import"：扫描、转换预览与导入 DSH 技能目录。
 *
 * - scan 只读 DSH 目录，返回 id/name/description/sourcePath/bytes/compatible/issues。
 * - preview 返回转换前后文本，不写盘。
 * - import 把技能写入 cfg.skillsDir/<id>.md；同名已存在且未 overwrite 计入 conflicts。
 */
export function createSkillImportPlugin(cfg: RuntimeConfig): CapabilityPlugin {
  const skillsDir = path.resolve(cfg.skillsDir);

  /** 导入：兼容的写盘，坏样本进 skipped，同名未覆盖进 conflicts。 */
  const runImport = (request: Record<string, unknown>): ImportOutcome => {
    const dir = requireDir(request.dir);
    const ids = requireIds(request.ids);
    const overwrite = request.overwrite === true;
    const imported: ImportedSkill[] = [];
    const skipped: SkippedSkill[] = [];
    const conflicts: ConflictSkill[] = [];
    for (const skill of selectSkills(dir, ids)) {
      const { id, name, sourcePath } = skill.candidate;
      if (skill.blocking) {
        skipped.push({ id, name, sourcePath, issues: [...skill.candidate.issues] });
        continue;
      }
      const target = path.join(skillsDir, `${id}.md`);
      if (existsSync(target) && !overwrite) {
        conflicts.push({ id, name, sourcePath, path: target });
        continue;
      }
      mkdirSync(skillsDir, { recursive: true });
      writeFileSync(target, serializeImported(skill), "utf8");
      imported.push({ id, name, sourcePath, path: target });
    }
    return { imported, skipped, conflicts };
  };

  const provider: Provider = {
    /** 扫描 DSH 技能目录：返回摘要与兼容性问题，不写任何文件。 */
    scan: (...params: unknown[]): { skills: SkillImportCandidate[] } => {
      const request = requireObject(params[0], "skill.import.scan 需要参数对象 { dir }");
      const dir = requireDir(request.dir);
      return { skills: scanDshDir(dir).map((skill) => skill.candidate) };
    },

    /** 转换预览：before 为 DSH 原文，after 为将写入的 CordiSwarm 文本。 */
    preview: (...params: unknown[]): SkillImportPreview => {
      const request = requireObject(params[0], "skill.import.preview 需要参数对象 { dir, id }");
      const dir = requireDir(request.dir);
      const id = typeof request.id === "string" ? request.id.trim() : "";
      if (id === "") throw new RuntimeError("INVALID_INPUT", "skill.import.preview 需要 id");
      const hit = scanDshDir(dir).find((skill) => skill.candidate.id === id);
      if (hit === undefined) throw new RuntimeError("NOT_FOUND", `技能未找到：${id}`);
      return { before: hit.raw, after: serializeImported(hit) };
    },

    /** 导入：把 DSH 技能写入 cfg.skillsDir，返回写入/跳过/冲突三组结果。 */
    import: (...params: unknown[]): ImportOutcome => {
      const request = requireObject(params[0], "skill.import.import 需要参数对象 { dir, ids?, overwrite? }");
      return runImport(request);
    },
  };

  return {
    name: "skill-import",
    def: {
      service: "skill.import",
      methods: ["scan", "import", "preview"],
      description: "导入 DSH 技能：扫描、预览、转换写入技能目录",
    },
    provider,
  };
}

export default createSkillImportPlugin;
