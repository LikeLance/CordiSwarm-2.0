/** Agent 统一建模（u-e31 W01）。
 *
 * - `EvaluableAgent` = baseProfile（复用 distributed/profiles.ts BUILTIN_PROFILES）+
 *   模型档/框架档 + 五层可调组件 tunables（编排/Prompt/上下文/工具/Skill，ref 键符合 §7.2）；
 * - `ComponentTunable`：0-1 当前取值，冷启动 0.5，bounds 固定 [0.1, 1.0]；
 *   可评测（executor 按 need 阈值比对）、可归因（ablation 提档测 delta）、可优化（AgentOptimizer ±lr 作用对象）；
 * - `buildEvaluableAgents(seed)`：≥5 候选，源自 BUILTIN_PROFILES + 三角色/流水线角色统一建模；
 *   候选池为**确定性参考集**（同 BUILTIN_PROFILES 风格，不随 seed 漂移），seed 仅作校验保证 API 确定性；
 * - `agentDigest` = FNV-1a(canonicalJson(投影))，同输入两次必相同。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { canonicalJson, fnv1aHex } from "../determinism.ts";
import { BUILTIN_PROFILES } from "../profiles.ts";
import type { AgentProfile } from "../profiles.ts";

/** 分层组件定位：编排 / Prompt / 上下文 / 工具 / 内部 Skill */
export type AgentLayerKind = "orchestration" | "prompt" | "context" | "tools" | "skill";

/** 模型档 / 框架档（确定性参数化模拟，主理人拍板口径：model-a 高基线低漂移 / model-b 低基线高漂移；framework-x 顺序依赖 / framework-y 抢先并行） */
export type ModelTier = "model-a" | "model-b";
export type FrameworkTier = "framework-x" | "framework-y";

/** 差异化评测场景 */
export type EvalScenarioId = "swarm-closed-loop" | "pipeline-inference";

/** 评测默认顶层 seed（golden / CLI / 测试缺省共用；候选池与库为确定性参考集） */
export const EVAL_SEED = 20261007;

/** 五层 tunable 的基础 id 与中文标签（§7.2 ref 定位键的唯一定义处） */
const LAYER_DEF: Record<AgentLayerKind, { id: string; label: string }> = {
  orchestration: { id: "plan-order", label: "任务编排规划顺序" },
  prompt: { id: "constraint-clarity", label: "约束提示清晰度" },
  context: { id: "window", label: "上下文窗口容量" },
  tools: { id: "param-order", label: "工具参数顺序" },
  skill: { id: "recipe-weights", label: "技能配方权重" },
};

export const EVAL_LAYER_ORDER: readonly AgentLayerKind[] = [
  "orchestration",
  "prompt",
  "context",
  "tools",
  "skill",
];

/** 五层 tunable ref 词汇表（`<layer>:<id>`）；ablation / 经验路径 / 漂移归因统一寻址 */
export const EVAL_TUNABLE_REFS: readonly string[] = EVAL_LAYER_ORDER.map((l) => `${l}:${LAYER_DEF[l].id}`);

/** 单层 tunable 的标准 ref */
export function tunableRef(layer: AgentLayerKind): string {
  return `${layer}:${LAYER_DEF[layer].id}`;
}

/** 单层 tunable 中文标签 */
export function tunableLabel(layer: AgentLayerKind): string {
  return LAYER_DEF[layer].label;
}

/** 单个可调组件（分层参数化，评测可枚举、归因可定位、优化可作用） */
export interface ComponentTunable {
  /** `<layer>:<id>`，如 `skill:recipe-weights` */
  ref: string;
  layer: AgentLayerKind;
  /** 0-1 当前取值（冷启动 0.5；AgentOptimizer 自优化对象） */
  value: number;
  /** 固定 [0.1, 1.0] */
  bounds: [number, number];
  label: string;
}

/** 可评测 Agent：统一建模，覆盖任务编排/Prompt/上下文/工具调用/Skill 五要素 */
export interface EvaluableAgent {
  id: string; // `evalagent:<scenario>:<i>`
  label: string;
  /** 复用的既有 profile（buildTeam 成员/三角色派生） */
  baseProfile: AgentProfile | null;
  persona: string;
  tools: string[];
  modelTier: ModelTier;
  frameworkTier: FrameworkTier;
  tunables: ComponentTunable[];
}

const MIN_VALUE = 0.1;
const MAX_VALUE = 1.0;
/** 冷启动 tunable 值（决策 1：与 defective 用例 need=0.75 拉开真实差距，保证门禁稳定） */
const COLD_VALUE = 0.5;

/** 单层 tunable 值越界钳制（bounds 恒为 [0.1,1.0]） */
export function clampTunable(v: number): number {
  if (!Number.isFinite(v)) return COLD_VALUE;
  return Math.min(MAX_VALUE, Math.max(MIN_VALUE, v));
}

/** 生成五层标准 tunables（ref/标签从 LAYER_DEF 派生），values 为 ref → 0-1 覆盖表 */
export function defaultTunables(values: Partial<Record<string, number>> = {}): ComponentTunable[] {
  return EVAL_LAYER_ORDER.map((layer) => {
    const ref = `${layer}:${LAYER_DEF[layer].id}`;
    const raw = values[ref];
    return {
      ref,
      layer,
      value: clampTunable(raw === undefined ? COLD_VALUE : raw),
      bounds: [MIN_VALUE, MAX_VALUE],
      label: LAYER_DEF[layer].label,
    };
  });
}

/** 按 ref 查某层 tunable 值（无该层则取冷启动 0.5，行为契约 §7.4 的取值入口） */
export function tunableValue(agent: EvaluableAgent, layer: AgentLayerKind): number {
  const ref = tunableRef(layer);
  const t = agent.tunables.find((x) => x.ref === ref);
  return t === undefined ? COLD_VALUE : t.value;
}

/** 返回替换 tunables 后的新 Agent（不改原对象；ablation / 优化器使用；其余字段引用保持） */
export function withTunableValues(agent: EvaluableAgent, overrides: Partial<Record<string, number>>): EvaluableAgent {
  const next = agent.tunables.map((t) => {
    const raw = overrides[t.ref];
    return raw === undefined ? t : { ...t, value: clampTunable(raw) };
  });
  return { ...agent, tunables: next };
}

/** 从 BUILTIN_PROFILES 取 profile（找不到返回 null） */
function profileById(id: string): AgentProfile | null {
  return BUILTIN_PROFILES.find((p) => p.id === id) ?? null;
}

/**
 * 候选工厂（≥5）：场景 A（swarm-closed-loop）三角色 探索者/执行者/验证者，
 * 场景 B（pipeline-inference）角色 执行者/聚合者/协调者，全部源自 BUILTIN_PROFILES。
 *
 * 确定性参考集说明：候选 id、角色、档位、tunables 均为常量语义（同 BUILTIN_PROFILES 风格），
 * 不随 seed 漂移；seed 仅校验为非负整数（同一 agent 两次建模 digest 相同）。
 * 分歧位设计（决策 2）：`coordinator-lease`（场景 B i=2）声明特征全面（oracle 高位）但
 * context:window=0.3 上下文弱 → 实测序含「声明优但实测弱」分歧位，保证 spearman_oracle∈[0.8,1)。
 */
export function buildEvaluableAgents(seed: number): EvaluableAgent[] {
  if (!Number.isInteger(seed) || seed < 0) {
    throw new Error(`buildEvaluableAgents 需要 seed 形如非负整数（收到：${String(seed)}）`);
  }
  const all: EvaluableAgent[] = [
    // ── 场景 A：swarm-closed-loop 三角色 ──────────────────────────
    {
      id: "evalagent:swarm-closed-loop:0",
      label: "探索者-scout（swarm 闭环）",
      baseProfile: profileById("explorer-scout"),
      persona: "探索者",
      tools: ["discovery", "search", "index"],
      modelTier: "model-a",
      frameworkTier: "framework-x",
      tunables: defaultTunables({}), // 全 0.5：优化器默认被测对象（决策 1 冷启动口径）
    },
    {
      id: "evalagent:swarm-closed-loop:1",
      label: "执行者-compute（swarm 闭环）",
      baseProfile: profileById("worker-compute"),
      persona: "执行者",
      tools: ["compute", "storage"],
      modelTier: "model-a",
      frameworkTier: "framework-y",
      tunables: defaultTunables({ "context:window": 0.55 }),
    },
    {
      id: "evalagent:swarm-closed-loop:2",
      label: "验证者-gate（swarm 闭环）",
      baseProfile: profileById("validator-gate"),
      persona: "验证者",
      tools: ["check", "audit"],
      modelTier: "model-b",
      frameworkTier: "framework-x",
      tunables: defaultTunables({ "prompt:constraint-clarity": 0.45 }),
    },
    // ── 场景 B：pipeline-inference 流水线角色 ─────────────────────
    {
      id: "evalagent:pipeline-inference:0",
      label: "执行者-pipeline（推理流水线）",
      baseProfile: profileById("worker-pipeline"),
      persona: "执行者",
      tools: ["pipeline", "batch"],
      modelTier: "model-a",
      frameworkTier: "framework-x",
      tunables: defaultTunables({ "skill:recipe-weights": 0.6 }),
    },
    {
      id: "evalagent:pipeline-inference:1",
      label: "聚合者-merge（推理流水线）",
      baseProfile: profileById("aggregator-merge"),
      persona: "聚合者",
      tools: ["merge", "summarize"],
      modelTier: "model-b",
      frameworkTier: "framework-y",
      tunables: defaultTunables({ "tools:param-order": 0.45 }),
    },
    {
      id: "evalagent:pipeline-inference:2",
      label: "协调者-lease（推理流水线）",
      baseProfile: profileById("coordinator-lease"),
      persona: "协调者",
      tools: ["dispatch", "lease"],
      modelTier: "model-a",
      frameworkTier: "framework-y",
      // 分歧位：声明特征全面（oracle 高位）但上下文弱 → 实测序掉位
      tunables: defaultTunables({ "context:window": 0.3 }),
    },
  ];
  return all.map((a) => cloneAgent(a));
}

/** 深拷贝 Agent（tunables/tools/baseProfile 独立实例，避免外部改写污染参考集） */
export function cloneAgent(a: EvaluableAgent): EvaluableAgent {
  return {
    ...a,
    baseProfile: a.baseProfile ? { ...a.baseProfile } : null,
    tools: [...a.tools],
    tunables: a.tunables.map((t) => ({ ...t, bounds: [t.bounds[0], t.bounds[1]] as [number, number] })),
  };
}

/** Agent digest：FNV-1a(canonicalJson(投影))，同输入两次必相同 */
export function agentDigest(a: EvaluableAgent): string {
  return fnv1aHex(
    canonicalJson({
      id: a.id,
      baseProfileId: a.baseProfile?.id ?? null,
      persona: a.persona,
      tools: a.tools,
      modelTier: a.modelTier,
      frameworkTier: a.frameworkTier,
      tunables: a.tunables.map((t) => ({ ref: t.ref, value: t.value, min: t.bounds[0], max: t.bounds[1], label: t.label })),
    }),
  );
}
