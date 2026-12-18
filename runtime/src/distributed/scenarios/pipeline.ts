/** 多 Agent 推理流水线场景：读取 runtime/scenarios/pipeline.json（T14，R17）。
 *
 * - 场景文件定义模板（任务数 / 层数 / 资源能力 / 数值范围）与固定 seed 集合；
 * - buildInstance(scenario, seed) 由 seed 派生的 PRNG 生成具体 LoadInstance，
 *   同 seed 两次生成逐字段一致（R17「同 seed 重跑结果哈希相同」）；
 * - 生成保证：任务 ≥40、节点 8、依赖深度 ≥4、能力约束可满足（R17 验收）；
 * - 对比管线使用同一组 seed（[20260901…20260910]，写入场景文件）保证 CI 与本地字节一致。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../../config.ts";
import { deriveSeed, mulberry32 } from "../determinism.ts";
import type { LoadInstance, NodeSpec, TaskSpec } from "../optimizer/evolutionary.ts";
import { topoOrder } from "../optimizer/evolutionary.ts";

/** 场景模板参数（pipeline.json 的 template 段） */
export interface PipelineTemplate {
  taskCount: number;
  nodeCount: number;
  /** 依赖层数（保证依赖深度 ≥ layers） */
  layers: number;
  resources: string[];
  costMin: number;
  costMax: number;
  speedMin: number;
  speedMax: number;
  /** 每节点能力数 */
  capabilityCount: number;
}

export interface PipelineScenario {
  scenario: string;
  template: PipelineTemplate;
  seeds: number[];
}

export const PIPELINE_SCENARIO_FILE = "runtime/scenarios/pipeline.json";

/** 场景文件默认路径：repoRoot/runtime/scenarios/pipeline.json */
export function defaultScenarioPath(): string {
  return path.join(loadConfig().repoRoot, PIPELINE_SCENARIO_FILE);
}

/** 读取并校验场景文件 */
export function loadPipelineScenario(filePath?: string): PipelineScenario {
  const p = filePath ?? defaultScenarioPath();
  if (!existsSync(p)) {
    throw new Error(`读取流水线场景失败：${p}（请确认 runtime/scenarios/pipeline.json 存在）`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(p, "utf8"));
  } catch (err) {
    throw new Error(`解析流水线场景 JSON 失败：${String(err)}`);
  }
  return validatePipelineScenario(raw as PipelineScenario, p);
}

/** 校验场景结构：非空模板字段 + seed 集合 ≥10 */
export function validatePipelineScenario(
  s: PipelineScenario,
  source = "场景文件",
): PipelineScenario {
  const t = s?.template;
  if (!t || typeof t.taskCount !== "number" || t.taskCount < 40) {
    throw new Error(`${source} 需要 template.taskCount ≥ 40（收到：${String(t?.taskCount)}）`);
  }
  if (!t || typeof t.nodeCount !== "number" || t.nodeCount !== 8) {
    throw new Error(`${source} 需要 template.nodeCount = 8（收到：${String(t?.nodeCount)}）`);
  }
  if (!t || typeof t.layers !== "number" || t.layers < 4) {
    throw new Error(`${source} 需要 template.layers ≥ 4 以保证依赖深度（收到：${String(t?.layers)}）`);
  }
  if (!Array.isArray(s?.seeds) || s.seeds.length < 10) {
    throw new Error(`${source} 需要 seeds 形如 ≥10 个非负整数的数组`);
  }
  if (!Array.isArray(t.resources) || t.resources.length < 2) {
    throw new Error(`${source} 需要 template.resources 形如 ≥2 个资源能力标签的数组`);
  }
  return s;
}

/** 资源抽样的能力覆盖保证：每个资源至少被 2 个节点具备 */
function resourceCoverage(resources: string[], nodes: NodeSpec[]): void {
  for (const r of resources) {
    const covered = nodes.filter((n) => n.capabilities.includes(r)).length;
    if (covered < 2) {
      throw new Error(`场景生成失败：资源 ${r} 仅 ${covered} 个节点具备（需 ≥2，否则轮询基线不可行）`);
    }
  }
}

/** 计算任务图的最大依赖深度（R17 验收） */
export function dependencyDepth(tasks: TaskSpec[]): number {
  const indexOf = new Map(tasks.map((t, i) => [t.id, i]));
  const memo = new Map<string, number>();
  const depth = (id: string): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const task = tasks.find((t) => t.id === id);
    if (!task) return 0;
    const deps = task.deps.filter((d) => indexOf.has(d));
    const d = deps.length === 0 ? 1 : 1 + Math.max(...deps.map((x) => depth(x)));
    memo.set(id, d);
    return d;
  };
  return Math.max(0, ...tasks.map((t) => depth(t.id)));
}

/**
 * 由 seed 生成具体负载实例（确定性）：
 * - 节点：speed 均匀 [speedMin, speedMax]，capabilityCount 个互异能力；
 * - 任务：按 layers 分层（每层 ~taskCount/layers 个），层内任务依赖上一层
 *   1-2 个随机前驱（保证依赖深度 ≥ layers），cost 均匀 [costMin, costMax]。
 */
export function buildInstance(scenario: PipelineScenario, seed: number): LoadInstance {
  const t = scenario.template;
  if (!Number.isInteger(seed) || seed < 0) {
    throw new Error(`buildInstance 需要 seed 形如非负整数（收到：${String(seed)}）`);
  }
  const rng = mulberry32(deriveSeed(seed, "pipeline:instance"));
  const randInt = (lo: number, hi: number): number => lo + Math.floor(rng() * (hi - lo + 1));

  // ── 节点 ──
  const nodes: NodeSpec[] = [];
  for (let i = 0; i < t.nodeCount; i++) {
    const caps = new Set<string>();
    while (caps.size < Math.min(t.capabilityCount, t.resources.length)) {
      caps.add(t.resources[Math.floor(rng() * t.resources.length)]);
    }
    nodes.push({
      id: `n${i}`,
      speed: randInt(t.speedMin, t.speedMax),
      capabilities: [...caps].sort(),
    });
  }
  // 覆盖保证：随机抽样可能漏资源，逐资源补齐
  for (const r of t.resources) {
    const covered = nodes.filter((n) => n.capabilities.includes(r)).length;
    for (let k = 0; k < 2 - covered && k < 2; k++) {
      // 确定性补齐：找覆盖最少的节点
      let minNode = nodes[0];
      let minCount = nodes[0].capabilities.length;
      for (const n of nodes) {
        if (!n.capabilities.includes(r) && n.capabilities.length < minCount) {
          minCount = n.capabilities.length;
          minNode = n;
        }
      }
      if (!minNode.capabilities.includes(r)) minNode.capabilities.push(r);
      minNode.capabilities.sort();
    }
  }
  resourceCoverage(t.resources, nodes);

  // ── 任务（分层 DAG，保证依赖深度）──
  const layerSize = Math.ceil(t.taskCount / t.layers);
  const tasks: TaskSpec[] = [];
  const layers: string[][] = [];
  let counter = 0;
  for (let l = 0; l < t.layers && counter < t.taskCount; l++) {
    const ids: string[] = [];
    for (let k = 0; k < layerSize && counter < t.taskCount; k++) {
      ids.push(`t${counter}`);
      counter += 1;
    }
    layers.push(ids);
  }
  for (let l = 0; l < layers.length; l++) {
    for (const id of layers[l]) {
      const deps: string[] = [];
      if (l > 0) {
        const prev = layers[l - 1];
        const depCount = 1 + Math.floor(rng() * 2); // 1..2 个前驱
        const shuffled = [...prev];
        for (let i = shuffled.length - 1; i > 0; i--) {
          const j = Math.floor(rng() * (i + 1));
          const tmp = shuffled[i];
          shuffled[i] = shuffled[j];
          shuffled[j] = tmp;
        }
        for (let d = 0; d < depCount && d < shuffled.length; d++) deps.push(shuffled[d]);
      }
      // 少量同层依赖增加图复杂度（只允许指向本层更早创建的任务，杜绝环）
      if (l > 1 && rng() < 0.3) {
        const pos = layers[l].indexOf(id);
        const earlier = layers[l].slice(0, pos).filter((x) => x !== id);
        if (earlier.length > 0) deps.push(earlier[Math.floor(rng() * earlier.length)]);
      }
      tasks.push({
        id,
        cost: randInt(t.costMin, t.costMax),
        deps: deps.sort(),
        resource: t.resources[Math.floor(rng() * t.resources.length)],
      });
    }
  }

  const instance: LoadInstance = { tasks, nodes, seed };
  // 环检测：Kahn 拓扑序必须覆盖全部任务（否则存在环，调度无法完成）
  if (topoOrder(tasks).length !== tasks.length) {
    throw new Error(`场景生成失败：任务图含环（seed=${seed}），请检查依赖生成逻辑`);
  }
  const depth = dependencyDepth(tasks);
  if (depth < t.layers) {
    throw new Error(`场景生成失败：依赖深度 ${depth} < 模板要求 ${t.layers}`);
  }
  return instance;
}
