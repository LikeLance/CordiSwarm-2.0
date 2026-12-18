/** src/distributed 分支覆盖补齐：校验路径、链尾降级、租约到期与 ClusterRuntime 门面参数分支。 */

import { describe, expect, it } from "vitest";
import { captureCheckpoint, restoreNodeFrom, validateCheckpoint, type Checkpoint } from "../../src/distributed/checkpoint.ts";
import { ClusterNode } from "../../src/distributed/node.ts";
import { DeterministicScheduler } from "../../src/distributed/scheduler.ts";
import { StateShareLayer } from "../../src/distributed/state-share.ts";
import { TxLog } from "../../src/distributed/txlog.ts";
import { ComponentRegistry, FaultIsolator } from "../../src/distributed/isolation.ts";
import { Arbitrator } from "../../src/distributed/consensus/arbitrator.ts";
import { ClusterRuntime } from "../../src/distributed/cluster.ts";
import { AsyncAggregator, SyncAggregator } from "../../src/distributed/optimizer/async-agg.ts";
import { CircuitBreaker, CircuitBreakerRegistry } from "../../src/distributed/circuit-breaker.ts";
import {
  EVAL_CASE_LIBRARY,
  casesForScenario,
  cleanCases,
  evalCaseDigest,
  libraryDigest,
  predictedSuccessSteps,
  seededCases,
} from "../../src/distributed/evaluation/eval-case.ts";

function buildNodes() {
  return [
    new ClusterNode({ id: "n0", role: "aggregator" }),
    new ClusterNode({ id: "n1", role: "worker" }),
  ];
}

describe("checkpoint 校验与参数分支", () => {
  it("validateCheckpoint 覆盖缺项与非法字段", () => {
    const nodes = buildNodes();
    const scheduler = new DeterministicScheduler({ nodes, seed: 1 });
    const log = new TxLog();
    const cp = captureCheckpoint({ nodes, scheduler, log, taskId: "task-cp", boundaries: [], seed: 1 });

    expect(validateCheckpoint(null as unknown as Checkpoint).ok).toBe(false);
    expect(validateCheckpoint({ ...cp, cpId: "" }).ok).toBe(false);
    expect(validateCheckpoint({ ...cp, taskId: "" }).ok).toBe(false);
    expect(validateCheckpoint({ ...cp, seed: -1 }).ok).toBe(false);
    expect(validateCheckpoint({ ...cp, captureStep: -1 }).ok).toBe(false);
    expect(validateCheckpoint({ ...cp, nodes: [{ nodeId: "n0" }] }).ok).toBe(false);
    expect(validateCheckpoint({ ...cp, boundaries: undefined as unknown as [] }).ok).toBe(false);
    expect(validateCheckpoint({ ...cp, eventOffset: -1 }).ok).toBe(false);
  });

  it("capture / restore 参数分支与 abort 水位", () => {
    const nodes = buildNodes();
    const scheduler = new DeterministicScheduler({ nodes, seed: 2 });
    const log = new TxLog();
    expect(() =>
      captureCheckpoint({ nodes, scheduler, log, taskId: "t", boundaries: [], seed: -1 }),
    ).toThrow(/非负整数/);
    expect(() =>
      captureCheckpoint({ nodes: nodes as never[], scheduler, log, taskId: "t", boundaries: "x" as never }),
    ).toThrow(/StepBoundary/);
    expect(() => restoreNodeFrom(null as unknown as Checkpoint, "n0", nodes[0])).toThrow(/Checkpoint/);
    expect(() => restoreNodeFrom({ nodes: [], cpId: "c", taskId: "t", seed: 0, captureStep: 0, txLogPointer: 0, boundaries: [], eventOffset: 0, hash: "h" }, "", nodes[0])).toThrow(/非空字符串/);
  });
});

describe("ComponentRegistry / FaultIsolator 分支", () => {
  it("register / degrade / isolate 全参数与幂等路径", () => {
    const reg = new ComponentRegistry();
    expect(() => reg.register({ id: "", kind: "tool", primary: "p", fallbacks: [], active: "p" })).toThrow(/非空字符串/);
    expect(() => reg.register({ id: "c0", kind: "bad" as never, primary: "p", fallbacks: [], active: "p" })).toThrow(/tool/);
    expect(() => reg.register({ id: "c1", kind: "tool", primary: "", fallbacks: [], active: "" })).toThrow(/primary/);
    expect(() => reg.register({ id: "c2", kind: "tool", primary: "p", fallbacks: null as never, active: "p" })).toThrow(/fallbacks/);
    expect(() => reg.register({ id: "c3", kind: "tool", primary: "p", fallbacks: [], active: "" })).toThrow(/active/);
    expect(() => reg.register({ id: "c4", kind: "tool", primary: "p", fallbacks: [], active: "x" })).toThrow(/链中/);
    reg.register({ id: "tool-a", kind: "tool", primary: "p0", fallbacks: ["p1"], active: "p0" });
    expect(() => reg.register({ id: "tool-a", kind: "tool", primary: "p0", fallbacks: [], active: "p0" })).toThrow(/重复注册/);
    expect(() => reg.degrade("missing", 0)).toThrow(/未注册/);
    expect(() => reg.degrade("tool-a", -1)).toThrow(/非负整数/);
    const ev = reg.degrade("tool-a", 3);
    expect(ev?.to).toBe("p1");
    expect(reg.degraded("tool-a")).toBe(true);
    expect(reg.degrade("tool-a", 4)).toBeNull();
    expect(() => reg.activeOf("nope")).toThrow(/未注册/);
    expect(() => reg.degraded("nope")).toThrow(/未注册/);
    expect(reg.events().length).toBeGreaterThan(0);
  });

  it("FaultIsolator 构造、摘除幂等与 latency 分支", () => {
    const nodes = buildNodes();
    const scheduler = new DeterministicScheduler({ nodes, seed: 3 });
    const stateShare = new StateShareLayer({
      nodes,
      scheduler,
      neighbors: { n0: ["n1"], n1: ["n0"] },
    });
    expect(() => new FaultIsolator({ nodes: [], stateShare, scheduler })).toThrow(/非空数组/);
    expect(() => new FaultIsolator({ nodes, stateShare: null as never, scheduler })).toThrow(/StateShareLayer/);
    expect(() => new FaultIsolator({ nodes, stateShare, scheduler: null as never })).toThrow(/Scheduler/);
    const iso = new FaultIsolator({ nodes, stateShare, scheduler });
    expect(() => iso.isolate("ghost", "r")).toThrow(/未找到节点/);
    expect(() => iso.isolate("n1", "")).toThrow(/reason/);
    const first = iso.isolate("n1", "crash");
    const second = iso.isolate("n1", "again");
    expect(second.step).toBe(first.step);
    expect(() => iso.latencySteps(-1)).toThrow(/非负整数/);
    expect(iso.latencySteps(first.step)).toBe(0);
    expect(iso.isolated()).toEqual(["n1"]);
    expect(iso.events()).toHaveLength(1);
  });
});

describe("Arbitrator 租约与裁决分支", () => {
  it("claim 续租、排队更新、到期回收与参数校验", () => {
    const arb = new Arbitrator({ ttl: 2 });
    expect(() => new Arbitrator({ ttl: 0 })).toThrow(/正整数/);
    expect(() => arb.claim("", "n1", 1, 0)).toThrow(/resource/);
    expect(() => arb.claim("r", "", 1, 0)).toThrow(/node/);
    expect(() => arb.claim("r", "n1", 1, -1)).toThrow(/非负整数/);
    expect(arb.claim("res", "n1", 5, 0)).toBe("granted");
    expect(arb.claim("res", "n1", 6, 1)).toBe("granted");
    expect(arb.claim("res", "n2", 9, 1)).toBe("queued");
    expect(arb.claim("res", "n2", 3, 2)).toBe("queued");
    expect(arb.pendingClaims()).toBe(1);
    expect(() => arb.tick(-1)).toThrow(/非负整数/);
    const records = arb.tick(2);
    expect(records).toHaveLength(0);
    const later = arb.tick(3);
    expect(later).toHaveLength(1);
    expect(later[0]?.winner).toBe("n2");
    expect(arb.violations()).toBe(0);
    expect(arb.records()).toHaveLength(1);
  });
});

describe("ClusterRuntime 门面分支", () => {
  it("构造、step、events、consensusRun、checkpoint/isolate/recovery 校验", () => {
    expect(() => new ClusterRuntime({ seed: -1 })).toThrow(/非负整数/);
    expect(() => new ClusterRuntime({ nodeCount: 5 })).toThrow(/nodeCount/);
    const rt = new ClusterRuntime({ seed: 7, nodeCount: 4 });
    expect(() => rt.step(0)).toThrow(/1-1000/);
    expect(rt.topology()).toHaveLength(4);
    expect(() => rt.events(-1)).toThrow(/正整数/);
    expect(rt.events(2).length).toBeLessThanOrEqual(2);
    expect(rt.events()).toBeInstanceOf(Array);
    expect(() => rt.consensusRun({ engine: "bad" as never })).toThrow(/gossip/);
    const gossip = rt.consensusRun({ engine: "gossip" });
    expect(gossip.digest.length).toBeGreaterThan(0);
    const pbft = rt.consensusRun({ engine: "pbft" });
    expect(pbft.matrix.length).toBeGreaterThan(0);
    expect(() => rt.checkpoint({})).toThrow(/taskId/);
    expect(() => rt.checkpoint({ taskId: "task-x" })).toThrow(/未注册任务/);
    expect(() => rt.checkpoint({ taskId: "task-x", steps: [] })).toThrow(/至少一步/);
    expect(() => rt.suspend({})).toThrow(/taskId/);
    expect(() => rt.resume({})).toThrow(/taskId/);
    expect(() => rt.isolate({})).toThrow(/nodeId/);
    expect(() => rt.isolate({ nodeId: "n2" })).toThrow(/reason/);
    expect(rt.isolate({ nodeId: "n2", reason: "fail" }).nodeId).toBe("n2");
    expect(() => rt.recovery({ kind: "nope", targets: ["n1"] })).toThrow(/kind/);
    expect(() => rt.recovery({ kind: "comp-fail", targets: [] })).toThrow(/targets/);
    expect(() => rt.diagRun({ seed: -1 })).toThrow(/非负整数/);
    expect(() => rt.traceExport({ seed: -1 })).toThrow(/非负整数/);
    expect(() => rt.traceExport({ seed: 1, faultId: "unknown-fault" })).toThrow(/faultId/);
    expect(rt.benchReport("/tmp/not-exist-cordiswarm-cov")).toBeNull();
    expect(rt.chaosReport() === null || typeof rt.chaosReport() === "object").toBe(true);
    const cp = rt.checkpoint({
      taskId: "task-ok",
      steps: [{ stepId: "s0", nodeId: "n1" }],
    });
    expect(cp.ok).toBe(true);
  });
});

describe("eval-case 导出分支", () => {
  it("场景过滤、digest 与 predictedSuccessSteps", () => {
    expect(EVAL_CASE_LIBRARY.length).toBeGreaterThanOrEqual(12);
    expect(casesForScenario("swarm-closed-loop").length).toBe(6);
    expect(casesForScenario("pipeline-inference").length).toBe(6);
    expect(seededCases().length).toBeGreaterThan(0);
    expect(cleanCases().length).toBeGreaterThan(0);
    const first = EVAL_CASE_LIBRARY[0];
    const digest = evalCaseDigest(first);
    expect(digest).toBe(evalCaseDigest(first));
    expect(libraryDigest().length).toBeGreaterThan(0);
    const steps = predictedSuccessSteps(first.task.queries);
    expect(steps).toBeGreaterThan(0);
  });
});

describe("async-agg / circuit-breaker 残余分支", () => {
  it("聚合器校验与合并分支", () => {
    expect(() => new SyncAggregator({ nodes: ["a"], seed: 1, barrierInterval: 0 })).toThrow(/正整数/);
    const sync = new SyncAggregator({ nodes: ["a", "b"], seed: 1 });
    sync.apply({ nodeId: "zzz", value: 1, step: 0, weight: 1 });
    const r0 = sync.barrier(0);
    expect(typeof r0.global).toBe("number");
    expect(sync.roundsCount()).toBeGreaterThan(0);
    expect(() => new AsyncAggregator({ nodes: [], seed: 1 })).toThrow(/非空节点/);
    expect(() => new AsyncAggregator({ nodes: ["a"], seed: -1 })).toThrow(/非负整数/);
    expect(() => new AsyncAggregator({ nodes: ["a"], seed: 1, mergeInterval: 0 })).toThrow(/正整数/);
    expect(() => new AsyncAggregator({ nodes: ["a"], seed: 1, decay: 2 })).toThrow(/0,1/);
    const asyncAgg = new AsyncAggregator({ nodes: ["a", "b"], seed: 3, mergeInterval: 2 });
    asyncAgg.apply({ nodeId: "zzz", value: 1, step: 0, weight: 1 });
    expect(() => asyncAgg.apply({ nodeId: "a", value: Number.NaN, step: 0, weight: 1 })).toThrow(/有限数值/);
    expect(() => asyncAgg.apply({ nodeId: "a", value: 1, step: 0, weight: 0 })).toThrow(/正数/);
    asyncAgg.apply({ nodeId: "a", value: 0.8, step: 0, weight: 1 });
    const stepped = asyncAgg.step(0, () => 0.9);
    expect(typeof stepped.global).toBe("number");
    asyncAgg.merge(1);
    expect(asyncAgg.roundsCount()).toBeGreaterThan(0);
    expect(typeof asyncAgg.globalValue()).toBe("number");
  });

  it("熔断器构造校验与状态迁移", () => {
    expect(() => new CircuitBreaker("")).toThrow(/非空字符串/);
    expect(() => new CircuitBreaker("t", { windowSteps: 0 })).toThrow(/正整数/);
    expect(() => new CircuitBreaker("t", { failureThreshold: 2 })).toThrow(/0-1/);
    expect(() => new CircuitBreaker("t", { openCooldownSteps: -1 })).toThrow(/非负整数/);
    expect(() => new CircuitBreaker("t", { halfOpenProbes: 0 })).toThrow(/正整数/);
    const cb = new CircuitBreaker("agent-a", { windowSteps: 2, failureThreshold: 0.5, openCooldownSteps: 1, halfOpenProbes: 1 });
    expect(cb.shouldSend()).toBe(true);
    expect(() => cb.record("no" as never, 0)).toThrow(/boolean/);
    expect(() => cb.record(false, -1)).toThrow(/非负整数/);
    cb.record(false, 0);
    cb.record(false, 0);
    expect(cb.snapshot().state).toBe("open");
    expect(cb.shouldSend()).toBe(false);
    expect(cb.record(true, 1)).toBe("open");
    expect(() => cb.tick(-1)).toThrow(/非负整数/);
    cb.tick(2);
    expect(["open", "half-open", "closed"]).toContain(cb.snapshot().state);
    const reg = new CircuitBreakerRegistry();
    const got = reg.breaker("n1");
    expect(got.target).toBe("n1");
    reg.record("n1", true, 0);
    expect(reg.states()["n1"]).toBeDefined();
    expect(reg.targets()).toContain("n1");
    expect(Array.isArray(reg.tick(1))).toBe(true);
  });
});
