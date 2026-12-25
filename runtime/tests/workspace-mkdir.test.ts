import { mkdtempSync, existsSync, mkdirSync, rmSync, readFileSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSubdirectory, createWorkspace, importWorkspaceAttachments, listDirEntries, listWorkspaces, writeProjectCharter } from "../src/workspace/manager.ts";
import { loadConfig } from "../src/config.ts";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(path.join(os.homedir(), "ws-mkdir-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("添加工作区：新建文件夹", () => {
  it("在隔离根目录下创建文件夹并返回绝对路径", () => {
    const cfg = loadConfig({ storeDir: path.join(dir, "store"), jobWorkspaceRoot: dir });
    const created = createSubdirectory(dir, "new-lab", cfg);
    expect(created.path).toBe(path.join(dir, "new-lab"));
    expect(existsSync(created.path)).toBe(true);
    expect(listDirEntries(dir, 200, cfg).some((entry) => entry.name === "new-lab" && entry.kind === "dir")).toBe(true);
  });

  it("名称两端的空白会被去掉", () => {
    const cfg = loadConfig({ storeDir: path.join(dir, "store"), jobWorkspaceRoot: dir });
    const created = createSubdirectory(dir, "  spaced  ", cfg);
    expect(path.basename(created.path)).toBe("spaced");
  });

  it("同名目录已存在时报错且不覆盖", () => {
    const cfg = loadConfig({ storeDir: path.join(dir, "store"), jobWorkspaceRoot: dir });
    const first = createSubdirectory(dir, "dup", cfg);
    writeFileSync(path.join(first.path, "keep.txt"), "keep");
    expect(() => createSubdirectory(dir, "dup", cfg)).toThrow(/同名目录已存在/);
    expect(existsSync(path.join(first.path, "keep.txt"))).toBe(true);
  });

  it("拒绝空名与含路径分隔符的名称", () => {
    const cfg = loadConfig({ storeDir: path.join(dir, "store"), jobWorkspaceRoot: dir });
    expect(() => createSubdirectory(dir, "   ", cfg)).toThrow(/不能为空/);
    expect(() => createSubdirectory(dir, "..", cfg)).toThrow(/不能为空/);
    expect(() => createSubdirectory(dir, "a/b", cfg)).toThrow(/路径分隔符/);
  });

  it("可将注册工作区创建在用户选择的目录并写入项目纲领", () => {
    const cfg = loadConfig({ storeDir: path.join(dir, "store"), jobWorkspaceRoot: path.join(dir, "jobs") });
    const selected = path.join(dir, "research-space");
    const record = createWorkspace("研究工作区", selected, cfg);
    expect(record.path).toBe(selected);
    expect(listWorkspaces(cfg)).toContainEqual(record);
    writeProjectCharter(record.id, "# 研究纲领", { title: "研究工作区" }, cfg);
    expect(readFileSync(path.join(selected, "charter.md"), "utf8")).toContain("研究纲领");
  });

  it("父目录不存在时报错", () => {
    const cfg = loadConfig({ storeDir: path.join(dir, "store"), jobWorkspaceRoot: dir });
    expect(() => createSubdirectory(path.join(dir, "missing"), "child", cfg)).toThrow(/路径不存在|不是可读目录/);
  });

  it("把拖入的普通文件和文件夹内容导入到指定工作区", () => {
    const cfg = loadConfig({ storeDir: path.join(dir, "store"), jobWorkspaceRoot: path.join(dir, "jobs") });
    const workspacePath = path.join(dir, "drop-target");
    const workspace = createWorkspace("导入测试", workspacePath, cfg);
    const attachments = importWorkspaceAttachments(
      workspace.id,
      [{ name: "paper.pdf", kind: "file" }, { name: "figures", kind: "dir" }],
      [
        { relativePath: "paper.pdf", contentBase64: Buffer.from("pdf-data").toString("base64") },
        { relativePath: "figures/plot.png", contentBase64: Buffer.from("image-data").toString("base64") },
      ],
      cfg,
    );
    expect(attachments.map(({ name, kind }) => ({ name, kind }))).toEqual([
      { name: "paper.pdf", kind: "file" },
      { name: "figures", kind: "dir" },
    ]);
    expect(readFileSync(attachments[0]!.path, "utf8")).toBe("pdf-data");
    expect(readFileSync(path.join(attachments[1]!.path, "plot.png"), "utf8")).toBe("image-data");
  });

  it("拒绝工作区根外的执行目录创建（根、父目录、兄弟目录与符号链接）", () => {
    // createSubdirectory 现服务于主目录浏览边界（新建文件夹）；执行工作区隔离由 createWorkspace 守护
    const cfg = loadConfig({ storeDir: path.join(dir, "store"), jobWorkspaceRoot: path.join(dir, "root") });
    // 名称校验或路径越界，任一安全拒绝都满足「不创建在根外」
    expect(() => createWorkspace("../escape", cfg)).toThrow(/越界|路径分隔符|不能/);
    expect(() => createWorkspace("..", cfg)).toThrow(/越界|路径分隔符|不能/);
    const outside = path.join(dir, "outside");
    mkdirSync(outside, { recursive: true });
    mkdirSync(path.join(dir, "root"), { recursive: true });
    symlinkSync(outside, path.join(dir, "root", "link"), "junction");
    expect(() => createWorkspace("link", cfg)).toThrow(/越界/);
  });

  it("拒绝根内既有目录链接且目录列表不跟随任何链接", () => {
    const root = path.join(dir, "root");
    const outside = path.join(dir, "outside");
    mkdirSync(path.join(root, "inside"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    const linkType = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(outside, path.join(root, "linked-project"), linkType);
    symlinkSync(path.join(root, "inside"), path.join(root, "linked-inside"), linkType);
    const cfg = loadConfig({ storeDir: path.join(dir, "store"), jobWorkspaceRoot: root });

    expect(() => createWorkspace("linked-project", cfg)).toThrow(/越界/);
    expect(() => createWorkspace("linked-inside", cfg)).toThrow(/越界/);
    const listed = listDirEntries(root, 200, cfg).map((entry) => entry.name);
    expect(listed).toContain("inside");
    expect(listed).not.toContain("linked-project");
    expect(listed).not.toContain("linked-inside");
  });
});
