/** e2e replay（T18，M10）：同 seed 两次运行端到端复现。
 *
 * 运行一次完整会话（调度器 + 状态共享 + 2PC 事务），采集事件序列 FNV-1a 摘要；
 * 同 seed 从零再跑一遍，摘要与逐事件序列必须逐位一致（M10 复现凭据）。
 * 不同 seed 摘要不同（概率上），用于确认摘要对输入敏感。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { describe, expect, it } from "vitest";
import { ClusterRuntime } from "../../src/distributed/cluster.ts";
import { ClusterNode } from "../../src/distributed/node.ts";
import { DeterministicScheduler } from "../../src/distributed/scheduler.ts";
import type { SchedulerEvent } from "../../src/distributed/types.ts";

const SEED = 20260901;

/** 一次完整运行会话：4 节点，跑两笔事务 + 状态同步 + 推进 6 步，返回复现凭据 */
function runSession(seed: number): { digest: string; events: SchedulerEvent[] } {
  const rt = new ClusterRuntime({ seed, nodeCount: 4 });

  // t1：完整提交
  rt.txCoordinator.begin("t1", [
    { nodeId: "n0", op: { key: "a", value: 1, mode: "set" } },
    { nodeId: "n1", op: { key: "b", value: 2, mode: "set" } },
  ]);
  rt.txCoordinator.run("t1");

  // t2：singlePhase 推进到 prepare 后挂起（保持事件序列确定，不收口）
  rt.txCoordinator.begin("t2", [
    { nodeId: "n2", op: { key: "c", value: 3, mode: "set" } },
    { nodeId: "n3", op: { key: "d", value: 4, mode: "set" } },
  ]);
  rt.txCoordinator.run("t2", { singlePhase: true });

  // 推进逻辑步 + 状态同步轮次
  for (let i = 0; i < 6; i++) {
    rt.step(1);
    rt.stateShare.syncRound();
  }

  return { digest: rt.scheduler.digest(), events: rt.scheduler.eventLog() };
}

describe("e2e replay（M10）", () => {
  it("同 seed 两次运行：事件序列 FNV-1a 摘要逐位一致", () => {
    const a = runSession(SEED);
    const b = runSession(SEED);
    expect(a.digest).toBe(b.digest);
    expect(a.digest).toMatch(/^0x[0-9a-f]{8}$/);
  });

  it("同 seed 两次运行：完整事件序列逐事件一致（含投递步 / 来源 / 目标 / 载荷）", () => {
    const a = runSession(SEED);
    const b = runSession(SEED);
    expect(a.events.length).toBeGreaterThan(0);
    expect(a.events).toEqual(b.events);
  });

  it("不同 seed：事件摘要不同（概率上，丢包故障消费 seed 派生 PRNG）", () => {
    // 无故障时事件流与 seed 无关；注入丢包后，丢包决策由 seed 派生 RNG 决定，
    // 事件序列随之不同 → 摘要不同（M10「摘要对输入敏感」的佐证）。
    const runWithLoss = (seed: number): string => {
      const nodes = Array.from({ length: 4 }, (_, i) => new ClusterNode({ id: `n${i}`, role: i === 0 ? "aggregator" : "worker" }));
      const scheduler = new DeterministicScheduler({ nodes, seed, faults: { lossRate: 0.2 } });
      for (let k = 0; k < 10; k++) {
        for (const to of ["n1", "n2", "n3"]) {
          scheduler.send({ id: "", from: "n0", to, step: scheduler.now(), seq: k, kind: "sync", payload: { v: k } });
        }
        scheduler.step(1);
      }
      return scheduler.digest();
    };
    const a = runWithLoss(SEED);
    const b = runWithLoss(SEED + 1);
    expect(a).not.toBe(b);
  });

  it("cluster.status().digest 与调度器 digest 一致（RPC 数据源口径）", () => {
    const rt = new ClusterRuntime({ seed: SEED, nodeCount: 4 });
    rt.txCoordinator.begin("t1", [
      { nodeId: "n0", op: { key: "a", value: 1, mode: "set" } },
      { nodeId: "n1", op: { key: "b", value: 2, mode: "set" } },
    ]);
    rt.txCoordinator.run("t1");
    rt.step(3);
    expect(rt.status().digest).toBe(rt.scheduler.digest());
  });
});
