import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addWorkspaceFolder, browseDirectories, createSubdirectory, listDirEntries } from "../src/workspace/manager.ts";
import type { RuntimeConfig } from "../src/config.ts";

/** 临时目录放在用户主目录下，全部用例共享，结束清理。 */
let tmp = "";
const cfg = { storeDir: path.join(os.tmpdir(), "cordis-browse-cfg", "store") } as unknown as RuntimeConfig;

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.homedir(), "cordis-browse-test-"));
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("工作区浏览支持主机上的其他磁盘", () => {
  it("browse 无参从用户主目录开始，并返回主机文件系统根", () => {
    const view = browseDirectories(undefined, cfg);
    expect(view.path).toBe(path.resolve(os.homedir()));
    expect(view.roots.length).toBeGreaterThan(0);
    const filesystemRoot = path.parse(path.resolve(os.homedir())).root;
    expect(view.roots).toContainEqual({ name: filesystemRoot, path: filesystemRoot });
  });

  it("主目录下的项目目录可以注册为工作区", () => {
    const project = path.join(tmp, "my-project");
    mkdirSync(project, { recursive: true });
    const record = addWorkspaceFolder(project, cfg);
    expect(record.path).toBe(path.resolve(project));
    expect(record.name).toBe("my-project");
  });

  it("主目录下的目录可浏览、新建与列举", () => {
    const sub = createSubdirectory(tmp, "new-folder", cfg);
    expect(sub.path).toBe(path.join(path.resolve(tmp), "new-folder"));
    const names = listDirEntries(tmp, 100, cfg).map((entry) => entry.name);
    expect(names).toContain("new-folder");
    const view = browseDirectories(tmp, cfg);
    expect(view.parent).toBe(path.dirname(path.resolve(tmp)));
  });

  it("可以浏览用户主目录之外的文件系统根", () => {
    const filesystemRoot = path.parse(path.resolve(os.homedir())).root;
    expect(browseDirectories(filesystemRoot, cfg).path).toBe(filesystemRoot);
  });
});
