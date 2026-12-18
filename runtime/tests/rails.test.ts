/** capabilities/registry.ts 的 Rails 有序能力组合测试：优先级 / 可见性门控 / onCall 钩子。 */

import { describe, expect, it } from "vitest";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import type { CapabilityPlugin, RailEvent, RailSpec } from "../src/capabilities/types.ts";

function makePlugin(
  name: string,
  service: string,
  rails?: RailSpec[],
): CapabilityPlugin {
  return {
    name,
    def: { service, methods: ["echo"] },
    provider: {
      echo: (...params: unknown[]) => ({ echoed: params }),
    },
    rails,
  } as CapabilityPlugin;
}

describe("Rails 有序能力组合", () => {
  it("按优先级升序执行 onTask，并返回执行顺序", async () => {
    const reg = new CapabilityRegistry();
    const calls: string[] = [];
    reg.register(
      makePlugin("b", "svc.b", [
        {
          priority: 2,
          hooks: { onTask: () => { calls.push("b-p2"); } },
        },
      ]),
    );
    reg.register(
      makePlugin("a", "svc.a", [
        {
          priority: 1,
          hooks: { onTask: () => { calls.push("a-p1"); } },
        },
      ]),
    );
    await reg.mount("a");
    await reg.mount("b");

    const { order } = await reg.emitRails("onTask", {
      subject: "explorer",
      data: { teamId: "t1" },
    });
    expect(order).toEqual(["a@1", "b@2"]);
    expect(calls).toEqual(["a-p1", "b-p2"]);
  });

  it("visibility 返回 false 的 subject 被跳过", async () => {
    const reg = new CapabilityRegistry();
    const calls: string[] = [];
    reg.register(
      makePlugin("vis", "svc.v", [
        {
          priority: 1,
          visibility: (subject: string) => subject === "worker",
          hooks: { onTask: () => { calls.push("vis"); } },
        },
      ]),
    );
    await reg.mount("vis");

    await reg.emitRails("onTask", { subject: "explorer", data: {} });
    expect(calls).toEqual([]);

    await reg.emitRails("onTask", { subject: "worker", data: {} });
    expect(calls).toEqual(["vis"]);
  });

  it("onCall 钩子在 provider 调用前触发，不影响返回结果", async () => {
    const reg = new CapabilityRegistry();
    const calls: string[] = [];
    reg.register(
      makePlugin("call", "demo.svc", [
        {
          hooks: {
            onCall: (ev: RailEvent) => { calls.push(`${ev.subject}:${ev.serviceMethod}`); },
          },
        },
      ]),
    );
    await reg.mount("call");

    const result = (await reg.call("demo.svc.echo", ["x"], "worker")) as {
      echoed: unknown[];
    };
    expect(result.echoed).toEqual(["x"]);
    expect(calls).toEqual(["worker:demo.svc.echo"]);
  });

  it("railOrder 仅观察不执行", async () => {
    const reg = new CapabilityRegistry();
    reg.register(
      makePlugin("a", "svc.a", [
        { priority: 5, hooks: { onTask: () => "x" } },
      ]),
    );
    reg.register(
      makePlugin("b", "svc.b", [
        { priority: 1, hooks: { onTask: () => "y" } },
      ]),
    );
    // a 未挂载，不应出现在 order 里
    await reg.mount("b");
    expect(reg.railOrder("onTask", "worker")).toEqual(["b@1"]);
  });
});
