/** capabilities/registry.ts 测试：注册/挂载/卸载/路由调用/描述。 */

import { describe, expect, it } from "vitest";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import type { CapabilityPlugin } from "../src/capabilities/types.ts";

function makePlugin(name: string, service: string, methods: string[]): CapabilityPlugin {
  return {
    name,
    def: { service, methods },
    provider: {
      echo: (...params: unknown[]) => ({ echoed: params }),
      sum: (...params: unknown[]) =>
        (params as number[]).reduce((acc, n) => acc + n, 0),
      boom: () => {
        throw new Error("provider boom");
      },
    } as CapabilityPlugin["provider"],
  };
}

describe("CapabilityRegistry.register", () => {
  it("重名注册抛错", () => {
    const reg = new CapabilityRegistry();
    reg.register(makePlugin("svc-a", "demo.svc", ["echo"]));
    expect(() => reg.register(makePlugin("svc-a", "other.svc", []))).toThrow(/已注册/);
  });
});

describe("CapabilityRegistry.mount/unmount", () => {
  it("mount 未注册能力抛错", async () => {
    const reg = new CapabilityRegistry();
    await expect(reg.mount("nope")).rejects.toThrow(/未注册/);
  });

  it("重复挂载抛错", async () => {
    const reg = new CapabilityRegistry();
    reg.register(makePlugin("svc-a", "demo.svc", ["echo"]));
    await reg.mount("svc-a");
    await expect(reg.mount("svc-a")).rejects.toThrow(/已挂载/);
  });

  it("unmount 未挂载能力抛错", async () => {
    const reg = new CapabilityRegistry();
    reg.register(makePlugin("svc-a", "demo.svc", ["echo"]));
    await expect(reg.unmount("svc-a")).rejects.toThrow(/未挂载/);
  });

  it("mount 后 list 含之，unmount 后移除", async () => {
    const reg = new CapabilityRegistry();
    reg.register(makePlugin("svc-a", "demo.svc", ["echo"]));
    expect(reg.list()).toEqual([]);

    await reg.mount("svc-a");
    expect(reg.list()).toEqual(["svc-a"]);
    expect(reg.isMounted("svc-a")).toBe(true);

    await reg.unmount("svc-a");
    expect(reg.list()).toEqual([]);
    expect(reg.isMounted("svc-a")).toBe(false);
  });
});

describe("CapabilityRegistry.call", () => {
  it("call 按 service.method 路由并透传参数", async () => {
    const reg = new CapabilityRegistry();
    reg.register(makePlugin("svc-a", "demo.svc", ["echo", "sum"]));
    await reg.mount("svc-a");

    const echoed = (await reg.call("demo.svc.echo", ["x", 1, { k: 2 }])) as { echoed: unknown[] };
    expect(echoed.echoed).toEqual(["x", 1, { k: 2 }]);

    const sum = (await reg.call("demo.svc.sum", [1, 2, 3])) as number;
    expect(sum).toBe(6);
  });

  it("未挂载服务的 call 抛错", async () => {
    const reg = new CapabilityRegistry();
    reg.register(makePlugin("svc-a", "demo.svc", ["echo"]));
    await expect(reg.call("demo.svc.echo", ["x"])).rejects.toThrow(/未找到服务/);
  });

  it("provider 抛错向上传播", async () => {
    const reg = new CapabilityRegistry();
    reg.register(makePlugin("svc-a", "demo.svc", ["boom"]));
    await reg.mount("svc-a");
    await expect(reg.call("demo.svc.boom", [])).rejects.toThrow(/provider boom/);
  });
});

describe("CapabilityRegistry.describe", () => {
  it("describe 保留已注册未挂载项", async () => {
    const reg = new CapabilityRegistry();
    reg.register(makePlugin("svc-a", "demo.a", ["echo"]));
    reg.register(makePlugin("svc-b", "demo.b", ["echo"]));
    await reg.mount("svc-b");

    const described = reg.describe().map((c) => c.name);
    expect(described).toEqual(["svc-a", "svc-b"]);
    // 未挂载的 svc-a 依然被描述
    expect(reg.isMounted("svc-a")).toBe(false);
  });
});
