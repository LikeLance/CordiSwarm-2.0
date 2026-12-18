/** kernel.ts 测试：可逆副作用（effect LIFO / 抛错隔离）、事件系统（on/emit/dispose）、插件加载协议。 */

import { describe, expect, it, vi } from "vitest";
import { Kernel, type Plugin } from "../src/kernel.ts";

describe("kernel.effect", () => {
  it("dispose 按 LIFO 逆序执行 disposer", () => {
    const kernel = new Kernel();
    const order: string[] = [];
    kernel.ctx.effect(() => order.push("first"));
    kernel.ctx.effect(() => order.push("second"));
    kernel.ctx.effect(() => order.push("third"));

    kernel.ctx.dispose();

    expect(order).toEqual(["third", "second", "first"]);
  });

  it("单个 disposer 抛错被隔离，不影响后续回收", () => {
    const kernel = new Kernel();
    const order: string[] = [];
    kernel.ctx.effect(() => {
      throw new Error("boom");
    });
    kernel.ctx.effect(() => order.push("after-throw"));

    expect(() => kernel.ctx.dispose()).not.toThrow();
    expect(order).toEqual(["after-throw"]);
  });

  it("dispose 后 effects 清空（再次 dispose 不再执行）", () => {
    const kernel = new Kernel();
    const fn = vi.fn();
    kernel.ctx.effect(fn);
    kernel.ctx.dispose();
    kernel.ctx.dispose();
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("kernel.on/emit", () => {
  it("emit 按注册顺序广播，on 返回的注销函数生效", () => {
    const kernel = new Kernel();
    const calls: string[] = [];
    const offA = kernel.ctx.on("evt", (n) => calls.push(`a${String(n)}`));
    kernel.ctx.on("evt", (n) => calls.push(`b${String(n)}`));

    kernel.ctx.emit("evt", 1);
    expect(calls).toEqual(["a1", "b1"]);

    offA(); // 注销第一个监听
    kernel.ctx.emit("evt", 2);
    expect(calls).toEqual(["a1", "b1", "b2"]);
  });

  it("dispose 后监听被移除，emit 不再触发", () => {
    const kernel = new Kernel();
    const fn = vi.fn();
    kernel.ctx.on("evt", fn);
    kernel.ctx.dispose();
    kernel.ctx.emit("evt");
    expect(fn).not.toHaveBeenCalled();
  });
});

describe("kernel.load/unload/loaded", () => {
  it("load 记录插件名并调用 apply，loaded 保序返回", () => {
    const kernel = new Kernel();
    const applied: string[] = [];
    const p1: Plugin = { name: "p1", apply: () => applied.push("p1") };
    const p2: Plugin = { name: "p2", apply: () => applied.push("p2") };

    kernel.load(p1);
    kernel.load(p2);

    expect(applied).toEqual(["p1", "p2"]);
    expect(kernel.loaded()).toEqual(["p1", "p2"]);
  });

  it("unload 移除指定插件并返回是否成功", () => {
    const kernel = new Kernel();
    kernel.load({ name: "a", apply: () => undefined });
    kernel.load({ name: "b", apply: () => undefined });

    expect(kernel.unload("b")).toBe(true);
    expect(kernel.unload("nope")).toBe(false);
    expect(kernel.loaded()).toEqual(["a"]);
  });
});
