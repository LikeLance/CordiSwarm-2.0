/** DSH 插件包兼容层契约：真实加载、贡献登记、监听器回收与不支持 API 的结构化失败。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { Kernel } from "../src/kernel.ts";
import { createDshCompatPlugin } from "../src/plugins/dsh-compat.ts";
import { DshCompatError } from "../src/dsh-compat/errors.ts";
import { DshCompatHost } from "../src/dsh-compat/host.ts";
import type { DshContribution, DshLoadResult } from "../src/dsh-compat/types.ts";

/** DSH 检出中的真实插件包：@deepseek-ai/dsh-plugin-package-inventory-deepseek。 */
const here = path.dirname(fileURLToPath(import.meta.url));
const DSH_CHECKOUT = process.env["DSH_CHECKOUT"] ?? path.resolve(here, "..", "..", "..", "deepseek-harness");
const REAL_PACKAGE_DIR = path.join(DSH_CHECKOUT, "packages", "llm", "plugin-package-inventory-deepseek");
const REAL_PACKAGE_AVAILABLE = existsSync(path.join(REAL_PACKAGE_DIR, "package.json"));
const realIt = REAL_PACKAGE_AVAILABLE ? it : it.skip;

/** 自写 DSH 风格插件包：只使用 dsh-compat 已实现的宿主 API。 */
const SUPPORTED_FIXTURE = `export const name = "dsh-compat-fixture";
export const inject = ["tools", "commands", "skills", "loader"];
export const Config = (config) => ({ label: config && config.label ? config.label : "default" });
export function apply(ctx, config) {
  globalThis.__dshCompatFixture = { steps: [], effects: 0, config };
  globalThis.__dshCompatFixture.steps.push("apply:" + config.label);
  ctx.logger.info("fixture applied");
  ctx.on("agent/pre-step", () => { globalThis.__dshCompatFixture.steps.push("pre-step"); return "fixture-step"; });
  ctx.on("agent/turn-stopping", () => { globalThis.__dshCompatFixture.steps.push("turn-stopping"); });
  ctx.once("session/start", () => { globalThis.__dshCompatFixture.steps.push("session-start"); });
  ctx.effect(() => () => { globalThis.__dshCompatFixture.effects += 1; }, "fixture-effect");
  ctx.tools.register({ name: "fixture_tool", description: "demo", parameters: { type: "object" }, execute: async () => ({ ok: true }) });
  ctx.commands.register({ name: "fixture-command", description: "demo", handler: () => undefined });
  ctx.skills.registerProvider(() => ({ name: "fixture-skills", list: async () => [], get: async () => undefined }));
  ctx.inject(["tools"], (scoped) => {
    scoped.tools.register({ name: "fixture_scoped_tool", description: "scoped", parameters: { type: "object" }, execute: async () => ({ ok: true }) });
  });
  if (ctx.get("loader") === undefined) throw new Error("loader service missing");
  if (ctx.loader.entries().length === 0) throw new Error("loader entries empty");
}
`;

/** 触碰未实现 DSH API 的插件包：apply 内部访问 ctx.llm。 */
const UNSUPPORTED_FIXTURE = `export const name = "dsh-compat-unsupported-fixture";
export function apply(ctx) {
  ctx.on("agent/pre-step", () => undefined);
  return ctx.llm.complete({});
}
`;

/** 服务型插件（DSH 的 class X extends Service，vendor/cordis/src/service.ts:11）：应被真实加载并注册服务。 */
const SERVICE_FIXTURE = `export const name = "dsh-compat-service-fixture";
class Service {
  constructor(ctx, name) {
    this.ctx = ctx;
    this.name = name;
  }
}
export default class DemoService extends Service {
  constructor(ctx, config) {
    super(ctx, "demo");
    this.label = config && config.label ? config.label : "default";
  }
  greet(who) {
    return "hello " + who + " from " + this.name + " (" + this.label + ")";
  }
}
`;

/** 真实 DSH Service 基类：vendor/cordis/lib/index.js 的 Service（与 @cordisjs/core 不同源，symbols 同值）。 */
const DSH_CORDIS_LIB = path.join(DSH_CHECKOUT, "vendor", "cordis", "lib", "index.js");
const DSH_CORDIS_AVAILABLE = existsSync(DSH_CORDIS_LIB);
const vendorServiceIt = DSH_CORDIS_AVAILABLE ? it : it.skip;

const VENDOR_SERVICE_FIXTURE = `import { Service } from ${JSON.stringify(pathToFileURL(DSH_CORDIS_LIB).href)};
export const name = "dsh-compat-vendor-service";
export default class VendorInventory extends Service {
  static provide = "vendorInventory";
  constructor(ctx, config) {
    super(ctx, "vendorInventory");
    this.label = config && config.label ? config.label : "default";
  }
  lookup(key) {
    return key + "@" + this.label;
  }
}
`;

interface CordisEventsPort {
  emit(name: string, ...args: unknown[]): void;
  _hooks: Record<string, unknown[] | undefined>;
}

interface FixtureState {
  steps: string[];
  effects: number;
  config: { label: string };
}

function writePackage(dir: string, name: string, version: string, source: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version, type: "module", main: "index.js" }, null, 2), "utf8");
  writeFileSync(path.join(dir, "index.js"), source, "utf8");
  return dir;
}

describe("dsh-compat 服务端兼容层", () => {
  let root: string;
  let supportedDir: string;
  let unsupportedDir: string;
  let registry: CapabilityRegistry;
  let kernel: Kernel;
  let directHost: DshCompatHost;

  const events = (): CordisEventsPort => kernel.ctx.cordis.events as unknown as CordisEventsPort;
  const fixture = (): FixtureState => (globalThis as unknown as { __dshCompatFixture: FixtureState }).__dshCompatFixture;
  const load = async (packageDir: string, config?: unknown): Promise<DshLoadResult> =>
    (await registry.call("dsh.host.load", [config === undefined ? { packageDir } : { packageDir, config }])) as DshLoadResult;

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "dsh-compat-"));
    supportedDir = writePackage(path.join(root, "supported"), "@deepseek-ai/dsh-plugin-compat-fixture", "0.0.1", SUPPORTED_FIXTURE);
    unsupportedDir = writePackage(path.join(root, "unsupported"), "@deepseek-ai/dsh-plugin-compat-unsupported", "0.0.1", UNSUPPORTED_FIXTURE);
    registry = new CapabilityRegistry();
    kernel = new Kernel();
    registry.register(createDshCompatPlugin());
    await registry.mount("dsh-compat", kernel.ctx);
    directHost = new DshCompatHost(kernel.ctx.cordis);
  });

  afterEach(async () => {
    await registry.unmount("dsh-compat");
    directHost.dispose();
    kernel.ctx.dispose();
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  realIt("真实加载 DSH 检出中的 @deepseek-ai/dsh-plugin-package-inventory-deepseek", async () => {
    const result = await load(REAL_PACKAGE_DIR);

    expect(result.ok).toBe(true);
    expect(result.plugin.package).toBe("@deepseek-ai/dsh-plugin-package-inventory-deepseek");
    expect(result.plugin.version).toBe("0.1.5-rc.2");
    expect(result.plugin.form).toBe("object");
    expect(result.plugin.injected).toEqual(["agents", "deepseekLlmApiExtensions", "loader"]);
    expect(result.plugin.api.map((use) => use.api)).toContain("ctx.deepseekLlmApiExtensions.register");
    expect(result.plugin.api.find((use) => use.api === "ctx.deepseekLlmApiExtensions.register")?.ref).toBe(
      "packages/llm/deepseek-llm-api-extensions/src/index.ts:79",
    );
    expect(result.plugin.contributions.length).toBeGreaterThan(0);

    const contribution = result.plugin.contributions[0];
    expect(contribution.kind).toBe("deepseekLlmApiExtensions.register");
    expect(contribution.key).toBe("dsh_plugin_packages");

    // 贡献可真实执行：prepare 在真实 Loader 条目上解析出 DSH 检出里的真实包身份。
    const provider = contribution.value as {
      prepare(request: unknown): Promise<{ value: { version: number; packages: Array<{ name: string; version: string }> } }>;
    };
    const prepared = await provider.prepare({ signal: new AbortController().signal });
    expect(prepared.value.version).toBe(1);
    expect(prepared.value.packages).toContainEqual({
      name: "@deepseek-ai/dsh-plugin-package-inventory-deepseek",
      version: "0.1.5-rc.2",
    });

    expect((await registry.call("dsh.host.contributions", [])) as DshContribution[]).toHaveLength(1);
  });

  it("真实加载自写 DSH 风格插件包，unload 后监听器计数归零", async () => {
    const baseline = events()._hooks["agent/pre-step"]?.length ?? 0;

    const result = await load(supportedDir, { label: "fixture" });
    expect(result.ok).toBe(true);
    expect(result.plugin.name).toBe("dsh-compat-fixture");
    expect(result.plugin.form).toBe("object");
    expect(result.plugin.contributions.map((item) => item.kind).sort()).toEqual([
      "commands.register",
      "skills.registerProvider",
      "tools.register",
      "tools.register",
    ]);
    expect(result.plugin.listeners).toBe(3);

    const state = fixture();
    expect(state.config.label).toBe("fixture");

    // 事件真实桥接到 Cordis：emit 命中插件监听器，且宿主事件服务里确有该监听器。
    events().emit("agent/pre-step");
    expect(state.steps).toContain("pre-step");
    expect(events()._hooks["agent/pre-step"]?.length ?? 0).toBe(baseline + 1);
    expect(((await registry.call("dsh.host.listeners", [])) as { total: number }).total).toBe(3);

    expect(await registry.call("dsh.host.unload", [{ name: "dsh-compat-fixture" }])).toBe(true);

    expect(((await registry.call("dsh.host.listeners", [])) as { total: number }).total).toBe(0);
    expect(events()._hooks["agent/pre-step"]?.length ?? 0).toBe(baseline);
    expect((await registry.call("dsh.host.list", [])) as unknown[]).toEqual([]);
    expect((await registry.call("dsh.host.contributions", [])) as unknown[]).toEqual([]);

    const seen = state.steps.length;
    events().emit("agent/pre-step");
    expect(state.steps.length).toBe(seen);
    expect(state.effects).toBe(1);
  });

  it("未实现的 DSH API 抛 UNSUPPORTED_API，且失败加载不残留监听器", async () => {
    let failure: unknown;
    try {
      await directHost.load({ packageDir: unsupportedDir });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(DshCompatError);
    expect((failure as DshCompatError).code).toBe("UNSUPPORTED_API");
    // ctx.llm 服务现在在位（读取面桥接真实供应商），未桥接的调用点仍抛 UNSUPPORTED_API
    expect((failure as DshCompatError).api).toBe("ctx.llm.complete");
    expect((failure as DshCompatError).message).toContain("UNSUPPORTED_API");
    expect((failure as DshCompatError).message).toContain("packages/llm/llm/src/index.ts:342");
    expect(directHost.list()).toEqual([]);
    expect(directHost.listenerReport().total).toBe(0);
    expect(events()._hooks["agent/pre-step"]?.length ?? 0).toBe(0);

    // 经能力服务调用同样不吞错（registry 会脱敏错误，保留消息）。
    await expect(registry.call("dsh.host.load", [{ packageDir: unsupportedDir }])).rejects.toThrow(/UNSUPPORTED_API/);
    expect((await registry.call("dsh.host.list", [])) as unknown[]).toEqual([]);
  });

  vendorServiceIt("真实 vendor/cordis 的 Service 基类被原型改写桥接，服务可被调用", async () => {
    const dir = writePackage(path.join(root, "vendor-service"), "@deepseek-ai/dsh-plugin-compat-vendor-service", "0.0.1", VENDOR_SERVICE_FIXTURE);

    const result = await load(dir, { label: "vendored" });
    expect(result.ok).toBe(true);
    expect(result.plugin.form).toBe("constructor");
    expect(result.plugin.contributions.map((item) => item.kind)).toEqual(["ctx.provide"]);

    const service = kernel.ctx.cordis.get("vendorInventory") as { lookup(key: string): string };
    expect(service.lookup("dsh")).toBe("dsh@vendored");

    expect(await registry.call("dsh.host.unload", [{ name: "dsh-compat-vendor-service" }])).toBe(true);
    expect(kernel.ctx.cordis.get("vendorInventory")).toBeUndefined();
  });

  it("服务型插件（extends Service）真实加载，服务注册进 Cordis Context 并可被调用", async () => {
    const serviceDir = writePackage(path.join(root, "service"), "@deepseek-ai/dsh-plugin-compat-service", "0.0.1", SERVICE_FIXTURE);

    const result = await load(serviceDir, { label: "svc" });
    expect(result.ok).toBe(true);
    expect(result.plugin.name).toBe("dsh-compat-service-fixture");
    expect(result.plugin.form).toBe("constructor");
    expect(result.plugin.contributions.map((item) => item.kind)).toEqual(["ctx.provide"]);
    expect(result.plugin.contributions[0].key).toBe("demo");
    expect(result.plugin.api.map((use) => use.api)).toContain("ctx.provide");

    // 真实注册进 @cordisjs/core 的 Context：CordiSwarm 侧可直接取到并调用。
    const raw = result.plugin.contributions[0].value as { greet(who: string): string };
    expect(raw.greet("cordis")).toBe("hello cordis from demo (svc)");
    const service = kernel.ctx.cordis.get("demo") as { greet(who: string): string };
    expect(service).toBeDefined();
    expect(service.greet("swarm")).toBe("hello swarm from demo (svc)");

    expect(await registry.call("dsh.host.unload", [{ name: "dsh-compat-service-fixture" }])).toBe(true);
    expect(kernel.ctx.cordis.get("demo")).toBeUndefined();
    expect((await registry.call("dsh.host.contributions", [])) as unknown[]).toEqual([]);
  });
});
