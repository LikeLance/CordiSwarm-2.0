import { describe, expect, it } from "vitest";
import { FederatedEngine } from "../../src/distributed/consensus/federated.ts";

describe("federated 占位（P1 未排期，Q1 决策）", () => {
  const engine = new FederatedEngine({ nodes: ["n0"], f: 0, seed: 1 });

  it("name 标识为 federated", () => {
    expect(engine.name).toBe("federated");
  });

  it("四个接口方法全部抛出明确的未排期错误（fail-fast）", () => {
    expect(() => engine.propose({ id: "p", value: "v", proposer: "n0" })).toThrow(/P1 占位/);
    expect(() => engine.round()).toThrow(/P1 占位/);
    expect(() =>
      engine.handle({ id: "x", from: "n0", to: "n0", step: 0, seq: 0, kind: "consensus:x", payload: null }),
    ).toThrow(/P1 占位/);
    expect(() => engine.decided()).toThrow(/P1 占位/);
  });
});
