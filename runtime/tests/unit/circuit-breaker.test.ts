/** 熔断器 / 组件降级 / 异常摘除单测（u-e36 U05–U07）：三态迁移 / 滑窗 / 摘除联动 / 隔离时延。 */

import { describe, expect, it } from "vitest";
import { CircuitBreaker, CircuitBreakerRegistry } from "../../src/distributed/circuit-breaker.ts";
import { ComponentRegistry, FaultIsolator } from "../../src/distributed/isolation.ts";
import { ClusterNode } from "../../src/distributed/node.ts";
import { DeterministicScheduler } from "../../src/distributed/scheduler.ts";
import { StateShareLayer } from "../../src/distributed/state-share.ts";

describe("CircuitBreaker 三态迁移", () => {
  it("closed 滑窗失败率过阈值 → open（熔断）", () => {
    const cb = new CircuitBreaker("breaker:n1", { windowSteps: 3, failureThreshold: 0.5, openCooldownSteps: 2, halfOpenProbes: 2 });
    expect(cb.snapshot().state).toBe("closed");
    cb.record(true, 0);
    cb.record(true, 1);
    expect(cb.snapshot().state).toBe("closed");
    cb.record(false, 2);
    cb.record(false, 3); // 滑窗 [1,3]：2 失败 2 成功 → 1.0 ≥ 0.5
    expect(cb.snapshot().state).toBe("open");
    expect(cb.shouldSend()).toBe(false); // 消息队列隔离
    expect(cb.snapshot().failures).toBe(2);
    expect(cb.snapshot().lastFailureStep).toBe(3);
  });

  it("open 冷却未满保持 open，期满 → half-open（半开放行探针）", () => {
    const cb = new CircuitBreaker("breaker:n2", { windowSteps: 4, failureThreshold: 0.5, openCooldownSteps: 2, halfOpenProbes: 2 });
    cb.record(true, 0);
    cb.record(true, 1);
    cb.record(true, 2);
    cb.record(false, 3); // 窗口 [0,3]：1/4=0.25 < 0.5 → 仍 closed
    expect(cb.snapshot().state).toBe("closed");
    cb.record(false, 4); // 窗口 [1,4]：2/4=0.5 ≥ 0.5 → open（openStep=4）
    expect(cb.snapshot().state).toBe("open");
    expect(cb.tick(5)).toBe("open"); // 5-4=1 < 2
    expect(cb.tick(6)).toBe("half-open"); // 6-4=2 ≥ 2
    expect(cb.shouldSend()).toBe(true);
  });

  it("half-open 探针全成功 → closed 自愈；任一失败 → 回 open 且冷却重计时", () => {
    const ok = new CircuitBreaker("breaker:ok", { windowSteps: 2, failureThreshold: 0.5, openCooldownSteps: 1, halfOpenProbes: 2 });
    ok.record(false, 0);
    ok.record(false, 1);
    ok.tick(2); // → half-open
    expect(ok.record(true, 2)).toBe("half-open"); // 探针 1
    expect(ok.record(true, 3)).toBe("closed"); // 探针 2 用尽且无失败 → 自愈
    expect(ok.shouldSend()).toBe(true);

    const fail = new CircuitBreaker("breaker:fail", { windowSteps: 2, failureThreshold: 0.5, openCooldownSteps: 1, halfOpenProbes: 2 });
    fail.record(false, 0);
    fail.record(false, 1);
    fail.tick(2); // → half-open
    expect(fail.record(true, 2)).toBe("half-open");
    expect(fail.record(false, 3)).toBe("open"); // 探针失败 → 回 open
    expect(fail.snapshot().lastFailureStep).toBe(3);
  });

  it("open 下 record 被拒绝（消息队列隔离：不接收新结果）", () => {
    const cb = new CircuitBreaker("breaker:n3", { windowSteps: 1, failureThreshold: 1, openCooldownSteps: 1, halfOpenProbes: 1 });
    cb.record(false, 0);
    expect(cb.snapshot().state).toBe("open");
    const snap = cb.snapshot();
    cb.record(true, 1); // open 下忽略
    expect(cb.snapshot().state).toBe("open");
    expect(cb.snapshot().failures).toBe(snap.failures);
  });

  it("参数校验：非法 target / 窗口 / 阈值 / 探针 / step 抛中文错误", () => {
    expect(() => new CircuitBreaker("")).toThrow(/非空字符串/);
    expect(() => new CircuitBreaker("t", { windowSteps: 0 })).toThrow(/windowSteps/);
    expect(() => new CircuitBreaker("t", { failureThreshold: 1.5 })).toThrow(/0-1/);
    expect(() => new CircuitBreaker("t", { openCooldownSteps: -1 })).toThrow(/非负整数/);
    expect(() => new CircuitBreaker("t", { halfOpenProbes: 0 })).toThrow(/正整数/);
    const cb = new CircuitBreaker("t");
    expect(() => cb.record("yes" as never, 0)).toThrow(/boolean/);
    expect(() => cb.record(true, -1)).toThrow(/非负整数/);
    expect(() => cb.tick(-1)).toThrow(/非负整数/);
  });
});

describe("CircuitBreakerRegistry 按目标聚合", () => {
  it("懒创建 + record/states 反映各目标状态 + tick 统一推进", () => {
    const reg = new CircuitBreakerRegistry();
    reg.record("breaker:n1", true, 0);
    reg.record("breaker:n1", true, 1);
    reg.record("breaker:n1", false, 2);
    reg.record("breaker:n1", false, 3); // 窗口 [0,3]：2/4=0.5 ≥ 0.5 → open（openStep=3）
    expect(reg.states()["breaker:n1"]).toBe("open");
    // 另一目标独立熔断
    expect(reg.states()["breaker:n2"]).toBeUndefined();
    reg.breaker("breaker:n2");
    expect(reg.states()["breaker:n2"]).toBe("closed");
    expect(reg.targets().sort()).toEqual(["breaker:n1", "breaker:n2"]);
    reg.tick(5); // 5-3=2 < 3（默认冷却 3 步）→ 未满仍 open
    expect(reg.states()["breaker:n1"]).toBe("open");
  });
});

describe("ComponentRegistry L1 组件热切换", () => {
  it("degrade 按声明序切换 fallback 并记录事件", () => {
    const reg = new ComponentRegistry();
    reg.register({ id: "tool-search", kind: "tool", primary: "srv-a", fallbacks: ["srv-b", "srv-c"], active: "srv-a" });
    const ev1 = reg.degrade("tool-search", 10);
    expect(ev1).toEqual({ componentId: "tool-search", kind: "tool", from: "srv-a", to: "srv-b", step: 10 });
    expect(reg.activeOf("tool-search")).toBe("srv-b");
    expect(reg.degraded("tool-search")).toBe(true);
    const ev2 = reg.degrade("tool-search", 11);
    expect(ev2!.to).toBe("srv-c");
    expect(reg.degrade("tool-search", 12)).toBeNull(); // 链尾无可用 fallback
    expect(reg.events()).toHaveLength(2);
  });

  it("非法注册：重复 id / active 不在链中 / 缺 primary 抛中文错误", () => {
    const reg = new ComponentRegistry();
    reg.register({ id: "c", kind: "memory", primary: "m-a", fallbacks: [], active: "m-a" });
    expect(() => reg.register({ id: "c", kind: "memory", primary: "m-b", fallbacks: [], active: "m-b" })).toThrow(/拒绝重复注册/);
    expect(() => reg.register({ id: "c2", kind: "tool", primary: "a", fallbacks: [], active: "ghost" })).toThrow(/active 不在/);
    expect(() => reg.register({ id: "c3", kind: "tool", primary: "", fallbacks: [], active: "" })).toThrow(/primary/);
    expect(() => reg.activeOf("ghost")).toThrow(/未注册组件/);
  });
});

describe("FaultIsolator 异常 Agent 自动摘除", () => {
  function build(seed: number) {
    const nodes = [
      new ClusterNode({ id: "n0", role: "aggregator" }),
      new ClusterNode({ id: "n1", role: "worker" }),
      new ClusterNode({ id: "n2", role: "worker" }),
      new ClusterNode({ id: "n3", role: "validator" }),
    ];
    const scheduler = new DeterministicScheduler({ nodes, seed });
    const stateShare = new StateShareLayer({
      nodes,
      scheduler,
      neighbors: { n0: ["n1", "n2", "n3"], n1: ["n0"], n2: ["n0"], n3: ["n0"] },
    });
    return { nodes, scheduler, stateShare };
  }

  it("isolate：crash + 邻居表剔除（不再收 gossip）+ 记录事件", () => {
    const { nodes, scheduler, stateShare } = build(20262001);
    const isolator = new FaultIsolator({ nodes, stateShare, scheduler });
    const faultStep = scheduler.now();
    scheduler.step(2); // 故障检测耗时 2 步
    const ev = isolator.isolate("n2", "heartbeat-timeout");
    expect(ev.nodeId).toBe("n2");
    expect(ev.step).toBe(faultStep + 2);
    expect(ev.reason).toBe("heartbeat-timeout");
    expect(nodes[2].alive).toBe(false);
    expect(stateShare.excludedNodes()).toEqual(["n2"]);
    expect(isolator.isolated()).toEqual(["n2"]);
    expect(isolator.events()).toHaveLength(1);

    // 隔离后不再收 gossip：n1 写入 → 2 轮 gossip 后 n2 状态保持空
    nodes[1].apply({ key: "k", value: "v", mode: "set" });
    for (let i = 0; i < 2; i++) {
      stateShare.syncRound();
      scheduler.step(1);
    }
    expect(nodes[2].state["k"]).toBeUndefined();
    // 存活节点正常收敛（n0/n1/n3 状态一致）
    expect(stateShare.check().consistent).toBe(true);
  });

  it("isolate 幂等：重复隔离返回既有事件", () => {
    const { nodes, scheduler, stateShare } = build(20262002);
    const isolator = new FaultIsolator({ nodes, stateShare, scheduler });
    const ev = isolator.isolate("n1", "crash");
    const again = isolator.isolate("n1", "crash");
    expect(again).toBe(ev);
    expect(isolator.events()).toHaveLength(1);
  });

  it("隔离时延 ≤ 8（指标 2）：isolateStep - faultStep", () => {
    const { nodes, scheduler, stateShare } = build(20262003);
    const isolator = new FaultIsolator({ nodes, stateShare, scheduler });
    const faultStep = scheduler.now();
    scheduler.step(3); // 检测→决策→执行 3 步内摘除
    isolator.isolate("n3", "byzantine");
    const latency = isolator.latencySteps(faultStep);
    expect(latency).toBe(3);
    expect(latency).toBeLessThanOrEqual(8);
    expect(isolator.latencySteps(faultStep + 99)).toBe(0); // 容错：负值钳 0
  });

  it("参数校验：未找到节点 / 空 reason / 非法 faultStep 抛中文错误", () => {
    const { nodes, scheduler, stateShare } = build(20262004);
    const isolator = new FaultIsolator({ nodes, stateShare, scheduler });
    expect(() => isolator.isolate("ghost", "x")).toThrow(/未找到节点/);
    expect(() => isolator.isolate("n1", "")).toThrow(/reason/);
    expect(() => isolator.latencySteps(-1)).toThrow(/非负整数/);
    expect(() => new FaultIsolator({ nodes: [], stateShare, scheduler })).toThrow(/非空数组/);
  });
});
