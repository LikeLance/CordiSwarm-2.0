/** ClusterRuntime：集群协同运行时门面（T16，R24 及全部前端数据源）。
 *
 * - 组装 DeterministicScheduler + ClusterNode[] + StateShareLayer + TxCoordinator
 *   + TxLog + Arbitrator，是 RPC `cluster.*` 的唯一门面（设计文档第 3 节调用关系）；
 * - 拓扑：星型聚合（n0 聚合中心，普通节点邻居为 n0，单轮同步消息数 = 2(N-1)，R04）；
 * - 节点数支持 4 / 7 / 16 / 32（R02），节点身份与角色由创建参数逐项给定；
 * - 共识/调度/混沌/基准方法直接复用既有模块（引擎自建调度器、优化器独立于运行时），
 *   门面只做参数校验与结果装配，不重复实现算法。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveWithin } from "../shared/path-containment.ts";
import { loadConfig } from "../config.ts";
import { deriveSeed } from "./determinism.ts";
import { ClusterNode } from "./node.ts";
import { DeterministicScheduler } from "./scheduler.ts";
import { StateShareLayer } from "./state-share.ts";
import { TxCoordinator } from "./transaction.ts";
import { TxLog } from "./txlog.ts";
import { Arbitrator } from "./consensus/arbitrator.ts";
import { GossipEngine } from "./consensus/gossip.ts";
import { PbftEngine } from "./consensus/pbft.ts";
import type { ConsensusStats, ConsensusTraceRow } from "./consensus/engine.ts";
import type { NodeRole, SchedulerEvent } from "./types.ts";
import { buildInstance, loadPipelineScenario } from "./scenarios/pipeline.ts";
import { scheduleMetrics, SwarmSchedulerOptimizer } from "./optimizer/evolutionary.ts";
import { tryNativeOptimize } from "./native-optimizer.ts";
import { runChaosMatrix, type ChaosReport } from "./chaos.ts";
import { runRecoveryMatrix, type RecoveryMatrixReport } from "./chaos.ts";
import { runComparison, type BenchmarkComparison } from "./benchmark-compare.ts";
import { captureCheckpoint, validateCheckpoint } from "./checkpoint.ts";
import { TaskResumeRegistry, type RegisteredStep } from "./resume.ts";
import { CircuitBreakerRegistry } from "./circuit-breaker.ts";
import { ComponentRegistry, FaultIsolator } from "./isolation.ts";
import { tieredRecover, type TieredRecoveryReport } from "./tiered-recovery.ts";
import { DiagnosisExperienceStore } from "./diagnostics/experience.ts";
import { DiagnosisEvolver, type EvolutionOutcome } from "./diagnostics/evolver.ts";
import { DIAG_FAULT_LIBRARY, normalTraceBuilder } from "./diagnostics/fault-library.ts";
import { diagFixtureFactory, runDiagnostics } from "./diagnostics/pipeline.ts";
import { toDiagnosticsReportJson, type DiagnosticsReportJson } from "./diagnostics/report.ts";
import type { RootCauseType } from "./diagnostics/classifier.ts";
import type { TraceLayer } from "./diagnostics/trace.ts";
import { runEvalSuite, evalSuiteMatrix, evalDriftRun, evalEvolve } from "./evaluation/runner.ts";
import type { EvalEvolutionView, EvalSuiteMatrix } from "./evaluation/runner.ts";
import type { EvalReportJson } from "./evaluation/report.ts";
import type { DriftMatrixResult } from "./evaluation/drift.ts";

/** 支持节点数（R02：N ∈ {4,7,16,32}） */
const SUPPORTED_NODE_COUNTS = [4, 7, 16, 32];

/** 恢复性能影响口径（与 RECOVERY_BASELINE 一致：长任务 ≥500 步、4 次检查点、每次捕获 1 步 → ≈0.8%） */
const RECOVERY_BASELINE = { baseSteps: 500, cpCount: 4, captureCostSteps: 1 };

/** 拓扑中的节点描述 */
export interface ClusterTopologyNode {
  id: string;
  role: NodeRole;
  /** gossip 邻居（星型聚合：n0 ↔ 其余节点） */
  neighbors: string[];
}

/** 运行时状态（cluster.status 返回值） */
export interface ClusterStatus {
  step: number;
  seed: number;
  nodeCount: number;
  aliveCount: number;
  txCount: number;
  pendingClaims: number;
  violations: number;
  consistent: boolean;
  /** 调度器事件序列摘要（M10 复现凭据） */
  digest: string;
}

/** 节点状态快照（cluster.node_state 返回值） */
export interface ClusterNodeStateRow {
  id: string;
  role: NodeRole;
  alive: boolean;
  stateRoot: string;
  vv: Record<string, number>;
}

export interface ClusterRuntimeOptions {
  /** 顶层确定性种子，缺省 20260901 */
  seed?: number;
  /** 节点数，缺省 4（支持 4/7/16/32） */
  nodeCount?: number;
}

/** 共识运行参数（cluster.consensus_run） */
export interface ConsensusRunOptions {
  engine?: "gossip" | "pbft";
  /** 容忍拜占庭节点数（仅 pbft；缺省 floor((N-1)/3)） */
  f?: number;
  /** 拜占庭节点 id（仅 pbft；缺省取节点列表尾部 F 个） */
  byzantine?: string[];
  maxRounds?: number;
}

/** 调度运行参数（cluster.schedule_run） */
export interface ScheduleRunOptions {
  /** 实例种子，缺省 20260901 */
  seed?: number;
  generations?: number;
}

export class ClusterRuntime {
  readonly seed: number;
  readonly nodes: ClusterNode[];
  readonly scheduler: DeterministicScheduler;
  readonly stateShare: StateShareLayer;
  readonly txCoordinator: TxCoordinator;
  readonly arbitrator: Arbitrator;
  readonly log: TxLog;
  // u-e36 U11：断点恢复与故障隔离全套组件（与运行时同实例组装）
  readonly circuitBreakers: CircuitBreakerRegistry;
  readonly components: ComponentRegistry;
  readonly isolator: FaultIsolator;
  readonly taskResume: TaskResumeRegistry;
  private readonly history = new Map<number, { status: ClusterStatus; nodeStates: ClusterNodeStateRow[] }>();

  constructor(opts: ClusterRuntimeOptions = {}) {
    const seed = opts.seed ?? 20260901;
    if (!Number.isInteger(seed) || seed < 0) {
      throw new Error("ClusterRuntime 需要 seed 形如非负整数（32 位无符号）");
    }
    const nodeCount = opts.nodeCount ?? 4;
    if (!SUPPORTED_NODE_COUNTS.includes(nodeCount)) {
      throw new Error(`ClusterRuntime 需要 nodeCount ∈ ${SUPPORTED_NODE_COUNTS.join("/")}（收到：${String(nodeCount)}）`);
    }
    this.seed = seed;

    // 角色映射：n0 聚合中心，末尾节点 validator，其余 worker（确定性，R02）
    const roles: NodeRole[] = Array.from({ length: nodeCount }, (_, i) =>
      i === 0 ? "aggregator" : i === nodeCount - 1 ? "validator" : "worker",
    );
    this.nodes = roles.map((role, i) => new ClusterNode({ id: `n${i}`, role }));
    this.scheduler = new DeterministicScheduler({ nodes: this.nodes, seed });
    const neighbors = this.buildNeighbors();
    this.stateShare = new StateShareLayer({ nodes: this.nodes, scheduler: this.scheduler, neighbors });
    this.log = new TxLog();
    this.txCoordinator = new TxCoordinator({ nodes: this.nodes, scheduler: this.scheduler, log: this.log });
    this.arbitrator = new Arbitrator();
    this.circuitBreakers = new CircuitBreakerRegistry();
    this.components = new ComponentRegistry();
    this.isolator = new FaultIsolator({ nodes: this.nodes, stateShare: this.stateShare, scheduler: this.scheduler });
    this.taskResume = new TaskResumeRegistry({ scheduler: this.scheduler, seed });
    this.recordState();
  }

  /** 星型聚合邻接表：n0 与全部其余节点互为邻居（单轮消息数 2(N-1)，R04） */
  private buildNeighbors(): Record<string, string[]> {
    const others = this.nodes.map((n) => n.id).filter((id) => id !== "n0");
    const neighbors: Record<string, string[]> = {};
    for (const n of this.nodes) neighbors[n.id] = n.id === "n0" ? others : ["n0"];
    return neighbors;
  }

  /** 拓扑（cluster.topology 数据源） */
  topology(): ClusterTopologyNode[] {
    const neighbors = this.buildNeighbors();
    return this.nodes.map((n) => ({ id: n.id, role: n.role, neighbors: neighbors[n.id] }));
  }

  /** 推进逻辑步（cluster.run 数据源） */
  step(count = 1) {
    if (!Number.isInteger(count) || count < 1 || count > 1000) {
      throw new Error(`ClusterRuntime.step 需要 count 形如 1-1000 的整数（收到：${String(count)}）`);
    }
    // 空闲步沿用上一个状态。按消息实际投递的时刻保留变化，支持跨多步回看。
    if (!this.scheduler.pending()) return this.scheduler.step(count);
    const results = [];
    for (let i = 0; i < count; i++) {
      const [result] = this.scheduler.step();
      results.push(result);
      if (result.delivered) this.recordState();
    }
    return results;
  }

  private recordState() {
    this.history.set(this.scheduler.now(), { status: this.status(), nodeStates: this.nodeState() });
  }

  /** 查看指定步的拓扑，不改变正在发布团队消息的调度器。 */
  snapshot(step = this.scheduler.now()) {
    const liveStep = this.scheduler.now();
    if (!Number.isInteger(step) || step < 0) throw new Error("逻辑步须为非负整数");
    const topology = this.topology();
    if (step >= liveStep) {
      return { liveStep, topology, status: this.status(), nodeStates: this.nodeState(), events: this.events(40) };
    }
    let at = step;
    while (!this.history.has(at)) at--;
    const { status, nodeStates } = this.history.get(at)!;
    const events = this.scheduler.eventLog().filter((event) => event.step <= step).slice(-40);
    return { liveStep, topology, status: { ...status, step }, nodeStates, events };
  }

  /** 运行时状态（cluster.status 数据源） */
  status(): ClusterStatus {
    return {
      step: this.scheduler.now(),
      seed: this.seed,
      nodeCount: this.nodes.length,
      aliveCount: this.nodes.filter((n) => n.alive).length,
      txCount: this.log.all().length,
      pendingClaims: this.arbitrator.pendingClaims(),
      violations: this.arbitrator.violations(),
      consistent: this.stateShare.check().consistent,
      digest: this.scheduler.digest(),
    };
  }

  /** 节点状态快照（cluster.node_state 数据源） */
  nodeState(): ClusterNodeStateRow[] {
    return this.nodes.map((n) => ({
      id: n.id,
      role: n.role,
      alive: n.alive,
      stateRoot: n.stateRoot(),
      vv: { ...n.vv },
    }));
  }

  /** 调度器事件（cluster.events 数据源；limit 取尾部 N 条） */
  events(limit?: number): SchedulerEvent[] {
    const all = this.scheduler.eventLog();
    if (!limit) return all;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error(`ClusterRuntime.events 需要 limit 形如正整数（收到：${String(limit)}）`);
    }
    return all.slice(-limit);
  }

  /** 跑一轮共识（cluster.consensus_run 数据源；引擎自建确定性调度器） */
  consensusRun(opts: ConsensusRunOptions = {}): ConsensusStats & { digest: string; matrix: ConsensusTraceRow[] } {
    const engine = opts.engine ?? "gossip";
    const nodeIds = this.nodes.map((n) => n.id);
    if (engine === "pbft") {
      const f = opts.f ?? Math.floor((nodeIds.length - 1) / 3);
      const byzantine = opts.byzantine ?? nodeIds.slice(nodeIds.length - f);
      const pbft = new PbftEngine({
        nodes: nodeIds,
        f,
        seed: this.seed,
        byzantine,
        maxRounds: opts.maxRounds,
      });
      pbft.propose({ id: "p1", value: "v1", proposer: nodeIds[0] });
      pbft.propose({ id: "p2", value: "v1", proposer: nodeIds[1] });
      for (let i = 0; i < (opts.maxRounds ?? 8) && pbft.decided().decided === null; i++) pbft.round();
      return { ...pbft.decided(), digest: pbft.digest(), matrix: pbft.trace() };
    }
    if (engine === "gossip") {
      const gossip = new GossipEngine({ nodes: nodeIds, seed: this.seed });
      gossip.propose({ id: "p1", value: "v1", proposer: nodeIds[0] });
      gossip.propose({ id: "p2", value: "v1", proposer: nodeIds[1] });
      for (let i = 0; i < 8 && gossip.decided().decided === null; i++) gossip.round();
      return { ...gossip.decided(), digest: gossip.digest(), matrix: gossip.trace() };
    }
    throw new Error(`ClusterRuntime.consensusRun 需要 engine ∈ {"gossip","pbft"}（收到：${String(engine)}）`);
  }

  /** 演化调度（cluster.schedule_run 数据源；优化器独立于运行时，仅消费 LoadInstance） */
  scheduleRun(opts: ScheduleRunOptions = {}) {
    const scenario = loadPipelineScenario();
    const instance = buildInstance(scenario, opts.seed ?? this.seed);
    // Rust 核优先（对拍一致）；未构建/失败回退 TS 实现
    const result =
      tryNativeOptimize(instance, { generations: opts.generations ?? 60 }) ??
      new SwarmSchedulerOptimizer({
        instance,
        seed: instance.seed,
        generations: opts.generations ?? 60,
      }).optimize();
    const metrics = scheduleMetrics(instance, result.best);
    const completed = result.best.assignments.filter((a) => a.endStep > 0).length;
    const load = Object.fromEntries(instance.nodes.map((node) => [node.id, 0]));
    for (const assignment of result.best.assignments) {
      load[assignment.nodeId] = (load[assignment.nodeId] ?? 0) + Math.max(0, assignment.endStep - assignment.startStep);
    }
    return {
      taskCount: instance.tasks.length,
      nodeCount: instance.nodes.length,
      makespan: metrics.makespan,
      loadStdDev: metrics.loadStdDev,
      utilization: metrics.utilization,
      commRounds: result.commRounds,
      completionRate: completed / Math.max(1, instance.tasks.length),
      fitness: result.fitness,
      generations: result.generations,
      hash: result.hash,
      assignments: result.best.assignments.map((assignment) => ({ ...assignment })),
      load,
    };
  }

  /** 四策略基准对比（cluster.bench_run 数据源；落盘 benchmark-comparison.{json,md}） */
  async benchRun(opts: { seeds?: number[]; outDir?: string } = {}): Promise<BenchmarkComparison> {
    return runComparison({ seeds: opts.seeds, outDir: opts.outDir });
  }

  /** 最近一次基准对比报告（cluster.bench_report 数据源；读落盘 JSON，可指定隔离目录） */
  benchReport(outDir?: string): BenchmarkComparison | null {
    return readJson<BenchmarkComparison>("benchmark-comparison.json", outDir);
  }

  /** 混沌矩阵（cluster.chaos_inject 数据源） */
  chaosInject(opts: { seeds?: number[] } = {}): ChaosReport {
    return runChaosMatrix({ seeds: opts.seeds });
  }

  /** 最近一次混沌报告（cluster.chaos_report 数据源；读落盘 JSON） */
  chaosReport(): ChaosReport | null {
    return readJson<ChaosReport>("chaos-report.json");
  }

  // ── u-e36 U11：断点恢复与故障隔离对外能力（既有 12 方法签名不变）──

  /** 注册任务并捕获检查点（cluster.checkpoint 数据源）；首次调用需传 steps，之后可省略 */
  checkpoint(opts: { taskId?: unknown; steps?: unknown; captureCostSteps?: unknown } = {}): {
    cpId: string;
    captureStep: number;
    hash: string;
    ok: boolean;
    detail: string;
  } {
    const taskId = opts.taskId;
    if (typeof taskId !== "string" || taskId.length === 0) {
      throw new Error('cluster.checkpoint 需要 params 形如 { "taskId": "task-1", "steps": [...] }');
    }
    if (opts.steps !== undefined) {
      if (!Array.isArray(opts.steps) || opts.steps.length === 0) {
        throw new Error("cluster.checkpoint 的 steps 形如 RegisteredStep[]（至少一步）");
      }
      if (!this.taskResume.taskIds().includes(taskId)) {
        this.taskResume.registerTask(taskId, opts.steps as RegisteredStep[]);
      }
    } else if (!this.taskResume.taskIds().includes(taskId)) {
      throw new Error(`cluster.checkpoint 未注册任务：${taskId}（需在首次调用传入 steps 注册）`);
    }
    const cp = captureCheckpoint({
      nodes: this.nodes,
      scheduler: this.scheduler,
      log: this.log,
      taskId,
      boundaries: this.taskResume.boundariesOf(taskId),
      seed: this.seed,
      captureCostSteps: typeof opts.captureCostSteps === "number" ? opts.captureCostSteps : undefined,
    });
    return { cpId: cp.cpId, captureStep: cp.captureStep, hash: cp.hash, ...validateCheckpoint(cp) };
  }

  /** 挂起任务并落检查点（cluster.suspend 数据源）；steps 可选注册 */
  suspend(opts: { taskId?: unknown; steps?: unknown; captureCostSteps?: unknown } = {}): {
    taskId: string;
    status: string;
    cpId: string;
    captureStep: number;
    hash: string;
  } {
    const taskId = opts.taskId;
    if (typeof taskId !== "string" || taskId.length === 0) {
      throw new Error('cluster.suspend 需要 params 形如 { "taskId": "task-1", "steps": [...] }');
    }
    if (Array.isArray(opts.steps) && opts.steps.length > 0 && !this.taskResume.taskIds().includes(taskId)) {
      this.taskResume.registerTask(taskId, opts.steps as RegisteredStep[]);
    }
    const rec = this.taskResume.suspend(taskId, {
      nodes: this.nodes,
      log: this.log,
      captureCostSteps: typeof opts.captureCostSteps === "number" ? opts.captureCostSteps : undefined,
    });
    return {
      taskId: rec.taskId,
      status: rec.status,
      cpId: rec.checkpoint.cpId,
      captureStep: rec.checkpoint.captureStep,
      hash: rec.checkpoint.hash,
    };
  }

  /** 基于检查点续传 + 状态校验（cluster.resume 数据源） */
  resume(opts: { taskId?: unknown } = {}): {
    taskId: string;
    resumed: boolean;
    boundaryDelta: { done: number; pending: number; running: number };
    sideEffectFree: boolean;
    consistent: boolean;
    detail: string;
  } {
    const taskId = opts.taskId;
    if (typeof taskId !== "string" || taskId.length === 0) {
      throw new Error('cluster.resume 需要 params 形如 { "taskId": "task-1" }');
    }
    const ctx = { nodes: this.nodes, scheduler: this.scheduler, log: this.log, txCoordinator: this.txCoordinator };
    const r = this.taskResume.resume(taskId, ctx);
    const v = this.taskResume.verify(taskId, ctx);
    this.recordState();
    return {
      taskId,
      resumed: r.resumed,
      boundaryDelta: r.boundaryDelta,
      sideEffectFree: r.sideEffectFree,
      consistent: v.consistent,
      detail: v.detail,
    };
  }

  /** 故障隔离（cluster.isolate 数据源）：crash + 邻居表剔除 */
  isolate(opts: { nodeId?: unknown; reason?: unknown } = {}) {
    const nodeId = opts.nodeId;
    const reason = opts.reason;
    if (typeof nodeId !== "string" || nodeId.length === 0) {
      throw new Error('cluster.isolate 需要 params 形如 { "nodeId": "n2", "reason": "agent-fail:3" }');
    }
    if (typeof reason !== "string" || reason.length === 0) {
      throw new Error('cluster.isolate 需要 params 形如 { "nodeId": "n2", "reason": "agent-fail:3" }');
    }
    const result = this.isolator.isolate(nodeId, reason);
    this.recordState();
    return result;
  }

  /** 熔断器全量状态（cluster.circuit_status 数据源；前端熔断徽标数据源） */
  circuitStatus(): { targets: string[]; states: Record<string, string> } {
    const states = this.circuitBreakers.states();
    return { targets: Object.keys(states), states };
  }

  /** 分级恢复编排（cluster.recovery 数据源）：注入故障并按 L1→L2→L3 恢复 */
  recovery(opts: { kind?: unknown; targets?: unknown; step?: unknown; components?: unknown } = {}): TieredRecoveryReport {
    const kind = opts.kind;
    const targets = opts.targets;
    if (typeof kind !== "string" || !["comp-fail", "agent-fail", "agent-cascade", "breaker-open"].includes(kind)) {
      throw new Error(`cluster.recovery 需要 kind ∈ {"comp-fail","agent-fail","agent-cascade","breaker-open"}（收到：${String(kind)}）`);
    }
    if (!Array.isArray(targets) || targets.length === 0 || targets.some((t) => typeof t !== "string")) {
      throw new Error('cluster.recovery 需要 targets 形如 string[]（非空数组）');
    }
    const step = typeof opts.step === "number" && opts.step >= 0 ? opts.step : this.scheduler.now();
    // comp-fail 需先注册组件（幂等；已注册忽略）
    if (kind === "comp-fail" && Array.isArray(opts.components)) {
      for (const c of opts.components as Array<Record<string, unknown>>) {
        if (typeof c?.id !== "string" || c.id.length === 0) continue;
        const primary = typeof c.primary === "string" && c.primary.length > 0 ? c.primary : "srv-a";
        const fallbacks = Array.isArray(c.fallbacks) ? (c.fallbacks as string[]) : [];
        try {
          this.components.register({
            id: c.id,
            kind: c.kind === "memory" || c.kind === "skill" ? c.kind : "tool",
            primary,
            fallbacks,
            active: typeof c.active === "string" && c.active.length > 0 ? c.active : primary,
          });
        } catch {
          // 已注册则跳过
        }
      }
    }
    const report = tieredRecover({
      nodes: this.nodes,
      scheduler: this.scheduler,
      log: this.log,
      txCoordinator: this.txCoordinator,
      stateShare: this.stateShare,
      circuitBreakers: this.circuitBreakers,
      components: this.components,
      isolator: this.isolator,
      resume: this.taskResume,
      faults: { kind, targets: targets as string[], step },
      baseline: RECOVERY_BASELINE,
    });
    this.recordState();
    return report;
  }

  /** 最近一次恢复矩阵报告（cluster.recovery_report 数据源；读落盘 JSON） */
  recoveryReport(): RecoveryMatrixReport | null {
    return readJson<RecoveryMatrixReport>("recovery-report.json");
  }

  // ── u-e30 故障诊断（U12：新增 5 个方法，既有 19 个签名不变）──

  /** 跑完整诊断矩阵 + 自进化闭环（cluster.diag_run 数据源；落盘 diagnostics-report.json） */
  diagRun(opts: { seed?: number; rounds?: number } = {}): DiagnosticsReportJson {
    const seed = opts.seed ?? this.seed;
    if (!Number.isInteger(seed) || seed < 0) {
      throw new Error(`cluster.diag_run 需要 seed 形如非负整数（收到：${String(seed)}）`);
    }
    return toDiagnosticsReportJson(runDiagnostics({ seeds: [seed], rounds: opts.rounds }));
  }

  /** 最近一次诊断报告（cluster.diag_report 数据源；读落盘 snake_case JSON） */
  diagReport(): DiagnosticsReportJson | null {
    return readJson<DiagnosticsReportJson>("diagnostics-report.json");
  }

  /** 只跑自进化闭环（cluster.diag_evolve 数据源；返回收敛曲线与七指标中的演化指标） */
  diagEvolve(opts: { seed?: number; rounds?: number } = {}): EvolutionOutcome {
    const seed = opts.seed ?? this.seed;
    if (!Number.isInteger(seed) || seed < 0) {
      throw new Error(`cluster.diag_evolve 需要 seed 形如非负整数（收到：${String(seed)}）`);
    }
    const store = new DiagnosisExperienceStore();
    const evolver = new DiagnosisEvolver({
      store,
      library: [...DIAG_FAULT_LIBRARY],
      seed,
      maxRounds: opts.rounds,
    });
    return evolver.run(diagFixtureFactory(seed), opts.rounds).outcome;
  }

  /** 导出诊断轨迹 JSONL（cluster.trace_export 数据源；缺省全部故障库用例 → runtime/reports/traces） */
  traceExport(opts: { seed?: number; faultId?: string; variantSeed?: number; outDir?: string } = {}): {
    files: string[];
    traceIds: string[];
  } {
    const seed = opts.seed ?? this.seed;
    if (!Number.isInteger(seed) || seed < 0) {
      throw new Error(`cluster.trace_export 需要 seed 形如非负整数（收到：${String(seed)}）`);
    }
    const specs = opts.faultId !== undefined ? DIAG_FAULT_LIBRARY.filter((s) => s.id === opts.faultId) : [...DIAG_FAULT_LIBRARY];
    if (specs.length === 0) {
      throw new Error(`cluster.trace_export 未知 faultId：${String(opts.faultId)}`);
    }
    const outDir = opts.outDir ?? path.join(loadConfig().repoRoot, "runtime", "reports", "traces");
    mkdirSync(outDir, { recursive: true });
    const files: string[] = [];
    const traceIds: string[] = [];
    for (const spec of specs) {
      const variantSeed = opts.variantSeed ?? deriveSeed(seed, `diag:${spec.id}:0`);
      const fixture = spec.inject(normalTraceBuilder(spec, seed), { seed, variantSeed });
      const fileName = `${fixture.traceId.replace(/[^A-Za-z0-9._-]/g, "_")}.jsonl`;
      const file = resolveWithin(outDir, fileName);
      const lines = fixture.spans.map((s) => JSON.stringify(s)).join("\n");
      writeFileSync(file, `${lines}\n`, "utf8");
      files.push(file);
      traceIds.push(fixture.traceId);
    }
    return { files, traceIds };
  }

  /** 诊断故障库摘要（cluster.diag_library 数据源；含 rootType 覆盖计数源） */
  diagLibrary(): Array<{ id: string; rootType: RootCauseType; scenario: string; layer: TraceLayer; params: Record<string, number | string[]> }> {
    return DIAG_FAULT_LIBRARY.map((s) => ({
      id: s.id,
      rootType: s.rootType,
      scenario: s.scenario,
      layer: s.layer,
      params: s.params,
    }));
  }

  // ── u-e31 Agent 评测与可控自进化（W14：新增 5 方法，既有 24 个签名不变）──

  /** 评测全链路（cluster.eval_run 数据源；落盘 eval-report.json，返回 snake_case 报告内容） */
  evalRun(opts: { seed?: number; rounds?: number } = {}): EvalReportJson {
    return runEvalSuite({ seed: opts.seed, rounds: opts.rounds });
  }

  /** 最近一次评测报告（cluster.eval_report 数据源；读落盘 snake_case JSON） */
  evalReport(): EvalReportJson | null {
    return readJson<EvalReportJson>("eval-report.json");
  }

  /** 漂移检测矩阵（cluster.drift_run 数据源；2×2 档位组合 × 正/反例 → accuracy/fp/confusion） */
  driftRun(opts: { seed?: number } = {}): { seed: number; drift: DriftMatrixResult } {
    return evalDriftRun({ seed: opts.seed });
  }

  /** 参考 agent 自进化闭环（cluster.eval_evolve 数据源；返回进化前后 composite 与收敛曲线） */
  evalEvolve(opts: { seed?: number; rounds?: number } = {}): EvalEvolutionView {
    return evalEvolve({ seed: opts.seed, rounds: opts.rounds });
  }

  /** 冷启动候选池评测矩阵（cluster.eval_suite 数据源；无进化环节，逐 agent composite + 池级五维） */
  evalSuite(opts: { seed?: number } = {}): EvalSuiteMatrix {
    return evalSuiteMatrix({ seed: opts.seed });
  }
}

/** 读取报告 JSON；文件不存在返回 null。dir 缺省为 runtime/reports 主路径，可指定隔离目录 */
function readJson<T>(name: string, dir?: string): T | null {
  try {
    const cfg = loadConfig();
    const base = dir ?? path.join(cfg.repoRoot, "runtime", "reports");
    const file = resolveWithin(base, name);
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}
