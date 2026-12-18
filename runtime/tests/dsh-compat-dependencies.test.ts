/** DSH 插件依赖回退解析与 dsh.host RPC 入参形状：真实加载一个依赖只存在于回退根的插件。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { Kernel } from "../src/kernel.ts";
import { createDshCompatPlugin } from "../src/plugins/dsh-compat.ts";
import { registerDshDependencyHook, resetDshDependencyHookForTest } from "../src/dsh-compat/dependency-hook.ts";
import { dshDependencyRoots } from "../src/dsh-compat/resolve-roots.ts";
import type { DshLoadResult } from "../src/dsh-compat/types.ts";

/** 回退根里的裸包：插件产物 import 它，本地 node_modules 不提供。 */
function writeFallbackPackage(fallback: string): void {
  const dir = path.join(fallback, "node_modules", "dsh-dep-fixture");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "dsh-dep-fixture", version: "1.0.0", type: "module", main: "index.js" }));
  writeFileSync(path.join(dir, "index.js"), "export const tag = 'from-fallback';\n");
}

/** 插件包：入口 import 裸包，apply 里带出解析结果。 */
function writePluginPackage(root: string): string {
  const dir = path.join(root, "plugin");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@dsh-external/dep-fixture", version: "0.0.1", type: "module", main: "index.js" }));
  writeFileSync(
    path.join(dir, "index.js"),
    'import { tag } from "dsh-dep-fixture";\nexport const name = "dep-fixture";\nexport function apply(ctx) { globalThis.__dshDepFixture = tag; ctx.logger.info(tag); }\n',
  );
  return dir;
}

describe("DSH 插件依赖回退解析", () => {
  let root: string;

  beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "dsh-deps-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it("依赖根取 DSH_HOME 下带 node_modules 的 profile，并接受显式追加项", () => {
    const home = path.join(root, "dsh-home");
    mkdirSync(path.join(home, "profiles", "web", "node_modules"), { recursive: true });
    mkdirSync(path.join(home, "profiles", "empty"), { recursive: true });
    const extra = path.join(root, "extra");
    mkdirSync(path.join(extra, "node_modules"), { recursive: true });

    const roots = dshDependencyRoots({ DSH_HOME: home, DSH_DEPENDENCY_ROOTS: extra } as NodeJS.ProcessEnv);

    expect(roots).toContain(path.join(home, "profiles", "web"));
    expect(roots).not.toContain(path.join(home, "profiles", "empty"));
    expect(roots).toContain(extra);
  });

  it("插件入口的裸包名由回退根解析，且 dsh.host.load 接受位置参数形状", async () => {
    const fallback = path.join(root, "fallback");
    writeFallbackPackage(fallback);
    const pluginDir = writePluginPackage(root);

    const registry = new CapabilityRegistry();
    const kernel = new Kernel();
    registry.register(createDshCompatPlugin());
    await registry.mount("dsh-compat", kernel.ctx);
    resetDshDependencyHookForTest();
    registerDshDependencyHook([fallback]);

    // RPC 形状：位置参数 (packageDir, config)，此前会被 provider 当成对象拒绝
    const loaded = (await registry.call("dsh.host.load", [pluginDir, {}])) as DshLoadResult;
    expect(loaded.ok).toBe(true);
    expect(loaded.plugin.name).toBe("dep-fixture");
    expect((globalThis as unknown as { __dshDepFixture?: string }).__dshDepFixture).toBe("from-fallback");

    const contributions = (await registry.call("dsh.host.contributions", ["dep-fixture"])) as unknown[];
    expect(Array.isArray(contributions)).toBe(true);

    await registry.unmount("dsh-compat");
  });

  it("回退根里也没有的裸包名，仍按真实错误抛出", async () => {
    const pluginDir = path.join(root, "plugin-absent");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(path.join(pluginDir, "package.json"), JSON.stringify({ name: "@dsh-external/absent-fixture", version: "0.0.1", type: "module", main: "index.js" }));
    writeFileSync(
      path.join(pluginDir, "index.js"),
      'import { tag } from "dsh-dep-absent";\nexport const name = "absent-fixture";\nexport function apply() { return tag; }\n',
    );

    const registry = new CapabilityRegistry();
    const kernel = new Kernel();
    registry.register(createDshCompatPlugin());
    await registry.mount("dsh-compat", kernel.ctx);
    resetDshDependencyHookForTest();
    registerDshDependencyHook([path.join(root, "fallback")]);

    await expect(registry.call("dsh.host.load", [pluginDir, {}])).rejects.toThrow(/dsh-dep-absent/);

    await registry.unmount("dsh-compat");
  });
});
