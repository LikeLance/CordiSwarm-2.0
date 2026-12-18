import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addWorkspaceFolder, browseDirectories, createSubdirectory, listDirEntries } from "../src/workspace/manager.ts";
import type { RuntimeConfig } from "../src/config.ts";

/** 临时目录放在用户主目录下（浏览边界即主目录），全部用例共享，结束清理。 */
let tmp = "";
const cfg = { storeDir: path.join(os.tmpdir(), "cordis-browse-cfg", "store") } as unknown as RuntimeConfig;

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.homedir(), "cordis-browse-test-"));
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("工作区浏览边界放宽到用户主目录", () => {
  it("browse 无参从用户主目录开始，主目录为浏览顶点", () => {
    const view = browseDirectories(undefined, cfg);
    expect(view.path).toBe(path.resolve(os.homedir()));
    expect(view.parent).toBeNull();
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

  it("越出用户主目录的访问被拒绝", () => {
    expect(() => browseDirectories(path.resolve("/etc"), cfg)).toThrow(/越界|ACCESS_DENIED|超出用户主目录/);
    expect(() => addWorkspaceFolder(path.resolve("/etc"), cfg)).toThrow();
  });
});
