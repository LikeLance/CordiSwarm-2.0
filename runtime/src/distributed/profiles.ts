/** 多 Agent 声明式构建：profile 与 buildTeam（T12，R01）。
 *
 * - AgentProfile = { persona 人设 / tools 工具集 / policy 执行策略 }；
 * - 内置 ≥4 份 profile，覆盖 ≥3 类人设与 ≥3 组互异工具集（R01）；
 * - buildTeam(profiles, seed) 按 seed 确定性打散 profile 顺序后产出节点团队，
 *   成员 id 形如 n0…n(k-1)，角色由 persona 映射（R01 逐 agent 断言）；
 * - 同一 (profile 组合, seed) 两次运行 outcome 记录哈希相同（R01）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes，
 * 随机一律从 seed 派生 mulberry32。
 */

import { deriveSeed, fnv1aHex, mulberry32 } from "./determinism.ts";
import { canonicalJson } from "./determinism.ts";
import type { NodeRole } from "./types.ts";

/** 单个 Agent 声明式 profile */
export interface AgentProfile {
  /** profile 唯一 id（kebab-case） */
  id: string;
  /** 人设类别（探索者 / 执行者 / 验证者 / 聚合者 / 协调者） */
  persona: string;
  /** 可调用工具集（互异集合，R01 验收） */
  tools: string[];
  /** 执行策略分支（确定性可断言） */
  policy: string;
}

/** 团队成员：节点 id + 角色 + 展开的 profile 字段 */
export interface TeamMember {
  /** 节点 id（n0…n(k-1)） */
  id: string;
  /** 由 persona 映射的分布式节点角色 */
  role: NodeRole;
  persona: string;
  tools: string[];
  policy: string;
}

/** 内置 profile 常量表（≥4 份 / ≥3 类人设 / ≥3 组互异工具集） */
export const BUILTIN_PROFILES: readonly AgentProfile[] = [
  {
    id: "explorer-scout",
    persona: "探索者",
    tools: ["discovery", "search", "index"],
    policy: "广度优先探索：并行扫描候选线索，先覆盖后深挖",
  },
  {
    id: "worker-compute",
    persona: "执行者",
    tools: ["compute", "storage"],
    policy: "任务优先队列：按依赖拓扑顺序消费本地队列",
  },
  {
    id: "worker-pipeline",
    persona: "执行者",
    tools: ["pipeline", "batch"],
    policy: "依赖顺序执行：前驱完成后立即拉取下游任务",
  },
  {
    id: "validator-gate",
    persona: "验证者",
    tools: ["check", "audit"],
    policy: "门禁校验：全部检查通过才放行，任一失败即打回",
  },
  {
    id: "aggregator-merge",
    persona: "聚合者",
    tools: ["merge", "summarize"],
    policy: "加权聚合：按节点权重融合局部结果，平局取字典序",
  },
  {
    id: "coordinator-lease",
    persona: "协调者",
    tools: ["dispatch", "lease"],
    policy: "冲突消解优先：申请独占租约，失败即按优先级排队",
  },
];

/** persona → NodeRole 映射（未知 persona 归入 worker，保持可扩展） */
const PERSONA_ROLE: Record<string, NodeRole> = {
  探索者: "explorer",
  执行者: "worker",
  验证者: "validator",
  聚合者: "aggregator",
  协调者: "worker",
};

/**
 * 按 profile 组合生成团队（R01）。
 * seed 仅用于确定成员排序（Fisher-Yates 打散），保证同输入产出同团队。
 */
export function buildTeam(profiles: AgentProfile[], seed: number): TeamMember[] {
  if (!Array.isArray(profiles) || profiles.length === 0) {
    throw new Error("buildTeam 需要 profiles 形如非空 AgentProfile[]");
  }
  if (!Number.isInteger(seed) || seed < 0) {
    throw new Error(`buildTeam 需要 seed 形如非负整数（收到：${String(seed)}）`);
  }
  const ids = new Set(profiles.map((p) => p.id));
  if (ids.size !== profiles.length) {
    throw new Error("buildTeam 需要 profiles 的 id 互不重复（重复项破坏了确定性映射）");
  }
  for (const p of profiles) {
    if (typeof p.persona !== "string" || p.persona.length === 0) {
      throw new Error(`buildTeam 需要 profile ${p.id} 的 persona 为非空字符串`);
    }
    if (!Array.isArray(p.tools) || p.tools.length === 0) {
      throw new Error(`buildTeam 需要 profile ${p.id} 的 tools 为非空字符串数组`);
    }
    if (typeof p.policy !== "string" || p.policy.length === 0) {
      throw new Error(`buildTeam 需要 profile ${p.id} 的 policy 为非空字符串`);
    }
  }

  // 确定性打散：以 id 字典序为基序，seed 派生 PRNG 做 Fisher-Yates
  const base = [...profiles].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const rng = mulberry32(deriveSeed(seed, "profiles:buildTeam"));
  const arr = [...base];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }

  return arr.map((p, index) => ({
    id: `n${index}`,
    role: PERSONA_ROLE[p.persona] ?? "worker",
    persona: p.persona,
    tools: [...p.tools],
    policy: p.policy,
  }));
}

/** 团队 outcome 记录哈希：FNV-1a(canonicalJson(team))，同输入两次运行必相同 */
export function teamOutcomeDigest(team: TeamMember[]): string {
  return fnv1aHex(canonicalJson(team));
}

/** 统计：覆盖的人设类别数与互异工具集数（R01 验收辅助） */
export function profileCoverage(profiles: AgentProfile[]): {
  personaCount: number;
  toolsetCount: number;
} {
  return {
    personaCount: new Set(profiles.map((p) => p.persona)).size,
    toolsetCount: new Set(profiles.map((p) => p.tools.join("\u0000"))).size,
  };
}
