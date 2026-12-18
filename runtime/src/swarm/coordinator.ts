/** M3 Task 6 SubTask 6.2：协调器门面。
 *
 * `SwarmCoordinator` 串联 Scheduler / Store / Registry / Brain / Evolution，
 * 提供最小闭环 dispatch：explorer 检索 → worker 合成实验 → validator 门禁评分
 * （最多 validationRoundMax 轮）→ 收敛 → 落 outcome → 汇出 digest/lessons →
 * 组装 TeamRunSummary。
 */

import { loadConfig, type RuntimeConfig } from "../config.ts";
import path from "node:path";
import { LlmProviderManager } from "../providers/registry.ts";
import type { ChatMessage } from "../providers/types.ts";
import { Kernel, type KernelContext } from "../kernel.ts";
import { CapabilityRegistry } from "../capabilities/registry.ts";
import { registerBuiltinCapabilities } from "../capabilities/builtins.ts";
import { SwarmStore } from "./store.ts";
import { Evolution } from "./evolution.ts";
import { SwarmScheduler } from "./scheduler.ts";
import { gatherBlackboard } from "./blackboard.ts";
import { applyDecision, transition, StateMachineError } from "./state-machine.ts";
import { TRANSITION_MATRIX } from "./state-machine.ts";
import type { TransitionLimits } from "./state-machine.ts";
import { runExperiment, hashString } from "./synthetic-experiment.ts";
import { prepareContext } from "./context-manager.ts";
import {
  rankDedupLimit,
  feedbackSignature,
  formatFeedback,
  gateFeedback,
} from "./feedback.ts";
import { evaluateGoalMode } from "./goal-mode.ts";
import { ExperienceStore, retrieveExperiences } from "./experience.ts";
import { createTeam, converge } from "./team.ts";
import { nowIso, shortId } from "../shared/ids.ts";
import { RuntimeError } from "./types.ts";
import type {
  Role,
  Task,
  TaskStatus,
  Attempt,
  Team,
  TeamRunSummary,
  Outcome,
  Digest,
  BlackboardSnapshot,
  GateResult,
  ExperimentMetrics,
  FeedbackItem,
  GoalModeDecision,
  Experience,
  SwarmArchive,
  PlanExperiment,
  PlanHypothesis,
  ResearchPlan,
  ResearchTaskSpec,
  ResourceAssignment,
  SourceReference,
  DecisionSource,
} from "./types.ts";
import type { EngineResult } from "../plugins/kb-engine.ts";
import type { RecipeHit } from "../plugins/kb-recipes.ts";
import type { Brain } from "./brain.ts";
import { assessResearchGoal, createDefaultBrain } from "./brain.ts";
import {
  canonicalMetricName,
  evidenceCriteriaCoverAcceptance,
  objectList,
  orderExperimentsByDependencies,
  parseJsonObject,
  sameResourceReference,
  stringList,
  validateEvaluationCommand,
  validateExperimentArgs,
} from "./research-plan.ts";
import {
  defaultHumanIntent,
  evaluateIntentFit,
  intentFeedback,
  type HumanIntent,
  type IntentAlignment,
  type IntentEvidence,
} from "./intent-fit.ts";

const HYPOTHESIS_STOP_TERMS = new Set([
  "研究", "验证", "实验", "模型", "数据", "数据集", "指标", "目标", "方案", "提出", "设计", "实现", "构建", "比较", "改进", "提升", "任务", "目标值",
]);
const HYPOTHESIS_LATIN_TERM = /[a-z0-9][a-z0-9._+-]{1,}/gi;
const HYPOTHESIS_CJK_SEQUENCE = /[\u4e00-\u9fff]{2,}/g;

function hypothesisQuestionTerms(question: string): string[] {
  const latin = [...question.matchAll(HYPOTHESIS_LATIN_TERM)].map((match) => match[0].toLocaleLowerCase("en-US"));
  const cjk = [...question.matchAll(HYPOTHESIS_CJK_SEQUENCE)].flatMap((match) => {
    const value = match[0];
    return value.length <= 4 ? [value] : Array.from({ length: value.length - 1 }, (_, index) => value.slice(index, index + 2));
  });
  return [...new Set([...latin, ...cjk].filter((term) => !HYPOTHESIS_STOP_TERMS.has(term)))];
}

/** 假设必须至少复述目标中的一个具体术语，避免把无关知识包装成当前课题。 */
function hypothesisCoversQuestion(statement: string, question: string): boolean {
  const normalized = statement.toLocaleLowerCase("en-US");
  return hypothesisQuestionTerms(question).some((term) => normalized.includes(term));
}

const ALL_TASK_STATUSES: TaskStatus[] = [
  "idle",
  "assigned",
  "running",
  "awaiting_review",
  "approved",
  "needs_revision",
  "invalidated",
];

export class SwarmCoordinator {
  readonly store: SwarmStore;
  private readonly cfg: RuntimeConfig;
  private readonly registry: CapabilityRegistry;
  private readonly ctx: KernelContext;
  private readonly brain: Brain;
  private readonly scheduler: SwarmScheduler;
  private llm?: LlmProviderManager;

  constructor(opts: {
    cfg?: RuntimeConfig;
    store?: SwarmStore;
    registry?: CapabilityRegistry;
    ctx?: KernelContext;
    brain?: Brain;
    scheduler?: SwarmScheduler;
    llm?: LlmProviderManager;
  } = {}) {
    this.cfg = opts.cfg ?? loadConfig();
    this.store = opts.store ?? new SwarmStore(this.cfg.storeDir);
    this.registry = opts.registry ?? new CapabilityRegistry();
    // 无论默认还是注入，都确保全部 6 个能力已注册
    registerBuiltinCapabilities(this.registry, this.cfg);
    this.ctx = opts.ctx ?? new Kernel().ctx;
    this.brain = opts.brain ?? createDefaultBrain(this.cfg);
    this.scheduler = opts.scheduler ?? new SwarmScheduler(this.ctx, this.store);
    this.llm = opts.llm;
  }

  /** 服务启动时注入同一 ProviderManager，供严格目标相关计划生成复用。 */
  setLlm(llm: LlmProviderManager): void {
    this.llm = llm;
  }

  /** 建队：委托 team.createTeam 落库。 */
  async createTeam(
    goal: string,
    opts?: { projectId?: string; intent?: unknown },
  ): Promise<{ team: Team; tasks: Task[] }> {
    return createTeam(this.store, goal, opts);
  }

  /**
   * 真实科研探索与计划生成。
   *
   * 调用知识库引擎与配方检索拿到实际命中，把命中结果转成带来源的创新候选；
   * 结合运行时给出的数据、模型、指标与验收标准生成基线与对比/消融实验。
   * 知识服务不可用时如实返回 serviceError，由调用方展示为可诊断状态。
   */
  async planResearch(input: {
    sessionId: string;
    teamId: string;
    goal: string;
    intent: HumanIntent;
    spec: ResearchTaskSpec;
    templateRef?: string;
    version?: number;
  }): Promise<{ plan: ResearchPlan; sources: SourceReference[]; serviceError?: string }> {
    await this.mountIfNot("kb-engine");
    await this.mountIfNot("kb-recipes");

    const sources: SourceReference[] = [];
    const retrievedAt = nowIso();
    let serviceError: string | undefined;
    let matches: EngineResult | null = null;
    let recipes: RecipeHit[] = [];

    try {
      matches = (await this.registry.call("kb.engine.match", [input.goal])) as EngineResult;
    } catch (error) {
      serviceError = `知识引擎检索失败：${error instanceof Error ? error.message : String(error)}`;
    }
    try {
      recipes = (await this.registry.call("kb.recipes.search", [input.goal, { top: 3 }])) as RecipeHit[];
    } catch (error) {
      serviceError = serviceError ?? `配方检索失败：${error instanceof Error ? error.message : String(error)}`;
    }

    if (matches?.id) {
      sources.push({
        id: shortId("src"),
        type: "knowledge",
        title: matches.title ?? matches.id,
        locator: `knowledge:${matches.id}`,
        retrievedAt,
        accessStatus: "available",
      });
    }
    for (const recipe of recipes) {
      sources.push({
        id: shortId("src"),
        type: "knowledge",
        title: recipe.title,
        locator: `knowledge:${recipe.id}`,
        retrievedAt,
        accessStatus: "available",
      });
    }
    const sourceByReference = new Map<string, string>();
    const sourceKeys = (value: string): string[] => {
      const text = value.trim().toLocaleLowerCase("en-US");
      const suffix = text.includes(":") ? text.slice(text.indexOf(":") + 1) : text;
      return [...new Set([text, suffix].filter(Boolean))];
    };
    for (const source of sources) {
      for (const key of [source.id, source.locator, source.title]) {
        for (const alias of sourceKeys(key)) sourceByReference.set(alias, source.id);
      }
    }
    const metrics = new Set(input.spec.metrics);
    if (metrics.size === 0) throw new Error("科研计划缺少用户指标");
    if (!this.llm) {
      return {
        plan: {
          id: `plan-${input.teamId}-${input.version ?? this.store.nextPlanVersion(input.teamId)}`,
          teamId: input.teamId,
          sessionId: input.sessionId,
          version: input.version ?? this.store.nextPlanVersion(input.teamId),
          intentVersion: input.intent.version,
          objective: input.spec.question,
          hypotheses: [],
          experiments: [],
          resourceAssignments: [],
          evidenceCriteria: [...input.spec.acceptance],
          createdAt: retrievedAt,
          updatedAt: retrievedAt,
        },
        sources,
        serviceError: "未接入模型供应商，无法生成科研计划",
      };
    }
    const prompt = [
      "你是科研计划生成器。只返回严格 JSON 对象，不要 Markdown 或额外说明。",
      `目标：${input.spec.question}`,
      `datasetRef 原值：${JSON.stringify(input.spec.datasetRef)}`,
      `modelRef 原值：${JSON.stringify(input.spec.modelRef)}`,
      `用户指标原值：${JSON.stringify(input.spec.metrics)}`,
      `用户验收原值：${JSON.stringify(input.spec.acceptance)}`,
      `知识来源：${JSON.stringify(sources.map((source) => ({ id: source.id, locator: source.locator, title: source.title })))}`,
      "输出：{hypotheses:[{statement,rationale,sourceIds}], experiments:[{id,title,purpose,datasetRef,modelRef,codePath,evaluationCommand,args,metrics,dependsOn}], resourceAssignments:[{kind,locator}], evidenceCriteria:[]}。",
      "hypotheses 至少一项，statement 必须直接验证当前目标；sourceIds 只能逐字使用给定来源的 id 或 locator，没有来源时使用 []。",
      "experiments 至少一项；purpose 只能是 baseline/comparison/ablation/main。每项 datasetRef/modelRef 必须与上面的原值一致，metrics 只能使用用户指标原值。",
      "codePath 使用工作区内相对路径且各实验可共用同一脚本；evaluationCommand 必须直接调用该 codePath。args 只放运行选项，不得重复 codePath。",
      "dependsOn 只能引用同一 JSON 内已定义的非空实验 id；无前置依赖固定为 []。",
      "resourceAssignments.kind 只能是 dataset、weights、model、template、compiler、service；至少包含 dataset 原值，modelRef 是真实资源时才添加 weights/model。",
      "evidenceCriteria 必须逐字包含每条用户验收原值，并保留其中的阈值与比较方向。",
    ].join("\n");
    const resourceKindAliases: Record<string, ResourceAssignment["kind"]> = {
      data: "dataset",
      dataset: "dataset",
      数据集: "dataset",
      weight: "weights",
      weights: "weights",
      checkpoint: "weights",
      模型权重: "weights",
      model: "model",
      模型: "model",
      template: "template",
      模板: "template",
      compiler: "compiler",
      latex: "compiler",
      编译器: "compiler",
      code: "service",
      runtime: "service",
      interpreter: "service",
      python: "service",
      environment: "service",
      service: "service",
      服务: "service",
      环境: "service",
    };
    const validatePlan = (raw: Record<string, unknown>): ResearchPlan => {
      const hypotheses = objectList(raw.hypotheses, "hypotheses").map((value, index) => {
        const statement = [value.statement, value.claim, value.innovation, value.idea, value.hypothesis]
          .find((candidate): candidate is string => typeof candidate === "string" && candidate.trim() !== "")?.trim() ?? "";
        const rationale = [value.rationale, value.reason, value.evidence, value.basis]
          .find((candidate): candidate is string => typeof candidate === "string" && candidate.trim() !== "")?.trim() ?? "";
        const rawRefs = value.sourceIds ?? value.source_ids ?? value.sources ?? [];
        const refValues = rawRefs === undefined || (Array.isArray(rawRefs) && rawRefs.length === 0)
          ? []
          : typeof rawRefs === "string" ? [rawRefs] : stringList(rawRefs, `hypotheses[${index}].sourceIds`);
        const refs = refValues.map((ref) => {
          const direct = sourceByReference.get(ref.trim().toLocaleLowerCase("en-US"));
          if (direct) return direct;
          for (const alias of sourceKeys(ref)) {
            const matched = sourceByReference.get(alias);
            if (matched) return matched;
          }
          return undefined;
        });
        if (!statement || !rationale || refs.some((ref) => ref === undefined)) {
          throw new Error(`hypotheses[${index}] 字段或来源无效`);
        }
        if (!hypothesisCoversQuestion(statement, input.spec.question)) {
          throw new Error(`hypotheses[${index}] 未直接覆盖当前研究目标`);
        }
        const sourceRefs = refs.filter((ref): ref is string => ref !== undefined);
        return {
          id: `hyp-${index + 1}`,
          statement,
          rationale,
          sourceRefs,
          status: "proposed" as const,
        };
      });

      const experimentIds = new Set<string>();
      const experiments = objectList(raw.experiments, "experiments").map((value, index): PlanExperiment => {
        const id = typeof value.id === "string" && value.id.trim() !== "" ? value.id.trim() : `exp-${index + 1}`;
        if (experimentIds.has(id)) throw new Error(`实验 id 重复：${id}`);
        experimentIds.add(id);
        const purpose = value.purpose;
        if (purpose !== "baseline" && purpose !== "comparison" && purpose !== "ablation" && purpose !== "main") {
          throw new Error(`experiments[${index}].purpose 无效`);
        }
        const expMetrics = stringList(value.metrics, `experiments[${index}].metrics`).map((metric) => {
          const canonical = canonicalMetricName(metric, input.spec.metrics);
          if (!canonical) throw new Error(`experiments[${index}] 指标偏离用户目标：${metric}`);
          return canonical;
        });
        const title = typeof value.title === "string" ? value.title.trim() : "";
        const datasetRef = typeof value.datasetRef === "string" ? value.datasetRef.trim() : "";
        const modelRef = typeof value.modelRef === "string" ? value.modelRef.trim() : "";
        const codePath = typeof value.codePath === "string" ? value.codePath.trim().replace(/\\/g, "/") : "";
        const evaluationCommand = typeof value.evaluationCommand === "string" ? value.evaluationCommand.trim() : "";
        if (!sameResourceReference(datasetRef, input.spec.datasetRef) || !sameResourceReference(modelRef, input.spec.modelRef)) {
          throw new Error(`experiments[${index}] 数据或模型偏离用户目标`);
        }
        if (!title || !codePath || codePath.split("/").includes("..") || path.isAbsolute(codePath)) {
          throw new Error(`experiments[${index}] 缺少可执行计划字段`);
        }
        validateEvaluationCommand(codePath, evaluationCommand);
        const args = value.args === undefined
          ? []
          : Array.isArray(value.args)
            ? value.args.map((arg, argIndex) => {
                if (typeof arg !== "string") throw new Error(`experiments[${index}].args[${argIndex}] 必须是字符串`);
                return arg.trim();
              })
            : stringList(value.args, `experiments[${index}].args`);
        validateExperimentArgs(codePath, args);
        const dependsOn = value.dependsOn === undefined
          ? []
          : Array.isArray(value.dependsOn)
            ? value.dependsOn.map((dependency, dependencyIndex) => {
                if (typeof dependency !== "string" || dependency.trim() === "") {
                  throw new Error(`experiments[${index}].dependsOn[${dependencyIndex}] 必须是实验 id`);
                }
                return dependency.trim();
              })
            : stringList(value.dependsOn, `experiments[${index}].dependsOn`);
        return {
          id,
          title,
          purpose,
          datasetRef: input.spec.datasetRef,
          modelRef: input.spec.modelRef,
          codePath,
          evaluationCommand,
          args,
          metrics: expMetrics,
          dependsOn,
        };
      });
      orderExperimentsByDependencies(experiments);

      const resourceAssignments: ResourceAssignment[] = [];
      const seenResources = new Set<string>();
      objectList(raw.resourceAssignments, "resourceAssignments").forEach((value, index) => {
        const locator = typeof value.locator === "string" ? value.locator.trim() : "";
        if (!locator) throw new Error(`resourceAssignments[${index}].locator 为空`);
        const kindKey = String(value.kind ?? "").trim().toLocaleLowerCase("en-US").replace(/[\s_-]+/g, "");
        const kind = resourceKindAliases[kindKey];
        if (!kind) {
          if (/无需外部权重|无外部权重|无需模型|从零实现/i.test(locator)) return;
          throw new Error(`resourceAssignments[${index}].kind 无效：${String(value.kind)}`);
        }
        const dedupe = `${kind}\u0000${locator.toLocaleLowerCase("en-US")}`;
        if (seenResources.has(dedupe)) return;
        seenResources.add(dedupe);
        resourceAssignments.push({ id: `ra-${resourceAssignments.length + 1}`, kind, locator });
      });
      if (!resourceAssignments.some((item) => item.kind === "dataset" && sameResourceReference(item.locator, input.spec.datasetRef))) {
        throw new Error("resourceAssignments 缺少用户指定 datasetRef");
      }
      if (input.spec.modelRef.trim() && !resourceAssignments.some(
        (item) => (item.kind === "weights" || item.kind === "model") && sameResourceReference(item.locator, input.spec.modelRef),
      )) {
        throw new Error("resourceAssignments 缺少用户指定 modelRef");
      }

      const evidenceCriteria = stringList(raw.evidenceCriteria, "evidenceCriteria");
      if (!evidenceCriteriaCoverAcceptance(evidenceCriteria, input.spec.acceptance)) {
        throw new Error("evidenceCriteria 缺少用户验收标准");
      }
      const version = input.version ?? this.store.nextPlanVersion(input.teamId);
      return {
        id: `plan-${input.teamId}-${version}`,
        teamId: input.teamId,
        sessionId: input.sessionId,
        version,
        intentVersion: input.intent.version,
        objective: input.spec.question,
        hypotheses,
        experiments,
        resourceAssignments,
        ...(input.templateRef ? { templateRef: input.templateRef } : {}),
        figureStandard: "结构正确、文字清楚的基础示意图；同时交付可编辑 drawio 源文件与论文用图 PDF，允许按此标准降级",
        evidenceCriteria,
        createdAt: retrievedAt,
        updatedAt: retrievedAt,
      };
    };

    let lastFailure = "模型未返回计划";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const response = await this.llm.chat([
        { role: "system", content: attempt === 1 ? prompt : `${prompt}\n上一轮输出未通过：${lastFailure}\n请重新输出完整 JSON，并逐项修正该错误。` },
        { role: "user", content: JSON.stringify({ goal: input.goal, spec: input.spec, intent: input.intent, attempt }) },
      ], { sessionId: input.sessionId });
      if (!response.ok) {
        lastFailure = `模型调用失败：${response.error ?? "未知错误"}`;
        continue;
      }
      let raw: Record<string, unknown>;
      try {
        raw = parseJsonObject(response.content);
      } catch (error) {
        lastFailure = error instanceof Error ? error.message : String(error);
        continue;
      }
      try {
        const plan = validatePlan(raw);
        this.scheduler.publish("RESEARCH_PLAN_DRAFTED", { teamId: input.teamId, planId: plan.id, version: plan.version, hypotheses: plan.hypotheses.map((item) => item.id) });
        return { plan, sources, ...(serviceError === undefined ? {} : { serviceError }) };
      } catch (error) {
        lastFailure = error instanceof Error ? error.message : String(error);
      }
    }
    return { plan: this.emptyPlan(input, retrievedAt), sources, serviceError: `科研计划校验失败：${lastFailure}` };
  }

  private emptyPlan(input: {
    teamId: string;
    sessionId: string;
    intent: HumanIntent;
    version?: number;
  }, createdAt: string): ResearchPlan {
    const version = input.version ?? this.store.nextPlanVersion(input.teamId);
    return {
      id: `plan-${input.teamId}-${version}`,
      teamId: input.teamId,
      sessionId: input.sessionId,
      version,
      intentVersion: input.intent.version,
      objective: input.intent.objective,
      hypotheses: [],
      experiments: [],
      resourceAssignments: [],
      evidenceCriteria: [],
      createdAt,
      updatedAt: createdAt,
    };
  }

  /** 最小闭环调度：explorer → worker → validator（可多轮）→ 收敛 → outcome → digest。 */
  async dispatch(teamId: string): Promise<TeamRunSummary> {
    const teams = this.store.readTeams();
    const team = teams.find((t) => t.id === teamId);
    if (!team) throw new Error(`team not found: ${teamId}`);
    if (team.status !== "created") {
      throw new Error(`team ${teamId} 已处于终态或运行中：${team.status}`);
    }
    const hasTeamCreatedEvent = this.store.readEvents().some((event) => {
      if (event.type !== SwarmScheduler.EVENTS.TEAM_CREATED || !event.data || typeof event.data !== "object") return false;
      return (event.data as Record<string, unknown>).teamId === teamId;
    });
    if (!hasTeamCreatedEvent) {
      this.scheduler.publish(SwarmScheduler.EVENTS.TEAM_CREATED, {
        teamId,
        goal: team.goal,
      });
    }

    // 团队进入 running 并落库
    this.replaceTeam({ ...team, status: "running", updatedAt: nowIso() });

    let tasks: Task[] = this.store.readTasks();
    let attempts: Attempt[] = this.store.readAttempts();
    const limits: TransitionLimits = {
      validationRoundMax: this.cfg.validationRoundMax,
      scoreThreshold: 0.6,
    };

    const intent: HumanIntent = team.intent ?? defaultHumanIntent(team.goal);
    let alignment: IntentAlignment = evaluateIntentFit(intent, {}, { round: 0 });
    const addAttempt = (a: Attempt): void => {
      attempts = [...attempts, a];
      this.store.appendAttempt(a);
    };
    const lastAttemptId = (): string | undefined =>
      attempts.length > 0 ? attempts[attempts.length - 1].id : undefined;

    // ---- 0) 目标语义体检：不合格直接拒绝，不跑合成实验（避免假闭环） ----
    const goalFit = assessResearchGoal(team.goal);
    if (!goalFit.ok) {
      const ts = nowIso();
      for (const role of ["explorer", "worker", "validator"] as const) {
        let t = tasks.find((x) => x.teamId === teamId && x.role === role);
        if (!t) continue;
        if (t.status === "idle") {
          t = applyDecision(t, { role, action: "assign", summary: "" }, limits).task;
          t = applyDecision(t, { role, action: "start", summary: "" }, limits).task;
          t = applyDecision(t, { role, action: "submit", summary: "目标体检" }, limits).task;
        }
        if (t.status !== "invalidated") {
          t = { ...t, status: transition(t, "invalidate"), updatedAt: ts };
        }
        t = { ...t, result: JSON.stringify({ verdict: "invalidated", reason: goalFit.reason }), updatedAt: ts };
        tasks = tasks.map((x) => (x.id === t!.id ? t! : x));
        this.store.upsertTask(t);
        addAttempt({
          id: shortId("att"),
          teamId,
          taskId: t.id,
          role,
          action: "reject",
          parentHash: lastAttemptId(),
          summary: `目标体检未通过：${goalFit.reason}`,
          createdAt: ts,
        });
      }
      const finalTeam = converge(team, "invalidated", ts);
      this.replaceTeam(finalTeam);
      this.scheduler.publish(SwarmScheduler.EVENTS.GATE_RESULT, {
        teamId,
        score: 0,
        verdict: "invalidated",
        goalMode: { kind: "blocked", reason: goalFit.reason, semanticCompletion: false, hardLimitReached: true },
        feedbackCount: 0,
      });
      const evolution = new Evolution(this.store);
      const outcomeId = shortId("out");
      evolution.recordOutcome({
        id: outcomeId,
        teamId,
        goal: team.goal,
        verdict: "invalidated",
        score: 0,
        summary: `目标体检未通过：${goalFit.reason}（未执行合成实验）`,
        alignment: evaluateIntentFit(
          intent,
          {
            gatesPass: false,
            experimentValid: false,
            tasksConverged: false,
            details: {
              "gates.pass": "gates.pass=false",
              "experiment.valid": "experiment skipped: invalid research goal",
            },
          },
          { round: 0, hardLimitReached: true },
        ),
        createdAt: ts,
      });
      const digest = evolution.digest();
      const lessons = evolution.lessons();
      return {
        team: finalTeam,
        verdict: "invalidated",
        score: 0,
        tasks: this.store.readTasks().filter((x) => x.teamId === teamId),
        attempts: this.store.readAttempts().filter((x) => x.teamId === teamId),
        digest,
        lessons,
        goalMode: { kind: "blocked", reason: goalFit.reason, semanticCompletion: false, hardLimitReached: true },
        feedbackCount: 0,
        alignment: evaluateIntentFit(
          intent,
          {
            gatesPass: false,
            experimentValid: false,
            tasksConverged: false,
            details: {
              "gates.pass": "gates.pass=false",
              "experiment.valid": "experiment skipped: invalid research goal",
            },
          },
          { round: 0, hardLimitReached: true },
        ),
      };
    }

    // 运行时自适应：被动反馈历史与目标模式
    let feedbackHistory: FeedbackItem[] = [];
    let goalMode: GoalModeDecision | undefined;

    const byRole = (role: Role): Task => {
      const t = tasks.find((x) => x.teamId === teamId && x.role === role);
      if (!t) throw new Error(`task missing for role=${role} team=${teamId}`);
      return t;
    };
    const setTask = (t: Task): void => {
      const previous = tasks.find((x) => x.id === t.id);
      tasks = tasks.map((x) => (x.id === t.id ? t : x));
      this.store.upsertTask(t);
      if (previous && previous.status !== t.status) {
        this.scheduler.publish(SwarmScheduler.EVENTS.TASK_TRANSITION, {
          teamId,
          taskId: t.id,
          role: t.role,
          from: previous.status,
          status: t.status,
        });
      }
    };

    // ---- 3) Explorer：assign→start → mount kb-engine → decide → advance ----
    let expTask = byRole("explorer");
    expTask = applyDecision(expTask, { role: "explorer", action: "assign", summary: "" }, limits).task;
    expTask = applyDecision(expTask, { role: "explorer", action: "start", summary: "" }, limits).task;
    setTask(expTask);

    await this.mountIfNot("kb-engine");
    const rawContext = await gatherBlackboard({ store: this.store });
    const preparedContext = prepareContext(rawContext);
    const experiences = retrieveExperiences(this.store, team.goal, 3);
    const decision = await this.brain.decide({
      role: "explorer",
      goal: team.goal,
      stageContext: `exploration (${preparedContext.summary.compact})`,
      context: preparedContext.view,
      feedback: feedbackHistory,
      experiences,
      intent,
      alignment,
    });
    addAttempt({
      id: shortId("att"),
      teamId,
      taskId: expTask.id,
      role: "explorer",
      action: decision.action,
      parentHash: lastAttemptId(),
      summary: decision.summary,
      createdAt: nowIso(),
    });
    expTask = applyDecision(expTask, { role: "explorer", action: "advance", summary: decision.summary }, limits).task;
    expTask = { ...expTask, result: `${decision.summary}（知识图谱条目 ${preparedContext.view.knowledge.entryCount}）` };
    setTask(expTask);
    await this.registry.emitRails("onTask", {
      subject: "explorer",
      data: { teamId, taskId: expTask.id, status: expTask.status, action: decision.action },
    });

    // ---- 4) Worker：assign→start → mount experiment-runner → run 合成实验 ----
    let worker = byRole("worker");
    worker = applyDecision(worker, { role: "worker", action: "assign", summary: "" }, limits).task;
    worker = applyDecision(worker, { role: "worker", action: "start", summary: "" }, limits).task;
    setTask(worker);
    await this.mountIfNot("experiment-runner");

    const runExp = async (
      feedbackInj: FeedbackItem[] = [],
    ): Promise<{
      id: string;
      metrics: ExperimentMetrics;
      gates: GateResult;
      predictions: string;
    }> => {
      const id = shortId("exp");
      const sig = feedbackSignature(feedbackInj);
      // seed 含 teamId：同一目标的不同会话各自独立可复现，互不串数据
      const res = await runExperiment(id, {
        store: this.store,
        samples: this.cfg.experimentSamples,
        iterations: this.cfg.bootstrapIterations,
        seed: hashString(`${team.id}|${team.goal}|${sig || "initial"}`),
      });
      return { id, metrics: res.metrics, gates: res.gates, predictions: res.predictionsFilePath };
    };

    const isExperimentValid = (experiment: {
      metrics: ExperimentMetrics;
      gates: GateResult;
      predictions: string;
    }): boolean => {
      return (
        typeof experiment.predictions === "string" &&
        experiment.predictions.length > 0 &&
        Number.isFinite(experiment.metrics.auc) &&
        Number.isFinite(experiment.metrics.accuracy) &&
        Number.isFinite(experiment.metrics.f1) &&
        Array.isArray(experiment.metrics.ci95) &&
        experiment.metrics.ci95.length === 2 &&
        typeof experiment.gates.pass === "boolean"
      );
    };

    const updateAlignment = (
      experiment: { metrics: ExperimentMetrics; gates: GateResult; predictions: string },
      round: number,
      evidence: Partial<IntentEvidence> = {},
      hardLimitReached = false,
    ): IntentAlignment => {
      alignment = evaluateIntentFit(
        intent,
        {
          gatesPass: experiment.gates.pass,
          experimentValid: isExperimentValid(experiment),
          ...evidence,
          details: {
            "gates.pass": `gates.pass=${experiment.gates.pass}`,
            "experiment.valid": `predictions=${experiment.predictions}`,
            ...evidence.details,
          },
        },
        { round, hardLimitReached },
      );
      return alignment;
    };

    let experiment = await runExp(feedbackHistory);
    const workerRound = async (feedbackInj: FeedbackItem[] = []): Promise<void> => {
      // worker 首次运行或复审重跑的状态准备：worker 提交后停在 awaiting_review，
      // 门禁判 revise 时需经 reassign 回到 assigned 重跑（awaiting_review→assigned 为合法迁移）
      if (worker.status === "awaiting_review") {
        worker = { ...worker, status: transition(worker, "reassign"), updatedAt: nowIso() };
        worker = applyDecision(worker, { role: "worker", action: "start", summary: "" }, limits).task;
      }
      const workerDecision = await this.brain.decide({
        role: "worker",
        goal: team.goal,
        stageContext: `execution (${preparedContext.summary.compact})`,
        context: preparedContext.view,
        feedback: feedbackInj,
        experiences,
        intent,
        alignment,
      });
      experiment = { ...(await runExp(feedbackInj)) };
      updateAlignment(experiment, feedbackInj.length > 0 ? 1 : 0);
      const alignmentItems = intentFeedback(alignment);
      if (alignmentItems.length > 0) {
        feedbackHistory = rankDedupLimit([...feedbackHistory, ...alignmentItems], {
          perSource: 4,
          total: 8,
        });
      }
      const fbText = formatFeedback(feedbackInj);
      addAttempt({
        id: shortId("att"),
        teamId,
        taskId: worker.id,
        role: "worker",
        action: "submit",
        parentHash: lastAttemptId(),
        summary:
          `合成实验 ${experiment.id}：AUC=${experiment.metrics.auc.toFixed(4)} ` +
          `accuracy=${experiment.metrics.accuracy.toFixed(4)} f1=${experiment.metrics.f1.toFixed(4)} ` +
          `gate=${experiment.gates.pass ? "pass" : "fail"}` +
          ` | agent=${workerDecision.action}: ${workerDecision.summary}` +
          (fbText ? ` | feedback: ${fbText}` : ""),
        createdAt: nowIso(),
      });
      worker = applyDecision(
        worker,
        { role: "worker", action: "submit", summary: JSON.stringify({ metrics: experiment.metrics, gates: experiment.gates }) },
        limits,
      ).task;
      setTask(worker);
      this.scheduler.publish(SwarmScheduler.EVENTS.EXPERIMENT_DONE, {
        teamId,
        experiment: {
          id: experiment.id,
          metrics: experiment.metrics,
          gates: experiment.gates,
        },
        feedbackCount: feedbackInj.length,
      });
    };
    await workerRound(feedbackHistory);

    // ---- 5) Validator：mount checkers → 门禁评分（可多轮） ----
    await this.mountIfNot("checkers");
    let validator = byRole("validator");
    const prepValidator = (): void => {
      if (validator.status === "idle") {
        validator = applyDecision(validator, { role: "validator", action: "assign", summary: "" }, limits).task;
        validator = applyDecision(validator, { role: "validator", action: "start", summary: "" }, limits).task;
        validator = applyDecision(validator, { role: "validator", action: "submit", summary: "进入门禁评审" }, limits).task;
      } else if (validator.status === "needs_revision") {
        validator = { ...validator, status: transition(validator, "reassign"), updatedAt: nowIso() };
        validator = applyDecision(validator, { role: "validator", action: "start", summary: "" }, limits).task;
        validator = applyDecision(validator, { role: "validator", action: "submit", summary: "复审" }, limits).task;
      } else if (validator.status !== "awaiting_review") {
        throw new StateMachineError(validator.id, validator.status, "submit");
      }
      setTask(validator);
    };

    let verdict: "approved" | "invalidated" = "invalidated";
    let finalScore = 0;
    let decisionSource: DecisionSource = "deterministic";

    for (let round = 0; round < this.cfg.validationRoundMax + 1; round++) {
      if (round > 0) await workerRound(feedbackHistory); // 回到 Worker 重跑（注入被动反馈）
      prepValidator();

      const validatorDecision = await this.brain.decide({
        role: "validator",
        goal: team.goal,
        stageContext: `validation (${preparedContext.summary.compact})`,
        context: preparedContext.view,
        feedback: feedbackHistory,
        experiences,
        intent,
        alignment,
      });

      // 评分不再写死：优先采信 Validator 决策分，再用门禁与目标语义封顶。
      decisionSource = validatorDecision.source ?? "deterministic";
      const goalFit = assessResearchGoal(team.goal);
      const llmScore =
        typeof validatorDecision.score === "number" && Number.isFinite(validatorDecision.score)
          ? Math.min(1, Math.max(0, validatorDecision.score))
          : undefined;
      const gateBase = experiment.gates.pass ? 0.85 : 0.4;
      let score = llmScore ?? gateBase;
      if (!experiment.gates.pass) score = Math.min(score, 0.5);
      if (!goalFit.ok) {
        score = Math.min(score, 0.45);
      } else {
        score = Math.min(score, Number((0.55 + 0.45 * goalFit.score).toFixed(4)));
      }
      score = Number(score.toFixed(4));
      // 收集门禁被动反馈并做 Rank/Dedup/Limit，随后注入下一轮执行
      const gateItems = gateFeedback(experiment.gates, experiment.id);
      if (gateItems.length > 0) {
        feedbackHistory = rankDedupLimit([...feedbackHistory, ...gateItems], {
          perSource: 4,
          total: 8,
        });
      }
      const fbText = formatFeedback(feedbackHistory);
      addAttempt({
        id: shortId("att"),
        teamId,
        taskId: validator.id,
        role: "validator",
        action: "score",
        parentHash: lastAttemptId(),
        summary:
          `门禁评分 ${score.toFixed(2)}（${experiment.gates.pass ? "通过" : "未通过"}）` +
          ` | agent=${validatorDecision.action}: ${validatorDecision.summary}` +
          ` | source=${decisionSource}` +
          (validatorDecision.fallbackReason ? ` | fallback=${validatorDecision.fallbackReason}` : "") +
          (fbText ? ` | feedback: ${fbText}` : ""),
        createdAt: nowIso(),
      });
      validator = applyDecision(
        validator,
        { role: "validator", action: "score", score, summary: `评分 ${score.toFixed(2)}` },
        limits,
      ).task;
      setTask(validator);

      // 目标模式：区分语义完成与资源硬限
      goalMode = evaluateGoalMode({
        status: validator.status,
        score,
        rounds: validator.validationRounds ?? 0,
        roundsMax: this.cfg.validationRoundMax,
        scoreThreshold: limits.scoreThreshold,
      });

      this.scheduler.publish(SwarmScheduler.EVENTS.GATE_RESULT, {
        teamId,
        score,
        verdict: validator.status === "approved" ? "approved" : validator.status,
        goalMode,
        feedbackCount: feedbackHistory.length,
      });

      if (goalMode.kind === "complete") {
        verdict = "approved";
        finalScore = score;
        break;
      }
      if (goalMode.kind === "blocked") {
        verdict = "invalidated";
        finalScore = score;
        break;
      }
      // needs_revision → 下一轮
      if (round >= this.cfg.validationRoundMax) {
        // 防御：轮次耗尽仍未收敛，按未通过处理
        verdict = "invalidated";
        finalScore = score;
        break;
      }
      updateAlignment(experiment, round, undefined, round >= this.cfg.validationRoundMax);
      const intentItems = intentFeedback(alignment);
      if (intentItems.length > 0) {
        feedbackHistory = rankDedupLimit([...feedbackHistory, ...intentItems], {
          perSource: 4,
          total: 8,
        });
      }
    }

    const projectedTasksConverged = verdict === "approved";
    updateAlignment(
      experiment,
      feedbackHistory.length,
      { tasksConverged: projectedTasksConverged },
      verdict === "invalidated",
    );
    if (verdict === "approved" && alignment.status !== "aligned") {
      verdict = "invalidated";
      finalScore = Math.min(finalScore, alignment.score);
    }

    // 团队结论必须同步到全部角色任务，确保团队终态与角色状态可追溯且一致。
    const finalizeTask = (initial: Task): Task => {
      let current = initial;
      if (current.status === "idle") {
        current = applyDecision(current, { role: current.role, action: "assign", summary: "团队终态同步" }, limits).task;
        setTask(current);
      }
      if (current.status === "assigned") {
        current = applyDecision(current, { role: current.role, action: "start", summary: "团队终态同步" }, limits).task;
        setTask(current);
      }
      if (current.status === "needs_revision") {
        current = { ...current, status: transition(current, "reassign"), updatedAt: nowIso() };
        setTask(current);
        current = applyDecision(current, { role: current.role, action: "start", summary: "团队终态同步" }, limits).task;
        setTask(current);
      }
      if (current.status === "running") {
        current = applyDecision(current, { role: current.role, action: "submit", summary: "团队终态同步" }, limits).task;
        setTask(current);
      }
      if (current.status === "awaiting_review") {
        if (verdict === "approved") {
          current = applyDecision(current, { role: current.role, action: "approve", summary: "团队质量门结论同步" }, limits).task;
        } else {
          current = { ...current, status: transition(current, "invalidate"), updatedAt: nowIso() };
        }
        current = {
          ...current,
          result: JSON.stringify({ verdict, taskResult: current.result ?? null }),
          updatedAt: nowIso(),
        };
        setTask(current);
      } else if (current.status !== verdict) {
        throw new StateMachineError(current.id, current.status, verdict === "approved" ? "approve" : "invalidate");
      }
      addAttempt({
        id: shortId("att"),
        teamId,
        taskId: current.id,
        role: current.role,
        action: `finalize:${verdict}`,
        parentHash: lastAttemptId(),
        summary: `团队结论同步为 ${verdict}`,
        createdAt: nowIso(),
      });
      return current;
    };

    for (const role of ["explorer", "worker", "validator"] as const) {
      finalizeTask(byRole(role));
    }

    const finalTasks = this.store.readTasks().filter((t) => t.teamId === teamId);
    const tasksConverged = finalTasks.length === 3 && finalTasks.every((t) => t.status === "approved");
    updateAlignment(experiment, feedbackHistory.length, { tasksConverged }, verdict === "invalidated");

    // ---- 6) 卸载按需挂载的能力（回滚语义） ----
    for (const name of ["experiment-runner", "checkers", "kb-engine"]) {
      if (this.registry.isMounted(name)) await this.registry.unmount(name);
    }

    // ---- 7) 团队收敛并落库 ----
    const finalTeam = converge(team, verdict, nowIso());
    this.replaceTeam(finalTeam);

    // ---- 8) 记录 outcome → digest → lessons ----
    const evolution = new Evolution(this.store);
    const outcomeId = shortId("out");
    evolution.recordOutcome({
      id: outcomeId,
      teamId,
      goal: team.goal,
      verdict,
      score: finalScore,
      summary:
        `蜂群闭环结论：${verdict === "approved" ? "质量门通过" : "质量门未通过"}` +
        `（合成实验 AUC ${experiment.metrics.auc.toFixed(2)}；决策来源 ${decisionSource}）`,
      alignment,
      createdAt: nowIso(),
    });
    const digest = evolution.digest();
    const lessons = evolution.lessons();

    // 自省沉淀：把本次闭环结果提炼为跨任务经验（校验 + 去重后落库）
    const experienceStore = new ExperienceStore(this.store);
    const exp = experienceStore.recordFromRun({
      goal: team.goal,
      teamId,
      outcomeId,
      verdict,
      score: finalScore,
      summary:
        `蜂群闭环结论：${verdict === "approved" ? "质量门通过" : "质量门未通过"}` +
        `（合成实验 AUC ${experiment.metrics.auc.toFixed(2)}；决策来源 ${decisionSource}）`,
      experimentId: experiment.id,
      tags: verdict === "approved" ? ["approved", "harness"] : ["invalidated", "harness"],
    });

    alignment = evaluateIntentFit(
      intent,
      {
        gatesPass: experiment.gates.pass,
        experimentValid: isExperimentValid(experiment),
        tasksConverged: verdict === "approved",
        experienceRecorded: exp !== null,
        details: {
          "gates.pass": `gates.pass=${experiment.gates.pass}`,
          "experiment.valid": `predictions=${experiment.predictions}`,
          "tasks.converged": `approved=${verdict === "approved"}`,
          "experience.recorded": `experience=${exp?.id ?? "none"}`,
        },
      },
      { round: feedbackHistory.length, hardLimitReached: verdict === "invalidated" },
    );

    this.scheduler.publish(SwarmScheduler.EVENTS.OUTCOME_RECORDED, {
      teamId,
      verdict,
      experienceId: exp?.id,
    });

    // ---- 9) 组装 TeamRunSummary ----
    return {
      team: finalTeam,
      verdict,
      score: finalScore,
      tasks: this.store.readTasks().filter((t) => t.teamId === teamId),
      attempts: this.store.readAttempts().filter((a) => a.teamId === teamId),
      experiment: {
        id: experiment.id,
        metrics: experiment.metrics,
        gates: experiment.gates,
        predictions: experiment.predictions,
      },
      digest,
      lessons,
      goalMode,
      feedbackCount: feedbackHistory.length,
      alignment,
    };
  }

  /** 运行时状态快照。 */
  async status(): Promise<{
    teams: Team[];
    tasks: Task[];
    attempts: Attempt[];
    digest: Digest | null;
    lessons: string[];
    recentEvents: string[];
  }> {
    return {
      teams: this.store.readTeams(),
      tasks: this.store.readTasks(),
      attempts: this.store.readAttempts(),
      digest: this.store.readDigest(),
      lessons: this.store.readLessons(),
      recentEvents: this.scheduler.recent(),
    };
  }

  /** 读取真实存档及其完整性结果。 */
  async archive(): Promise<SwarmArchive> {
    return this.store.readArchive({ knowledgeDir: this.cfg.knowledgeDir });
  }

  /** 黑板快照（知识侧 + 状态侧）。 */
  async blackboard(): Promise<BlackboardSnapshot> {
    return gatherBlackboard({ store: this.store });
  }

  /** 跨任务经验快照（自省沉淀 + 检索复用）。 */
  async experiences(): Promise<Experience[]> {
    return new ExperienceStore(this.store).list();
  }

  /** 进化记忆快照。 */
  async evolution(): Promise<{ outcomes: Outcome[]; digest: Digest; lessons: string[] }> {
    return new Evolution(this.store).readAll();
  }

  /** 能力/状态机/事件元信息（供 RPC 展示）。 */
  capabilities(): {
    roles: Role[];
    statuses: TaskStatus[];
    transitions: typeof TRANSITION_MATRIX;
    events: typeof SwarmScheduler.EVENTS;
  } {
    return {
      roles: ["explorer", "worker", "validator"],
      statuses: ALL_TASK_STATUSES,
      transitions: TRANSITION_MATRIX,
      events: SwarmScheduler.EVENTS,
    };
  }

  private async mountIfNot(name: string): Promise<void> {
    if (this.registry.isMounted(name)) return;
    await this.registry.mount(name, this.ctx);
  }

  private replaceTeam(team: Team): void {
    this.store.upsertTeam(team);
  }
}
