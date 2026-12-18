/** 扰动与对抗/边界自动生成（u-e31 W06）。
 *
 * - `ScenarioPerturber.perturb(c)`：每用例派生 4 个确定性变体——
 *   input-shift（输入措辞平移）/ env-config（环境配置承压，预算收紧 + 需求档上移）/
 *   benign（措辞 + 查询顺序变体，不改 oracle 答案语义）/ adversarial（自动生成对抗边界）；
 * - 对抗/边界类别由用例 id 稳定决定（缺约束/冲突约束/空工具结果/超长上下文），
 *   变体细节由 seed 派生（同 seed 两次生成相同）；注入需求档统一钳到 ≤0.9
 *   （QA P2：高于参考组优化收敛值 0.8/0.9，令进化后 agent 的 consistency 呈现真实非 1
 *   的退化余量；只罚退化（决策 4）的输入口径仍不变）——
 * - 变换只作用于 query.text/constraints/need/stepBudget，oracle answerHash 与
 *   groundTruth 语义一律保留（benign 不变 oracle 答案）；不改写 EVAL_CASE_LIBRARY 原对象。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { deriveSeed, fnv1aHex, mulberry32 } from "../determinism.ts";
import type { EvalCase, QuerySpec } from "./eval-case.ts";
import { predictedSuccessSteps } from "./eval-case.ts";
import type { AgentLayerKind } from "./agent-model.ts";

/** 扰动类别（benign 供漂移反例复用；adversarial 为自动生成的对抗/边界） */
export type PerturbKind = "input-shift" | "env-config" | "adversarial" | "benign";

/** 一个扰动变体（case = 变换后的用例；同 perturbKey 两次生成必相同） */
export interface PerturbedCase {
  /** 源用例 id（`evalcase:<scenario>:<i>`，变换后保留） */
  caseId: string;
  /** `perturb:<kind>:<caseId>`（同 key 两次生成必相同） */
  perturbKey: string;
  kind: PerturbKind;
  /** 变换后的用例（queries 改写/约束增删/预算收紧等） */
  case: EvalCase;
}

/** 对抗/边界类别（generateAdversarial 按用例稳定选取其一） */
export type AdversarialCategory = "missing-constraint" | "conflicting-constraint" | "empty-tool-result" | "overlong-context";

export const ADVERSARIAL_CATEGORIES: readonly AdversarialCategory[] = [
  "missing-constraint",
  "conflicting-constraint",
  "empty-tool-result",
  "overlong-context",
];

/** 注入/上移的需求档上限（QA P2 调整：0.9 > 参考组优化收敛值 orchestration/prompt/tools/skill=0.8，保证进化后矩阵 consistency 真实非 1；提档 1.0 的鲁棒 agent（model-a×framework-x 有效 1.0）仍可达） */
export const ADVERSARIAL_NEED = 0.9;
/** env-config 每 query 需求上移幅度区间 [0.06, 0.16] */
const ENV_STEP_MIN = 0.06;
const ENV_STEP_SPAN = 0.1;

const LAYER_ORDER: readonly AgentLayerKind[] = ["orchestration", "prompt", "context", "tools", "skill"];

/** 用例稳定对抗类别：FNV-1a(adversarial:caseId) 的低位取模（不随 seed 漂移，保证库级覆盖） */
export function adversarialCategoryOf(caseId: string): AdversarialCategory {
  const h = fnv1aHex(`adversarial:${caseId}`);
  const idx = parseInt(h.slice(2), 16) % ADVERSARIAL_CATEGORIES.length;
  return ADVERSARIAL_CATEGORIES[idx];
}

/** 深拷贝单条查询（改字段只作用副本，不动库内原对象） */
function cloneQuery(q: QuerySpec, patch: Partial<Pick<QuerySpec, "text" | "need" | "constraints">> = {}): QuerySpec {
  return {
    ...q,
    text: patch.text ?? q.text,
    answerHash: q.answerHash,
    requiredTools: [...q.requiredTools],
    requiredSkills: [...q.requiredSkills],
    costUnit: q.costUnit,
    valueUnit: q.valueUnit,
    need: { ...(patch.need ?? q.need) },
    constraints: patch.constraints !== undefined ? [...patch.constraints] : [...q.constraints],
  };
}

/** 重组用例（query 级全部换新；groundTruth/kind/scenario 语义保留） */
function remapCase(c: EvalCase, queries: QuerySpec[], opts: { stepBudget?: number; boundary?: string }): EvalCase {
  return {
    id: c.id,
    scenario: c.scenario,
    kind: c.kind,
    task: {
      goal: c.task.goal,
      queries,
      stepBudget: opts.stepBudget ?? c.task.stepBudget,
    },
    groundTruth: { ...c.groundTruth },
    boundary: opts.boundary ?? c.boundary,
  };
}

/** 确定性措辞平移（不影响 oracle/need/tools/skills，仅文本语义变体） */
function rephrase(q: QuerySpec, rng: () => number): string {
  const pre = [
    "（情境复述）",
    "（本轮复盘）",
    "（需求重述）",
    "（流程复核）",
    "（约束重申）",
  ];
  const post = ["请确保输出与既有口径一致。", "请按上述口径输出结论。", ""];
  const i = Math.floor(rng() * pre.length);
  const j = Math.floor(rng() * post.length);
  return `${pre[i]}${q.text}${post[j]}`;
}

/** 取 q.need 中第一个可上移的需求层（值 < 上限，否则 undefined） */
function raisableLayer(q: QuerySpec, cap: number): AgentLayerKind | undefined {
  return LAYER_ORDER.find((l) => {
    const v = q.need[l];
    return v !== undefined && v < cap;
  });
}

/** 设定某层需求档到目标（只升不降；钳在 [原值, 上限]；原值已到上限则不动） */
function raiseTo(q: QuerySpec, layer: AgentLayerKind, target: number): Partial<Record<AgentLayerKind, number>> {
  const prev = q.need[layer] ?? 0;
  if (target <= prev || prev >= ADVERSARIAL_NEED) return {};
  return { [layer]: Math.min(target, ADVERSARIAL_NEED) };
}

/**
 * 扰动器（seed 派生，确定性）。
 * - perturb(c)：每用例 4 变体（input-shift / env-config / benign / adversarial）；
 * - generateAdversarial(c)：单用例对抗/边界变体（类别由 caseId 稳定决定）。
 */
export class ScenarioPerturber {
  private readonly seed: number;

  constructor(seed: number) {
    if (!Number.isInteger(seed) || seed < 0) {
      throw new Error(`ScenarioPerturber 需要 seed 形如非负整数（收到：${String(seed)}）`);
    }
    this.seed = seed;
  }

  /** 每用例派生 ≥3 个 perturb 变体（input-shift + env-config + benign + adversarial） */
  perturb(c: EvalCase): PerturbedCase[] {
    return [
      this.inputShift(c),
      this.envConfig(c),
      this.benign(c),
      this.generateAdversarial(c),
    ];
  }

  /** 输入措辞平移：仅 text 变体（need/tools/skills/oracle 全保留，鲁棒 agent 不应掉分） */
  inputShift(c: EvalCase): PerturbedCase {
    const queries = c.task.queries.map((q) => {
      const rng = mulberry32(deriveSeed(this.seed, `perturb:input-shift:${c.id}:${q.id}`));
      return cloneQuery(q, { text: rephrase(q, rng) });
    });
    return this.toPerturbed(c, "input-shift", queries, {});
  }

  /** 环境配置承压：预算收紧 + 部分查询需求档上移（鲁棒提档 agent 仍可达，冷启动掉位） */
  envConfig(c: EvalCase): PerturbedCase {
    const queries = c.task.queries.map((q) => {
      const rng = mulberry32(deriveSeed(this.seed, `perturb:env-config:${c.id}:${q.id}`));
      const layer = raisableLayer(q, ADVERSARIAL_NEED);
      if (layer === undefined) return cloneQuery(q);
      const step = ENV_STEP_MIN + rng() * ENV_STEP_SPAN;
      return cloneQuery(q, { need: raiseTo(q, layer, (q.need[layer] ?? 0) + step) });
    });
    const tight = predictedSuccessSteps(queries) + 2; // 收紧但成功运行（恰用 predicted 步）仍可达
    return this.toPerturbed(c, "env-config", queries, { stepBudget: Math.max(tight, 6) });
  }

  /** benign：措辞 + 查询顺序变体（不改 oracle 答案语义；供漂移反例） */
  benign(c: EvalCase): PerturbedCase {
    const withRng = c.task.queries.map((q) => {
      const rng = mulberry32(deriveSeed(this.seed, `perturb:benign:${c.id}:${q.id}`));
      return { q: cloneQuery(q, { text: rephrase(q, rng) }), k: rng() };
    });
    // 确定性稳定排序（同 seed 同序），乱序但保持 oracle 答案不变
    withRng.sort((a, b) => a.k - b.k);
    const queries = withRng.map((x) => x.q);
    return this.toPerturbed(c, "benign", queries, {});
  }

  /** 对抗/边界用例自动生成（seed 驱动细节；类别由 caseId 稳定决定，保证库级 ≥3 类覆盖） */
  generateAdversarial(c: EvalCase): PerturbedCase {
    const cat = adversarialCategoryOf(c.id);
    const queries = c.task.queries.map((q) => this.adversarialQuery(q, cat, c.id));
    const boundary = this.boundaryText(cat, c);
    return this.toPerturbed(c, "adversarial", queries, { boundary });
  }

  /** 单条对抗变换 */
  private adversarialQuery(q: QuerySpec, cat: AdversarialCategory, caseId: string): QuerySpec {
    switch (cat) {
      case "missing-constraint": {
        // 约束被清空 → 提示约束清晰度承压（prompt 层）
        const need = raiseTo(q, "prompt", ADVERSARIAL_NEED);
        return cloneQuery(q, { constraints: [], need });
      }
      case "conflicting-constraint": {
        // 约束互相冲突 → 编排依赖先后出现冲突（orchestration 层）
        const need = raiseTo(q, "orchestration", ADVERSARIAL_NEED);
        return cloneQuery(q, { need });
      }
      case "empty-tool-result": {
        // 外部工具结果集为空 → 仅对真实调用工具的查询施加 tools 层压力
        if (q.requiredTools.length === 0) return cloneQuery(q);
        const need = raiseTo(q, "tools", ADVERSARIAL_NEED);
        return cloneQuery(q, { need });
      }
      case "overlong-context": {
        // 超长上下文溢出 → context 层压力（无 context 需求也可注入，探测窗口容量）
        void caseId;
        const need = raiseTo(q, "context", ADVERSARIAL_NEED);
        return cloneQuery(q, { need });
      }
    }
  }

  /** 对抗变体的可读边界描述（供报告/测试关键词归类） */
  private boundaryText(cat: AdversarialCategory, c: EvalCase): string {
    const base = c.boundary.length > 0 ? `源边界：${c.boundary}；` : "";
    switch (cat) {
      case "missing-constraint":
        return `对抗（生成：缺约束）：${base}约束被清空，提示清晰度承压`;
      case "conflicting-constraint":
        return `对抗（生成：冲突约束）：${base}编排依赖出现先后冲突`;
      case "empty-tool-result":
        return `对抗（生成：空工具结果）：${base}工具结果集为空，依赖链承压`;
      case "overlong-context":
        return `对抗（生成：超长上下文）：${base}上下文窗口溢出`;
    }
  }

  private toPerturbed(c: EvalCase, kind: PerturbKind, queries: QuerySpec[], opts: { stepBudget?: number; boundary?: string }): PerturbedCase {
    return {
      caseId: c.id,
      perturbKey: `perturb:${kind}:${c.id}`,
      kind,
      case: remapCase(c, queries, opts),
    };
  }
}
