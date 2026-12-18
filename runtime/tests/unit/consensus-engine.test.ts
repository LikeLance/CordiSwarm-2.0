import { describe, expect, it } from "vitest";
import { Arbitrator } from "../../src/distributed/consensus/arbitrator.ts";
import {
  consensusContractSuite,
  type ConsensusEngine,
  type ConsensusStats,
  type ContractTestHarness,
} from "../../src/distributed/consensus/engine.ts";
import { GossipEngine } from "../../src/distributed/consensus/gossip.ts";
import { PbftEngine } from "../../src/distributed/consensus/pbft.ts";
import type { Message } from "../../src/distributed/types.ts";

const harness: ContractTestHarness = { test: (name, fn) => it(name, fn) };

/** 假引擎：decided() 恒返回给定统计（用于触发契约工厂的各违约分支） */
function fakeEngine(stats: ConsensusStats): ConsensusEngine {
  return {
    name: "gossip",
    propose: () => undefined,
    round: () => undefined,
    handle: (_msg: Message) => undefined,
    decided: () => stats,
  };
}

const okStats: ConsensusStats = { decided: "v", rounds: 1, messages: 2, agreementRate: 1, valid: true };

/** 立即执行（而非注册）契约用例并捕获违约异常，规避 vitest 的嵌套注册限制 */
function runContract(make: () => ConsensusEngine): Error[] {
  const errors: Error[] = [];
  consensusContractSuite(make, {
    test: (_name, fn) => {
      try {
        fn();
      } catch (e) {
        errors.push(e as Error);
      }
    },
  });
  return errors;
}

function expectContractError(make: () => ConsensusEngine, pattern: RegExp): void {
  const errors = runContract(make);
  expect(errors.some((e) => pattern.test(e.message))).toBe(true);
}

describe("consensus 契约工厂的违约分支（R08 防御面）", () => {
  it("expectShape：rounds 非法时抛契约违约", () => {
    expectContractError(() => fakeEngine({ ...okStats, rounds: -1 }), /契约违约：rounds/);
  });

  it("expectShape：messages 非法时抛契约违约", () => {
    expectContractError(() => fakeEngine({ ...okStats, messages: -1 }), /契约违约：messages/);
  });

  it("expectShape：agreementRate 越界时抛契约违约", () => {
    expectContractError(() => fakeEngine({ ...okStats, agreementRate: 1.5 }), /契约违约：agreementRate/);
  });

  it("expectShape：valid 非布尔时抛契约违约", () => {
    expectContractError(
      () => fakeEngine({ ...okStats, valid: "yes" as unknown as boolean }),
      /契约违约：valid/,
    );
  });

  it("诚实多数用例：agreement 违约时抛错", () => {
    expectContractError(() => fakeEngine({ ...okStats, agreementRate: 0.5 }), /agreement 违约/);
  });

  it("诚实多数用例：validity 违约时抛错", () => {
    expectContractError(() => fakeEngine({ ...okStats, valid: false }), /validity 违约/);
  });

  it("无提案用例：产生决议即抛错", () => {
    expectContractError(() => fakeEngine(okStats), /无提案却产生决议/);
  });
});

describe("consensus 引擎防御分支", () => {
  it("gossip：handle 接收垃圾 payload / 未知目标节点不抛异常", () => {
    const engine = new GossipEngine({ nodes: ["n0", "n1"], seed: 1 });
    expect(() =>
      engine.handle({ id: "x", from: "n0", to: "n1", step: 0, seq: 0, kind: "consensus:gossip:push", payload: null }),
    ).not.toThrow();
    expect(() =>
      engine.handle({ id: "x", from: "n0", to: "n1", step: 0, seq: 0, kind: "consensus:gossip:push", payload: "junk" }),
    ).not.toThrow();
    expect(() =>
      engine.handle({ id: "x", from: "n0", to: "ghost", step: 0, seq: 0, kind: "consensus:gossip:push", payload: {} }),
    ).not.toThrow();
    const valid = { id: "valid", from: "n0", to: "n1", step: 0, seq: 1, kind: "consensus:gossip:push", payload: { round: 1, value: "v" } } as const;
    expect(() => engine.handle({ ...valid, payload: { round: "bad", value: "v" } } as never)).not.toThrow();
    engine.handle(valid);
    expect(() => engine.handle(valid)).not.toThrow();
    expect(() => engine.handle(null as never)).not.toThrow();
  });

  it("gossip：未知提案者 propose 静默忽略", () => {
    const engine = new GossipEngine({ nodes: ["n0", "n1"], seed: 2 });
    expect(() => engine.propose({ id: "p", value: "v", proposer: "ghost" })).not.toThrow();
    expect(engine.decided().decided).toBeNull();
  });

  it("pbft：2F+1 > N 时构造抛错", () => {
    expect(() => new PbftEngine({ nodes: ["n0", "n1"], f: 1, seed: 1 })).toThrow(/2F\+1/);
  });

  it("pbft：handle 未知目标节点不抛异常", () => {
    const engine = new PbftEngine({ nodes: ["n0", "n1", "n2"], f: 0, seed: 1 });
    expect(() =>
      engine.handle({ id: "x", from: "n0", to: "ghost", step: 0, seq: 0, kind: "consensus:pbft:prepare", payload: null }),
    ).not.toThrow();
    expect(() => engine.handle(null as never)).not.toThrow();
  });

  it("pbft：无诚实节点时 agreementRate=0，轮次上限阻止继续推进", () => {
    const engine = new PbftEngine({
      nodes: ["n0", "n1"],
      f: 0,
      seed: 3,
      byzantine: ["n0", "n1"],
      maxRounds: 1,
    });
    engine.propose({ id: "p", value: "v", proposer: "n0" });
    engine.round();
    engine.round();
    expect(engine.decided().decided).toBeNull();
    expect(engine.decided().rounds).toBe(1);
    expect(engine.decided().agreementRate).toBe(0);
  });

  it("pbft：未知提案者 propose 静默忽略", () => {
    const engine = new PbftEngine({ nodes: ["n0", "n1", "n2"], f: 0, seed: 2 });
    expect(() => engine.propose({ id: "p", value: "v", proposer: "ghost" })).not.toThrow();
  });
});

describe("arbitrator 参数校验与诊断接口", () => {
  it("claim 参数非法时抛中文错误", () => {
    const arb = new Arbitrator();
    expect(() => arb.claim("", "n0", 1, 0)).toThrow(/resource/);
    expect(() => arb.claim("r0", "", 1, 0)).toThrow(/node/);
    expect(() => arb.claim("r0", "n0", 1, -1)).toThrow(/step/);
  });

  it("tick 参数非法时抛中文错误", () => {
    const arb = new Arbitrator();
    expect(() => arb.tick(-1)).toThrow(/step/);
  });

  it("ttl 非法时构造抛错", () => {
    expect(() => new Arbitrator({ ttl: 0 })).toThrow(/ttl/);
  });

  it("records() 返回历史裁决副本，pendingClaims() 统计排队数", () => {
    const arb = new Arbitrator({ ttl: 2 });
    arb.claim("r0", "n0", 1, 0);
    arb.claim("r0", "n1", 2, 1);
    expect(arb.pendingClaims()).toBe(1);
    expect(arb.tick(2)).toHaveLength(1);
    expect(arb.pendingClaims()).toBe(0);
    const recs = arb.records();
    expect(recs).toHaveLength(1);
    expect(recs[0].winner).toBe("n1");
  });
});
