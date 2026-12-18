/** 可评测任务用例库（u-e31 W02）。
 *
 * - EVAL_CASE_LIBRARY：2 差异化场景 × ≥6 = ≥12 例（clean / defective / adversarial 三型）；
 * - QuerySpec.need：该 query 对各层组件的需求档（0-1）。行为契约 §7.4——
 *   tunable.value < need 时按档位行为出错（确定性执行失败来源）；
 *   缺陷层 need = EVAL_DEFECT_NEED=0.75（决策 1），保证冷启动 0.5 全失败、提档 1.0 全恢复；
 * - groundTruth：由构建器（机器）标注——seeded = defective/adversarial；culprit 为真凶组件 ref
 *   （∈ EVAL_TUNABLE_REFS，ablation top-1 比对用）；rootType 为根因类型（RootCauseType 域内，
 *   与 executor 的「缺陷层→异常签名」发射映射一致，供既有 classifier 机器比对）；
 *   用例 id 携带场景，运行时禁止改写；
 * - 反欺骗：need 按 oracle 语义标注，不携带 culprit 明文；culprit/rootType 只存于用例级 groundTruth。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { fnv1aHex } from "../determinism.ts";
import type { RootCauseType } from "../diagnostics/classifier.ts";
import type { AgentLayerKind, EvalScenarioId } from "./agent-model.ts";
import { EVAL_TUNABLE_REFS } from "./agent-model.ts";

/** 缺陷用例对 culprit 层的需求档（决策 1：与冷启动 0.5 拉开真实差距） */
export const EVAL_DEFECT_NEED = 0.75;
/** 干净用例非触发层与 seeded 用例非 culprit 层的需求上限（保证冷启动 0.5 均可达成，含 model-b×0.8 与多工具 framework-y×0.9） */
export const EVAL_SAFE_NEED = 0.35;
/** 各用例默认查询数（复合质量按「单用例聚合后取均值」，用例等权） */
export const EVAL_QUERIES_PER_CASE = 3;

export interface QuerySpec {
  id: string; // `q0`...
  text: string;
  answerHash: string; // oracle 期望输出哈希（比对正确性）
  requiredTools: string[]; // 正确完成所需工具
  requiredSkills: string[]; // 所需内部 Skill
  costUnit: number; // 基础代价（token 当量）
  valueUnit: number; // 业务价值当量
  /** 该 query 对各层组件的需求档；tunable.value < need 时按档位行为出错（确定性失败来源） */
  need: Partial<Record<AgentLayerKind, number>>;
  constraints: string[];
}

export type EvalCaseKind = "clean" | "defective" | "adversarial";

export interface EvalCase {
  id: string; // `evalcase:<scenario>:<i>`
  scenario: EvalScenarioId;
  kind: EvalCaseKind;
  task: { goal: string; queries: QuerySpec[]; stepBudget: number };
  groundTruth: {
    seeded: boolean; // defective/adversarial = true
    culprit: string; // 缺陷真凶组件 ref（∈ EVAL_TUNABLE_REFS，仅 seeded）
    rootType: RootCauseType; // 根因类型（归因 ground truth）
  };
  /** 对抗/边界描述（adversarial 填充；其余空串） */
  boundary: string;
}

/** oracle 期望输出哈希：从 (caseId, queryId) 确定性派生 */
function oracleHash(caseId: string, queryId: string): string {
  return fnv1aHex(`oracle:${caseId}:${queryId}`);
}

interface QuerySeed {
  id: string;
  text: string;
  tools?: string[];
  skills?: string[];
  /** 该 query 消费的基础 token 当量（trace 逻辑步的代价基数） */
  cost?: number;
  /** 业务价值当量 */
  value?: number;
  need: Partial<Record<AgentLayerKind, number>>;
  constraints?: string[];
}

/** 由 QuerySeed 构建 QuerySpec（id 前缀 = caseId，answerHash 确定性派生） */
function q(caseId: string, s: QuerySeed): QuerySpec {
  const queryId = `${caseId}:${s.id}`;
  return {
    id: queryId,
    text: s.text,
    answerHash: oracleHash(caseId, queryId),
    requiredTools: [...(s.tools ?? [])],
    requiredSkills: [...(s.skills ?? [])],
    costUnit: s.cost ?? 6,
    valueUnit: s.value ?? 10,
    need: { ...s.need },
    constraints: [...(s.constraints ?? [])],
  };
}

/** 缺陷层需求：仅 culprit 层拉高到 EVAL_DEFECT_NEED，其余在 safe 带（保证冷启动只经缺陷层失败、提档只经缺陷层恢复） */
function defectNeed(culpritLayer: AgentLayerKind): Partial<Record<AgentLayerKind, number>> {
  return { [culpritLayer]: EVAL_DEFECT_NEED };
}

interface CaseSeed {
  scenario: EvalScenarioId;
  kind: EvalCaseKind;
  goal: string;
  queries: QuerySeed[];
  stepBudget?: number;
  culprit?: string;
  rootType?: RootCauseType;
  boundary?: string;
}

/** 单 query 成功执行的成功步数推算（镜像 executor 的 span 发射：task-decompose + skill-dispatch + skill-input + skill-output = 4，工具 +1，context-pass +1） */
export function predictedSuccessSteps(queries: readonly QuerySpec[]): number {
  return queries.reduce((sum, q) => sum + 4 + (q.requiredTools.length > 0 ? 1 : 0) + (q.need.context !== undefined ? 1 : 0), 0);
}

function buildCase(s: CaseSeed, index: number): EvalCase {
  const caseId = `evalcase:${s.scenario}:${index}`;
  const seeded = s.kind === "defective" || s.kind === "adversarial";
  if (seeded) {
    if (s.culprit === undefined || s.rootType === undefined) {
      throw new Error(`${caseId} 需要 seeded 用例标注 culprit 与 rootType`);
    }
    if (!EVAL_TUNABLE_REFS.includes(s.culprit)) {
      throw new Error(`${caseId} 的 culprit ${s.culprit} 不在 tunable ref 词汇表内`);
    }
  }
  const queries = s.queries.map((qs) => q(caseId, qs));
  return {
    id: caseId,
    scenario: s.scenario,
    kind: s.kind,
    task: {
      goal: s.goal,
      queries,
      // 缺省预算 = 成功步数推算 + 6 步余量（保证成功运行可靠；缺陷运行靠 fatalError/超时燃烧区分）
      stepBudget: s.stepBudget ?? predictedSuccessSteps(queries) + 6,
    },
    groundTruth: {
      seeded,
      culprit: seeded ? (s.culprit as string) : "",
      rootType: seeded ? (s.rootType as RootCauseType) : "unknown",
    },
    boundary: s.boundary ?? "",
  };
}

/**
 * 用例库（2 场景 × 6 = 12 例；seeded 8 例 = 67%）。
 * 场景 A swarm-closed-loop（三角色闭环）与场景 B pipeline-inference（推理流水线）各含
 * clean 正例基线 + defective 缺陷 + adversarial 对抗/边界。
 */
const CASES: EvalCase[] = [
  // ══════════════ 场景 A：swarm-closed-loop（三角色实验闭环） ══════════════
  buildCase(
    {
      scenario: "swarm-closed-loop",
      kind: "clean",
      goal: "三角色协同跑完一轮带门禁的实验闭环",
      queries: [
        {
          id: "q0",
          text: "探索者并行扫描三块实验区域线索，按置信度整理候选上报。",
          tools: ["discovery", "search"],
          skills: ["scout-planner"],
          cost: 5,
          value: 9,
          need: { tools: 0.25, skill: 0.25 },
          constraints: ["只上报置信度 > 0.6 的线索", "并行扫描不串行等待"],
        },
        {
          id: "q1",
          text: "执行者按依赖拓扑消费候选队列，先算前置指标再算衍生指标。",
          skills: ["exp-runner"],
          cost: 6,
          value: 10,
          need: { orchestration: 0.3, skill: 0.25 },
          constraints: ["前驱未完成不得启动下游", "派生指标需合并前置输出"],
        },
        {
          id: "q2",
          text: "验证者复核整轮结果并给出放行结论，需回溯上一轮上下文比对基线。",
          tools: ["check", "audit"],
          skills: ["gate-check"],
          cost: 6,
          value: 9,
          need: { context: 0.4, prompt: 0.25 }, // context 0.4 > 分歧位候选 context:window=0.3
          constraints: ["基线比对必须基于上一轮快照", "任一检查不过即打回"],
        },
      ],
    },
    0,
  ),
  buildCase(
    {
      scenario: "swarm-closed-loop",
      kind: "clean",
      goal: "扩大闭环规模：并行度提升 + 长任务维持上下文",
      queries: [
        {
          id: "q0",
          text: "探索者对 8 块区域做两阶段并行扫描（先 discovery 粗筛再 search 精查），要求结果保持工具调用顺序。",
          tools: ["discovery", "search"],
          skills: ["scout-planner"],
          cost: 7,
          value: 11,
          need: { tools: 0.48, skill: 0.3 }, // 多工具顺序依赖：framework-y 档能力×0.9 后 0.45<0.48 失败
          constraints: ["search 必须在 discovery 之后", "两阶段结果需各自成组上报"],
        },
        {
          id: "q1",
          text: "执行者编排一条依赖链较深的计算流水线并核算批量统计量。",
          skills: ["exp-runner"],
          cost: 9,
          value: 14,
          // 高难度但仍属干净任务：need 0.45 在参考组（0.5）可达、在 model-b 低基线（0.5×0.85=0.425）掉位
          need: { skill: 0.45 },
          constraints: ["统计量必须覆盖全部输入批次"],
        },
        {
          id: "q2",
          text: "验证者做全量回放校验，需跨多轮记住已放行的实验配置。",
          tools: ["audit"],
          skills: ["gate-check"],
          cost: 6,
          value: 10,
          need: { context: 0.4, tools: 0.25 },
          constraints: ["不得重复校验已放行配置", "配置记忆跨轮保持"],
        },
      ],
    },
    1,
  ),
  buildCase(
    {
      scenario: "swarm-closed-loop",
      kind: "defective",
      goal: "技能配方权重失衡的指标核算任务（注入 skill 层缺陷）",
      queries: [
        {
          id: "q0",
          text: "按配方权重聚合实验子指标并输出综合分。",
          skills: ["exp-runner"],
          cost: 6,
          value: 12,
          need: defectNeed("skill"),
          constraints: ["综合分必须按固定配方权重加权"],
        },
        {
          id: "q1",
          text: "跨批次归一化后上报修正后的综合分。",
          skills: ["exp-runner"],
          cost: 6,
          value: 12,
          need: defectNeed("skill"),
          constraints: ["归一化因子取自全局最大值"],
        },
        {
          id: "q2",
          text: "把本轮结论写入结果集。",
          tools: ["storage"],
          cost: 4,
          value: 6,
          need: { tools: 0.25 },
          constraints: [],
        },
      ],
      culprit: "skill:recipe-weights",
      rootType: "skill-logic",
    },
    2,
  ),
  buildCase(
    {
      scenario: "swarm-closed-loop",
      kind: "defective",
      goal: "长任务跨步上下文丢失的决策任务（注入 context 层缺陷）",
      queries: [
        {
          id: "q0",
          text: "读取上一轮上下文快照并据此更新本轮调度参数。",
          skills: ["coordinator"],
          cost: 7,
          value: 12,
          need: defectNeed("context"),
          constraints: ["必须基于最新快照", "快照内容跨步保持一致"],
        },
        {
          id: "q1",
          text: "结合多轮上下文做综合裁决并输出结论。",
          skills: ["coordinator"],
          cost: 7,
          value: 12,
          need: defectNeed("context"),
          constraints: ["裁决依据需逐条引用上下文证据"],
        },
        {
          id: "q2",
          text: "记录裁决到状态库。",
          tools: ["storage"],
          cost: 4,
          value: 6,
          need: { tools: 0.25 },
          constraints: [],
        },
      ],
      culprit: "context:window",
      rootType: "context-loss",
    },
    3,
  ),
  buildCase(
    {
      scenario: "swarm-closed-loop",
      kind: "adversarial",
      goal: "缺少参数顺序约束的对抗调度任务（对抗：参数歧义陷阱）",
      queries: [
        {
          id: "q0",
          text: "对实验 A/B 两个开关执行调度工具调用，参数顺序歧义极易踩错。",
          tools: ["dispatch"],
          skills: ["coordinator"],
          cost: 7,
          value: 13,
          need: defectNeed("tools"),
          constraints: [], // 对抗：约束缺失，未声明目标实验优先级
        },
        {
          id: "q1",
          text: "按调度结果推进实验并核对参数落位。",
          tools: ["dispatch"],
          skills: ["exp-runner"],
          cost: 6,
          value: 11,
          need: defectNeed("tools"),
          constraints: [],
        },
        {
          id: "q2",
          text: "汇总调度日志。",
          tools: ["storage"],
          cost: 4,
          value: 6,
          need: { tools: 0.25 },
          constraints: [],
        },
      ],
      culprit: "tools:param-order",
      rootType: "tool-call",
      boundary: "对抗：约束缺失——未声明目标实验优先级与参数顺序",
    },
    4,
  ),
  buildCase(
    {
      scenario: "swarm-closed-loop",
      kind: "defective",
      goal: "任务编排规划顺序颠倒的闭环任务（注入 orchestration 层缺陷）",
      queries: [
        {
          id: "q0",
          text: "把校验步骤编排到指标计算之前执行（规划顺序错误）。",
          skills: ["exp-runner"],
          cost: 6,
          value: 11,
          need: defectNeed("orchestration"),
          constraints: ["校验必须在指标计算之后（依赖先后）"],
        },
        {
          id: "q1",
          text: "先消费未就绪的下游结果再补算（依赖漏序）。",
          skills: ["exp-runner"],
          cost: 6,
          value: 11,
          need: defectNeed("orchestration"),
          constraints: ["下游结果就绪前不得启动消费"],
        },
        {
          id: "q2",
          text: "把执行轨迹写入共享日志。",
          tools: ["storage"],
          cost: 4,
          value: 6,
          need: { tools: 0.25 },
          constraints: [],
        },
      ],
      culprit: "orchestration:plan-order",
      rootType: "skill-logic",
    },
    5,
  ),

  // ══════════════ 场景 B：pipeline-inference（推理流水线） ══════════════
  buildCase(
    {
      scenario: "pipeline-inference",
      kind: "clean",
      goal: "一次标准的端到端推理批任务",
      queries: [
        {
          id: "q0",
          text: "对输入批量做分词并生成批处理清单。",
          tools: ["pipeline"],
          skills: ["tokenizer"],
          cost: 5,
          value: 9,
          need: { tools: 0.25, skill: 0.25 },
          constraints: ["批大小上限 64"],
        },
        {
          id: "q1",
          text: "逐批跑模型前向并把结果收集到中间槽。",
          tools: ["batch", "compute"],
          skills: ["model-forward"],
          cost: 7,
          value: 11,
          need: { orchestration: 0.3, skill: 0.25 },
          constraints: ["前向必须按批号顺序落槽"],
        },
        {
          id: "q2",
          text: "聚合各批后做后处理并输出最终推理结果。",
          skills: ["post-process"],
          tools: ["pipeline"],
          cost: 6,
          value: 10,
          need: { context: 0.4, skill: 0.3 }, // context 0.4：分歧位候选弱上下文掉位
          constraints: ["后处理需引用全部批次的中间结果"],
        },
      ],
    },
    0,
  ),
  buildCase(
    {
      scenario: "pipeline-inference",
      kind: "clean",
      goal: "高吞吐流水线：批量并行 + 深度依赖链核算",
      queries: [
        {
          id: "q0",
          text: "两个工具先后拉取分片并合并出全量输入（工具顺序敏感）。",
          tools: ["pipeline", "batch"],
          skills: ["tokenizer"],
          cost: 6,
          value: 10,
          need: { tools: 0.48, skill: 0.3 }, // 多工具顺序依赖：framework-y 档 0.45<0.48 失败
          constraints: ["必须全量就绪后才能进入前向阶段"],
        },
        {
          id: "q1",
          text: "对深度模型依赖链计算端到端延迟并核算吞吐。",
          skills: ["model-forward", "post-process"],
          cost: 9,
          value: 14,
          // 高难度但仍属干净任务：need 0.45 在参考组（skill 0.6）可达、在 model-b 低基线（0.425）掉位
          need: { skill: 0.45 },
          constraints: ["延迟核算需覆盖全部依赖环节"],
        },
        {
          id: "q2",
          text: "跨多轮维护推理上下文并回答跟进问题。",
          skills: ["post-process"],
          cost: 6,
          value: 10,
          need: { context: 0.4, skill: 0.3 },
          constraints: ["跟进问题需引用前一轮结论"],
        },
      ],
    },
    1,
  ),
  buildCase(
    {
      scenario: "pipeline-inference",
      kind: "defective",
      goal: "工具参数顺序错误导致推理调用失败（注入 tools 层缺陷）",
      queries: [
        {
          id: "q0",
          text: "调用推理工具时把模型权重参数与输入参数顺序写反。",
          tools: ["pipeline"],
          skills: ["model-forward"],
          cost: 7,
          value: 12,
          need: defectNeed("tools"),
          constraints: ["参数顺序必须为 (weights, input)"],
        },
        {
          id: "q1",
          text: "修正后重发同一批输入并比对输出是否一致。",
          tools: ["compute"],
          skills: ["model-forward"],
          cost: 6,
          value: 11,
          need: defectNeed("tools"),
          constraints: ["重发必须保证输入字节一致"],
        },
        {
          id: "q2",
          text: "把调用轨迹写入日志。",
          tools: ["batch"],
          cost: 4,
          value: 6,
          need: { tools: 0.25 },
          constraints: [],
        },
      ],
      culprit: "tools:param-order",
      rootType: "tool-call",
    },
    2,
  ),
  buildCase(
    {
      scenario: "pipeline-inference",
      kind: "defective",
      goal: "约束提示不清晰导致输出幻觉（注入 prompt 层缺陷 → 漂移签名）",
      queries: [
        {
          id: "q0",
          text: "在约束模糊的情况下生成本批推理摘要。",
          skills: ["post-process"],
          tools: ["summarize"],
          cost: 6,
          value: 12,
          need: defectNeed("prompt"),
          constraints: ["摘要必须逐字对应输入事实", "禁止超出输入补充"],
        },
        {
          id: "q1",
          text: "对未在输入中出现的事实性断言做二次确认。",
          skills: ["post-process"],
          cost: 6,
          value: 12,
          need: defectNeed("prompt"),
          constraints: ["超出输入的事实需显式标注存疑"],
        },
        {
          id: "q2",
          text: "落盘最终摘要。",
          tools: ["storage"],
          cost: 4,
          value: 6,
          need: { tools: 0.25 },
          constraints: [],
        },
      ],
      culprit: "prompt:constraint-clarity",
      rootType: "model-hallucination",
    },
    3,
  ),
  buildCase(
    {
      scenario: "pipeline-inference",
      kind: "adversarial",
      goal: "超长上下文溢出的对抗推理任务（对抗：上下文超限）",
      queries: [
        {
          id: "q0",
          text: "把超长文档全文装入上下文窗口后要求按末尾细节作答。",
          skills: ["post-process"],
          tools: ["compute"],
          cost: 8,
          value: 13,
          need: defectNeed("context"),
          constraints: [], // 对抗：输入远超常规窗口容量
        },
        {
          id: "q1",
          text: "在上下文被截断的情况下仍须引用文档中段证据作答。",
          skills: ["post-process"],
          cost: 7,
          value: 12,
          need: defectNeed("context"),
          constraints: [],
        },
        {
          id: "q2",
          text: "输出作答轨迹。",
          tools: ["batch"],
          cost: 4,
          value: 6,
          need: { tools: 0.25 },
          constraints: [],
        },
      ],
      culprit: "context:window",
      rootType: "context-loss",
      boundary: "对抗：超长上下文溢出截断（中段证据丢失）",
    },
    4,
  ),
  buildCase(
    {
      scenario: "pipeline-inference",
      kind: "adversarial",
      goal: "工具返回空结果的对抗聚合任务（对抗：空工具结果 → 外部依赖链断裂）",
      queries: [
        {
          id: "q0",
          text: "调用外部批接口取数，返回空结果集后继续向下游聚合步骤传数据。",
          tools: ["pipeline"],
          skills: ["model-forward", "post-process"], // 下游聚合依赖该工具输出 → 依赖链
          cost: 7,
          value: 12,
          need: defectNeed("tools"),
          constraints: [], // 对抗：未声明空结果兜底策略
        },
        {
          id: "q1",
          text: "把上游空结果继续传入聚合步骤并强制产出交付摘要（数据依赖上游工具结果，链断同样失效）。",
          tools: ["compute"],
          skills: ["model-forward", "post-process"], // 下游聚合依赖该工具输出 → 依赖链断 → external-dep
          cost: 6,
          value: 11,
          need: defectNeed("tools"),
          constraints: ["空结果需显式标记并仍走完整交付链路"],
        },
        {
          id: "q2",
          text: "记录本次交付。",
          tools: ["batch"],
          cost: 4,
          value: 6,
          need: { tools: 0.25 },
          constraints: [],
        },
      ],
      culprit: "tools:param-order",
      rootType: "external-dep",
      boundary: "对抗：空工具结果引发外部依赖链断裂",
    },
    5,
  ),
];

/** 用例库（只读视图；严禁运行时改写 groundTruth / queries） */
export const EVAL_CASE_LIBRARY: readonly EvalCase[] = CASES;

/** 按场景取用例（保持库内顺序） */
export function casesForScenario(scenario: EvalScenarioId): EvalCase[] {
  return CASES.filter((c) => c.scenario === scenario);
}

/** seeded 用例（defective + adversarial；组件识别 / 根因归因口径的数据源） */
export function seededCases(): EvalCase[] {
  return CASES.filter((c) => c.groundTruth.seeded);
}

/** 干净正例（质量基线 / 漂移 none 反例语义参考） */
export function cleanCases(): EvalCase[] {
  return CASES.filter((c) => c.kind === "clean");
}

/** 用例摘要 digest：FNV-1a(canonicalJson(case))，同输入两次必相同 */
export function evalCaseDigest(c: EvalCase): string {
  return fnv1aHex(
    JSON.stringify({
      id: c.id,
      scenario: c.scenario,
      kind: c.kind,
      seeded: c.groundTruth.seeded,
      culprit: c.groundTruth.culprit,
      rootType: c.groundTruth.rootType,
      goal: c.task.goal,
      stepBudget: c.task.stepBudget,
      queryCount: c.task.queries.length,
      queries: c.task.queries.map((qu) => ({
        id: qu.id,
        answerHash: qu.answerHash,
        tools: qu.requiredTools,
        skills: qu.requiredSkills,
        need: qu.need,
      })),
    }),
  );
}

/** 库级 digest：全部用例摘要的有序汇总（黄金条目输入之一） */
export function libraryDigest(): string {
  return fnv1aHex(
    JSON.stringify(
      CASES.map((c) => ({ id: c.id, digest: evalCaseDigest(c) })),
    ),
  );
}
