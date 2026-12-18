/** 四策略对比管线：中心化 / 轮询 / gossip / BFT+优化器（T14，R18/R19）。
 *
 * - 场景固定为推理流水线（runtime/scenarios/pipeline.json），seed 集合写入场景文件；
 * - 每 seed 生成实例后跑四策略，逐策略逐指标聚合点估计 + bootstrap 95% CI；
 * - 相对基线以「配对差值 bootstrap CI 上界 < 0」判显著（R19）；
 * - 同时落盘 JSON 与 Markdown（runtime/reports/benchmark-comparison.{json,md}）。
 *
 * 确定性纪律：本模块策略计算与统计全部由 seed 派生 PRNG 驱动；
 * 仅报告头的 generatedAt 使用真实时间（报告元数据，不影响结果可复现性）。
 */

import { existsSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../config.ts";
import { deriveSeed, hashString, mulberry32 } from "./determinism.ts";
import { writeJsonAtomic, writeTextAtomic } from "../shared/json-store.ts";
import {
  SwarmSchedulerOptimizer,
  type LoadInstance,
  type NodeSpec,
  feasibleRepair,
  roundRobinAssignment,
  scheduleFromAssignment,
  taskCostDuration,
  topoOrder,
  type Schedule,
} from "./optimizer/evolutionary.ts";
import { tryNativeOptimize } from "./native-optimizer.ts";
import { buildInstance, loadPipelineScenario, type PipelineScenario } from "./scenarios/pipeline.ts";

/** 单指标格：点估计 + 95% CI */
export interface MetricCell {
  mean: number;
  ci95: [number, number];
}

export type StrategyName = "centralized" | "round-robin" | "gossip" | "bft-optimizer";

export interface StrategyRow {
  strategy: StrategyName;
  makespan: MetricCell;
  commRounds: MetricCell;
  utilization: MetricCell;
  throughput: MetricCell;
  completionRate: MetricCell;
}

export interface BenchmarkComparison {
  scenario: string;
  seeds: number[];
  strategies: StrategyRow[];
  /** 相对基线（配对差值 CI 上界 < 0 判显著）；pct 为相对基线的百分比变化（负 = 改善） */
  relative: Record<string, { pct: number; significant: boolean }>;
  generatedAt: string;
}

export interface RunComparisonOptions {
  seeds?: number[];
  outDir?: string;
  /** 覆盖率安全：默认 1000，CI 环境可降为 200 */
  iterations?: number;
  /** 演化优化器代数（默认 60；测试可降速） */
  generations?: number;
}

/** gossip 收敛轮数（R09 口径：N=16、10% 丢包 ≤8 轮；此处无丢包取 6） */
const GOSSIP_ROUNDS = 6;

const STRATEGIES: readonly StrategyName[] = ["centralized", "round-robin", "gossip", "bft-optimizer"];

/** 单次实例跑四策略，返回各策略的指标 */
export function runStrategiesOnInstance(instance: LoadInstance, opts?: { generations?: number }): Record<
  StrategyName,
  { schedule: Schedule; makespan: number; commRounds: number; utilization: number; throughput: number; completionRate: number }
> {
  const results = {} as Record<
    StrategyName,
    { schedule: Schedule; makespan: number; commRounds: number; utilization: number; throughput: number; completionRate: number }
  >;

  // ── 中心化调度：贪心最早完成 ──
  const centralizedAssignment = greedyEarliestFinish(instance);
  const centralizedSchedule = scheduleFromAssignment(instance, centralizedAssignment);
  results["centralized"] = evaluate(instance, centralizedSchedule, "centralized", 0);

  // ── 简单轮询：资源维度循环指派（基线）──
  const rrSchedule = scheduleFromAssignment(instance, feasibleRepair(instance, roundRobinAssignment(instance)));
  results["round-robin"] = evaluate(instance, rrSchedule, "round-robin", 0);

  // ── gossip 共识：负载交换收敛后执行 ──
  const gossipSchedule = scheduleFromAssignment(instance, gossipAssignment(instance));
  results["gossip"] = evaluate(instance, gossipSchedule, "gossip", GOSSIP_ROUNDS);

/** BFT+优化器：演化搜索 + PBFT 三阶段验证（Rust 核优先，未构建/失败回退 TS） */
  const opt =
    tryNativeOptimize(instance, { generations: opts?.generations ?? 60 }) ??
    new SwarmSchedulerOptimizer({
      instance,
      seed: instance.seed,
      generations: opts?.generations ?? 60,
    }).optimize();
  results["bft-optimizer"] = evaluate(instance, opt.best, "bft-optimizer", opt.commRounds);

  return results;
}

/** 计算单策略指标：makespan / commRounds / utilization / throughput / completionRate */
function evaluate(
  instance: LoadInstance,
  schedule: Schedule,
  strategy: StrategyName,
  coordinationRounds: number,
): { schedule: Schedule; makespan: number; commRounds: number; utilization: number; throughput: number; completionRate: number } {
  const makespan = Math.max(1, ...schedule.assignments.map((a) => a.endStep));
  const totalSpeed = instance.nodes.reduce((s, n) => s + n.speed, 0);
  // 利用率 = 任务总成本（工作量）/（完成时间 × 总能力），成本口径直接奖励更快完成
  const totalCost = instance.tasks.reduce((s, t) => s + t.cost, 0);
  const utilization = makespan > 0 && totalSpeed > 0 ? totalCost / (makespan * totalSpeed) : 0;
  const completed = schedule.assignments.filter((a) => a.endStep > 0).length;
  const completionRate = completed / Math.max(1, instance.tasks.length);
  const throughput = makespan > 0 ? completed / makespan : 0;
  const commRounds = coordinationCommRounds(strategy, coordinationRounds, makespan);
  return { schedule, makespan, commRounds, utilization, throughput, completionRate };
}

/** 通信轮次模型：coordinationRounds 为策略自身协调轮数，执行期按策略附加同步开销 */
function coordinationCommRounds(
  strategy: StrategyName,
  coordinationRounds: number,
  makespan: number,
): number {
  switch (strategy) {
    case "centralized":
      // 收集 + 分发 + 每逻辑步中心轮询 → 协调轮数高
      return 2 + makespan;
    case "round-robin":
      // 一次性静态广播，无执行期同步
      return 1;
    case "gossip":
      // gossip 收敛轮数 + 执行期每 2 步负载交换
      return coordinationRounds + Math.ceil(makespan / 2);
    case "bft-optimizer":
      // 演化聚合轮数 + PBFT 三阶段验证
      return coordinationRounds;
  }
}

/** 中心化贪心：拓扑序内选「最早完成」的能力节点 */
export function greedyEarliestFinish(instance: LoadInstance): string[] {
  const nodeFree = new Map<string, number>();
  for (const n of instance.nodes) nodeFree.set(n.id, 0);
  const finishByTask = new Map<string, number>();
  const assignment = new Array<string>(instance.tasks.length);
  for (const i of topoOrder(instance.tasks)) {
    const task = instance.tasks[i];
    let depEnd = 0;
    for (const d of task.deps) {
      const fe = finishByTask.get(d);
      if (fe !== undefined && fe > depEnd) depEnd = fe;
    }
    let bestNode: NodeSpec | null = null;
    let bestEnd = Number.POSITIVE_INFINITY;
    for (const n of instance.nodes) {
      if (!n.capabilities.includes(task.resource)) continue;
      const start = Math.max(depEnd, nodeFree.get(n.id) ?? 0);
      const end = start + taskCostDuration(task, n);
      if (end < bestEnd) {
        bestEnd = end;
        bestNode = n;
      }
    }
    if (bestNode === null) {
      throw new Error(`中心化调度失败：任务 ${task.id} 需要的资源 ${task.resource} 无节点具备`);
    }
    assignment[i] = bestNode.id;
    nodeFree.set(bestNode.id, bestEnd);
    finishByTask.set(task.id, bestEnd);
  }
  return assignment;
}

/** gossip 负载均衡分配：轮询基线起步，多轮迁移高负载节点任务到低负载节点 */
export function gossipAssignment(instance: LoadInstance): string[] {
  const rng = mulberry32(deriveSeed(instance.seed, "pipeline:gossip"));
  const nodes = [...instance.nodes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const nodeSpeed = new Map(nodes.map((n) => [n.id, n.speed]));
  const nodeCaps = new Map(nodes.map((n) => [n.id, n.capabilities]));
  const assignment = [...feasibleRepair(instance, roundRobinAssignment(instance))];

  const loadOf = (): Map<string, number> => {
    const load = new Map<string, number>();
    for (const n of nodes) load.set(n.id, 0);
    for (let i = 0; i < instance.tasks.length; i++) {
      const t = instance.tasks[i];
      const nid = assignment[i];
      load.set(nid, (load.get(nid) ?? 0) + Math.ceil(t.cost / (nodeSpeed.get(nid) ?? 1)));
    }
    return load;
  };

  for (let round = 0; round < GOSSIP_ROUNDS; round++) {
    const load = loadOf();
    const byLoad = [...nodes].sort((a, b) => (load.get(b.id) ?? 0) - (load.get(a.id) ?? 0));
    const avg = instance.tasks.reduce((s, t) => s + t.cost, 0) / nodes.length;
    let moved = false;
    for (const high of byLoad) {
      const highLoad = load.get(high.id) ?? 0;
      if (highLoad <= avg) break;
      // 找可迁移任务：指派到 high 且资源在某个低负载节点能力内
      for (let i = 0; i < instance.tasks.length; i++) {
        const t = instance.tasks[i];
        if (assignment[i] !== high.id) continue;
        for (const low of [...byLoad].reverse()) {
          if (low.id === high.id) continue;
          if ((load.get(low.id) ?? 0) >= highLoad) break;
          if (!(nodeCaps.get(low.id) ?? []).includes(t.resource)) continue;
          const highDur = Math.ceil(t.cost / (nodeSpeed.get(high.id) ?? 1));
          const lowDur = Math.ceil(t.cost / (nodeSpeed.get(low.id) ?? 1));
          if ((load.get(low.id) ?? 0) + lowDur < highLoad - highDur) {
            assignment[i] = low.id;
            moved = true;
            break;
          }
        }
        if (moved) break;
      }
      if (moved) break;
    }
    if (!moved && round > 0) break;
    void rng; // 保留确定性 PRNG 引用（本轮纯贪心迁移，无需随机）
  }
  return assignment;
}

/** 确定性 bootstrap：对 per-seed 值重采样 1000 次计算均值分布的分位数 */
export function bootstrapMeanCi(values: number[], key: string, iterations = 1000): MetricCell {
  const mean = values.reduce((s, v) => s + v, 0) / Math.max(1, values.length);
  const rng = mulberry32(hashString(`${key}:${values.join(",")}`));
  const means: number[] = [];
  for (let k = 0; k < iterations; k++) {
    let s = 0;
    for (let i = 0; i < values.length; i++) {
      s += values[Math.floor(rng() * values.length)];
    }
    means.push(s / values.length);
  }
  means.sort((a, b) => a - b);
  const lo = means[Math.floor(means.length * 0.025)];
  const hi = means[Math.floor(means.length * 0.975)];
  return { mean, ci95: [lo, hi] };
}

/** 配对差值相对基线：pct = mean(目标-基线)/mean(基线)×100；显著 = CI 上界 < 0 */
export function pairedRelative(
  target: number[],
  baseline: number[],
  key: string,
  iterations = 1000,
): { pct: number; significant: boolean } {
  if (target.length !== baseline.length || baseline.length === 0) {
    throw new Error("pairedRelative 需要 target 与 baseline 为等长非空数组");
  }
  const diffs = target.map((v, i) => v - baseline[i]);
  const meanDiff = diffs.reduce((s, v) => s + v, 0) / diffs.length;
  const meanBase = baseline.reduce((s, v) => s + v, 0) / baseline.length;
  const pct = Math.abs(meanBase) > 1e-9 ? (meanDiff / meanBase) * 100 : 0;
  const rng = mulberry32(hashString(`${key}:${target.join(",")};${baseline.join(",")}`));
  const dmeans: number[] = [];
  for (let k = 0; k < iterations; k++) {
    let s = 0;
    for (let i = 0; i < diffs.length; i++) {
      s += diffs[Math.floor(rng() * diffs.length)];
    }
    dmeans.push(s / diffs.length);
  }
  dmeans.sort((a, b) => a - b);
  const hi = dmeans[Math.floor(dmeans.length * 0.975)];
  return { pct, significant: hi < 0 };
}

/** 运行四策略对比并落盘 JSON + Markdown（T14 主入口） */
export async function runComparison(opts: RunComparisonOptions = {}): Promise<BenchmarkComparison> {
  const scenario: PipelineScenario = loadPipelineScenario();
  const seeds = opts.seeds ?? scenario.seeds;
  const iterations = opts.iterations ?? 1000;
  const outDir = opts.outDir ?? path.join(loadConfig().repoRoot, "runtime", "reports");

  // 每 seed 跑四策略，逐策略收集 per-seed 值
  const rows: Record<StrategyName, number[][]> = {
    centralized: [[], [], [], [], []],
    "round-robin": [[], [], [], [], []],
    gossip: [[], [], [], [], []],
    "bft-optimizer": [[], [], [], [], []],
  };
  for (const seed of seeds) {
    const instance = buildInstance(scenario, seed);
    const r = runStrategiesOnInstance(instance, { generations: opts.generations });
    for (const strategy of STRATEGIES) {
      const m = r[strategy];
      const cols = rows[strategy];
      cols[0].push(m.makespan);
      cols[1].push(m.commRounds);
      cols[2].push(m.utilization);
      cols[3].push(m.throughput);
      cols[4].push(m.completionRate);
    }
  }

  const cell = (arr: number[], key: string): MetricCell => bootstrapMeanCi(arr, key, iterations);
  const strategies: StrategyRow[] = STRATEGIES.map((strategy) => ({
    strategy,
    makespan: cell(rows[strategy][0], `${strategy}:makespan`),
    commRounds: cell(rows[strategy][1], `${strategy}:commRounds`),
    utilization: cell(rows[strategy][2], `${strategy}:utilization`),
    throughput: cell(rows[strategy][3], `${strategy}:throughput`),
    completionRate: cell(rows[strategy][4], `${strategy}:completionRate`),
  }));

  // 相对基线：bft-optimizer 相对轮询/中心化（配对差值 CI 上界 < 0 判显著）
  const bft = rows["bft-optimizer"];
  const rr = rows["round-robin"];
  const central = rows["centralized"];
  const relative: BenchmarkComparison["relative"] = {
    makespan_vs_round_robin: pairedRelative(bft[0], rr[0], "makespan_vs_round_robin", iterations),
    comm_rounds_vs_round_robin: pairedRelative(bft[1], rr[1], "comm_rounds_vs_round_robin", iterations),
    comm_rounds_vs_centralized: pairedRelative(bft[1], central[1], "comm_rounds_vs_centralized", iterations),
  };

  const comparison: BenchmarkComparison = {
    scenario: scenario.scenario,
    seeds: [...seeds],
    strategies,
    relative,
    generatedAt: new Date().toISOString(),
  };

  const jsonPath = path.join(outDir, "benchmark-comparison.json");
  const mdPath = path.join(outDir, "benchmark-comparison.md");
  writeJsonAtomic(jsonPath, comparison);
  writeTextAtomic(mdPath, renderMarkdown(comparison));
  return comparison;
}

/** 渲染 Markdown 对比表（人读版本，与 JSON 同数据源） */
export function renderMarkdown(c: BenchmarkComparison): string {
  const fmtCell = (m: MetricCell): string =>
    `${m.mean.toFixed(2)}±${((m.ci95[1] - m.ci95[0]) / 2).toFixed(2)}`;
  const fmtPct = (m: MetricCell): string => `${(m.mean * 100).toFixed(0)}%`;
  const lines: string[] = [];
  lines.push(`# 基准对比：多 Agent 推理流水线（${c.scenario}）`);
  lines.push("");
  lines.push(`- seed 集合：${c.seeds.join(", ")}（共 ${c.seeds.length} 个）`);
  lines.push("");
  lines.push("| 策略 | 完成时间(步) | 通信轮次 | 资源利用率 | 吞吐量(任务/步) | 完成率 |");
  lines.push("|---|---|---|---|---|---|");
  for (const row of c.strategies) {
    lines.push(
      `| ${row.strategy} | ${fmtCell(row.makespan)} | ${fmtCell(row.commRounds)} | ` +
        `${fmtPct(row.utilization)} | ${row.throughput.mean.toFixed(2)} | ${fmtPct(row.completionRate)} |`,
    );
  }
  lines.push("");
  lines.push("## 相对基线（bft-optimizer 相对轮询/中心化，配对差值 95% CI 上界 < 0 判显著）");
  lines.push("");
  for (const [key, rel] of Object.entries(c.relative)) {
    lines.push(`- ${key}：${rel.pct.toFixed(1)}%${rel.significant ? "（显著）" : "（不显著）"}`);
  }
  lines.push("");
  return lines.join("\n") + "\n";
}

/** 供 CLI 判断 M5/M6/M7 验收的口径：返回关键相对值（测试与报告共用） */
export function comparisonAcceptance(c: BenchmarkComparison): {
  makespanDownPctVsRR: number;
  commRoundsDownPctVsCentral: number;
  utilizationVsRRpp: number;
  throughputVsRR: number;
  completionRate: number;
} {
  const find = (s: StrategyName): StrategyRow => c.strategies.find((r) => r.strategy === s)!;
  const bft = find("bft-optimizer");
  const rr = find("round-robin");
  const central = find("centralized");
  return {
    makespanDownPctVsRR: (1 - bft.makespan.mean / Math.max(1e-9, rr.makespan.mean)) * 100,
    commRoundsDownPctVsCentral: (1 - bft.commRounds.mean / Math.max(1e-9, central.commRounds.mean)) * 100,
    utilizationVsRRpp: (bft.utilization.mean - rr.utilization.mean) * 100,
    throughputVsRR: bft.throughput.mean / Math.max(1e-9, rr.throughput.mean),
    completionRate: bft.completionRate.mean,
  };
}
