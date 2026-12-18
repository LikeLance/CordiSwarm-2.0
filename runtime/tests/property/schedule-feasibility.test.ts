/** 调度解可行性属性测试（T17，R33）：≥500 随机实例，基线解与优化器解均满足依赖/能力/全覆盖。 */

import { describe, expect, it } from "vitest";
import { seededGen, type Gen } from "../helpers/deterministic-gen.ts";
import {
  feasibleRepair,
  roundRobinAssignment,
  scheduleFromAssignment,
  SwarmSchedulerOptimizer,
  type LoadInstance,
  type NodeSpec,
  type Schedule,
  type TaskSpec,
} from "../../src/distributed/optimizer/evolutionary.ts";

const SEEDS = [20260901, 20260902, 20260903, 20260904, 20260905];
/** 每 seed 实例数：5 × 100 = 500 */
const PER_SEED = 100;

/** 失败消息带 seed/序号（可复现凭据） */
const label = (seed: number, i: number): string => `seed=${seed} 实例=${i}`;

/** 生成随机负载实例：分层 DAG（依赖只指向索引更小的任务，无环）+ 随机异构节点 */
function genInstance(g: Gen, seed: number, idx: number): LoadInstance {
  const nNodes = g.enum([4, 7, 16]);
  const nTasks = g.int(24, 64);
  const nRes = g.int(2, 5);
  const resources = Array.from({ length: nRes }, (_, j) => `r${j}`);

  const nodes: NodeSpec[] = Array.from({ length: nNodes }, (_, j) => ({
    id: `n${j}`,
    speed: g.int(1, 3),
    capabilities: g.subset(resources, g.int(1, nRes)),
  }));
  // 能力全覆盖保证：每个资源至少一个节点具备
  for (const r of resources) {
    if (!nodes.some((nd) => nd.capabilities.includes(r))) {
      nodes[g.int(0, nNodes - 1)].capabilities.push(r);
    }
  }

  const tasks: TaskSpec[] = [];
  for (let t = 0; t < nTasks; t++) {
    const deps: string[] = [];
    const depCount = t === 0 ? 0 : g.int(0, Math.min(3, t));
    if (depCount > 0) {
      deps.push(...g.pick(tasks.map((x) => x.id), depCount));
    }
    tasks.push({ id: `t${t}`, cost: g.int(2, 12), deps, resource: g.enum(resources) });
  }
  return { tasks, nodes, seed: seed * 1000 + idx };
}

/** 解可行性断言：全覆盖 + 能力满足 + 依赖满足 */
function assertFeasible(instance: LoadInstance, schedule: Schedule, lbl: string): void {
  const byTask = new Map(schedule.assignments.map((a) => [a.taskId, a]));
  expect(schedule.assignments.length, `${lbl} 全覆盖`).toBe(instance.tasks.length);
  for (const t of instance.tasks) {
    const a = byTask.get(t.id);
    expect(a, `${lbl} 任务 ${t.id} 已排程`).toBeDefined();
    const node = instance.nodes.find((nd) => nd.id === a!.nodeId);
    expect(node, `${lbl} 任务 ${t.id} 节点存在`).toBeDefined();
    expect(node!.capabilities.includes(t.resource), `${lbl} 任务 ${t.id} 能力满足`).toBe(true);
    for (const d of t.deps) {
      const dep = byTask.get(d);
      expect(dep, `${lbl} 任务 ${t.id} 依赖 ${d} 已排程`).toBeDefined();
      expect(a!.startStep, `${lbl} 任务 ${t.id} 依赖满足`).toBeGreaterThanOrEqual(dep!.endStep);
    }
  }
}

describe("调度解可行性属性测试（R33）", () => {
  it("≥500 随机实例：轮询基线解与演化最优解均可行（依赖/能力/全覆盖）", () => {
    let cases = 0;
    for (const seed of SEEDS) {
      const g = seededGen(seed, "gen:schedule");
      for (let i = 0; i < PER_SEED; i++) {
        cases++;
        const instance = genInstance(g, seed, i);
        const lbl = label(seed, i);

        // 基线解：轮询 + 可行修复 + 贪心排程
        const rr = scheduleFromAssignment(instance, feasibleRepair(instance, roundRobinAssignment(instance)));
        assertFeasible(instance, rr, `${lbl} 基线`);

        // 演化最优解（低代数保速度）
        const optimizer = new SwarmSchedulerOptimizer({ instance, seed: instance.seed, generations: 15 });
        const best = optimizer.optimize().best;
        assertFeasible(instance, best, `${lbl} 优化`);
      }
    }
    expect(cases).toBeGreaterThanOrEqual(500);
  });

  it("同 seed 优化器解哈希一致（确定性）", () => {
    const g = seededGen(20260901, "gen:schedule");
    const instance = genInstance(g, 20260901, 0);
    const run = () => new SwarmSchedulerOptimizer({ instance, seed: instance.seed, generations: 15 }).optimize().hash;
    expect(run()).toBe(run());
  });
});
