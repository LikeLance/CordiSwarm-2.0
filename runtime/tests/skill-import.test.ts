/** 技能导入能力：DSH 技能目录的 scan/preview/import 与导入结果在 skill.registry 中的可读性。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveWithin } from "../src/shared/path-containment.ts";
import { loadConfig } from "../src/config.ts";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { Kernel } from "../src/kernel.ts";
import { createSkillPlugin, type Skill, type SkillSummary } from "../src/plugins/skill.ts";
import {
  createSkillImportPlugin,
  type ImportOutcome,
  type SkillImportCandidate,
  type SkillImportPreview,
} from "../src/plugins/skill-import.ts";
import { RuntimeError } from "../src/swarm/types.ts";

/** 断言调用以 RuntimeError 失败，并返回该错误以核对错误码。 */
async function expectRuntimeError(call: () => Promise<unknown>, code: string): Promise<RuntimeError> {
  let caught: unknown = null;
  await call().then(
    () => {
      caught = null;
    },
    (error: unknown) => {
      caught = error;
    },
  );
  expect(caught, "应抛出 RuntimeError").toBeInstanceOf(RuntimeError);
  const failure = caught as RuntimeError;
  expect(failure.code).toBe(code);
  return failure;
}

/** 写一个 DSH 技能文件（目录包或平铺），返回绝对路径。 */
function writeDshSkill(root: string, relative: string, text: string): string {
  const file = resolveWithin(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, "utf8");
  return file;
}

const DOC_SKILL = [
  "---",
  "name: dsh-doc",
  "description: 编写与审计 DSH 文档",
  "whenToUse: 需要改文档时",
  "metadata:",
  "  kind: process",
  "  level: 2",
  "---",
  "",
  "# 文档标准",
  "",
  "先核对执行过的门禁。",
  "",
].join("\n");

const TRANSLATE_SKILL = [
  "---",
  "name: dsh-translate-docs",
  'description: "翻译 DSH 文档: 双语行对齐"',
  "tags: [文档, 翻译]",
  "disable-model-invocation: true",
  "user-invocable: false",
  "---",
  "",
  "按行对齐翻译。",
  "",
].join("\n");

const BROKEN_SKILL = ["---", "name: broken-skill", "---", "", "缺少说明。", ""].join("\n");

const PLAIN_FILE = "没有前置元信息。\n";

describe("技能导入插件服务", () => {
  let dir: string;
  let skillsDir: string;
  let dshDir: string;
  let kernel: Kernel;
  let registry: CapabilityRegistry;

  const call = <T>(method: string, params: unknown[] = []): Promise<T> =>
    registry.call(method, params) as Promise<T>;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-skill-import-"));
    skillsDir = path.join(dir, "skills");
    dshDir = path.join(dir, "dsh-skills");
    writeDshSkill(dshDir, "dsh-doc/SKILL.md", DOC_SKILL);
    writeDshSkill(dshDir, "dsh-translate-docs.md", TRANSLATE_SKILL);
    writeDshSkill(dshDir, "broken-skill/SKILL.md", BROKEN_SKILL);
    writeDshSkill(dshDir, "no-front-matter.md", PLAIN_FILE);
    mkdirSync(path.join(dshDir, "notes"), { recursive: true });
    writeFileSync(path.join(dshDir, "readme.txt"), "不是技能。\n", "utf8");

    kernel = new Kernel();
    registry = new CapabilityRegistry();
    const cfg = loadConfig({ storeDir: path.join(dir, "store"), skillsDir });
    registry.register(createSkillPlugin(cfg));
    registry.register(createSkillImportPlugin(cfg));
    await registry.mount("skill", kernel.ctx);
    await registry.mount("skill-import", kernel.ctx);
  });

  afterEach(() => {
    kernel.ctx.dispose();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("登记为 skill-import / skill.import 服务", () => {
    const described = registry.describe().find((item) => item.name === "skill-import");
    expect(described?.def.service).toBe("skill.import");
    expect(described?.def.methods).toEqual(["scan", "import", "preview"]);
    expect(registry.isMounted("skill-import")).toBe(true);
  });

  it("scan 真实列出 DSH 技能与兼容性问题，且不写盘", async () => {
    const { skills } = await call<{ skills: SkillImportCandidate[] }>("skill.import.scan", [{ dir: dshDir }]);
    expect(skills.map((item) => item.id)).toEqual([
      "broken-skill",
      "dsh-doc",
      "dsh-translate-docs",
      "no-front-matter",
    ]);

    const doc = skills[1]!;
    expect(doc.name).toBe("dsh-doc");
    expect(doc.description).toBe("编写与审计 DSH 文档");
    expect(doc.sourcePath).toBe(path.join(dshDir, "dsh-doc", "SKILL.md"));
    expect(doc.bytes).toBe(Buffer.byteLength(DOC_SKILL, "utf8"));
    expect(doc.compatible).toBe(true);
    expect(doc.issues.join("|")).toContain("whenToUse");
    expect(doc.issues.join("|")).toContain("metadata");
    expect(doc.issues.join("|")).toContain("x-dsh");

    const translate = skills[2]!;
    expect(translate.name).toBe("dsh-translate-docs");
    expect(translate.sourcePath).toBe(path.join(dshDir, "dsh-translate-docs.md"));
    expect(translate.compatible).toBe(true);
    expect(translate.issues.join("|")).toContain("disable-model-invocation");
    expect(translate.issues.join("|")).toContain("user-invocable");
    expect(translate.issues.join("|")).not.toContain("tags");

    const broken = skills[0]!;
    expect(broken.compatible).toBe(false);
    expect(broken.issues.join("|")).toContain("缺少必填字段 description");

    const plain = skills[3]!;
    expect(plain.compatible).toBe(false);
    expect(plain.issues.join("|")).toContain("缺少 YAML 前置元信息");
    expect(plain.issues.join("|")).toContain("缺少必填字段 name");

    expect(existsSync(skillsDir)).toBe(false);
  });

  it("scan 对空目录与不存在目录分别返回空列表与 NOT_FOUND", async () => {
    const emptyDir = path.join(dir, "empty-skills");
    mkdirSync(emptyDir);
    expect((await call<{ skills: SkillImportCandidate[] }>("skill.import.scan", [{ dir: emptyDir }])).skills).toEqual([]);
    await expectRuntimeError(() => call("skill.import.scan", [{ dir: path.join(dir, "absent") }]), "NOT_FOUND");
  });

  it("preview 给出转换前后文本，正文与保留字段都对得上", async () => {
    const preview = await call<SkillImportPreview>("skill.import.preview", [{ dir: dshDir, id: "dsh-doc" }]);
    expect(preview.before).toBe(DOC_SKILL);
    expect(preview.after.startsWith("---\nname: dsh-doc\ndescription: 编写与审计 DSH 文档\ntags: []\nx-dsh: {")).toBe(true);
    expect(preview.after).toContain('"whenToUse":"需要改文档时"');
    expect(preview.after).toContain('"metadata":{"kind":"process","level":2}');
    expect(preview.after.endsWith("---\n\n# 文档标准\n\n先核对执行过的门禁。")).toBe(true);

    const quoted = await call<SkillImportPreview>("skill.import.preview", [{ dir: dshDir, id: "dsh-translate-docs" }]);
    expect(quoted.before).toBe(TRANSLATE_SKILL);
    expect(quoted.after).toContain('description: "翻译 DSH 文档: 双语行对齐"');
    expect(quoted.after).toContain("tags: [文档, 翻译]");
    expect(quoted.after).toContain('"disable-model-invocation":true');
    expect(quoted.after).toContain('"user-invocable":false');

    expect(existsSync(skillsDir)).toBe(false);
  });

  it("import 写入技能目录，坏样本进 skipped，导入结果可被 skill.registry 读回", async () => {
    const outcome = await call<ImportOutcome>("skill.import.import", [{ dir: dshDir }]);
    expect(outcome.imported.map((item) => item.id)).toEqual(["dsh-doc", "dsh-translate-docs"]);
    expect(outcome.skipped.map((item) => item.id)).toEqual(["broken-skill", "no-front-matter"]);
    expect(outcome.skipped[0]!.issues.join("|")).toContain("缺少必填字段 description");
    expect(outcome.skipped[1]!.issues.join("|")).toContain("缺少 YAML 前置元信息");
    expect(outcome.conflicts).toEqual([]);

    const docFile = path.join(skillsDir, "dsh-doc.md");
    expect(outcome.imported[0]!.path).toBe(docFile);
    expect(outcome.imported[0]!.sourcePath).toBe(path.join(dshDir, "dsh-doc", "SKILL.md"));
    const raw = readFileSync(docFile, "utf8");
    expect(raw).toContain("\nx-dsh: {");
    expect(raw).toContain('"metadata":{"kind":"process","level":2}');
    expect(existsSync(path.join(skillsDir, "broken-skill.md"))).toBe(false);
    expect(existsSync(path.join(skillsDir, "no-front-matter.md"))).toBe(false);

    // DSH 源目录只读：导入不改动来源文件
    expect(readFileSync(path.join(dshDir, "dsh-doc", "SKILL.md"), "utf8")).toBe(DOC_SKILL);
    expect(readFileSync(path.join(dshDir, "dsh-translate-docs.md"), "utf8")).toBe(TRANSLATE_SKILL);

    const listed = await call<{ skills: SkillSummary[] }>("skill.registry.list");
    expect(listed.skills.map((item) => item.id)).toEqual(["dsh-doc", "dsh-translate-docs"]);
    expect(listed.skills[0]!.bytes).toBe(Buffer.byteLength(raw, "utf8"));

    const doc = await call<{ skill: Skill }>("skill.registry.read", ["dsh-doc"]);
    expect(doc.skill.name).toBe("dsh-doc");
    expect(doc.skill.description).toBe("编写与审计 DSH 文档");
    expect(doc.skill.tags).toEqual([]);
    expect(doc.skill.content).toBe("# 文档标准\n\n先核对执行过的门禁。");

    const translated = await call<{ skill: Skill }>("skill.registry.read", ["dsh-translate-docs"]);
    expect(translated.skill.name).toBe("dsh-translate-docs");
    expect(translated.skill.description).toBe("翻译 DSH 文档: 双语行对齐");
    expect(translated.skill.tags).toEqual(["文档", "翻译"]);
    expect(translated.skill.content).toBe("按行对齐翻译。");

    const matched = await call<{ skills: Array<{ id: string }> }>("skill.registry.match", ["文档标准"]);
    expect(matched.skills.map((item) => item.id)).toEqual(["dsh-doc"]);
  });

  it("同名技能未 overwrite 计入 conflicts 且不改盘，overwrite 时改写", async () => {
    mkdirSync(skillsDir, { recursive: true });
    const target = path.join(skillsDir, "dsh-doc.md");
    writeFileSync(target, "原地技能\n", "utf8");

    const first = await call<ImportOutcome>("skill.import.import", [{ dir: dshDir, ids: ["dsh-doc"] }]);
    expect(first.imported).toEqual([]);
    expect(first.skipped).toEqual([]);
    expect(first.conflicts.map((item) => item.id)).toEqual(["dsh-doc"]);
    expect(first.conflicts[0]!.path).toBe(target);
    expect(first.conflicts[0]!.sourcePath).toBe(path.join(dshDir, "dsh-doc", "SKILL.md"));
    expect(readFileSync(target, "utf8")).toBe("原地技能\n");

    const second = await call<ImportOutcome>("skill.import.import", [
      { dir: dshDir, ids: ["dsh-doc"], overwrite: true },
    ]);
    expect(second.imported.map((item) => item.id)).toEqual(["dsh-doc"]);
    expect(second.conflicts).toEqual([]);
    expect(readFileSync(target, "utf8")).toContain("先核对执行过的门禁。");
  });

  it("非法参数与不存在的技能按结构化错误拒绝", async () => {
    await expectRuntimeError(() => call("skill.import.scan", []), "INVALID_INPUT");
    await expectRuntimeError(() => call("skill.import.scan", ["目录"]), "INVALID_INPUT");
    await expectRuntimeError(() => call("skill.import.scan", [{ dir: "   " }]), "INVALID_INPUT");
    await expectRuntimeError(() => call("skill.import.scan", [{ dir: path.join(dshDir, "readme.txt") }]), "INVALID_INPUT");
    await expectRuntimeError(() => call("skill.import.preview", [{ dir: dshDir }]), "INVALID_INPUT");
    await expectRuntimeError(() => call("skill.import.preview", [{ dir: dshDir, id: "nope" }]), "NOT_FOUND");
    await expectRuntimeError(() => call("skill.import.import", [{ dir: dshDir, ids: ["nope"] }]), "NOT_FOUND");
    await expectRuntimeError(() => call("skill.import.import", [{ dir: dshDir, ids: "dsh-doc" }]), "INVALID_INPUT");
    await expectRuntimeError(() => call("skill.import.import", [{ dir: dshDir, ids: [7] }]), "INVALID_INPUT");
    expect(existsSync(skillsDir)).toBe(false);
  });
});
