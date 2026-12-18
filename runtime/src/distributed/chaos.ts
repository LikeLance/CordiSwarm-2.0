/** 故障注入矩阵执行器（T15，R07/R34/M3）。
 *
 * - 数据驱动矩阵：8 类故障 × 3 组参数 = 24 用例，定义在代码内常量表 CHAOS_MATRIX，
 *   新增用例只加表行，不改执行逻辑（R34 数据驱动约束）；
 * - 事务类故障（crash/restart/partition/loss/dup/reorder/delay）：4 节点进程内集群
 *   （ClusterNode + DeterministicScheduler + StateShareLayer + TxCoordinator + TxLog），
 *   故障注入后统一走 recover() 恢复协议收口，校验最终一致、无悬挂事务、无双提交；
 * - 拜占庭类故障（byzantine）：类 PBFT 引擎按 (F, N) 三组参数跑共识，校验诚实多数收敛；
 * - 每个用例独立构建集群与种子（deriveSeed(顶层种子, "chaos:<caseId>")），全程确定性可复现；
 * - 用例字段与设计文档第 3 节一致：inject_step / detect_step / recover_step / consistency_rate /
 *   hung_txs / double_commit。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes；
 * 仅报告头的 generatedAt 使用真实时间（报告元数据，不影响结果可复现性）。
 */

import { deriveSeed } from "./determinism.ts";
import { ClusterNode } from "./node.ts";
import { DeterministicScheduler, type SchedulerFaults } from "./scheduler.ts";
import { StateShareLayer } from "./state-share.ts";
import { TxCoordinator } from "./transaction.ts";
import { TxLog } from "./txlog.ts";
import { recover } from "./recovery.ts";
import { PbftEngine } from "./consensus/pbft.ts";
import type { FaultKind } from "./types.ts";
import { tieredRecover, type RecoveryTier, type TieredRecoveryReport } from "./tiered-recovery.ts";
import { CircuitBreakerRegistry } from "./circuit-breaker.ts";
import { ComponentRegistry, FaultIsolator } from "./isolation.ts";
import { TaskResumeRegistry } from "./resume.ts";

/** 单用例结果（设计文档第 3 节字段） */
export interface ChaosCase {
  id: string;
  kind: FaultKind;
  /** 参数快照（声明式：速率/步数/分区对等） */
  params: Record<string, number | string[]>;
  /** 故障注入步（网络类 = 0，即构建起生效） */
  injectStep: number;
  /** 故障检测步（注入后推进到的逻辑步） */
  detectStep: number;
  /** 恢复完成步 */
  recoverStep: number;
  /** 收尾时全部存活节点状态根哈希一致率（0-1） */
  consistencyRate: number;
  /** 收口后剩余悬挂/未决事务数（期望 0） */
  hungTxs: number;
  /** 同一事务出现 ≥2 次成功 commit 相位的计数（期望 0） */
  doubleCommit: number;
  pass: boolean;
}

/** 混沌报告（设计文档第 3 节字段） */
export interface ChaosReport {
  generatedAt: string;
  total: number;
  passed: number;
  cases: ChaosCase[];
}

/** 矩阵定义：caseId → (kind, params)。数据驱动，新增用例只加表行。 */
interface ChaosCaseSpec {
  id: string;
  kind: FaultKind;
  params: Record<string, number | string[]>;
}

const CHAOS_MATRIX: readonly ChaosCaseSpec[] = [
  // ── crash：崩溃时机与崩溃范围（after = 崩溃后推进步数）──
  { id: "crash-single-early", kind: "crash", params: { count: 1, after: 2 } },
  { id: "crash-single-late", kind: "crash", params: { count: 1, after: 5 } },
  { id: "crash-multi", kind: "crash", params: { count: 2, after: 2 } },
  // ── restart：崩溃后重启前推进步数（重启越晚，陈旧越深）──
  { id: "restart-early", kind: "restart", params: { count: 1, after: 1 } },
  { id: "restart-mid", kind: "restart", params: { count: 1, after: 3 } },
  { id: "restart-late", kind: "restart", params: { count: 2, after: 5 } },
  // ── partition：分区对（n0 侧 / 其余侧），dur = 故障窗口步数 ──
  { id: "partition-pair", kind: "partition", params: { pairs: ["n0;n1,n2,n3"], dur: 10 } },
  { id: "partition-minority", kind: "partition", params: { pairs: ["n1;n0,n2,n3"], dur: 10 } },
  { id: "partition-long", kind: "partition", params: { pairs: ["n0;n1,n2,n3"], dur: 16 } },
  // ── loss：丢包率三档 ──
  { id: "loss-light", kind: "loss", params: { rate: 0.05, dur: 10 } },
  { id: "loss-mid", kind: "loss", params: { rate: 0.1, dur: 10 } },
  { id: "loss-heavy", kind: "loss", params: { rate: 0.2, dur: 10 } },
  // ── dup：重复率三档 ──
  { id: "dup-light", kind: "dup", params: { rate: 0.05, dur: 10 } },
  { id: "dup-mid", kind: "dup", params: { rate: 0.1, dur: 10 } },
  { id: "dup-heavy", kind: "dup", params: { rate: 0.2, dur: 10 } },
  // ── reorder：乱序率三档 ──
  { id: "reorder-light", kind: "reorder", params: { rate: 0.05, dur: 10 } },
  { id: "reorder-mid", kind: "reorder", params: { rate: 0.1, dur: 10 } },
  { id: "reorder-heavy", kind: "reorder", params: { rate: 0.2, dur: 10 } },
  // ── delay：消息延迟步数三档 ──
  { id: "delay-short", kind: "delay", params: { steps: 1, dur: 10 } },
  { id: "delay-mid", kind: "delay", params: { steps: 3, dur: 10 } },
  { id: "delay-long", kind: "delay", params: { steps: 5, dur: 10 } },
  // ── byzantine：拜占庭容错规模（F 个拜占庭 / N 节点，须满足 2F+1 ≤ N）──
  { id: "byzantine-f1", kind: "byzantine", params: { f: 1, n: 4 } },
  { id: "byzantine-f2", kind: "byzantine", params: { f: 2, n: 7 } },
  { id: "byzantine-f3", kind: "byzantine", params: { f: 3, n: 10 } },
];

/** 4 节点进程内集群：星型 gossip 拓扑（n0 聚合中心，R04 消息数 2(N-1)） */
function buildCluster(seed: number, faults?: SchedulerFaults) {
  const nodes = [
    new ClusterNode({ id: "n0", role: "aggregator" }),
    new ClusterNode({ id: "n1", role: "worker" }),
    new ClusterNode({ id: "n2", role: "worker" }),
    new ClusterNode({ id: "n3", role: "validator" }),
  ];
  const scheduler = new DeterministicScheduler({ nodes, seed, faults });
  const stateShare = new StateShareLayer({
    nodes,
    scheduler,
    neighbors: { n0: ["n1", "n2", "n3"], n1: ["n0"], n2: ["n0"], n3: ["n0"] },
  });
  const log = new TxLog();
  const txCoordinator = new TxCoordinator({ nodes, scheduler, log });
  return { nodes, scheduler, stateShare, txCoordinator, log };
}

/** 按 count 选崩溃目标：跳过协调者 n0，倒序取 worker/validator（确定性） */
function pickCrashTargets(params: Record<string, number | string[]>, nodes: ClusterNode[]): string[] {
  const count = Number(params.count ?? 1);
  const candidates = nodes.map((n) => n.id).filter((id) => id !== "n0").sort((a, b) => (b < a ? -1 : b > a ? 1 : 0));
  if (count > candidates.length) {
    throw new Error(`chaos crash 用例的 count=${count} 超出可选节点数 ${candidates.length}`);
  }
  return candidates.slice(0, count);
}

/** 网络类故障 → SchedulerFaults（限时窗口，保证恢复后的同步不受故障影响） */
function buildFaults(spec: ChaosCaseSpec): SchedulerFaults | undefined {
  const dur = Number(spec.params.dur ?? 10);
  switch (spec.kind) {
    case "loss":
      return { lossRate: Number(spec.params.rate), fromStep: 0, durationSteps: dur };
    case "dup":
      return { dupRate: Number(spec.params.rate), fromStep: 0, durationSteps: dur };
    case "reorder":
      return { reorderRate: Number(spec.params.rate), fromStep: 0, durationSteps: dur };
    case "delay":
      return { delaySteps: Number(spec.params.steps), fromStep: 0, durationSteps: dur };
    case "partition": {
      const raw = (spec.params.pairs ?? []) as string[];
      const partition: [string[], string[]][] = raw.map((pair) => {
        const [a, b] = pair.split(";");
        if (!a || !b) throw new Error(`chaos partition 用例的 pairs 需形如 "n0;n1,n2,n3"（收到：${pair}）`);
        return [a.split(","), b.split(",")];
      });
      return { partition, fromStep: 0, durationSteps: dur };
    }
    default:
      return undefined;
  }
}

/** 事务类故障用例：注入 → 推进 → 恢复协议收口 → 收尾一致性校验 */
function runTxnCase(spec: ChaosCaseSpec, topSeed: number): ChaosCase {
  const seed = deriveSeed(topSeed, `chaos:${spec.id}`);
  const faults = buildFaults(spec);
  const { nodes, scheduler, stateShare, txCoordinator, log } = buildCluster(seed, faults);
  const isCrashLike = spec.kind === "crash" || spec.kind === "restart";

  // ── tx-a：打底事务（全流程，故障窗口内可能中止，属预期）──
  txCoordinator.begin("tx-a", [
    { nodeId: "n0", op: { key: "k-a0", value: "va0", mode: "set" } },
    { nodeId: "n1", op: { key: "k-a1", value: "va1", mode: "set" } },
  ]);
  txCoordinator.run("tx-a");

  // ── tx-b：singlePhase 推进到 committing（提交决策已做出），随后注入故障 ──
  txCoordinator.begin("tx-b", [
    { nodeId: "n0", op: { key: "k-b0", value: "vb0", mode: "set" } },
    { nodeId: "n1", op: { key: "k-b1", value: "vb1", mode: "set" } },
    { nodeId: "n2", op: { key: "k-b2", value: "vb2", mode: "set" } },
  ]);
  txCoordinator.run("tx-b", { singlePhase: true });
  const prepareEnd = scheduler.now();

  // ── 故障注入 ──
  let injectStep = 0;
  const crashed: string[] = [];
  if (isCrashLike) {
    crashed.push(...pickCrashTargets(spec.params, nodes));
    injectStep = scheduler.now();
    for (const id of crashed) nodes.find((n) => n.id === id)!.crash();
    // 崩溃窗口：其他节点继续推进，协议感知节点失效
    scheduler.step(Number(spec.params.after ?? 2));
  } else {
    // 网络类：scheduler faults 自构建起生效（fromStep=0），推进让故障作用于 tx-b 提交
    injectStep = 0;
    scheduler.step(2);
  }
  const detectStep = scheduler.now();

  // ── tx-c：制造更多未决事务（singlePhase 推至 committing）──
  txCoordinator.begin("tx-c", [
    { nodeId: "n2", op: { key: "k-c0", value: "vc0", mode: "set" } },
    { nodeId: "n3", op: { key: "k-c1", value: "vc1", mode: "set" } },
  ]);
  txCoordinator.run("tx-c", { singlePhase: true });

  // ── 恢复协议收口（日志收口 + 状态补齐 + 一致性收敛）──
  const rec = recover(crashed, {
    nodes,
    scheduler,
    txCoordinator,
    stateShare,
    log,
    injectStep: crashed.length > 0 ? injectStep : undefined,
  });

  // ── tx-d：恢复后的可用性验证（全流程，须在故障窗口外正常完成）──
  txCoordinator.begin("tx-d", [
    { nodeId: "n0", op: { key: "k-d0", value: "vd0", mode: "set" } },
    { nodeId: "n3", op: { key: "k-d1", value: "vd1", mode: "set" } },
  ]);
  txCoordinator.run("tx-d");
  for (let i = 0; i < 4 && !stateShare.check().consistent; i++) {
    scheduler.step(1);
    stateShare.syncRound();
  }

  // ── 收尾检查 ──
  const liveRoots = nodes.filter((n) => n.alive).map((n) => n.stateRoot());
  const consistencyRate =
    liveRoots.length === 0 ? 1 : liveRoots.filter((r) => r === liveRoots[0]).length / liveRoots.length;
  const hungTxs = txCoordinator.hanging().length;
  let doubleCommit = 0;
  for (const r of log.all()) {
    if (r.status !== "committed") continue;
    const commitOk = r.log.filter((e) => e.phase === "commit" && e.ok === true).length;
    if (commitOk > 1) doubleCommit += 1;
  }
  const pass = consistencyRate === 1 && hungTxs === 0 && doubleCommit === 0;

  return {
    id: spec.id,
    kind: spec.kind,
    params: spec.params,
    injectStep,
    detectStep,
    recoverStep: rec.recoverStep,
    consistencyRate,
    hungTxs,
    doubleCommit,
    pass,
  };
}

/** 拜占庭类故障用例：类 PBFT 按 (F, N) 参数跑共识，校验诚实多数收敛 */
function runByzantineCase(spec: ChaosCaseSpec, topSeed: number): ChaosCase {
  const f = Number(spec.params.f ?? 1);
  const n = Number(spec.params.n ?? 4);
  if (!Number.isInteger(f) || f < 0 || f * 2 + 1 > n) {
    throw new Error(`chaos byzantine 用例需要参数满足 2F+1 ≤ N（收到 F=${f}，N=${n}）`);
  }
  const nodeIds = Array.from({ length: n }, (_, i) => `n${i}`);
  // 拜占庭节点取末尾 F 个：保证提案者 n0/n1 为诚实节点（诚实提案池非空，主节点轮换可收敛）
  const byzantine = nodeIds.slice(n - f);
  const engine = new PbftEngine({
    nodes: nodeIds,
    f,
    seed: deriveSeed(topSeed, `chaos:${spec.id}`),
    byzantine,
    maxRounds: 16,
  });
  engine.propose({ id: "p1", value: "v1", proposer: "n0" });
  engine.propose({ id: "p2", value: "v1", proposer: "n1" });
  for (let i = 0; i < 16 && engine.decided().decided === null; i++) engine.round();
  const stats = engine.decided();
  const pass = stats.decided !== null && stats.valid && stats.agreementRate >= (n - f) / n;

  return {
    id: spec.id,
    kind: spec.kind,
    params: spec.params,
    injectStep: 0,
    detectStep: stats.rounds,
    recoverStep: stats.rounds,
    consistencyRate: stats.agreementRate,
    hungTxs: 0,
    doubleCommit: 0,
    pass,
  };
}

/** 混沌矩阵主入口（T15）：8 类 × 3 组参数 = 24 用例，数据驱动执行 */
export function runChaosMatrix(opts: { seeds?: number[] } = {}): ChaosReport {
  const seeds = opts.seeds ?? [20260901];
  if (!Array.isArray(seeds) || seeds.length === 0) {
    throw new Error("runChaosMatrix 需要 opts.seeds 形如非空 number[]");
  }
  for (const s of seeds) {
    if (!Number.isInteger(s) || s < 0) {
      throw new Error(`runChaosMatrix 的种子需为非负整数（收到：${String(s)}）`);
    }
  }
  const cases: ChaosCase[] = [];
  for (const seed of seeds) {
    for (const spec of CHAOS_MATRIX) {
      cases.push(spec.kind === "byzantine" ? runByzantineCase(spec, seed) : runTxnCase(spec, seed));
    }
  }
  return {
    generatedAt: new Date().toISOString(),
    total: cases.length,
    passed: cases.filter((c) => c.pass).length,
    cases,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// u-e36 U09：恢复矩阵（分级恢复联动，独立于既有 24 用例混沌矩阵）
// ────────────────────────────────────────────────────────────────────────────

/** 恢复矩阵用例（数据驱动，走 tieredRecover；tier 为期望分级） */
export interface RecoveryMatrixCase {
  id: string;
  kind: "comp-fail" | "agent-fail" | "agent-cascade" | "breaker-open";
  params: Record<string, number | string[]>;
  tier: RecoveryTier;
  /** 恢复成功且四指标达标（isolateLatencySteps≤8 / resumeSuccessRate≥0.99 / perfImpactPct<2 / sideEffectFree） */
  pass: boolean;
  /** 指标 1：断点恢复成功率（真实 resume+verify 流程统计） */
  resumeSuccessRate: number;
  /** 指标 2：隔离时延（isolateStep−faultStep，步） */
  isolateLatencySteps: number;
  /** 指标 3：检查点性能影响（%） */
  perfImpactPct: number;
  /** 指标 4：恢复后无副作用 */
  sideEffectFree: boolean;
}

/** 恢复矩阵报告（独立于 ChaosReport） */
export interface RecoveryMatrixReport {
  generatedAt: string;
  total: number;
  passed: number;
  cases: RecoveryMatrixCase[];
}

interface RecoveryMatrixSpec {
  id: string;
  kind: RecoveryMatrixCase["kind"];
  params: Record<string, number | string[]>;
  tier: RecoveryTier;
}

/** 恢复矩阵定义：4 类故障 × 参数组，数据驱动（新增用例只加表行） */
const RECOVERY_MATRIX: readonly RecoveryMatrixSpec[] = [
  { id: "comp-fail-tool", kind: "comp-fail", params: { components: ["tool-search"], step: 1 }, tier: 1 },
  { id: "comp-fail-memory", kind: "comp-fail", params: { components: ["mem-index"], step: 2 }, tier: 1 },
  { id: "agent-fail-single", kind: "agent-fail", params: { targets: ["n2"], step: 3 }, tier: 2 },
  { id: "agent-fail-validator", kind: "agent-fail", params: { targets: ["n3"], step: 2 }, tier: 2 },
  { id: "agent-cascade-pair", kind: "agent-cascade", params: { targets: ["n2", "n3"], step: 2 }, tier: 2 },
  { id: "breaker-open-worker", kind: "breaker-open", params: { targets: ["breaker:n2"], step: 4 }, tier: 1 },
];

/** 恢复矩阵性能影响口径（长任务 ≥500 步、4 次检查点、每次捕获 1 步 → ≈0.8% < 2%） */
const RECOVERY_BASELINE = { baseSteps: 500, cpCount: 4, captureCostSteps: 1 };

/** 恢复场景环境：集群 + 隔离/熔断/降级/续传全套组件 */
function buildRecoveryEnv(seed: number) {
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
  const log = new TxLog();
  const txCoordinator = new TxCoordinator({ nodes, scheduler, log });
  const circuitBreakers = new CircuitBreakerRegistry();
  const components = new ComponentRegistry();
  const isolator = new FaultIsolator({ nodes, stateShare, scheduler });
  const resume = new TaskResumeRegistry({ scheduler, seed });
  return { nodes, scheduler, stateShare, txCoordinator, log, circuitBreakers, components, isolator, resume };
}

/** 任务场景：t-a 已提交（done）+ t-b 执行中（running）+ 无事务 pending 步骤，suspend 后注入故障 */
function setupSuspendedTask(
  env: ReturnType<typeof buildRecoveryEnv>,
): void {
  const { nodes, scheduler, stateShare, txCoordinator, log, resume } = env;
  resume.registerTask("task-1", [
    { stepId: "task-1:0", nodeId: "n1", txId: "t-a" },
    { stepId: "task-1:1", nodeId: "n2", txId: "t-b" },
    { stepId: "task-1:2", nodeId: "n3", op: { key: "k-direct", value: "dv", mode: "set" } },
  ]);
  resume.markBoundary("task-1", "task-1:0", "done");
  resume.markBoundary("task-1", "task-1:1", "running");
  txCoordinator.begin("t-a", [{ nodeId: "n1", op: { key: "k1", value: "v1", mode: "set" } }]);
  txCoordinator.run("t-a");
  txCoordinator.begin("t-b", [{ nodeId: "n2", op: { key: "k2", value: "v2", mode: "set" } }]);
  txCoordinator.run("t-b", { singlePhase: true });
  for (let i = 0; i < 2; i++) {
    stateShare.syncRound();
    scheduler.step(1);
  }
  resume.suspend("task-1", { nodes, log });
}

/** 恢复矩阵用例执行器：构造场景 → 注入故障 → tieredRecover → 四指标 pass 判定 */
function runRecoveryCase(spec: RecoveryMatrixSpec, topSeed: number): RecoveryMatrixCase {
  const seed = deriveSeed(topSeed, `recovchaos:${spec.id}`);
  const env = buildRecoveryEnv(seed);
  const { nodes, scheduler, stateShare, txCoordinator, log, circuitBreakers, components, isolator, resume } = env;

  let report: TieredRecoveryReport;
  const faultStep = scheduler.now() + Number(spec.params.step ?? 1);
  if (spec.kind === "comp-fail") {
    components.register({ id: "tool-search", kind: "tool", primary: "srv-a", fallbacks: ["srv-b"], active: "srv-a" });
    components.register({ id: "mem-index", kind: "memory", primary: "mem-a", fallbacks: ["mem-b"], active: "mem-a" });
    report = tieredRecover({
      nodes, scheduler, log, txCoordinator, stateShare, circuitBreakers, components, isolator, resume,
      faults: { kind: "comp-fail", targets: spec.params.components as string[], step: faultStep },
      baseline: RECOVERY_BASELINE,
    });
  } else if (spec.kind === "breaker-open") {
    circuitBreakers.record("breaker:n2", true, 0);
    circuitBreakers.record("breaker:n2", true, 1);
    circuitBreakers.record("breaker:n2", false, 2);
    circuitBreakers.record("breaker:n2", false, 3); // → open
    report = tieredRecover({
      nodes, scheduler, log, txCoordinator, stateShare, circuitBreakers, components, isolator, resume,
      faults: { kind: "breaker-open", targets: spec.params.targets as string[], step: faultStep },
      baseline: RECOVERY_BASELINE,
    });
  } else {
    setupSuspendedTask(env);
    report = tieredRecover({
      nodes, scheduler, log, txCoordinator, stateShare, circuitBreakers, components, isolator, resume,
      faults: { kind: spec.kind, targets: spec.params.targets as string[], step: scheduler.now() },
      baseline: RECOVERY_BASELINE,
    });
  }

  const pass =
    report.tier === spec.tier &&
    report.isolateLatencySteps <= 8 &&
    report.resumeSuccessRate >= 0.99 &&
    report.perfImpactPct < 2 &&
    report.sideEffectFree;

  return {
    id: spec.id,
    kind: spec.kind,
    params: spec.params,
    tier: report.tier,
    pass,
    resumeSuccessRate: report.resumeSuccessRate,
    isolateLatencySteps: report.isolateLatencySteps,
    perfImpactPct: report.perfImpactPct,
    sideEffectFree: report.sideEffectFree,
  };
}

/** 恢复矩阵主入口（u-e36 U09）：数据驱动走 tieredRecover，独立于既有混沌矩阵 */
export function runRecoveryMatrix(opts: { seeds?: number[] } = {}): RecoveryMatrixReport {
  const seeds = opts.seeds ?? [20260910];
  if (!Array.isArray(seeds) || seeds.length === 0) {
    throw new Error("runRecoveryMatrix 需要 opts.seeds 形如非空 number[]");
  }
  for (const s of seeds) {
    if (!Number.isInteger(s) || s < 0) {
      throw new Error(`runRecoveryMatrix 的种子需为非负整数（收到：${String(s)}）`);
    }
  }
  const cases: RecoveryMatrixCase[] = [];
  for (const seed of seeds) {
    for (const spec of RECOVERY_MATRIX) {
      cases.push(runRecoveryCase(spec, seed));
    }
  }
  return {
    generatedAt: new Date().toISOString(),
    total: cases.length,
    passed: cases.filter((c) => c.pass).length,
    cases,
  };
}
