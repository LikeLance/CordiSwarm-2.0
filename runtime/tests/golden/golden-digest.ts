/** 黄金摘要计算（T18，R36/M10）：分布式核心三类确定性场景的 FNV-1a 事件摘要。
 *
 * 供 determinism.test.ts（回归比对）与 golden 更新入口共用；同 seed 计算结果必须稳定。
 * 本模块禁止 Date.now / Math.random / crypto.randomBytes（冻结检查会覆盖此处）。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ClusterNode } from "../../src/distributed/node.ts";
import { DeterministicScheduler } from "../../src/distributed/scheduler.ts";
import { StateShareLayer } from "../../src/distributed/state-share.ts";
import { TxCoordinator } from "../../src/distributed/transaction.ts";
import { TxLog } from "../../src/distributed/txlog.ts";
import { GossipEngine } from "../../src/distributed/consensus/gossip.ts";
import { captureCheckpoint } from "../../src/distributed/checkpoint.ts";
import { canonicalJson, fnv1aHex } from "../../src/distributed/determinism.ts";
import { TraceExporter } from "../../src/distributed/diagnostics/trace.ts";
import { EVAL_SEED, agentDigest, buildEvaluableAgents } from "../../src/distributed/evaluation/agent-model.ts";
import { libraryDigest } from "../../src/distributed/evaluation/eval-case.ts";
import { EVAL_RUN_SEED, runEvalSuite } from "../../src/distributed/evaluation/runner.ts";
import { loadConfig } from "../../src/config.ts";

export interface GoldenEntry {
  name: string;
  digest: string;
}

/** 黄金文件形状（tests/golden/event-digest.json） */
export interface GoldenFile {
  scenario: string;
  seed: number;
  entries: GoldenEntry[];
  updatedAt: string;
}

/** 默认黄金文件绝对路径：repoRoot/runtime/tests/golden/event-digest.json */
export function defaultGoldenFilePath(): string {
  return path.join(loadConfig().repoRoot, "runtime", "tests", "golden", "event-digest.json");
}

/** 恢复黄金文件绝对路径：repoRoot/runtime/tests/golden/recovery-digest.json */
export function defaultRecoveryGoldenFilePath(): string {
  return path.join(loadConfig().repoRoot, "runtime", "tests", "golden", "recovery-digest.json");
}

/** 诊断黄金文件绝对路径：repoRoot/runtime/tests/golden/diag-digest.json（u-e30 V02） */
export function defaultDiagGoldenFilePath(): string {
  return path.join(loadConfig().repoRoot, "runtime", "tests", "golden", "diag-digest.json");
}

/** 黄金内容是否变化：现有文件的 scenario/seed/entries 与新内容一致则视为未变。
 * updatedAt 为报告元数据，不参与比对——内容未变时保留原文件字节，避免无谓重写（QA D1）。
 * 文件不存在或不可读（损坏）视为变化 → 重写。
 */
function goldenChanged(filePath: string, golden: GoldenFile): boolean {
  if (!existsSync(filePath)) return true;
  try {
    const prev = JSON.parse(readFileSync(filePath, "utf8")) as GoldenFile;
    return !(
      prev.scenario === golden.scenario &&
      prev.seed === golden.seed &&
      JSON.stringify(prev.entries) === JSON.stringify(golden.entries)
    );
  } catch {
    return true;
  }
}

/** 写入黄金文件（R36 显式更新入口共用；updatedAt 为报告元数据，不影响条目比对；内容未变不重写） */
export function writeGoldenFile(filePath = defaultGoldenFilePath()): GoldenFile {
  const golden: GoldenFile = {
    scenario: "distributed-core",
    seed: 20260901,
    entries: computeGoldenEntries(),
    updatedAt: new Date().toISOString(),
  };
  if (goldenChanged(filePath, golden)) {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(golden, null, 2), "utf8");
  }
  return golden;
}

/** 写入恢复黄金文件（u-e36 U02：检查点序列确定性哈希，独立于既有 event-digest.json；内容未变不重写） */
export function writeRecoveryGoldenFile(filePath = defaultRecoveryGoldenFilePath()): GoldenFile {
  const golden: GoldenFile = {
    scenario: "recovery-core",
    seed: 20260910,
    entries: computeRecoveryEntries(),
    updatedAt: new Date().toISOString(),
  };
  if (goldenChanged(filePath, golden)) {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(golden, null, 2), "utf8");
  }
  return golden;
}

/** 星型邻居表 */
function starNeighbors(nodeIds: string[]): Record<string, string[]> {
  const others = nodeIds.filter((id) => id !== "n0");
  const neighbors: Record<string, string[]> = {};
  for (const id of nodeIds) neighbors[id] = id === "n0" ? others : ["n0"];
  return neighbors;
}

/** 场景 1：scheduler 消息流（sync 2 轮） */
function schedulerDigest(): string {
  const nodes = Array.from({ length: 4 }, (_, i) => new ClusterNode({ id: `n${i}`, role: "worker" }));
  const scheduler = new DeterministicScheduler({ nodes, seed: 20260901 });
  for (const to of ["n1", "n2", "n3"]) {
    scheduler.send({ id: "", from: "n0", to, step: scheduler.now(), seq: 0, kind: "sync", payload: { v: 1 } });
  }
  scheduler.step(2);
  return scheduler.digest();
}

/** 场景 2：gossip 共识（4 节点，2 提案，8 轮预算） */
function gossipDigest(): string {
  const engine = new GossipEngine({ nodes: ["n0", "n1", "n2", "n3"], seed: 20260902, maxRounds: 8 });
  engine.propose({ id: "p1", value: "v1", proposer: "n0" });
  engine.propose({ id: "p2", value: "v1", proposer: "n1" });
  for (let r = 0; r < 8 && engine.decided().decided === null; r++) engine.round();
  return engine.digest();
}

/** 场景 3：状态共享 + 2PC 事务（完整提交一个、prepare 后中断一个） */
function txDigest(): string {
  const nodes = [
    new ClusterNode({ id: "n0", role: "aggregator" }),
    new ClusterNode({ id: "n1", role: "worker" }),
    new ClusterNode({ id: "n2", role: "worker" }),
    new ClusterNode({ id: "n3", role: "validator" }),
  ];
  const scheduler = new DeterministicScheduler({ nodes, seed: 20260903 });
  const stateShare = new StateShareLayer({ nodes, scheduler, neighbors: starNeighbors(nodes.map((n) => n.id)) });
  const log = new TxLog();
  const coordinator = new TxCoordinator({ nodes, scheduler, log });

  coordinator.begin("t1", [
    { nodeId: "n0", op: { key: "a", value: 1, mode: "set" } },
    { nodeId: "n1", op: { key: "b", value: 2, mode: "set" } },
  ]);
  coordinator.run("t1");
  coordinator.begin("t2", [
    { nodeId: "n2", op: { key: "c", value: 3, mode: "set" } },
    { nodeId: "n3", op: { key: "d", value: 4, mode: "set" } },
  ]);
  coordinator.run("t2", { singlePhase: true });
  for (let i = 0; i < 4; i++) {
    scheduler.step(1);
    stateShare.syncRound();
  }
  return scheduler.digest();
}

/** 计算全部黄金条目（顺序固定，结果确定性） */
export function computeGoldenEntries(): GoldenEntry[] {
  return [
    { name: "scheduler-sync", digest: schedulerDigest() },
    { name: "gossip-4n", digest: gossipDigest() },
    { name: "tx-2pc", digest: txDigest() },
  ];
}

/** 场景 4：检查点序列（u-e36 U02/U15）——两次语义级捕获的检查点 hash 序列摘要 */
function recoveryDigest(): string {
  const nodes = [
    new ClusterNode({ id: "n0", role: "aggregator" }),
    new ClusterNode({ id: "n1", role: "worker" }),
    new ClusterNode({ id: "n2", role: "worker" }),
    new ClusterNode({ id: "n3", role: "validator" }),
  ];
  const scheduler = new DeterministicScheduler({ nodes, seed: 20260910 });
  const log = new TxLog();
  const coordinator = new TxCoordinator({ nodes, scheduler, log });

  coordinator.begin("t1", [
    { nodeId: "n1", op: { key: "a", value: 1, mode: "set" } },
    { nodeId: "n2", op: { key: "b", value: 2, mode: "set" } },
  ]);
  coordinator.run("t1");
  const cp1 = captureCheckpoint({ nodes, scheduler, log, taskId: "golden-task", boundaries: [], seed: 20260910 });

  coordinator.begin("t2", [
    { nodeId: "n2", op: { key: "c", value: 3, mode: "set" } },
    { nodeId: "n3", op: { key: "d", value: 4, mode: "set" } },
  ]);
  coordinator.run("t2");
  const cp2 = captureCheckpoint({ nodes, scheduler, log, taskId: "golden-task", boundaries: [], seed: 20260910 });
  return fnv1aHex(canonicalJson([cp1.hash, cp2.hash]));
}

/** 计算恢复黄金条目（u-e36 U02：检查点序列确定性哈希） */
export function computeRecoveryEntries(): GoldenEntry[] {
  return [{ name: "checkpoint-recovery", digest: recoveryDigest() }];
}

// ────────────────────────────────────────────────────────────────────────────
// u-e30 V02：诊断轨迹摘要黄金条目（traceDigest 确定性回归输入）
// ────────────────────────────────────────────────────────────────────────────

/** 场景 A：swarm 三角色闭环正常轨迹（编排层 + 执行层，固定 seed 构造） */
function diagNormalDigest(): string {
  const exp = new TraceExporter({ seed: 20260930, scenario: "swarm-closed-loop", faultId: "golden-normal" });
  const task = exp.record({
    kind: "task-decompose", layer: "orchestration", parentId: null,
    nodeId: "n0", agentId: "explorer", taskId: "task-a", beginStep: 0, endStep: 1, status: "ok",
  });
  const dispatch = exp.record({
    kind: "skill-dispatch", layer: "orchestration", parentId: task.spanId,
    nodeId: "n1", agentId: "worker", taskId: "task-a", skillId: "exp-runner", beginStep: 2, endStep: 3, status: "ok",
  });
  const input = exp.record({
    kind: "skill-input", layer: "skill-execution", parentId: dispatch.spanId,
    nodeId: "n1", agentId: "worker", taskId: "task-a", skillId: "exp-runner",
    beginStep: 3, status: "ok", contextHash: "0xabc",
  });
  exp.record({
    kind: "skill-output", layer: "skill-execution", parentId: input.spanId,
    nodeId: "n1", agentId: "worker", taskId: "task-a", skillId: "exp-runner",
    beginStep: 4, endStep: 5, status: "ok", output: { auc: 0.88 },
  });
  return exp.digest();
}

/** 场景 B：推理流水线故障轨迹（含 tool-call error 与 failed span） */
function diagFaultDigest(): string {
  const exp = new TraceExporter({ seed: 20260930, scenario: "pipeline-inference", faultId: "golden-fault" });
  const d = exp.record({
    kind: "task-decompose", layer: "orchestration", parentId: null,
    nodeId: "n0", agentId: "scheduler", taskId: "task-b", beginStep: 0, endStep: 1, status: "ok",
  });
  const tool = exp.record({
    kind: "tool-call", layer: "skill-execution", parentId: d.spanId,
    nodeId: "n2", agentId: "worker", taskId: "task-b", skillId: "ext-api", beginStep: 2, status: "failed",
    error: { code: "tool-call-error", message: "外部 API 返回 502" },
  });
  exp.record({
    kind: "anomaly", layer: "skill-execution", parentId: tool.spanId,
    nodeId: "n2", agentId: "worker", taskId: "task-b", skillId: "ext-api", beginStep: 3, status: "failed",
    error: { code: "tool-call-error", message: "工具调用异常" },
  });
  return exp.digest();
}

/** 计算诊断黄金条目（u-e30 V02：正常 + 故障轨迹摘要确定性） */
export function computeDiagEntries(): GoldenEntry[] {
  return [
    { name: "trace-swarm-normal", digest: diagNormalDigest() },
    { name: "trace-pipeline-fault", digest: diagFaultDigest() },
  ];
}

/** 写入诊断黄金文件（u-e30 V02：独立于既有 event-digest / recovery-digest；内容未变不重写） */
export function writeDiagGoldenFile(filePath = defaultDiagGoldenFilePath()): GoldenFile {
  const golden: GoldenFile = {
    scenario: "diag-trace",
    seed: 20260930,
    entries: computeDiagEntries(),
    updatedAt: new Date().toISOString(),
  };
  if (goldenChanged(filePath, golden)) {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(golden, null, 2), "utf8");
  }
  return golden;
}

// ────────────────────────────────────────────────────────────────────────────
// u-e31 W03：eval 套件摘要黄金条目（评测确定性回归输入）
// ────────────────────────────────────────────────────────────────────────────

/** 评测黄金文件绝对路径：repoRoot/runtime/tests/golden/eval-digest.json（u-e31 W03） */
export function defaultEvalGoldenFilePath(): string {
  return path.join(loadConfig().repoRoot, "runtime", "tests", "golden", "eval-digest.json");
}

/** 计算评测黄金条目（u-e31 W03/W17）：候选 Agent 池 + 用例库 + 全链路运行摘要三级确定性摘要。
 *
 * - `eval-agents` / `eval-library`：参考集只读数据的可复现摘要（W03）；
 * - `eval-run`（W17）：runEvalSuite(EVAL_RUN_SEED) 全链路闭环的量化结果摘要——suite composite /
 *   quality_series / improvePct / cv / drift / spearman / 识别 / 降幅 / 逐用例 passed，
 *   任何影响闭环产出的实现变更都会改变条目哈希，需 GOLDEN_UPDATE=1 显式更新。
 */
export function computeEvalEntries(): GoldenEntry[] {
  const agents = buildEvaluableAgents(EVAL_SEED);
  return [
    { name: "eval-agents", digest: fnv1aHex(canonicalJson(agents.map((a) => agentDigest(a)))) },
    { name: "eval-library", digest: libraryDigest() },
    { name: "eval-run", digest: evalRunDigest() },
  ];
}

/** 全链路闭环运行摘要（u-e31 W17：黄金第 3 条；确定性，落盘默认 reports 目录内容与仓库报告一致） */
function evalRunDigest(): string {
  const report = runEvalSuite({ seed: EVAL_RUN_SEED });
  return fnv1aHex(
    canonicalJson({
      suiteComposite: report.suite.composite,
      qualitySeries: report.evolution.quality_series,
      improvePct: report.evolution.improve_pct,
      cv: report.evolution.cv,
      drift: { accuracy: report.drift.accuracy, fp: report.drift.false_positive_rate },
      spearman: report.spearman_oracle.rho,
      compId: report.component_identification.accuracy,
      root: report.root_attribution.accuracy,
      reduction: report.manual_effort.reduction_pct,
      cases: report.cases.map((c) => c.passed),
    }),
  );
}

/** 写入评测黄金文件（u-e31 W03：独立于既有 event/recovery/diag 三份；内容未变不重写） */
export function writeEvalGoldenFile(filePath = defaultEvalGoldenFilePath()): GoldenFile {
  const golden: GoldenFile = {
    scenario: "eval-suite",
    seed: EVAL_SEED,
    entries: computeEvalEntries(),
    updatedAt: new Date().toISOString(),
  };
  if (goldenChanged(filePath, golden)) {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(golden, null, 2), "utf8");
  }
  return golden;
}
