import { describe, expect, it } from "vitest";
import {
  auditForbidden,
  canonicalJson,
  deriveSeed,
  fnv1aHex,
  subRng,
} from "../../src/distributed/determinism.ts";
import {
  ClusterNodeLike,
  DeterministicScheduler,
} from "../../src/distributed/scheduler.ts";
import type { Message } from "../../src/distributed/types.ts";

/** 测试桩节点：记录收到的消息 */
function makeStubNodes(ids: string[]): Array<{ id: string; received: Message[]; receive(msg: Message): void }> {
  return ids.map((id) => {
    const received: Message[] = [];
    return {
      id,
      received,
      receive(msg: Message): void {
        received.push(msg);
      },
    };
  });
}

/** 便捷发消息 */
function send(s: DeterministicScheduler, from: string, to: string, seq: number, kind = "test"): void {
  s.send({ id: `${from}-${seq}`, from, to, step: s.now(), seq, kind, payload: null });
}

describe("deterministic-scheduler", () => {
  it("同 seed 两次运行的完整事件序列摘要相同，不同 seed 不同", () => {
    const run = (seed: number): string => {
      const nodes = makeStubNodes(["a", "b", "c"]);
      const s = new DeterministicScheduler({ nodes, seed, faults: { lossRate: 0.3, dupRate: 0.2, reorderRate: 0.4 } });
      let seq = 0;
      for (let i = 0; i < 30; i++) {
        send(s, nodes[i % 3].id, nodes[(i + 1) % 3].id, seq++);
      }
      s.step(6);
      return s.digest();
    };
    const a1 = run(20260901);
    const a2 = run(20260901);
    const b = run(20260902);
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
  });

  it("不读取真实时钟与全局随机源（冻结检查工具计数为 0）", () => {
    const nodes = makeStubNodes(["a", "b"]);
    let digest = "";
    const audit = auditForbidden(() => {
      const s = new DeterministicScheduler({ nodes, seed: 7, faults: { lossRate: 0.5, delaySteps: 2 } });
      send(s, "a", "b", 0);
      s.step(5);
      digest = s.digest();
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
    expect(digest).not.toBe("");
  });

  it("冻结 Date.now 与 Math.random 后结果不变（R03）", () => {
    const run = (): string => {
      const nodes = makeStubNodes(["a", "b"]);
      const s = new DeterministicScheduler({ nodes, seed: 42, faults: { lossRate: 0.4 } });
      send(s, "a", "b", 0);
      s.step(3);
      return s.digest();
    };
    const realNow = Date.now;
    const realRandom = Math.random;
    Date.now = () => 1234567890;
    Math.random = () => 0.999;
    try {
      const withFrozen = run();
      // 还原后再跑一次对照
      Date.now = realNow;
      Math.random = realRandom;
      expect(withFrozen).toBe(run());
    } finally {
      Date.now = realNow;
      Math.random = realRandom;
    }
  });

  it("注入参数相同时事件总数为确定值", () => {
    const run = (): { total: number; digest: string } => {
      const nodes = makeStubNodes(["a", "b", "c", "d"]);
      const s = new DeterministicScheduler({ nodes, seed: 99, faults: { lossRate: 0.25, dupRate: 0.25 } });
      let seq = 0;
      for (let i = 0; i < 40; i++) send(s, nodes[i % 4].id, nodes[(i + 1) % 4].id, seq++);
      s.step(8);
      return { total: s.eventLog().length, digest: s.digest() };
    };
    const a = run();
    const b = run();
    expect(a).toEqual(b);
  });

  it("delay 故障：消息在 now+1+delaySteps 步投递", () => {
    const nodes = makeStubNodes(["a", "b"]);
    const s = new DeterministicScheduler({ nodes, seed: 1, faults: { delaySteps: 2 } });
    send(s, "a", "b", 0);
    s.step(2);
    expect(nodes[0].received).toHaveLength(0);
    expect(nodes[1].received).toHaveLength(0);
    s.step(1);
    expect(nodes[1].received).toHaveLength(1);
    expect(s.now()).toBe(3);
  });

  it("loss 故障：被丢弃的消息不投递且记录 drop 事件", () => {
    const nodes = makeStubNodes(["a", "b"]);
    const s = new DeterministicScheduler({ nodes, seed: 5, faults: { lossRate: 1 } });
    send(s, "a", "b", 0);
    const [r] = s.step(1);
    expect(nodes[1].received).toHaveLength(0);
    expect(r.delivered).toBe(0);
    // 故障决策事件记录在发送步（步 0），查询全局事件日志
    expect(s.eventLog().some((e) => e.kind === "drop" && e.reason === "loss")).toBe(true);
  });

  it("dup 故障：同一条消息投递两次", () => {
    const nodes = makeStubNodes(["a", "b"]);
    const s = new DeterministicScheduler({ nodes, seed: 11, faults: { dupRate: 1 } });
    send(s, "a", "b", 0);
    s.step(1);
    expect(nodes[1].received).toHaveLength(2);
    expect(s.eventLog().some((e) => e.kind === "dup")).toBe(true);
  });

  it("reorder 故障：同步内到达序被交换", () => {
    const nodes = makeStubNodes(["a", "b"]);
    const s = new DeterministicScheduler({ nodes, seed: 21, faults: { reorderRate: 1 } });
    send(s, "a", "b", 0);
    send(s, "a", "b", 1);
    s.step(1);
    expect(s.eventLog().some((e) => e.kind === "reorder")).toBe(true);
    // 两条消息都被投递，但顺序与发送序不同（同 seed 下确定）
    const got = nodes[1].received.map((m) => m.seq);
    expect(got.sort()).toEqual([0, 1]);
  });

  it("partition 故障：跨隔离组丢弃、组内正常", () => {
    const nodes = makeStubNodes(["a", "b", "c"]);
    const s = new DeterministicScheduler({
      nodes,
      seed: 3,
      faults: { partition: [[["a"], ["b"]]] },
    });
    send(s, "a", "b", 0); // 跨组 → 丢
    send(s, "a", "c", 1); // 组外 → 正常
    const [r] = s.step(1);
    expect(nodes[1].received).toHaveLength(0);
    expect(nodes[2].received).toHaveLength(1);
    expect(r.delivered).toBe(1);
    expect(s.eventLog().some((e) => e.kind === "drop" && e.reason === "partition")).toBe(true);
  });

  it("fromStep/durationSteps 窗口外的消息不受故障影响", () => {
    const nodes = makeStubNodes(["a", "b"]);
    const s = new DeterministicScheduler({ nodes, seed: 2, faults: { lossRate: 1, fromStep: 5, durationSteps: 10 } });
    send(s, "a", "b", 0); // 步 0，窗口外 → 正常投递
    s.step(1);
    expect(nodes[1].received).toHaveLength(1);
  });

  it("digest 与 FNV-1a(canonicalJson(eventLog)) 一致", () => {
    const nodes = makeStubNodes(["a", "b"]);
    const s = new DeterministicScheduler({ nodes, seed: 8 });
    send(s, "a", "b", 0);
    s.step(1);
    expect(s.digest()).toBe(fnv1aHex(canonicalJson(s.eventLog())));
  });

  it("isByzantine 标记与 deriveSeed 派生一致性", () => {
    const nodes = makeStubNodes(["a", "b"]);
    const s = new DeterministicScheduler({ nodes, seed: 4, faults: { byzantine: ["b"] } });
    expect(s.isByzantine("b")).toBe(true);
    expect(s.isByzantine("a")).toBe(false);
    expect(deriveSeed(20260901, "scheduler")).toBe(deriveSeed(20260901, "scheduler"));
    expect(deriveSeed(20260901, "scheduler")).not.toBe(deriveSeed(20260901, "share"));
  });

  it("参数非法时抛中文错误", () => {
    const nodes = makeStubNodes(["a"]);
    expect(() => new DeterministicScheduler({ nodes: [], seed: 1 })).toThrow(/nodes/);
    expect(() => new DeterministicScheduler({ nodes, seed: -1 })).toThrow(/seed/);
    const s = new DeterministicScheduler({ nodes, seed: 1 });
    expect(() => send(s, "ghost", "a", 0)).toThrow(/msg\.from/);
    expect(() => send(s, "a", "ghost", 0)).toThrow(/msg\.to/);
    expect(() => s.send({ id: "x", from: "a", to: "a", step: 0, seq: 1.5, kind: "t", payload: null })).toThrow(/msg\.seq/);
    expect(() => s.send({ id: "x", from: "a", to: "a", step: 9, seq: 0, kind: "t", payload: null })).toThrow(/msg\.step/);
    expect(() => s.step(0)).toThrow(/count/);
  });

  it("pending 返回待投递消息数；eventLog 返回副本（外部修改不影响内部）", () => {
    const nodes = makeStubNodes(["a", "b"]);
    const s = new DeterministicScheduler({ nodes, seed: 1 });
    send(s, "a", "b", 0);
    expect(s.pending()).toBe(1);
    s.step(1);
    expect(s.pending()).toBe(0);
    const log = s.eventLog();
    const before = s.digest();
    log.push({ step: 99, kind: "deliver", msgId: "fake", from: "a", to: "b" });
    expect(s.digest()).toBe(before);
  });

  it("超过 maxSteps 抛错（防失控循环）", () => {
    const nodes = makeStubNodes(["a"]);
    const s = new DeterministicScheduler({ nodes, seed: 1, maxSteps: 3 });
    expect(() => s.step(4)).toThrow(/maxSteps/);
  });

  it("ClusterNodeLike 满足最小接口（收件箱由节点自行维护）", () => {
    const stub: ClusterNodeLike = { id: "s", receive: () => {} };
    const nodes = makeStubNodes(["a"]);
    const s = new DeterministicScheduler({ nodes: [...nodes, stub], seed: 1 });
    send(s, "a", "s", 0);
    const [r] = s.step(1);
    expect(r.delivered).toBe(1);
  });
});

describe("determinism 原语", () => {
  it("subRng：同 (seed, contextKey) 派生相同序列", () => {
    const a = subRng(20260901, "consensus:gossip");
    const b = subRng(20260901, "consensus:gossip");
    const seqA = [a(), a(), a()];
    const seqB = [b(), b(), b()];
    expect(seqA).toEqual(seqB);
    expect(subRng(20260901, "optimizer")()).not.toBe(seqA[0]);
  });

  it("auditForbidden：探测 Date.now / Math.random 违禁调用", () => {
    const bad = auditForbidden(() => {
      Date.now();
      Math.random();
    });
    expect(bad.dateNowCalls).toBe(1);
    expect(bad.mathRandomCalls).toBe(1);
    // 全局对象已还原
    expect(Date.now()).toBeGreaterThan(0);
    expect(typeof Math.random()).toBe("number");
  });

  it("canonicalJson：键序稳定与边界值", () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(canonicalJson({ z: { y: [3, { k: null, j: undefined }] } })).toBe('{"z":{"y":[3,{"k":null}]}}');
    expect(canonicalJson(undefined)).toBe("null");
    expect(canonicalJson(NaN)).toBe('"NaN"');
    expect(canonicalJson(Infinity)).toBe('"Infinity"');
    expect(canonicalJson(1n)).toBe('"1"');
    expect(canonicalJson({ f: () => 1, s: Symbol("x") as unknown, ok: 1 })).toBe('{"ok":1}');
    expect(canonicalJson([() => 1])).toBe("[null]");
  });
});
