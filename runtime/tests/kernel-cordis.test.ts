/** 内核 cordis 兼容/增强测试：真实 cordis Context 宿主、事件互通、原生插件加载、魔改增强面。 */

import { describe, expect, it } from "vitest";
import { Kernel, type KernelContext } from "../src/kernel.ts";
import type { Context } from "@cordisjs/core";

describe("cordis 宿主与兼容桥接", () => {
  it("ctx.cordis 暴露真实 cordis Context（plugin/inject/events/fiber/effect/registry 齐备）", () => {
    const kernel = new Kernel();
    const c = kernel.ctx.cordis;
    expect(c).toBeTruthy();
    expect(typeof c.plugin).toBe("function");
    expect(typeof c.inject).toBe("function");
    expect(typeof c.events?.on).toBe("function");
    expect(typeof c.fiber?.dispose).toBe("function");
    expect(typeof c.effect).toBe("function");
    expect(typeof c.registry).toBe("object");
    expect(c === kernel.ctx.cordis).toBe(true);
    expect(kernel.ctx.fiber === c.fiber).toBe(true);
  });

  it("事件互通：bridge.emit 同时广播到 cordis 原生监听与本项目监听", () => {
    const kernel = new Kernel();
    const got: string[] = [];
    kernel.ctx.cordis.events.on("swarm:echo", (x: unknown) => got.push(`cordis:${String(x)}`));
    kernel.ctx.on("swarm:echo", (x) => got.push(`bridge:${String(x)}`));

    kernel.ctx.emit("swarm:echo", "a");
    expect(got).toEqual(["cordis:a", "bridge:a"]);

    kernel.ctx.emit("swarm:echo", "b");
    expect(got).toEqual(["cordis:a", "bridge:a", "cordis:b", "bridge:b"]);
  });

  it("ctx.plugin 可加载 cordis 原生 Object 插件（apply 收到真实 cordis ctx）", async () => {
    const kernel = new Kernel();
    let receivedCtx: unknown = null;
    const nativePlugin = {
      name: "native",
      apply(ctx: Context) {
        receivedCtx = ctx;
      },
    };
    const fiber = kernel.ctx.plugin(nativePlugin) as { await?: () => Promise<unknown> };
    if (typeof fiber?.await === "function") await fiber.await();
    // 原生插件拿到的应是真实 cordis Context（含 events/scope）
    const c = receivedCtx as Context | null;
    expect(c).toBeTruthy();
    expect(typeof (c as Context)?.events?.on).toBe("function");
  });

  it("ctx.inject 依赖注入可用（等声明的服务就绪后回调）", async () => {
    const kernel = new Kernel();
    const events: string[] = [];
    // 注册一个 cordis 服务（用 ctx.provide 或 Service 语义：经 root.reflect.provide）
    kernel.ctx.cordis.reflect.provide("mySvc", { hello: "world" });
    const fiber = kernel.ctx.inject(["mySvc"], (ctx: Context) => {
      events.push(String((ctx as unknown as { mySvc?: { hello?: string } }).mySvc?.hello));
    }) as { await?: () => Promise<unknown> };
    if (typeof fiber?.await === "function") await fiber.await();
    expect(events).toContain("world");
  });
});

describe("魔改增强（保留既有语义）", () => {
  it("effect 同步 LIFO + 单点抛错隔离 + dispose 幂等", () => {
    const kernel = new Kernel();
    const order: string[] = [];
    kernel.ctx.effect(() => {
      throw new Error("boom");
    });
    kernel.ctx.effect(() => order.push("first"));
    kernel.ctx.effect(() => order.push("second"));

    expect(() => kernel.ctx.dispose()).not.toThrow();
    expect(order).toEqual(["second", "first"]); // LIFO（抛错项被隔离跳过）
    kernel.ctx.dispose(); // 幂等：不再执行
    expect(order).toEqual(["second", "first"]);
  });

  it("dispose 同步注销事件监听", () => {
    const kernel = new Kernel();
    const fn = (): number => 1;
    let calls = 0;
    kernel.ctx.on("evt", () => calls++);
    kernel.ctx.dispose();
    kernel.ctx.emit("evt");
    expect(calls).toBe(0);
  });

  it("Kernel.load 同步 apply + loaded/unload 保留", () => {
    const kernel = new Kernel();
    const applied: string[] = [];
    const p = { name: "p", apply: (ctx: KernelContext) => applied.push("applied") };
    kernel.load(p);
    expect(applied).toEqual(["applied"]);
    expect(kernel.loaded()).toEqual(["p"]);
    expect(kernel.unload("p")).toBe(true);
    expect(kernel.unload("nope")).toBe(false);
    expect(kernel.loaded()).toEqual([]);
  });
});
