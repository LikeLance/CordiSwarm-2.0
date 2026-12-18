/** SwarmSchedulerOptimizer：演化调度优化器（T13，R14/R15）。
 *
 * - 染色体 = 任务→节点分配数组（下标即任务序），个体即一个分配方案；
 * - 可行性由 repair 算子保证：无能力节点上的任务确定性重分配给有能力的节点；
 * - 排程统一走 greedy list scheduling：按依赖拓扑序计算 (startStep, endStep)；
 * - 适应度（最小化）= w_local·负载标准差 + w_global·完成时间（R15 局部-全局平衡）；
 * - 选择/交叉/变异全部使用 seed 派生的 mulberry32（R14 确定性）；
 * - 同 seed 两次 optimize() 结果哈希相同（R14 前半）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { deriveSeed, fnv1aHex, mulberry32 } from "../determinism.ts";
import { canonicalJson } from "../determinism.ts";

/** 任务规格 */
export interface TaskSpec {
  id: string;
  /** 工作量（与节点 speed 配合换算持续步数） */
  cost: number;
  /** 依赖前驱任务 id 列表 */
  deps: string[];
  /** 所需资源能力（必须被节点 capabilities 覆盖） */
  resource: string;
}

/** 节点规格 */
export interface NodeSpec {
  id: string;
  /** 每逻辑步可处理的工作量 */
  speed: number;
  /** 具备的能力集合 */
  capabilities: string[];
}

/** 负载实例：任务图 + 节点 + 顶层 seed */
export interface LoadInstance {
  tasks: TaskSpec[];
  nodes: NodeSpec[];
  seed: number;
}

/** 排程结果：任务→(节点, 起始步, 结束步) */
export interface Schedule {
  assignments: Array<{ taskId: string; nodeId: string; startStep: number; endStep: number }>;
}

/** 优化器结果（R14 报告字段） */
export interface OptimizerResult {
  best: Schedule;
  fitness: number;
  generations: number;
  /** 演化收敛通信轮次估计（async 聚合轮次 + PBFT 三阶段验证） */
  commRounds: number;
  /** FNV-1a(canonicalJson(best))，同 seed 必相同 */
  hash: string;
}

/** 负载指标（R15 报告字段） */
export interface LoadMetrics {
  loadStdDev: number;
  utilization: number;
  makespan: number;
}

/** 可行解修复算子：把无能力节点上的任务确定性重分配给有能力的节点 */
export function feasibleRepair(
  instance: LoadInstance,
  assignment: string[],
): string[] {
  const nodeById = new Map(instance.nodes.map((n) => [n.id, n]));
  const result = [...assignment];
  for (let i = 0; i < instance.tasks.length; i++) {
    const task = instance.tasks[i];
    const node = nodeById.get(result[i]);
    if (!node || !node.capabilities.includes(task.resource)) {
      // 确定性重分配：选有能力的节点中当前总工作量最小者，平局取 id 字典序
      const capable = instance.nodes
        .filter((n) => n.capabilities.includes(task.resource))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      if (capable.length === 0) {
        throw new Error(`优化器：任务 ${task.id} 需要的资源 ${task.resource} 无任何节点具备`);
      }
      const load = new Map<string, number>();
      for (const n of instance.nodes) load.set(n.id, 0);
      for (let j = 0; j < i; j++) {
        const n = nodeById.get(result[j]);
        if (n) load.set(n.id, (load.get(n.id) ?? 0) + taskCostDuration(instance.tasks[j], n));
      }
      let bestNode = capable[0];
      let bestLoad = Number.POSITIVE_INFINITY;
      for (const n of capable) {
        const l = load.get(n.id) ?? 0;
        if (l < bestLoad) {
          bestLoad = l;
          bestNode = n;
        }
      }
      result[i] = bestNode.id;
    }
  }
  return result;
}

/** 任务在某节点上的持续步数 */
export function taskCostDuration(task: TaskSpec, node: NodeSpec): number {
  return Math.max(1, Math.ceil(task.cost / node.speed));
}

/** 依赖拓扑序（Kahn 算法，节点序稳定；结果按任务下标保序输出） */
export function topoOrder(tasks: TaskSpec[]): number[] {
  const indexOf = new Map(tasks.map((t, i) => [t.id, i]));
  const indeg = tasks.map((t) => t.deps.filter((d) => indexOf.has(d)).length);
  const adj = tasks.map(() => new Array<number>());
  for (let i = 0; i < tasks.length; i++) {
    for (const d of tasks[i].deps) {
      const j = indexOf.get(d);
      if (j !== undefined && j !== i) adj[j].push(i);
    }
  }
  const ready: number[] = [];
  for (let i = 0; i < tasks.length; i++) if (indeg[i] === 0) ready.push(i);
  const out: number[] = [];
  while (ready.length > 0) {
    // 稳定序：取就绪集合中下标最小者（确定性）
    ready.sort((a, b) => a - b);
    const i = ready.shift()!;
    out.push(i);
    for (const j of adj[i]) {
      indeg[j] -= 1;
      if (indeg[j] === 0) ready.push(j);
    }
  }
  return out;
}

/**
 * 给定分配方案计算排程（greedy list scheduling，确定性）。
 * 分配已被修复为可行；依赖与节点空闲共同决定 (startStep, endStep)。
 */
export function scheduleFromAssignment(instance: LoadInstance, assignment: string[]): Schedule {
  const nodeById = new Map(instance.nodes.map((n) => [n.id, n]));
  const finishByTask = new Map<string, number>();
  const nodeFree = new Map<string, number>();
  for (const n of instance.nodes) nodeFree.set(n.id, 0);
  const out: Schedule["assignments"] = [];

  const order = topoOrder(instance.tasks);
  for (const i of order) {
    const task = instance.tasks[i];
    const node = nodeById.get(assignment[i])!;
    // 依赖完成时间取最大（无依赖为 0）
    let depEnd = 0;
    for (const d of task.deps) {
      const fe = finishByTask.get(d);
      if (fe !== undefined && fe > depEnd) depEnd = fe;
    }
    const startStep = Math.max(depEnd, nodeFree.get(node.id) ?? 0);
    const endStep = startStep + taskCostDuration(task, node);
    finishByTask.set(task.id, endStep);
    nodeFree.set(node.id, endStep);
    out.push({ taskId: task.id, nodeId: node.id, startStep, endStep });
  }
  return { assignments: out };
}

/** 由排程计算负载指标（R15 报告字段） */
export function scheduleMetrics(instance: LoadInstance, schedule: Schedule): LoadMetrics {
  const nodeById = new Map(instance.nodes.map((n) => [n.id, n]));
  const work = new Map<string, number>();
  for (const n of instance.nodes) work.set(n.id, 0);
  let makespan = 0;
  for (const a of schedule.assignments) {
    work.set(a.nodeId, (work.get(a.nodeId) ?? 0) + (a.endStep - a.startStep));
    if (a.endStep > makespan) makespan = a.endStep;
  }
  const loadArr = instance.nodes.map((n) => work.get(n.id) ?? 0);
  const mean = loadArr.reduce((s, x) => s + x, 0) / loadArr.length;
  const variance = loadArr.reduce((s, x) => s + (x - mean) ** 2, 0) / loadArr.length;
  const totalSpeed = instance.nodes.reduce((s, n) => s + n.speed, 0);
  const totalWork = loadArr.reduce((s, x) => s + x, 0);
  const utilization = makespan > 0 && totalSpeed > 0 ? totalWork / (makespan * totalSpeed) : 0;
  return { loadStdDev: Math.sqrt(variance), utilization, makespan };
}

/** 轮询基线分配：按资源维度循环指派具备能力的节点（naive 基线，R14 对比对象） */
export function roundRobinAssignment(instance: LoadInstance): string[] {
  const capableByResource = new Map<string, string[]>();
  const pointer = new Map<string, number>();
  for (const r of new Set(instance.tasks.map((t) => t.resource))) {
    capableByResource.set(
      r,
      instance.nodes.filter((n) => n.capabilities.includes(r)).map((n) => n.id).sort(),
    );
    pointer.set(r, 0);
  }
  return instance.tasks.map((t) => {
    const list = capableByResource.get(t.resource) ?? instance.nodes.map((n) => n.id);
    const idx = pointer.get(t.resource) ?? 0;
    pointer.set(t.resource, idx + 1);
    return list[idx % list.length];
  });
}

/**
 * 分配方案的目标函数值（R14「不劣于轮询基线」的同一把尺子）：
 * localWeight·σ_norm + globalWeight·makespan_norm，越小越好。
 */
export function assignmentObjective(
  instance: LoadInstance,
  assignment: string[],
  localWeight = 0.5,
  globalWeight = 0.5,
): number {
  const m = scheduleMetrics(instance, scheduleFromAssignment(instance, assignment));
  const nodes = instance.nodes;
  const avgWork =
    instance.tasks.reduce((s, t) => s + t.cost, 0) / Math.max(1, nodes.length);
  const stdNorm = avgWork > 0 ? m.loadStdDev / avgWork : 0;
  const spanNorm =
    instance.tasks.reduce((s, t) => s + t.cost, 0) /
    Math.max(1, nodes.reduce((s2, n) => s2 + n.speed, 0));
  const makespanNorm = spanNorm > 0 ? m.makespan / spanNorm : m.makespan;
  return localWeight * stdNorm + globalWeight * makespanNorm;
}

export interface OptimizerOptions {
  instance: LoadInstance;
  seed: number;
  population?: number;
  generations?: number;
  localWeight?: number;
  globalWeight?: number;
  /** 异步聚合间隔（代）：演化过程中每 asyncInterval 代合并一次全局目标，计入 commRounds */
  asyncInterval?: number;
}

export class SwarmSchedulerOptimizer {
  private readonly instance: LoadInstance;
  private readonly seed: number;
  private readonly population: number;
  private readonly generations: number;
  private readonly localWeight: number;
  private readonly globalWeight: number;
  private readonly asyncInterval: number;

  constructor(opts: OptimizerOptions) {
    if (!Number.isInteger(opts.seed) || opts.seed < 0) {
      throw new Error(`SwarmSchedulerOptimizer 需要 seed 形如非负整数（收到：${String(opts.seed)}）`);
    }
    if (opts.population !== undefined && (!Number.isInteger(opts.population) || opts.population < 2)) {
      throw new Error(`SwarmSchedulerOptimizer 需要 population 形如 ≥2 的整数（收到：${String(opts.population)}）`);
    }
    if (opts.generations !== undefined && (!Number.isInteger(opts.generations) || opts.generations < 1)) {
      throw new Error(`SwarmSchedulerOptimizer 需要 generations 形如 ≥1 的整数（收到：${String(opts.generations)}）`);
    }
    this.instance = opts.instance;
    this.seed = opts.seed;
    this.population = opts.population ?? 24;
    this.generations = opts.generations ?? 60;
    // 完成时间权重略高：演化搜索优先缩短关键路径，负载均衡次之（R15 平衡）
    this.localWeight = opts.localWeight ?? 0.4;
    this.globalWeight = opts.globalWeight ?? 0.6;
    this.asyncInterval = opts.asyncInterval ?? 8;
    if (this.localWeight + this.globalWeight <= 0) {
      throw new Error("SwarmSchedulerOptimizer 需要 localWeight+globalWeight > 0（否则适应度无定义）");
    }
  }

  /** 适应度（最小化）：委托 assignmentObjective（同一把尺子，供测试/对比复用） */
  private fitness(assignment: string[]): number {
    return assignmentObjective(this.instance, assignment, this.localWeight, this.globalWeight);
  }

  /** 随机个体：每任务随机指派到具备该资源能力的节点（确定性 PRNG） */
  private randomIndividual(rng: () => number): string[] {
    const capableOf: string[][] = this.instance.tasks.map((t) =>
      this.instance.nodes.filter((n) => n.capabilities.includes(t.resource)).map((n) => n.id),
    );
    return this.instance.tasks.map((_, i) => {
      const list = capableOf[i];
      return list.length === 0
        ? this.instance.nodes[0].id
        : list[Math.floor(rng() * list.length)];
    });
  }

  /** 锦标赛选择：k 取 3，返回适应度最优个体下标 */
  private tournamentSelect(rng: () => number, fitnesses: number[]): number {
    const k = 3;
    let bestIdx = Math.floor(rng() * fitnesses.length);
    let bestF = fitnesses[bestIdx];
    for (let t = 1; t < k; t++) {
      const idx = Math.floor(rng() * fitnesses.length);
      if (fitnesses[idx] < bestF) {
        bestF = fitnesses[idx];
        bestIdx = idx;
      }
    }
    return bestIdx;
  }

  /** 均匀交叉：每基因以 50% 概率取父代 A 或 B */
  private uniformCrossover(rng: () => number, a: string[], b: string[]): string[] {
    return a.map((gene, i) => (rng() < 0.5 ? gene : b[i]));
  }

  /** 变异：每基因以 mutateRate 概率重新随机指派到具备能力的节点 */
  private mutate(rng: () => number, individual: string[], mutateRate: number): string[] {
    const capableOf: string[][] = this.instance.tasks.map((t) =>
      this.instance.nodes.filter((n) => n.capabilities.includes(t.resource)).map((n) => n.id),
    );
    return individual.map((gene, i) => {
      if (rng() >= mutateRate) return gene;
      const list = capableOf[i];
      return list.length === 0 ? gene : list[Math.floor(rng() * list.length)];
    });
  }

  /** 演化搜索（R14）：同 seed 两次结果完全一致 */
  optimize(): OptimizerResult {
    const rng = mulberry32(deriveSeed(this.seed, "optimizer"));

    // 初始种群：随机个体 + 轮询基线启发个体（精英保留保证结果不劣于基线，R14）
    let pop: string[][] = [
      feasibleRepair(this.instance, roundRobinAssignment(this.instance)),
    ];
    while (pop.length < this.population) {
      pop.push(feasibleRepair(this.instance, this.randomIndividual(rng)));
    }
    let fitnesses = pop.map((ind) => this.fitness(ind));

    let bestIdx = 0;
    for (let i = 1; i < fitnesses.length; i++) {
      if (fitnesses[i] < fitnesses[bestIdx]) bestIdx = i;
    }

    const mutateRate = 0.2;
    for (let gen = 0; gen < this.generations; gen++) {
      const next: string[][] = [];
      // 精英保留
      next.push([...pop[bestIdx]]);
      while (next.length < this.population) {
        const pa = pop[this.tournamentSelect(rng, fitnesses)];
        const pb = pop[this.tournamentSelect(rng, fitnesses)];
        const child = this.mutate(rng, this.uniformCrossover(rng, pa, pb), mutateRate);
        next.push(feasibleRepair(this.instance, child));
      }
      pop = next;
      fitnesses = pop.map((ind) => this.fitness(ind));
      bestIdx = 0;
      for (let i = 1; i < fitnesses.length; i++) {
        if (fitnesses[i] < fitnesses[bestIdx]) bestIdx = i;
      }
    }

    const bestAssignment = pop[bestIdx];
    const best = scheduleFromAssignment(this.instance, bestAssignment);
    const commRounds = 3 + Math.ceil(this.generations / Math.max(1, this.asyncInterval));
    return {
      best,
      fitness: fitnesses[bestIdx],
      generations: this.generations,
      commRounds,
      hash: fnv1aHex(canonicalJson(best)),
    };
  }

  /** 对任意排程计算负载指标（R15 报告字段；供对比管线复用） */
  metrics(other: Schedule): LoadMetrics {
    return scheduleMetrics(this.instance, other);
  }
}
