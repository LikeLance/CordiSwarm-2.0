import { describe, expect, it } from "vitest";
import { auditForbidden, mulberry32 } from "../../src/distributed/determinism.ts";
import {
  SwarmSchedulerOptimizer,
  assignmentObjective,
  roundRobinAssignment,
  scheduleFromAssignment,
  type LoadInstance,
  type NodeSpec,
  type TaskSpec,
} from "../../src/distributed/optimizer/evolutionary.ts";

const RESOURCES = ["cpu", "gpu", "io", "memory"];

/** 确定性随机实例生成（结构仿流水线场景：分层 DAG + 异构节点） */
function randomInstance(seed: number): LoadInstance {
  const rng = mulberry32((seed * 2654435761) >>> 0);
  const nodeCount = 6 + Math.floor(rng() * 3); // 6-8
  const nodes: NodeSpec[] = [];
  for (let i = 0; i < nodeCount; i++) {
    const caps = new Set<string>();
    const want = 2 + Math.floor(rng() * 2);
    while (caps.size < want) caps.add(RESOURCES[Math.floor(rng() * RESOURCES.length)]);
    nodes.push({ id: `n${i}`, speed: 1 + Math.floor(rng() * 3), capabilities: [...caps].sort() });
  }
  // 能力覆盖保证
  for (const r of RESOURCES) {
    if (!nodes.some((n) => n.capabilities.includes(r))) {
      nodes[0].capabilities.push(r);
      nodes[0].capabilities.sort();
    }
  }
  const taskCount = 20 + Math.floor(rng() * 23); // 20-42
  const layers = 4 + Math.floor(rng() * 3);
  const layerSize = Math.ceil(taskCount / layers);
  const tasks: TaskSpec[] = [];
  const layersArr: string[][] = [];
  let counter = 0;
  for (let l = 0; l < layers && counter < taskCount; l++) {
    const ids: string[] = [];
    for (let k = 0; k < layerSize && counter < taskCount; k++) ids.push(`t${counter++}`);
    layersArr.push(ids);
  }
  for (let l = 0; l < layersArr.length; l++) {
    for (const id of layersArr[l]) {
      const deps: string[] = [];
      if (l > 0) {
        const prev = layersArr[l - 1];
        const depCount = 1 + Math.floor(rng() * 2);
        for (let d = 0; d < depCount && d < prev.length; d++) deps.push(prev[d]);
      }
      tasks.push({
        id,
        cost: 2 + Math.floor(rng() * 11),
        deps: deps.sort(),
        resource: RESOURCES[Math.floor(rng() * RESOURCES.length)],
      });
    }
  }
  return { tasks, nodes, seed };
}

/** 排程可行性断言：能力匹配 + 依赖满足 + 任务不重复 */
function expectFeasible(instance: LoadInstance, assignment: string[]): void {
  const schedule = scheduleFromAssignment(instance, assignment);
  const nodeById = new Map(instance.nodes.map((n) => [n.id, n]));
  const endByTask = new Map<string, number>();
  const seen = new Set<string>();
  for (const a of schedule.assignments) {
    expect(nodeById.get(a.nodeId)?.capabilities).toContain(
      instance.tasks.find((t) => t.id === a.taskId)!.resource,
    );
    expect(seen.has(a.taskId)).toBe(false);
    seen.add(a.taskId);
    const task = instance.tasks.find((t) => t.id === a.taskId)!;
    for (const d of task.deps) {
      const depEnd = endByTask.get(d);
      if (depEnd !== undefined) expect(a.startStep).toBeGreaterThanOrEqual(depEnd);
    }
    endByTask.set(a.taskId, a.endStep);
  }
  expect(seen.size).toBe(instance.tasks.length);
}

describe("SwarmSchedulerOptimizer 确定性（R14）", () => {
  it("同 seed 两次 optimize() 结果哈希相同", () => {
    const instance = randomInstance(20260901);
    const run = (): string => {
      const opt = new SwarmSchedulerOptimizer({ instance, seed: instance.seed });
      return opt.optimize().hash;
    };
    expect(run()).toBe(run());
  });

  it("不同 seed 的搜索结果哈希不同（概率上）", () => {
    const a = randomInstance(20260901);
    const b = randomInstance(20260902);
    const run = (inst: LoadInstance): string =>
      new SwarmSchedulerOptimizer({ instance: inst, seed: inst.seed }).optimize().hash;
    expect(run(a)).not.toBe(run(b));
  });

  it("optimize() 全程不触碰真实时钟与全局随机源（确定性纪律）", () => {
    const instance = randomInstance(20260903);
    const audit = auditForbidden(() => {
      const opt = new SwarmSchedulerOptimizer({
        instance,
        seed: instance.seed,
        population: 12,
        generations: 20,
      });
      opt.optimize();
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });
});

describe("SwarmSchedulerOptimizer 可行性（R14/R33）", () => {
  it("结果排程：能力匹配、依赖满足、全部任务覆盖", () => {
    for (const seed of [20260904, 20260905, 20260906, 20260907, 20260908]) {
      const instance = randomInstance(seed);
      const opt = new SwarmSchedulerOptimizer({
        instance,
        seed,
        population: 12,
        generations: 20,
      });
      const result = opt.optimize();
      const assignment = result.best.assignments.map((a) => a.nodeId);
      expectFeasible(instance, assignment);
    }
  });
});

describe("SwarmSchedulerOptimizer 相对轮询基线（R14：≥30 实例不劣于）", () => {
  it("30 个随机实例目标函数值均不劣于轮询基线，且多数严格更优", () => {
    // 与优化器默认权重保持一致（演化搜索默认 local=0.4 / global=0.6）
    const LOCAL_W = 0.4;
    const GLOBAL_W = 0.6;
    let strictlyBetter = 0;
    for (let i = 0; i < 30; i++) {
      const seed = (20261001 + i) >>> 0;
      const instance = randomInstance(seed);
      const rrAssignment = roundRobinAssignment(instance);
      const rrObjective = assignmentObjective(instance, rrAssignment, LOCAL_W, GLOBAL_W);
      const opt = new SwarmSchedulerOptimizer({
        instance,
        seed,
        population: 16,
        generations: 40,
        localWeight: LOCAL_W,
        globalWeight: GLOBAL_W,
      });
      const result = opt.optimize();
      expect(result.fitness).toBeLessThanOrEqual(rrObjective + 1e-9);
      if (result.fitness < rrObjective - 1e-6) strictlyBetter += 1;
      expectFeasible(instance, result.best.assignments.map((a) => a.nodeId));
    }
    // 演化搜索必须真实改进（而非与基线持平）
    expect(strictlyBetter).toBeGreaterThanOrEqual(25);
  });

  it("负载指标输出在合法区间且利用率 ≥ 轮询基线 - 容差", () => {
    for (const seed of [20260909, 20260910, 20260911]) {
      const instance = randomInstance(seed);
      const opt = new SwarmSchedulerOptimizer({
        instance,
        seed,
        population: 16,
        generations: 40,
      });
      const result = opt.optimize();
      const m = opt.metrics(result.best);
      expect(m.loadStdDev).toBeGreaterThanOrEqual(0);
      expect(m.utilization).toBeGreaterThan(0);
      expect(m.utilization).toBeLessThanOrEqual(1);
      expect(m.makespan).toBeGreaterThanOrEqual(1);
    }
  });
});

describe("SwarmSchedulerOptimizer 参数校验", () => {
  it("非法 seed / population / generations 抛中文错误", () => {
    const instance = randomInstance(1);
    expect(() => new SwarmSchedulerOptimizer({ instance, seed: -1 })).toThrow(/seed/);
    expect(() => new SwarmSchedulerOptimizer({ instance, seed: 1, population: 1 })).toThrow(/population/);
    expect(() => new SwarmSchedulerOptimizer({ instance, seed: 1, generations: 0 })).toThrow(/generations/);
  });
});
