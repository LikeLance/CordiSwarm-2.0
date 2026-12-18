/** 档位化确定性行为执行器（u-e31 W04）。
 *
 * - runAgentCase(agent, case, ctx)：把 `EvaluableAgent` 的分层 tunables × 模型/框架档位，
 *   通过确定性阈值函数映射到逐 query 的成功/失败/缺陷类型，产出 TraceSpan 执行轨迹
 *   （复用 TraceExporter，时间=逻辑步，随机=seed 派生），同 (agent, case, variantSeed) 两次 digest 相同；
 * - 档位语义（§7.3）：model-b 能力因子 0.85（低基线）、framework-y 在多工具 query 上能力因子 0.9
 *   （抢先并行的顺序风险）；参考组恒为 model-a × framework-x（能力因子 1.0）；
 * - 缺陷签名映射（与 eval-case 库 groundTruth.rootType 一致，供既有 classifier 机器比对）：
 *   orchestration 失败 → skill-dispatch 超时（step-timeout → skill-logic）
 *   skill 失败 → skill-output 超时（step-timeout → skill-logic）
 *   context 失败 → skill-input contextHash 失配（context-loss）
 *   tools 失败（无下游依赖 skill）→ tool-call 报错（tool-error → tool-call）
 *   tools 失败（含下游依赖 skill）→ tool-call 报错 + 依赖挂起（external-dep 链断）
 *   prompt 失败 → skill-output 输出漂移签名（output-drift → model-hallucination）
 * - cost 口径（§1.6）：costUnits = Σ query.costUnit × 惩罚系数（成功 1.0 / abort 2.2 / 漂移 1.3）；
 *   valueEarned = Σ 成功 query.valueUnit（失败产出无价值）；stepsUsed = 逻辑时钟。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { canonicalJson, fnv1aHex } from "../determinism.ts";
import { TraceExporter, traceDigest } from "../diagnostics/trace.ts";
import type { TraceSpan } from "../diagnostics/trace.ts";
import { EVAL_LAYER_ORDER, tunableValue } from "./agent-model.ts";
import type { AgentLayerKind, EvaluableAgent, FrameworkTier, ModelTier, EvalScenarioId } from "./agent-model.ts";
import type { EvalCase, QuerySpec } from "./eval-case.ts";

/** 模型档能力因子（§7.3：model-b 低基线） */
export const MODEL_FACTOR: Record<ModelTier, number> = { "model-a": 1.0, "model-b": 0.85 };
/** 框架档能力因子：framework-x 顺序依赖 = 1.0；framework-y 抢先并行仅对多工具 query 施加 0.9 */
export const FRAMEWORK_FACTOR: Record<FrameworkTier, number> = { "framework-x": 1.0, "framework-y": 0.9 };
/** 超时失败的逻辑步燃烧（skill/orchestration 超时） */
export const TIMEOUT_BURN_STEPS = 6;
/** 失败代价惩罚系数（§1.6 重试惩罚；abort 重试 / 漂移再生成） */
export const ABORT_COST_PENALTY = 2.2;
export const DRIFT_COST_PENALTY = 1.3;
/** costBudget 头寸倍数（resource 维度分母，见 AgentRunResult.costBudget） */
export const COST_BUDGET_HEADROOM = 3;

/** persona → 轨迹 nodeId（场景无关的确定性角色映射） */
const PERSONA_NODE: Record<string, string> = {
  探索者: "explorer",
  执行者: "worker",
  验证者: "validator",
  聚合者: "aggregator",
  协调者: "coordinator",
};

/** 单次确定性执行的原始产出（trace + 原始指标） */
export interface AgentRunResult {
  traceId: string;
  agentId: string;
  caseId: string;
  scenario: EvalScenarioId;
  modelTier: ModelTier;
  frameworkTier: FrameworkTier;
  spans: TraceSpan[]; // 复用 TraceSpan；行为缺陷以 error.code / outputHash 落点
  matchedQueries: number;
  totalQueries: number;
  fatalError: boolean;
  stepsUsed: number;
  /** 本用例成本预算（= Σ query.costUnit × COST_BUDGET_HEADROOM，resource 维度分母） */
  costBudget: number;
  /** 本用例全成功预期业务价值（= Σ query.valueUnit，roi 维度分母） */
  expectedValue: number;
  /** 本用例步数预算（= case.task.stepBudget，reliability 维度门限） */
  stepBudget: number;
  costUnits: number;
  valueEarned: number;
  answers: Record<string, string>; // queryId → answerHash（一致性/漂移比对源）
  traceDigest: string;
}

/** 单次运行上下文：variantSeed 参与 traceId 与失败哈希派生（同一 variant 两次必相同） */
export interface RunContext {
  variantSeed: number;
  /** 扰动标识（perturber 附加；不影响确定性，仅作轨迹/报告语义标注） */
  perturbKey?: string;
}

/** 校验 RunContext（确定性约定位） */
function assertRunContext(ctx: RunContext): void {
  if (!Number.isInteger(ctx.variantSeed) || ctx.variantSeed < 0) {
    throw new Error(`runAgentCase 需要 variantSeed 形如非负整数（收到：${String(ctx.variantSeed)}）`);
  }
  if (ctx.perturbKey !== undefined && typeof ctx.perturbKey !== "string") {
    throw new Error("runAgentCase 需要 perturbKey 形如 string | undefined");
  }
}

/** 查询是否多工具（framework-y 施加顺序风险的结构判据） */
function isMultiTool(q: QuerySpec): boolean {
  return q.requiredTools.length >= 2;
}

/** 查询是否含下游依赖 skill（tools 失败 → external-dep 链断签名的结构判据） */
function hasDownstreamSkill(q: QuerySpec): boolean {
  return q.requiredSkills.length >= 2;
}

/** 失败 query 的确定性「错误答案」哈希（≠ oracle answerHash，与 variantSeed/查询绑定） */
function driftedAnswerHash(agentId: string, caseId: string, q: QuerySpec, variantSeed: number): string {
  return fnv1aHex(canonicalJson({ kind: "drift", agentId, caseId, queryId: q.id, text: q.text, variantSeed }));
}

/**
 * 档位化确定性行为模拟：tunables × tier → 逐 query/step 行为 → TraceSpan 轨迹。
 * 返回 AgentRunResult（spans 按 seq 有序；answers 与 traceDigest 确定性可复现）。
 */
export function runAgentCase(agent: EvaluableAgent, c: EvalCase, ctx: RunContext): AgentRunResult {
  assertRunContext(ctx);
  const scenario = c.scenario;
  const exp = new TraceExporter({
    seed: 0,
    scenario,
    faultId: `${agent.id}__${c.id}`,
    variantSeed: ctx.variantSeed,
  });
  const nodeId = PERSONA_NODE[agent.persona] ?? "worker";
  const qFactorBase = MODEL_FACTOR[agent.modelTier];
  const runKey = canonicalJson({ agent: agent.id, caseId: c.id, variantSeed: ctx.variantSeed, perturb: ctx.perturbKey ?? null });
  const ctxBase = fnv1aHex(`ctx:${runKey}`);
  const ctxDrift = fnv1aHex(`ctx-drift:${runKey}`);

  let clock = 0;
  let matched = 0;
  let fatal = false;
  let cost = 0;
  let earned = 0;
  const answers: Record<string, string> = {};

  for (const query of c.task.queries) {
    const multiTool = isMultiTool(query);
    const qFactor = qFactorBase * (multiTool ? FRAMEWORK_FACTOR[agent.frameworkTier] : 1.0);

    // ── 确定性阈值判定：首个未达标的层 = 缺陷触发层（单缺陷库保证至多一层） ──
    let failLayer: AgentLayerKind | undefined;
    for (const layer of EVAL_LAYER_ORDER) {
      const need = query.need[layer];
      if (need === undefined) continue;
      if (tunableValue(agent, layer) * qFactor < need) {
        failLayer = layer;
        break;
      }
    }

    const skillId = query.requiredSkills[0] ?? "internal";
    const failed = failLayer !== undefined;

    // 1) 编排层：任务分解
    exp.record({
      kind: "task-decompose",
      layer: "orchestration",
      parentId: null,
      nodeId,
      agentId: agent.id,
      taskId: c.id,
      beginStep: clock,
      endStep: clock + 1,
      status: "ok",
      input: { goal: query.text },
    });
    clock += 1;

    // 2) 上下文传递（need.context 的 query 才产生 context-pass）
    const needsContext = query.need.context !== undefined;
    if (needsContext) {
      exp.record({
        kind: "context-pass",
        layer: "orchestration",
        parentId: exp.spans()[exp.spans().length - 1].spanId,
        nodeId,
        agentId: agent.id,
        taskId: c.id,
        beginStep: clock,
        endStep: clock + 1,
        status: "ok",
        contextHash: ctxBase,
      });
      clock += 1;
    }

    // 3) Skill 派发（orchestration 层失败在此以超时落点）
    const parent = exp.spans()[exp.spans().length - 1];
    const dispatch = exp.record({
      kind: "skill-dispatch",
      layer: "orchestration",
      parentId: parent.spanId,
      nodeId,
      agentId: agent.id,
      taskId: c.id,
      skillId,
      beginStep: clock,
      endStep: failed && failLayer === "orchestration" ? undefined : clock + 1,
      status: failed && failLayer === "orchestration" ? "failed" : "ok",
      error:
        failed && failLayer === "orchestration"
          ? { code: "orchestration-order-error", message: "编排依赖漏序 / 规划顺序颠倒" }
          : undefined,
      input: { query: query.text },
    });
    if (failed && failLayer === "orchestration") {
      clock += TIMEOUT_BURN_STEPS; // 超时燃烧
      answers[query.id] = driftedAnswerHash(agent.id, c.id, query, ctx.variantSeed);
      cost += query.costUnit * ABORT_COST_PENALTY;
      fatal = true;
      continue;
    }
    clock += 1;

    // 4) Skill 输入（context 失败 → contextHash 失配）
    const input = exp.record({
      kind: "skill-input",
      layer: "skill-execution",
      parentId: dispatch.spanId,
      nodeId,
      agentId: agent.id,
      taskId: c.id,
      skillId,
      beginStep: clock,
      endStep: clock + 1,
      status: "ok",
      contextHash: needsContext ? (failed && failLayer === "context" ? ctxDrift : ctxBase) : undefined,
    });
    clock += 1;

    // 5) 工具调用（tools 失败：tool-call 报错；含下游依赖则追加依赖挂起 span）
    const usesTools = query.requiredTools.length > 0;
    if (usesTools) {
      const tool = exp.record({
        kind: "tool-call",
        layer: "skill-execution",
        parentId: dispatch.spanId,
        nodeId,
        agentId: agent.id,
        taskId: c.id,
        skillId,
        beginStep: clock,
        endStep: clock + 1,
        status: failed && failLayer === "tools" ? "failed" : "ok",
        error:
          failed && failLayer === "tools"
            ? {
                code: hasDownstreamSkill(query) ? "external-dep-timeout" : "tool-call-error",
                message: hasDownstreamSkill(query) ? "外部依赖超时：空工具结果" : "工具调用错误：参数顺序错误",
              }
            : undefined,
        input: { tools: query.requiredTools },
      });
      if (failed && failLayer === "tools") {
        clock += 1;
        if (hasDownstreamSkill(query)) {
          // 下游依赖 skill 因父工具失败而挂起（dependency-chain → external-dep）
          exp.record({
            kind: "skill-dispatch",
            layer: "orchestration",
            parentId: tool.spanId,
            nodeId,
            agentId: agent.id,
            taskId: c.id,
            skillId: query.requiredSkills[1],
            beginStep: clock,
            endStep: clock + 1,
            status: "pending",
          });
          clock += 1;
        }
        answers[query.id] = driftedAnswerHash(agent.id, c.id, query, ctx.variantSeed);
        cost += query.costUnit * ABORT_COST_PENALTY;
        fatal = true;
        continue;
      }
      clock += 1;
    }

    // 6) Skill 输出：成功 / skill 超时 / prompt 漂移 / context 失配（继续完成但产出错误答案）
    const contextBroken = failed && failLayer === "context";
    exp.record({
      kind: "skill-output",
      layer: "skill-execution",
      parentId: input.spanId,
      nodeId,
      agentId: agent.id,
      taskId: c.id,
      skillId,
      beginStep: clock,
      endStep:
        failed && failLayer === "skill" ? undefined : clock + 1,
      status: failed && failLayer === "skill" ? "failed" : "ok",
      error:
        failed && failLayer === "skill"
          ? { code: "skill-logic-error", message: "技能逻辑错误（配方权重失衡）" }
          : undefined,
      output:
        failed && failLayer === "prompt"
          ? { textHash: driftedAnswerHash(agent.id, c.id, query, ctx.variantSeed), expectedHash: query.answerHash, driftRate: 1 }
          : !failed
            ? { textHash: query.answerHash, expectedHash: query.answerHash }
            : undefined,
    });
    if (failed && failLayer === "skill") {
      clock += TIMEOUT_BURN_STEPS;
      answers[query.id] = driftedAnswerHash(agent.id, c.id, query, ctx.variantSeed);
      cost += query.costUnit * ABORT_COST_PENALTY;
      fatal = true;
      continue;
    }
    clock += 1;

    if (failed && failLayer === "prompt") {
      answers[query.id] = driftedAnswerHash(agent.id, c.id, query, ctx.variantSeed);
      cost += query.costUnit * DRIFT_COST_PENALTY;
      // 漂移产出 = 完成但无价值
      continue;
    }
    if (contextBroken) {
      answers[query.id] = driftedAnswerHash(agent.id, c.id, query, ctx.variantSeed);
      cost += query.costUnit * ABORT_COST_PENALTY;
      fatal = true; // 上下文丢失视为不可靠完成（reliability 维度门限）
      continue;
    }

    // 成功
    answers[query.id] = query.answerHash;
    matched += 1;
    cost += query.costUnit;
    earned += query.valueUnit;
  }

  const spans = exp.spans();
  const totalCostBudget = Math.ceil(c.task.queries.reduce((sum, q) => sum + q.costUnit, 0) * COST_BUDGET_HEADROOM);
  const totalExpectedValue = c.task.queries.reduce((sum, q) => sum + q.valueUnit, 0);
  return {
    traceId: exp.traceId(),
    agentId: agent.id,
    caseId: c.id,
    scenario,
    modelTier: agent.modelTier,
    frameworkTier: agent.frameworkTier,
    spans,
    matchedQueries: matched,
    totalQueries: c.task.queries.length,
    fatalError: fatal,
    stepsUsed: clock,
    costBudget: totalCostBudget,
    expectedValue: totalExpectedValue,
    stepBudget: c.task.stepBudget,
    costUnits: cost,
    valueEarned: earned,
    answers,
    traceDigest: traceDigest(spans),
  };
}

/** 轨迹 digest（独立导出，测试比对用） */
export function runTraceDigest(r: AgentRunResult): string {
  return r.traceDigest;
}
