import { describe, expect, it } from "vitest";
import { ClusterNode } from "../../src/distributed/node.ts";
import { DeterministicScheduler } from "../../src/distributed/scheduler.ts";
import { TxLog, type TxRecord } from "../../src/distributed/txlog.ts";
import { TxCoordinator } from "../../src/distributed/transaction.ts";

/** 构建无共享层的纯净集群（事务协议测试用；faults 可选注入丢包等） */
function buildCluster(n: number, seed: number, faults?: Parameters<typeof DeterministicScheduler>[0]["faults"]): {
  nodes: ClusterNode[];
  scheduler: DeterministicScheduler;
  log: TxLog;
  tx: TxCoordinator;
} {
  const nodes = Array.from({ length: n }, (_, i) => new ClusterNode({ id: `n${i}`, role: "worker" }));
  const scheduler = new DeterministicScheduler({ nodes, seed, faults });
  const log = new TxLog();
  const tx = new TxCoordinator({ nodes, scheduler, log });
  return { nodes, scheduler, log, tx };
}

describe("txlog", () => {
  it("追加写与唯一性约束", () => {
    const log = new TxLog();
    const record: TxRecord = {
      txId: "t1", steps: [], participants: ["n0"], status: "pending",
      beginStep: 0, log: [{ step: 0, phase: "begin" }],
    };
    log.append(record);
    expect(() => log.append({ ...record })).toThrow(/txId/);
    expect(log.get("t1")).toBeDefined();
    expect(log.get("t2")).toBeUndefined();
  });

  it("all() 按 (beginStep, txId) 排序", () => {
    const log = new TxLog();
    for (const [id, step] of [["t3", 2], ["t1", 1], ["t2", 1]] as const) {
      log.append({
        txId: id, steps: [], participants: [], status: "pending",
        beginStep: step, log: [],
      });
    }
    expect(log.all().map((r) => r.txId)).toEqual(["t1", "t2", "t3"]);
  });
});

describe("transaction 2PC", () => {
  it("正常提交路径：多步跨节点事务全部落状态（R05）", () => {
    const { nodes, tx } = buildCluster(4, 20260901);
    tx.begin("t1", [
      { nodeId: "n1", op: { key: "alpha", value: 1, mode: "set" } },
      { nodeId: "n2", op: { key: "beta", value: 2, mode: "set" } },
      { nodeId: "n3", op: { key: "alpha", value: "n3", mode: "set" } },
    ]);
    const record = tx.run("t1");
    expect(record.status).toBe("committed");
    expect(record.endStep).toBeDefined();
    expect(nodes[1].state.alpha).toBe(1);
    expect(nodes[2].state.beta).toBe(2);
    expect(nodes[3].state.alpha).toBe("n3");
    expect(tx.hanging()).toHaveLength(0);
    // 相位日志完整
    const phases = record.log.map((e) => e.phase);
    expect(phases).toContain("begin");
    expect(phases).toContain("prepare");
    expect(phases).toContain("commit");
  });

  it("prepare 失败回滚路径：崩溃节点导致 abort 且无残留（R05）", () => {
    const { nodes, tx } = buildCluster(4, 20260902);
    tx.begin("t2", [
      { nodeId: "n1", op: { key: "x", value: 1, mode: "set" } },
      { nodeId: "n2", op: { key: "y", value: 2, mode: "set" } },
    ]);
    nodes[2].crash();
    const record = tx.run("t2");
    expect(record.status).toBe("aborted");
    // prepare 阶段即失败：所有节点状态与事务前一致（无残留）
    expect(nodes[1].state.x).toBeUndefined();
    expect(nodes[2].state.y).toBeUndefined();
    expect(tx.hanging()).toHaveLength(0);
  });

  it("单阶段推进 + 提交窗口超时 → hanging（R05 悬挂检测）", () => {
    const { nodes, tx } = buildCluster(4, 20260903);
    tx.begin("t3", [
      { nodeId: "n1", op: { key: "x", value: 1, mode: "set" } },
      { nodeId: "n2", op: { key: "y", value: 2, mode: "set" } },
    ]);
    const prepared = tx.run("t3", { singlePhase: true });
    expect(prepared.status).toBe("committing");
    // prepare 已通过但提交前 n2 崩溃：n1（存活）按 commit 决策应用，n2 未应用
    nodes[2].crash();
    const record = tx.run("t3");
    expect(record.status).toBe("hanging");
    expect(tx.hanging().map((r) => r.txId)).toEqual(["t3"]);
    expect(nodes[1].state.x).toBe(1);
    expect(nodes[2].state.y).toBeUndefined();
  });

  it("终态幂等：committed/aborted 事务重复 run 不再推进", () => {
    const { tx } = buildCluster(2, 20260904);
    tx.begin("t4", [{ nodeId: "n1", op: { key: "k", value: 1, mode: "set" } }]);
    tx.run("t4");
    const again = tx.run("t4");
    expect(again.status).toBe("committed");
  });

  it("同 seed 两次运行的事务事件序列摘要一致（确定性）", () => {
    const run = (seed: number): string => {
      const { scheduler, tx } = buildCluster(5, seed, { lossRate: 0.15 });
      for (let i = 0; i < 8; i++) {
        tx.begin(`tx-${i}`, [
          { nodeId: `n${(i % 4) + 1}`, op: { key: `k${i}`, value: i, mode: "set" } },
          { nodeId: `n${((i + 1) % 4) + 1}`, op: { key: `j${i}`, value: i * 2, mode: "set" } },
        ]);
        tx.run(`tx-${i}`);
      }
      return scheduler.digest();
    };
    expect(run(777)).toBe(run(777));
    expect(run(778)).not.toBe(run(777));
  });

  it("begin 参数非法时抛中文错误", () => {
    const { tx } = buildCluster(2, 20260905);
    expect(() => tx.begin("", [])).toThrow(/txId/);
    expect(() => tx.begin("t", [])).toThrow(/steps/);
    expect(() => tx.begin("t", [{ nodeId: "ghost", op: { key: "k", value: 1, mode: "set" } }])).toThrow(/未注册/);
    expect(() => tx.begin("t", [{ nodeId: "n1", op: { key: "", value: 1, mode: "set" } }])).toThrow(/操作非法/);
    expect(() => tx.run("nope")).toThrow(/未找到事务/);
  });

  it("R06 确定性重放：50 组日志 × 5 种节点顺序下终态一致", () => {
    for (let g = 0; g < 50; g++) {
      const seed = 20260906 + g;
      const { log, tx } = buildCluster(4, seed);
      for (let i = 0; i < 6; i++) {
        const txId = `t${g}-${i}`;
        tx.begin(txId, [
          { nodeId: `n${(i % 3) + 1}`, op: { key: `k${i}`, value: i, mode: "set" } },
        ]);
        tx.run(txId);
      }
      const logs = log.all();
      const rootSets = new Set<string>();
      const orders: number[][] = [
        [0, 1, 2, 3], [3, 2, 1, 0], [1, 3, 0, 2], [2, 0, 3, 1], [1, 0, 3, 2],
      ];
      for (const order of orders) {
        const replayNodes = order.map((i) => new ClusterNode({ id: `n${i}`, role: "worker" }));
        const roots = tx.replay(logs, replayNodes);
        // 键序归一后比较（对象键序随构建顺序不同）
        rootSets.add(JSON.stringify(Object.keys(roots).sort().map((k) => roots[k])));
      }
      expect(rootSets.size).toBe(1);
    }
  });
});
