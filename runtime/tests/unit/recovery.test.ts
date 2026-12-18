import { describe, expect, it } from "vitest";
import { recover } from "../../src/distributed/recovery.ts";
import { TxLog, type TxRecord } from "../../src/distributed/txlog.ts";
import { TxCoordinator } from "../../src/distributed/transaction.ts";
import { buildStarCluster } from "../helpers/cluster.ts";

/** 带事务协调器的星型集群 */
function build(n: number, seed: number) {
  const cluster = buildStarCluster(n, seed);
  const log = new TxLog();
  const tx = new TxCoordinator({ nodes: cluster.nodes, scheduler: cluster.scheduler, log });
  return { ...cluster, log, tx };
}

describe("recovery 恢复协议", () => {
  it("三段恢复：崩溃节点重启、状态补齐、根哈希一致、悬挂清零（R07）", () => {
    const { nodes, scheduler, share, log, tx } = build(8, 20260901);
    // 先提交事务，再经探针同步把全部状态收敛到所有节点
    tx.begin("t-ok", [{ nodeId: "n1", op: { key: "committed-k", value: "cv", mode: "set" } }]);
    tx.run("t-ok");
    share.probeLatency("n2", "base", "v1");
    const injectStep = scheduler.now();
    nodes[3].crash();
    nodes[3].state["base"] = "corrupted"; // 崩溃导致的本地状态损坏

    const report = recover(["n3"], { nodes, scheduler, txCoordinator: tx, stateShare: share, log, injectStep });
    expect(report.injectStep).toBe(injectStep);
    expect(report.detectStep).toBe(injectStep);
    expect(report.consistencyRate).toBe(1);
    expect(report.hungTxs).toBe(0);
    expect(nodes[3].alive).toBe(true);
    // 状态补齐：与供体一致（含已提交事务的键）
    expect(nodes[3].state["committed-k"]).toBe("cv");
    expect(nodes[3].state["base"]).toBe("v1");
    const check = share.check();
    expect(check.consistent).toBe(true);
  });

  it("悬挂事务恢复：pending 中止无残留；committing 按幂等重放完成提交", () => {
    const { nodes, scheduler, share, log, tx } = build(8, 20260902);
    // pending：参与者 prepare 前即崩溃 → 无提交决策 → 恢复后中止、无残留
    tx.begin("t-abort", [
      { nodeId: "n1", op: { key: "x", value: 1, mode: "set" } },
      { nodeId: "n5", op: { key: "y", value: 2, mode: "set" } },
    ]);
    nodes[5].crash();
    const aborted = tx.run("t-abort");
    expect(aborted.status).toBe("aborted");
    expect(nodes.filter((n) => n.state["y"] === 2).length).toBe(0);

    // committing：prepare 全 yes 后崩溃 → 提交决策已做出 → 恢复后幂等完成提交
    tx.begin("t-hang", [
      { nodeId: "n1", op: { key: "hx", value: 11, mode: "set" } },
      { nodeId: "n6", op: { key: "hy", value: 22, mode: "set" } },
    ]);
    tx.run("t-hang", { singlePhase: true });
    nodes[6].crash();
    const record = tx.run("t-hang"); // n6 已崩溃 → 提交窗口超时
    expect(record.status).toBe("hanging");

    const report = recover(["n6"], { nodes, scheduler, txCoordinator: tx, stateShare: share, log });
    expect(report.hungTxs).toBe(0);
    expect(record.status).toBe("committed");
    // 幂等完成 + 同步收敛：全部存活节点最终一致
    expect(nodes[1].state["hx"]).toBe(11);
    expect(nodes[6].state["hx"]).toBe(11);
    expect(nodes[6].state["hy"]).toBe(22);
    expect(report.consistencyRate).toBe(1);
    expect(share.check().consistent).toBe(true);
  });

  it("多节点同时崩溃的恢复", () => {
    const { nodes, scheduler, share, log, tx } = build(8, 20260903);
    share.probeLatency("n1", "data", 123);
    tx.begin("t-a", [{ nodeId: "n4", op: { key: "tk", value: "tv", mode: "set" } }]);
    tx.run("t-a");
    nodes[4].crash();
    nodes[6].crash();
    const report = recover(["n4", "n6"], { nodes, scheduler, txCoordinator: tx, stateShare: share, log });
    expect(report.consistencyRate).toBe(1);
    expect(report.hungTxs).toBe(0);
    expect(nodes[4].state["data"]).toBe(123);
    expect(nodes[6].state["tk"]).toBe("tv");
  });

  it("恢复协议三段流程的事件进入调度器日志（确定性摘要可复现）", () => {
    const build1 = (): { digest: string; report: ReturnType<typeof recover> } => {
      const { nodes, scheduler, share, log, tx } = build(8, 20260904);
      share.probeLatency("n1", "d", 1);
      nodes[2].crash();
      const report = recover(["n2"], { nodes, scheduler, txCoordinator: tx, stateShare: share, log });
      return { digest: scheduler.digest(), report };
    };
    const a = build1();
    const b = build1();
    expect(a.digest).toBe(b.digest);
    expect(a.report).toEqual(b.report);
  });

  it("未注册的崩溃节点抛中文错误", () => {
    const { nodes, scheduler, share, log, tx } = build(4, 20260905);
    expect(() => recover(["ghost"], { nodes, scheduler, txCoordinator: tx, stateShare: share, log })).toThrow(/未注册/);
  });

  it("pending 事务按崩溃参与者分别收口，空根快照返回完整率", () => {
    const env = build(4, 20260906);
    const pending = (txId: string, participant: string): TxRecord => ({
      txId,
      steps: [],
      participants: [participant],
      status: "pending",
      beginStep: 0,
      log: [],
    });
    env.log.append(pending("pending-other", "n2"));
    env.log.append(pending("pending-crashed", "n1"));

    const report = recover(["n1"], {
      nodes: env.nodes,
      scheduler: env.scheduler,
      txCoordinator: env.tx,
      stateShare: env.share,
      log: env.log,
    });
    expect(env.log.get("pending-other")?.status).toBe("pending");
    expect(env.log.get("pending-crashed")?.status).toBe("aborted");
    expect(report.hungTxs).toBe(1);

    const empty = build(4, 20260907);
    for (const node of empty.nodes) empty.share.exclude(node.id);
    const emptyReport = recover([], {
      nodes: empty.nodes,
      scheduler: empty.scheduler,
      txCoordinator: empty.tx,
      stateShare: empty.share,
      log: empty.log,
    });
    expect(emptyReport.consistencyRate).toBe(1);
    expect(emptyReport.recoverStep).toBe(8);
  });

  it("供体版本向量并列时按节点 id 稳定排序", () => {
    const env = build(4, 20260908);
    env.nodes.reverse();
    const report = recover(["n1"], {
      nodes: env.nodes,
      scheduler: env.scheduler,
      txCoordinator: env.tx,
      stateShare: env.share,
      log: env.log,
    });
    expect(report.consistencyRate).toBe(1);
    expect(env.nodes.find((node) => node.id === "n1")?.alive).toBe(true);
  });
});
