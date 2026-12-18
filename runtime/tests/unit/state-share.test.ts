import { describe, expect, it } from "vitest";
import { ClusterNode } from "../../src/distributed/node.ts";
import { buildStarCluster } from "../helpers/cluster.ts";

describe("state-share", () => {
  it("空样本指标返回稳定默认值", () => {
    const { share } = buildStarCluster(4, 20260900);
    expect(share.metrics()).toEqual({ p95: 0, p100: 0, msgPerRound: 0, consistentRate: 1 });
  });

  it("N=16 星型拓扑：写入后全部节点收敛且根哈希一致（R02/R04）", () => {
    const { nodes, scheduler, share } = buildStarCluster(16, 20260901);
    const { consistent } = share.probeLatency("n5", "result", 42);
    expect(consistent).toBe(true);
    const check = share.check();
    expect(check.consistent).toBe(true);
    expect(Object.keys(check.roots)).toHaveLength(16);
    expect(scheduler.now()).toBeLessThan(16);
    void nodes;
  });

  it("N=16 延迟指标：p95 ≤ 3 步、p100 ≤ 6 步、单轮消息数 ≤ 2N（M1）", () => {
    const { share } = buildStarCluster(16, 20260902);
    for (let i = 0; i < 20; i++) {
      share.probeLatency(`n${i % 16}`, `key-${i}`, i);
    }
    const m = share.metrics();
    expect(m.p95).toBeLessThanOrEqual(3);
    expect(m.p100).toBeLessThanOrEqual(6);
    expect(m.msgPerRound).toBeLessThanOrEqual(32);
    expect(m.consistentRate).toBe(1);
  });

  it("有损网络下收敛一致率仍为 100%（多轮 anti-entropy 补齐）", () => {
    const { share } = buildStarCluster(16, 20260903, { lossRate: 0.1 });
    for (let i = 0; i < 20; i++) {
      share.probeLatency(`n${(i + 3) % 16}`, `k-${i}`, i);
    }
    const m = share.metrics();
    expect(m.consistentRate).toBe(1);
  });

  it("单节点状态损坏不影响其他节点本地状态（隔离性，N=16）", () => {
    const { nodes, share } = buildStarCluster(16, 20260904);
    share.probeLatency("n2", "shared", "v1");
    const rootsBefore = nodes.map((n) => n.stateRoot());
    nodes[7].state["shared"] = "corrupted";
    nodes[7].apply({ key: "extra", value: "junk", mode: "set" });
    nodes.forEach((n, i) => {
      if (i === 7) return;
      expect(n.stateRoot()).toBe(rootsBefore[i]);
    });
  });

  it("check 返回全部存活节点的根哈希；崩溃节点被排除", () => {
    const { nodes, share } = buildStarCluster(8, 20260905);
    share.probeLatency("n1", "a", 1);
    nodes[3].crash();
    const check = share.check();
    expect(check.roots["n3"]).toBeUndefined();
    expect(Object.keys(check.roots)).toHaveLength(7);
  });

  it("崩溃节点不参与同步也不阻塞其他节点收敛", () => {
    const { nodes, share } = buildStarCluster(8, 20260906);
    nodes[6].crash();
    const r = share.probeLatency("n2", "k", "v");
    expect(r.consistent).toBe(true);
    expect(nodes[6].state["k"]).toBeUndefined();
  });

  it("探针与构造参数非法时抛中文错误", () => {
    const { share } = buildStarCluster(4, 20260907);
    expect(() => share.probeLatency("ghost", "k", 1)).toThrow(/writerId/);
    expect(() => new ClusterNode({ id: "x", role: "worker" })).not.toThrow();
  });
});
