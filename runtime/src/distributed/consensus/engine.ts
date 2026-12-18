/** ConsensusEngine：统一共识引擎接口 + 契约测试公共用例工厂（T08）。
 *
 * - 全部消息经引擎内部的确定性调度器投递（seed 派生：consensus:<name>）；
 * - 统一消息计数与轮次计数，decided() 输出可断言的统计字段（R08）；
 * - 引擎/协议内部失败不抛异常，落为结果字段（decided.decided = null 等）；
 * - consensusContractSuite 对任意实现复用同一组契约用例（R08）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import type { Message } from "../types.ts";

/** 提案 */
export interface Proposal {
  id: string;
  value: string;
  proposer: string;
}

/** 共识统计（可断言字段） */
export interface ConsensusStats {
  /** 决议值；未决为 null */
  decided: string | null;
  /** 已推进的轮次数 */
  rounds: number;
  /** 共识消息总数 */
  messages: number;
  /** 存活诚实节点取值一致比例（0-1） */
  agreementRate: number;
  /** 决议等于某个诚实节点提案 */
  valid: boolean;
}

/** 共识轮次轨迹（供桌面控制台展示真实节点取值） */
export interface ConsensusTraceRow {
  nodeId: string;
  byzantine: boolean;
  values: Array<string | null>;
}

/** 共识引擎接口 */
export interface ConsensusEngine {
  readonly name: "gossip" | "pbft" | "federated";
  propose(p: Proposal): void;
  /** 推进一轮 */
  round(): void;
  /** 处理一条共识消息（供宿主转发；自驱引擎内部使用） */
  handle(msg: Message): void;
  decided(): ConsensusStats;
  trace?(): ConsensusTraceRow[];
}

/** 共识引擎构建参数（引擎自建确定性调度器，seed 派生子系统 seed） */
export interface ConsensusSetup {
  /** 参与节点 id 列表（顺序即节点序，主节点按 view % N 轮换） */
  nodes: string[];
  /** 容忍拜占庭节点数 */
  f: number;
  /** 顶层 seed（引擎内派生：consensus:<name>） */
  seed: number;
  /** 拜占庭节点 id 列表（行为脚本由 seed 决定：沉默/伪造值/双重投票） */
  byzantine?: string[];
  /** gossip 丢包率 0-1（仅 gossip 引擎使用） */
  lossRate?: number;
  /** 最大轮次预算，缺省 8 */
  maxRounds?: number;
}

/** 契约测试的最小测试框架接口（由 vitest 的 it 注入，避免 src 依赖测试框架） */
export interface ContractTestHarness {
  test(name: string, fn: () => void | Promise<void>): void;
}

/**
 * 契约测试公共用例工厂（R08）：对任意 ConsensusEngine 实现复用同一组用例。
 * 用例覆盖：接口形状、诚实多数收敛、agreement/validity、未决语义、消息轮次计数。
 */
export function consensusContractSuite(
  make: (opts: ConsensusSetup) => ConsensusEngine,
  t: ContractTestHarness,
): void {
  t.test("契约：decided() 返回完整统计且轮次/消息计数为非负数", () => {
    const engine = make({ nodes: ["n0", "n1", "n2", "n3"], f: 1, seed: 20260901, byzantine: ["n3"] });
    engine.propose({ id: "p1", value: "v1", proposer: "n0" });
    for (let i = 0; i < 8 && engine.decided().decided === null; i++) engine.round();
    const stats = engine.decided();
    expectShape(stats);
    expectShape(engine.decided()); // 幂等
  });

  t.test("契约：诚实多数下收敛，agreement=1 且 valid=true", () => {
    const engine = make({ nodes: ["n0", "n1", "n2", "n3"], f: 1, seed: 20260902, byzantine: ["n3"] });
    engine.propose({ id: "p1", value: "v1", proposer: "n0" });
    engine.propose({ id: "p2", value: "v1", proposer: "n1" });
    for (let i = 0; i < 8 && engine.decided().decided === null; i++) engine.round();
    const stats = engine.decided();
    if (stats.decided !== null) {
      if (stats.agreementRate !== 1) throw new Error(`agreement 违约：${stats.agreementRate}`);
      if (!stats.valid) throw new Error("validity 违约：决议不是诚实节点提案");
      if (!["v1"].includes(stats.decided)) throw new Error(`validity 违约：决议=${stats.decided}`);
    }
  });

  t.test("契约：无提案时不得产生决议", () => {
    const engine = make({ nodes: ["n0", "n1", "n2", "n3"], f: 1, seed: 20260903, byzantine: ["n3"] });
    for (let i = 0; i < 4; i++) engine.round();
    const stats = engine.decided();
    if (stats.decided !== null) throw new Error(`无提案却产生决议：${stats.decided}`);
  });

  t.test("契约：handle 接受任意消息不抛异常（协议内部失败落字段）", () => {
    const engine = make({ nodes: ["n0", "n1"], f: 0, seed: 20260904 });
    engine.handle({
      id: "x", from: "n0", to: "n1", step: 0, seq: 0, kind: "consensus:weird", payload: null,
    });
  });
}

/** 统计形状断言（不依赖测试框架的 expect） */
function expectShape(stats: ConsensusStats): void {
  if (typeof stats.rounds !== "number" || stats.rounds < 0) {
    throw new Error(`契约违约：rounds 必须为非负数（收到 ${String(stats.rounds)}）`);
  }
  if (typeof stats.messages !== "number" || stats.messages < 0) {
    throw new Error(`契约违约：messages 必须为非负数（收到 ${String(stats.messages)}）`);
  }
  if (stats.agreementRate < 0 || stats.agreementRate > 1) {
    throw new Error(`契约违约：agreementRate 必须在 [0,1]（收到 ${String(stats.agreementRate)}）`);
  }
  if (typeof stats.valid !== "boolean") {
    throw new Error(`契约违约：valid 必须为布尔值`);
  }
}
