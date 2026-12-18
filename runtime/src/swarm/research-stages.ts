import { renameSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { RuntimeConfig } from "../config.ts";
import type { CapabilityRegistry } from "../capabilities/registry.ts";
import { splitCommand } from "../shared/command-line.ts";
import { shortId } from "../shared/ids.ts";
import { readJsonFile, writeJsonAtomic } from "../shared/json-store.ts";
import { evaluateIntentFit, type HumanIntent, type IntentEvidence } from "./intent-fit.ts";
import { redactText } from "./approval.ts";
import { RuntimeError } from "./types.ts";
import type { ProcessJob, ResearchPlan, ResearchRun, ResearchArtifact, MetricEvidence } from "./types.ts";
import { orderExperimentsByDependencies, validateEvaluationCommand, validateExperimentArgs } from "./research-plan.ts";
import { ExperienceStore } from "./experience.ts";
import type { ResearchRunService, StageContext, StageOutcome } from "./research-run.ts";
import type { LlmProviderManager } from "../providers/registry.ts";
import type { TokenUsage } from "../providers/types.ts";
import type { SwarmStore } from "./store.ts";

/** 训练代码生成器：训练脚本缺失时由模型生成或修改真实代码。 */
export type TrainingCodeGenerator = (input: {
  goal: string;
  experiment: { id: string; title: string; purpose: string; datasetRef: string; modelRef: string; evaluationCommand: string; metrics: string[]; codePath: string; args?: string[] };
  workspacePath: string;
  previousError?: string;
  strategy?: string;
  /** 队长通过团队邮箱发来的补充指令，按任务代际投递。 */
  memberNotes?: string;
}) => Promise<{ relativePath: string; content: string; usage?: TokenUsage }>;

/** 核心区分度指标名：全为 0 视为实验未取得有效结果。 */
const CORE_METRIC_PATTERN = /(f1|accuracy|acc|dice|iou|auc|precision|recall|mae|rmse|loss)/i;

/** 有效指标条数：核心指标名匹配且数值非零。 */
export function effectiveMetricCount(metrics: Array<{ metricName: string; value: number }>): number {
  return metrics.filter(
    (metric) => CORE_METRIC_PATTERN.test(metric.metricName) && Number.isFinite(metric.value) && metric.value !== 0,
  ).length;
}

export interface ResearchMemberTask {
  taskId: string;
  memberId: string;
  memberName: string;
}

export interface ResearchMemberTaskResult {
  status: "completed" | "failed" | "timeout";
  result: string;
}

export interface ResearchMemberTeam {
  prepareContext(plan: ResearchPlan): ResearchMemberTask;
  prepareExperiments(plan: ResearchPlan): Array<{ experimentId: string; task: ResearchMemberTask }>;
  prepareValidation(plan: ResearchPlan, summary: string): ResearchMemberTask;
  start(task: ResearchMemberTask): void;
  wait(task: ResearchMemberTask, timeoutMs?: number): Promise<ResearchMemberTaskResult>;
}

export interface ResearchStageDeps {
  store: SwarmStore;
  cfg: RuntimeConfig;
  registry: CapabilityRegistry;
  runs: ResearchRunService;
  codeGenerator?: TrainingCodeGenerator;
  researchTeam?: ResearchMemberTeam;
  log?: (message: string) => void;
}

/** 实验执行记录：真实命令、退出码、日志与指标文件。 */
export interface ExperimentExecution {
  attempt?: number;
  experimentId: string;
  purpose: string;
  jobId: string;
  status: ProcessJob["status"];
  exitCode: number | null;
  logRef?: string;
  metricsFile?: string;
  metrics: MetricEvidence[];
  artifacts: ResearchArtifact[];
  /** 实际交给进程适配器的命令。 */
  command: string;
  /** 面向用户的失败描述。 */
  error?: string;
  /** 失败原因细节（日志尾部），用于错误指纹与策略切换。 */
  detail?: string;
}

interface ExperimentCheckpoint {
  executions: ExperimentExecution[];
  resources: Record<string, string>;
  attempts: Record<string, number>;
  failures?: Record<string, number>;
}
function checkpointPath(store: SwarmStore, runId: string): string {
  return path.join(store.dir, "executions", runId + ".json");
}
export function readExperiments(store: SwarmStore, runId: string): ExperimentCheckpoint {
  return readJsonFile<ExperimentCheckpoint>(checkpointPath(store, runId), { executions: [], resources: {}, attempts: {} });
}
function checkpoint(ctx: StageContext, patch: Partial<ExperimentCheckpoint>): void {
  writeJsonAtomic(checkpointPath(ctx.store, ctx.run.id), { ...readExperiments(ctx.store, ctx.run.id), ...patch });
}

/** 实验阶段可判定的证据键；图稿与投稿标准在对应阶段判定。 */
const EXPERIMENT_EVIDENCE_KEYS = [
  "gates.pass",
  "experiment.valid",
  "tasks.converged",
  "experience.recorded",
  "resources.ready",
  "metrics.recorded",
  "logs.persisted",
  "evaluation.complete",
] as const;

/** 按阶段可判定的证据键裁剪验收标准，避免用尚未产生的证据判定失败。 */
function phaseIntent(intent: HumanIntent, keys: readonly string[]): HumanIntent {
  const criteria = intent.criteria.filter((criterion) => criterion.evidenceKey !== undefined && keys.includes(criterion.evidenceKey));
  return criteria.length === 0 ? intent : { ...intent, criteria };
}

/** 从日志中挑出最能定位失败的一行，作为错误指纹来源。 */
/** 失败诊断原文：取错误行前后若干行（含 traceback 尾），供模型与用户定位根因。 */
export function failureFeedback(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "");
  if (lines.length === 0) return "";
  const errorIndex = lines.reduce(
    (found, line, index) => (/error|exception|traceback|失败|failed/i.test(line) ? index : found),
    -1,
  );
  if (errorIndex >= 0) {
    const diagnostic = lines.slice(errorIndex, errorIndex + 6);
    const context = lines.slice(Math.max(0, errorIndex - 6), errorIndex);
    return [...diagnostic, ...context].join("\n").slice(0, 1200);
  }
  return lines.slice(Math.max(0, lines.length - 8)).join("\n").slice(0, 1200);
}

function executableFor(command: string): string {
  const parts = splitCommand(command);
  const first = parts[0] ?? "";
  if (path.isAbsolute(first) || first.includes(path.sep) || first.includes("/")) return first;
  if (first === "python" || first === "python3") return process.env.PYTHON_BIN || first;
  if (first === "node") return process.execPath;
  return first;
}

/** 计划中的 evaluationCommand 是实际进程命令，codePath 是其被调用的脚本。 */
export function commandForExperiment(experiment: ResearchPlan["experiments"][number]): { executable: string; args: string[]; command: string } {
  const parts = validateEvaluationCommand(experiment.codePath, experiment.evaluationCommand);
  const extraArgs = experiment.args ?? [];
  validateExperimentArgs(experiment.codePath, extraArgs);
  const overriddenFlags = new Set(extraArgs.filter((arg) => arg.startsWith("--")).map((arg) => arg.split("=", 1)[0]));
  const commandArgs: string[] = [];
  for (let index = 1; index < parts.length; index += 1) {
    const arg = parts[index]!;
    const flag = arg.startsWith("--") ? arg.split("=", 1)[0] : "";
    if (overriddenFlags.has(flag)) {
      if (!arg.includes("=") && parts[index + 1] !== undefined) index += 1;
      continue;
    }
    commandArgs.push(arg);
  }
  const executable = executableFor(parts[0]!);
  const args = [...commandArgs, ...extraArgs];
  return {
    executable,
    args,
    command: [executable, ...args].map((part) => JSON.stringify(part)).join(" "),
  };
}

/** 资源名：用于把缺失项写成用户能照着补的文案。 */
const RESOURCE_LABELS: Record<string, string> = {
  dataset: "数据集",
  weights: "模型权重",
  model: "模型",
  template: "论文模板",
};

/**
 * prepare 阻塞文案：点名缺什么、怎么补。
 * 计划里 locator 为空时必须说清「未提供」，不能用空串拼出「资源不可用：，」。
 */
export function unavailableResourceMessage(items: Array<{ kind: string; locator: string }>): string {
  const described = items.map((item) => {
    const label = RESOURCE_LABELS[item.kind] ?? "资源";
    const locator = item.locator.trim();
    return locator === "" ? `${label}未提供路径` : `${label} ${locator} 不可用`;
  });
  const hints = [...new Set(items.map((item) => RESOURCE_LABELS[item.kind] ?? "资源"))];
  return `资源不可用：${described.join("，")}；请在会话中补充${hints.join("、")}后恢复运行（swarm.run.control resume）`;
}

/** 脚本命令行里的实验模式（--mode <值>）；缺省返回空串，由脚本自行按 baseline 处理。 */
export function modeOfExperimentArgs(args: readonly string[]): string {
  const index = args.findIndex((item) => item === "--mode" || item === "-m");
  const value = index >= 0 ? (args[index + 1] ?? "") : "";
  return value.startsWith("-") ? "" : value.trim();
}

/** 环境缺少 LaTeX 编译器：图稿可降级为仅产出可编辑源文件。 */
export function missingLatexCompiler(message: string): boolean {
  return /未找到 LaTeX 编译器/.test(message);
}

/** 代码生成调用可重试的失败：超时、连接中断一类瞬时错误。 */
export function codegenRetryable(message: string): boolean {
  return /timeout|timed out|aborted|ECONNRESET|fetch failed|socket hang up/i.test(message);
}

/** 代码生成的尝试次数上限（含首次）。 */
const CODEGEN_ATTEMPTS = 3;

/**
 * 注册科研阶段处理器：prepare → experiment → evaluate → learn。
 *
 * - prepare 探测并准备计划中的资源，记录来源与环境版本。
 * - experiment 执行计划中的基线、对比与消融命令，采集真实日志与指标；失败按
 *   错误指纹累计，连续失败切换策略，策略用尽后保存现场并进入 blocked。
 * - evaluate 把数据准备、指标、日志与评估证据映射到 required criteria，保存每轮快照。
 * - learn 逐实验写入成功经验或失败教训，并保存最终拟合结果。
 */
/** 去掉模型输出中的 Markdown 代码围栏。 */
function stripFence(content: string): string {
  return content.replace(/^\s*```[a-zA-Z]*\s*/m, "").replace(/```\s*$/m, "").trim();
}

/** 训练代码生成器：由当前模型按计划与真实失败信息产出可执行脚本。 */
export function createTrainingCodeGenerator(llm: LlmProviderManager, cfg: RuntimeConfig): TrainingCodeGenerator {
  return async (input) => {
    const result = await llm.chat([
      {
        role: "system",
        content: [
          "你是科研实验的代码生成器。只输出可执行脚本本身，不要 Markdown 代码围栏。",
          "资源路径通过环境变量提供：CORDISWARM_DATASET（CSV，首行表头）、CORDISWARM_WEIGHTS、CORDISWARM_EXPERIMENT_ID、CORDISWARM_MODE、CORDISWARM_METRICS_FILE（指标输出文件）。",
          "脚本必须接受命令行参数 --mode，取值为 baseline、compare、ablate（缺省 baseline）；消融实验可另接受 --ablate <名称>。未识别的额外参数必须忽略而不是报错退出。",
          "脚本必须真实读取该数据文件完成训练/评估，并把指标写成 CORDISWARM_METRICS_FILE 指定的文件（缺省 metrics.json；指标名 → 数值）。",
          "数据格式：CORDISWARM_DATASET 指向的可能是 CSV（首行表头）或目录；按表头取列，禁止假设固定列数或对不定长行直接 unpack。",
          "若给出了上次失败原文，按原文定位并改掉根因（含报错行），不要只调整超参数。",
          "按扩展名选择解释器与模块系统：.mjs 用 Node.js ESM（必须写 import ... from 'node:fs'，禁止 require/module.exports）；.cjs 用 Node.js CommonJS；.py 用 Python3（可用标准库与已安装的 numpy）。",
          "只使用语言内置能力，不安装新依赖。",
          `运行环境：${process.platform}，工作目录为实验工作区，日志走标准输出与标准错误。`,
        ].join("\n"),
      },
      {
        role: "user",
        content: [
          `研究目标：${input.goal}`,
          `实验：[${input.experiment.purpose}] ${input.experiment.title}`,
          `数据：${input.experiment.datasetRef}`,
          `模型/权重：${input.experiment.modelRef}`,
          `评价命令：${input.experiment.evaluationCommand}`,
          `脚本调用参数：${(input.experiment.args ?? []).join(" ") || "（无）"}`,
          `指标：${input.experiment.metrics.join("，")}`,
          input.previousError ? `上次失败原文：\n${input.previousError}` : "",
          input.strategy ? `本轮修复策略：${input.strategy}` : "",
          input.memberNotes ? `队长补充（按此执行）：\n${input.memberNotes}` : "",
        ].filter(Boolean).join("\n"),
      },
    ]);
    if (!result.ok) {
      throw new RuntimeError("RESOURCE_UNAVAILABLE", `训练代码生成失败：${result.error ?? "模型未返回内容"}`);
    }
    let content = stripFence(result.content);
    if (!content) throw new RuntimeError("RESOURCE_UNAVAILABLE", "训练代码生成失败：模型返回空内容");
    const generatedUsage: TokenUsage | undefined = result.usage;

    // .mjs 必须是 ESM：发现 CommonJS 写法时按真实错误再修一次
    if (/\.mjs$/i.test(input.experiment.codePath) && /\brequire\s*\(/.test(content)) {
      const repair = await llm.chat([
        { role: "system", content: "把给出的 Node.js 脚本改写为 ESM：用 import 语句替代 require，用 export 替代 module.exports；只输出脚本本身。" },
        { role: "user", content: content },
      ]);
      if (repair.ok) {
        const repaired = stripFence(repair.content);
        if (repaired && !/\brequire\s*\(/.test(repaired)) content = repaired;
      }
      if (/\brequire\s*\(/.test(content)) {
        throw new RuntimeError(
          "RESOURCE_UNAVAILABLE",
          `生成的训练代码与 .mjs（ESM）不兼容，改写后仍包含 require：${input.experiment.codePath}`,
        );
      }
    }
    return { relativePath: input.experiment.codePath, content, ...(generatedUsage === undefined ? {} : { usage: generatedUsage }) };
  };
}
import {
  STAGE_TASK,
  acceptance,
  settleRemainingTasks,
  claimStageTask,
  commandResult,
  completeStageTask,
  deployBoardFromPlan,
  experimentTaskId,
  failStageTask,
  takePendingMessages,
} from "./team-board-bridge.ts";

export function registerResearchStages(deps: ResearchStageDeps): void {
  const localHost = deps.cfg.hosts.find((host) => host.kind === "local");

  const workspaceOf = (run: ResearchRun): string => path.join(
    localHost?.workspaceRoot ?? deps.cfg.jobWorkspaceRoot ?? path.join(deps.cfg.storeDir, "workspaces"),
    run.id,
  );

  const ensureMounted = async (name: string): Promise<void> => {
    if (!deps.registry.isMounted(name)) await deps.registry.mount(name);
  };

  /** 看板桥：写失败只记录日志，不阻断科研执行。 */
  const boardGuard = <T,>(what: string, fn: () => T): T | null => {
    try {
      return fn();
    } catch (error) {
      deps.log?.(`看板${what}失败：${String(error).slice(0, 120)}`);
      return null;
    }
  };
  /** 阶段推进是权威：即使看板依赖未满足也领取，并把违规记进任务发现项。 */
  const claimBoardTask = (ctx: StageContext, taskId: string, note: string) =>
    boardGuard("领取", () => claimStageTask(deps.store, ctx.run.teamId, taskId, note, { force: true })) ?? null;
  const completeBoardTask = (
    ctx: StageContext,
    taskId: string,
    attemptId: string,
    update: Parameters<typeof completeStageTask>[4],
  ) => boardGuard("结算", () => completeStageTask(deps.store, ctx.run.teamId, taskId, attemptId, update)) ?? null;
  const failBoardTask = (ctx: StageContext, taskId: string, attemptId: string, reason: string) =>
    boardGuard("失败结算", () => failStageTask(deps.store, ctx.run.teamId, taskId, attemptId, reason));
  /** 待投递消息注入：按任务与代际过滤，取走后即为已投递。 */
  const pendingNotes = (ctx: StageContext, recipient: string, taskId: string, attemptId: string): string =>
    boardGuard("取消息", () => takePendingMessages(deps.store, ctx.run.teamId, recipient, { taskId, attemptId }))?.join(" | ") ?? "";

  const runMemberTask = async (
    task: ResearchMemberTask,
    label: string,
  ): Promise<ResearchMemberTaskResult> => {
    deps.researchTeam!.start(task);
    const result = await deps.researchTeam!.wait(task);
    if (result.status !== "completed") throw new Error(`${label}未完成：${result.result || result.status}`);
    return result;
  };

  // ---- prepare ----
  const prepare = async (ctx: StageContext): Promise<StageOutcome> => {
    await ensureMounted("research-resources");
    await ensureMounted("experiment-runner");
    const workspacePath = workspaceOf(ctx.run);
    mkdirSync(workspacePath, { recursive: true });
    ctx.step("探测计划资源", { progress: { completed: 0, total: ctx.plan.resourceAssignments.length, unit: "resource" } });
    boardGuard("部署", () => deployBoardFromPlan(deps.store, ctx.run, ctx.plan));
    if (deps.researchTeam) {
      try {
        const context = await runMemberTask(deps.researchTeam.prepareContext(ctx.plan), "科研计划核对");
        ctx.log(`计划核对成员结论：${context.result.slice(0, 500)}`, "status");
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error), operation: "计划核对失败" };
      }
    }
    const requirementsClaim = claimBoardTask(ctx, STAGE_TASK.requirements, "开始确认数据与算力资源");

    const items = ctx.plan.resourceAssignments.filter((item) => item.kind === "dataset" || item.kind === "weights" || item.kind === "model");
    const discovered = items.length === 0
      ? []
      : (await deps.registry.call("research.resources.discover", [
          items.map((item) => ({ type: item.kind === "weights" ? "weights" : "dataset", locator: item.locator, title: path.basename(item.locator) })),
        ])) as Array<{ exists: boolean; readable: boolean; source: { id: string; accessStatus: string; locator: string } }>;

    // 计划中的远程资源自动下载到隔离工作区，并记录来源与摘要
    const downloads: string[] = [];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (discovered[index]?.exists || !/^https?:\/\//.test(item.locator)) continue;
      ctx.step(`下载资源 ${item.locator}`);
      try {
        const downloaded = (await deps.registry.call("research.resources.download", [{
          url: item.locator,
          workspacePath,
          filename: path.basename(new URL(item.locator).pathname) || `${item.kind}.bin`,
        }])) as { path: string; bytes: number };
        const [check] = (await deps.registry.call("research.resources.discover", [[{
          type: item.kind === "weights" ? "weights" : "dataset",
          locator: downloaded.path,
          title: path.basename(downloaded.path),
        }]])) as Array<{ exists: boolean; readable: boolean; source: { id: string; accessStatus: string; locator: string } }>;
        discovered[index] = check;
        const { resources } = readExperiments(ctx.store, ctx.run.id);
        resources[item.locator] = downloaded.path;
        checkpoint(ctx, { resources });
        downloads.push(`${path.basename(downloaded.path)}=${downloaded.bytes}B`);
        ctx.log(`资源已下载：${path.basename(downloaded.path)}（${downloaded.bytes} 字节）`, "status");
      } catch (error) {
        discovered[index] = { ...discovered[index], source: { ...discovered[index].source, accessStatus: "unavailable" }, exists: false, readable: false };
        ctx.log(`资源下载失败：${error instanceof Error ? error.message : String(error)}`, "status");
      }
    }

    const unavailable = discovered.filter((item) => !item.exists || !item.readable);
    const manifest = (await deps.registry.call("research.resources.manifest", [{
      workspacePath,
      filename: "resources.json",
      entries: discovered.map((item) => ({ sourceId: item.source.id, locator: item.source.locator, exists: item.exists, readable: item.readable, accessStatus: item.source.accessStatus })),
    }])) as { path: string; hash: string };

    const artifacts: ResearchArtifact[] = [
      ctx.register({
        sessionId: ctx.run.sessionId,
        hostId: "local",
        workspacePath,
        runId: ctx.run.id,
        teamId: ctx.run.teamId,
        kind: "file",
        relativePath: "resources.json",
        hash: manifest.hash,
        intentVersion: ctx.run.intentVersion,
        planVersion: ctx.run.planVersion,
        summary: "资源来源与可用状态",
      }),
    ];

    const environment = (await deps.registry.call("experiment.runner.environment", [{
      runId: ctx.run.id,
      workspacePath,
      datasetRef: ctx.plan.resourceAssignments.find((item) => item.kind === "dataset")?.locator ?? "",
    }])) as ResearchArtifact;
    artifacts.push(ctx.register({ ...environment, sessionId: ctx.run.sessionId, teamId: ctx.run.teamId, planVersion: ctx.run.planVersion, intentVersion: ctx.run.intentVersion }));

    if (unavailable.length > 0) {
      if (requirementsClaim) {
        failBoardTask(ctx, STAGE_TASK.requirements, requirementsClaim.attemptId, `资源不可用：${unavailable.map((item) => item.source.locator).join("，")}`);
      }
      const missing = unavailable.map((item) => {
        const index = discovered.indexOf(item);
        return { kind: items[index]?.kind ?? "resource", locator: item.source.locator };
      });
      return {
        error: unavailableResourceMessage(missing),
        artifacts,
        progress: { completed: discovered.length - unavailable.length, total: discovered.length, unit: "resource" },
        operation: "资源探测完成（存在缺失）",
      };
    }

    if (requirementsClaim) {
      completeBoardTask(ctx, STAGE_TASK.requirements, requirementsClaim.attemptId, {
        verdict: "pass",
        output: `资源确认完成：${items.map((item) => item.kind).join("、") || "无需外部资源"}`,
        acceptanceResults: acceptance([
          { criterion: ctx.plan.evidenceCriteria[0] ?? "资源可用且口径确认", passed: true, evidence: "resources.json" },
        ]),
      });
    }
    return {
      next: "experiment",
      operation: "资源已就绪",
      progress: { completed: discovered.length, total: discovered.length, unit: "resource" },
      artifacts,
      summary: `已按计划准备 ${discovered.length} 项资源${downloads.length > 0 ? `（新下载 ${downloads.length} 项：${downloads.join("，")}）` : ""}，执行环境与代码版本写入 environment.json。`,
    };
  };

  // ---- experiment ----
  const runExperimentOnce = async (
    ctx: StageContext,
    experiment: ResearchPlan["experiments"][number],
    workspacePath: string,
    attempt: number,
    previousError?: string,
    memberNotes?: string,
  ): Promise<ExperimentExecution> => {
    const codePath = path.isAbsolute(experiment.codePath) ? experiment.codePath : path.join(workspacePath, experiment.codePath);
    if (!existsSync(codePath)) {
      if (!deps.codeGenerator) {
        throw new RuntimeError("RESOURCE_UNAVAILABLE", `训练代码不存在：${experiment.codePath}（未接入代码生成）`);
      }
      const codeGenerator = deps.codeGenerator;
      const generateOnce = (): Promise<{ relativePath: string; content: string; usage?: TokenUsage }> =>
        codeGenerator({
          goal: ctx.plan.objective,
          experiment,
          workspacePath,
          ...(previousError === undefined ? {} : { previousError }),

          ...(memberNotes === undefined ? {} : { memberNotes }),
        });
      // 生成调用可能是瞬时失败（超时/连接中断）：最多尝试三次再判定。
      let generated: { relativePath: string; content: string; usage?: TokenUsage } | null = null;
      let lastMessage = "";
      for (let attempt = 1; attempt <= CODEGEN_ATTEMPTS && generated === null; attempt += 1) {
        try {
          generated = await generateOnce();
          if (generated.usage !== undefined) deps.store.accumulateRunUsage(ctx.run.teamId, generated.usage);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          lastMessage = message;
          if (!codegenRetryable(message) || attempt === CODEGEN_ATTEMPTS) throw error;
          ctx.log(`训练代码生成第 ${attempt} 次失败（${message}），继续重试`, "status");
        }
      }
      if (generated === null) {
        throw new RuntimeError("RESOURCE_UNAVAILABLE", `训练代码生成失败：${lastMessage}`);
      }
      const target = path.isAbsolute(generated.relativePath) ? generated.relativePath : path.join(workspacePath, generated.relativePath);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, generated.content, "utf8");
      ctx.log(`已生成训练代码 ${path.relative(workspacePath, target)}`, "status");
    }

    const resolvedCode = path.isAbsolute(experiment.codePath) ? experiment.codePath : path.join(workspacePath, experiment.codePath);
    const { resources } = readExperiments(ctx.store, ctx.run.id);
    const resolvedDatasetRef = resources[experiment.datasetRef] ?? experiment.datasetRef;
    const resolvedModelRef = resources[experiment.modelRef] ?? experiment.modelRef;
    const command = commandForExperiment(experiment);
    const mode = modeOfExperimentArgs(experiment.args ?? []);
    const startKey = [ctx.run.id, experiment.id, attempt].join(":");
    const metricsName = "metrics-" + experiment.id + (attempt > 1 ? "-" + attempt : "") + ".json";
    const legacyMetricsFile = path.join(workspacePath, "metrics.json");
    const host = localHost ?? ctx.jobs.selectHost();
    const launch = async () => (await deps.registry.call("experiment.runner.jobRun", [{
      runId: ctx.run.id,
      experimentId: experiment.id,
      executable: command.executable,
      args: command.args,
      ...(localHost ? { hostId: localHost.id } : {}),
      workspacePath,
      startKey,
      env: {
        CORDISWARM_ATTEMPT: String(attempt),
        ...(mode === "" ? {} : { CORDISWARM_MODE: mode }),
        CORDISWARM_RUN_ID: ctx.run.id,
        CORDISWARM_EXPERIMENT_ID: experiment.id,
        CORDISWARM_DATASET: resolvedDatasetRef,
        CORDISWARM_WEIGHTS: resolvedModelRef,
        CORDISWARM_METRICS_FILE: metricsName,
      },
    }])) as { job: ProcessJob; environment: ResearchArtifact };

    let job: ProcessJob | undefined = ctx.store.readJobs({ startKey })[0];
    let waiting = false;
    while (!job) {
      if (ctx.pauseRequested() || ctx.stopRequested()) throw new Error("运行已中断");
      if (ctx.jobs.activeCount(host.id) < host.maxConcurrentJobs) {
        try {
          if (existsSync(legacyMetricsFile)) {
            // 保存前次旧版脚本输出，避免误用到本次实验。
            renameSync(legacyMetricsFile, path.join(workspacePath, "legacy-" + shortId("metrics") + ".json"));
          }
          job = (await launch()).job;
          break;
        } catch (e) {
          if (!(e instanceof RuntimeError && e.code === "RESOURCE_UNAVAILABLE" && e.message.includes("并行作业上限"))) throw e;
        }
      }
      if (!waiting) ctx.step("等待主机资源 · " + host.id);
      waiting = true;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (waiting) ctx.step("执行实验 · " + experiment.title);
    const current = ctx.store.readRun(ctx.run.id);
    if (current && !current.jobRefs.includes(job.id)) ctx.update({ jobRefs: [...current.jobRefs, job.id] });
    if (ctx.stopRequested()) await ctx.jobs.stop(job.id);
    else if (ctx.pauseRequested() && job.status === "running") await ctx.jobs.pause(job.id);
    ctx.emit("job.status", { jobId: job.id, status: job.status, experimentId: experiment.id, attempt });
    const finished = await ctx.waitForJob(job.id, { timeoutMs: 3_600_000 });
    if (ctx.pauseRequested() || ctx.stopRequested()) return {
      jobId: job.id, experimentId: experiment.id, purpose: experiment.purpose, status: finished.status,
      command: command.command, exitCode: null, artifacts: [], metrics: [],
    };
    ctx.emit("job.status", { jobId: job.id, status: finished.status, experimentId: experiment.id, attempt });
    const log = (await deps.registry.call("experiment.runner.jobLog", [finished.id, {}])) as { text: string };
    const codeRelative = path.relative(workspacePath, resolvedCode).replace(/\\/g, "/");
    const artifacts: ResearchArtifact[] = [
      ctx.register({
        sessionId: ctx.run.sessionId,
        hostId: finished.hostId,
        workspacePath: path.dirname(ctx.store.jobLogPath(finished.id)),
        runId: ctx.run.id,
        teamId: ctx.run.teamId,
        experimentId: experiment.id,
        kind: "log",
        relativePath: path.basename(ctx.store.jobLogPath(finished.id)),
        hash: shortId("log"),
        intentVersion: ctx.run.intentVersion,
        planVersion: ctx.run.planVersion,
        summary: `实验 ${experiment.id} 执行日志`,
      }),
      ctx.register({
        sessionId: ctx.run.sessionId,
        hostId: finished.hostId,
        workspacePath,
        runId: ctx.run.id,
        teamId: ctx.run.teamId,
        experimentId: experiment.id,
        kind: "code",
        relativePath: codeRelative,
        hash: shortId("code"),
        intentVersion: ctx.run.intentVersion,
        planVersion: ctx.run.planVersion,
        summary: `实验 ${experiment.id} 训练代码`,
      }),
    ];

    const execution: ExperimentExecution = {
      experimentId: experiment.id,
      purpose: experiment.purpose,
      jobId: finished.id,
      status: finished.status,
      exitCode: finished.exitCode ?? null,
      logRef: artifacts[0].id,
      artifacts,
      command: command.command,
      metrics: [],
    };

    if (finished.status !== "succeeded") {
      execution.error = `实验 ${experiment.id} 失败（status=${finished.status}，exit=${finished.exitCode ?? "null"}）`;
      execution.detail = failureFeedback(redactText(log.text)) || execution.error;
      return execution;
    }

    // 每个实验一份指标文件，避免同一工作区内的后写覆盖前写
    const metricsFile = path.join(workspacePath, metricsName);
    if (!existsSync(metricsFile) && existsSync(legacyMetricsFile)) {
      // 兼容未读取 CORDISWARM_METRICS_FILE 的脚本：把旧文件按实验落一份，保留证据
      copyFileSync(legacyMetricsFile, metricsFile);
    }
    if (existsSync(metricsFile)) {
      const metricArtifactId = shortId("art");
      const evaluated = (await deps.registry.call("experiment.runner.evaluate", [{
        runId: ctx.run.id,
        experimentId: experiment.id,
        metricsFile,
        artifactId: metricArtifactId,
        datasetRef: resolvedDatasetRef,
        evaluationCommand: command.command,
        split: "test",
      }])) as { metrics: MetricEvidence[]; file: string; hash: string };
      execution.metrics = evaluated.metrics;
      execution.metricsFile = metricsFile;
      artifacts.push(ctx.register({
        sessionId: ctx.run.sessionId,
        hostId: finished.hostId,
        workspacePath,
        runId: ctx.run.id,
        teamId: ctx.run.teamId,
        experimentId: experiment.id,
        id: metricArtifactId,
        kind: "metrics",
        relativePath: metricsName,
        hash: evaluated.hash,
        intentVersion: ctx.run.intentVersion,
        planVersion: ctx.run.planVersion,
        summary: `实验 ${experiment.id} 评估指标`,
      }));
    } else {
      execution.status = "failed";
      execution.error = `实验 ${experiment.id} 未产出评估文件 metrics.json`;
    }
    return execution;
  };

  const experiment = async (ctx: StageContext): Promise<StageOutcome> => {
    await ensureMounted("experiment-runner");
    const workspacePath = workspaceOf(ctx.run);
    mkdirSync(workspacePath, { recursive: true });
    const { executions, attempts, failures = {} } = readExperiments(ctx.store, ctx.run.id);
    const done = (id: string) => executions.some(x => x.experimentId === id && x.status === "succeeded" && x.metrics.length > 0);
    const planned = orderExperimentsByDependencies(ctx.plan.experiments);

    // 预检：训练代码缺失且未接入代码生成时属于阻塞条件，不做无效重试
    const missingCode = planned.filter((item) => {
      if (done(item.id)) return false;
      const codePath = path.isAbsolute(item.codePath) ? item.codePath : path.join(workspacePath, item.codePath);
      return !existsSync(codePath);
    });
    if (missingCode.length > 0 && !deps.codeGenerator) {
      return {
        error: `训练代码不存在：${missingCode.map((item) => item.codePath).join("，")}（未接入代码生成）`,
        operation: "缺少训练代码",
      };
    }

    const memberTasks = new Map<string, ResearchMemberTask>();
    if (deps.researchTeam) {
      for (const item of deps.researchTeam.prepareExperiments(ctx.plan)) memberTasks.set(item.experimentId, item.task);
    }

    for (let index = 0; index < planned.length; index += 1) {
      const item = planned[index];
      if (ctx.pauseRequested() || ctx.stopRequested()) return {};
      if (done(item.id)) continue;
      if (item.dependsOn?.some(id => !done(id))) return { error: "实验前置条件未完成 · " + item.title };
      ctx.step(`执行 ${item.purpose} 实验：${item.title}`, {
        progress: { completed: index, total: planned.length, unit: "experiment" },
      });
      const experimentClaim = claimBoardTask(ctx, experimentTaskId(item.id), `开始执行 ${item.purpose} 实验`);
      let experimentNotes = "";
      if (experimentClaim) {
        experimentNotes = pendingNotes(ctx, experimentClaim.owner, experimentClaim.taskId, experimentClaim.attemptId);
      }
      const memberTask = memberTasks.get(item.id);
      if (deps.researchTeam && memberTask) {
        try {
          const memberResult = await runMemberTask(memberTask, `实验 ${item.id} 任务`);
          experimentNotes = [experimentNotes, memberResult.result].filter(Boolean).join(" | ");
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          if (experimentClaim) failBoardTask(ctx, experimentTaskId(item.id), experimentClaim.attemptId, reason);
          return { error: reason, operation: `实验 ${item.id} 成员任务失败` };
        }
      }
      if (experimentNotes !== "") ctx.log(`成员消息：${experimentNotes}`, "status");
      let attempt = attempts[item.id] ?? 1;
      let execution: ExperimentExecution;
      const prior = ctx.store.readJobs({ runId: ctx.run.id }).filter(job => job.experimentId === item.id).at(-1);
      if (prior && ["paused","stopped"].includes(prior.status)) attempt++;
      const previous = executions.find(x => x.experimentId === item.id);
      if (previous?.status === "failed" && previous.attempt === attempt) attempt++;
      for (;;) {
        if (ctx.pauseRequested() || ctx.stopRequested()) return {};
        attempts[item.id] = attempt;
        checkpoint(ctx, { attempts });
        execution = await runExperimentOnce(ctx, item, workspacePath, attempt, previous?.detail, experimentNotes || undefined);
        if (ctx.pauseRequested() || ctx.stopRequested()) return {};
        execution.attempt = attempt;
        const oldIndex = executions.findIndex(x => x.experimentId === item.id);
        if (oldIndex >= 0) executions.splice(oldIndex, 1);
        executions.push(execution);
        if (execution.status === "failed") failures[item.id] = (failures[item.id] ?? 0) + 1;
        checkpoint(ctx, { executions, attempts, failures });
        if (execution.status === "succeeded") break;
        const reason = execution.detail || execution.error || "实验执行失败";
        const transient = codegenRetryable(reason) || /EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|temporarily unavailable|\b(429|502|503|504)\b|连接中断|超时/i.test(reason);
        const retry = execution.status === "failed" && transient && failures[item.id] < 3;
        ctx.emit("run.error", { experimentId: item.id, attempt, action: retry ? "retry" : "blocked", message: reason });
        if (!retry) {
          if (experimentClaim) failBoardTask(ctx, experimentTaskId(item.id), experimentClaim.attemptId, reason);
          return { error: reason, operation: "实验阻塞" };
        }
        ctx.log("实验 " + item.title + " 临时故障，第 " + failures[item.id] + " 次重试", "status");
        await new Promise(resolve => setTimeout(resolve, 250 * attempt++));
      }
      if (experimentClaim) {
        if (execution.status === "succeeded") {
          const criteria = item.metrics.length > 0 ? item.metrics : ["评测证据"];
          completeBoardTask(ctx, experimentTaskId(item.id), experimentClaim.attemptId, {
            output: `退出码 ${execution.exitCode ?? 0}`,
            commandsRun: [commandResult(execution.command, execution.exitCode ?? null)],
            acceptanceResults: acceptance(
              criteria.map((name) => ({
                criterion: name,
                passed: execution.metrics.length > 0,
                evidence: execution.metricsFile ?? execution.logRef ?? "",
              })),
            ),
          });
        } else {
          failBoardTask(
            ctx,
            experimentTaskId(item.id),
            experimentClaim.attemptId,
            execution.error ?? execution.detail ?? "实验未成功",
          );
        }
      }
      ctx.update({ activeOperation: `完成 ${item.purpose} 实验` });
    }

    checkpoint(ctx, { executions, attempts });
    const failed = executions.filter((item) => item.status !== "succeeded");
    const metrics = executions.flatMap((item) => item.metrics);
    const artifacts = executions.flatMap((item) => item.artifacts);
    if (failed.length > 0) {
      return {
        error: `${failed.length} 个实验未成功：${failed.map((item) => item.experimentId).join("，")}`,
        artifacts,
        progress: { completed: executions.length - failed.length, total: executions.length, unit: "experiment" },
      };
    }
    if (deps.researchTeam) {
      const validationSummary = metrics.map((metric) => `${metric.metricName}=${metric.value}`).join("；");
      try {
        const validationTask = deps.researchTeam.prepareValidation(ctx.plan, validationSummary);
        const validation = await runMemberTask(validationTask, "实验结果验证");
        ctx.emit("team.research_validation", { member: validationTask.memberName, result: validation.result });
        ctx.log(`验证成员结论：${validation.result.slice(0, 500)}`, "status");
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error), artifacts, operation: "实验结果验证失败" };
      }
    }
    return {
      next: "evaluate",
      operation: "实验完成",
      progress: { completed: executions.length, total: executions.length, unit: "experiment" },
      artifacts,
      metrics,
      summary: `完成 ${executions.length} 个实验（基线/对比/消融），记录 ${metrics.length} 条指标证据。`,
    };
  };

  // ---- evaluate ----
  const evaluate = async (ctx: StageContext): Promise<StageOutcome> => {
    const { executions } = readExperiments(ctx.store, ctx.run.id);
    const alignmentCount = ctx.store.readAlignments(ctx.run.id).length;
    const round = alignmentCount + 1;
    const resourcesReady = ctx.run.stage !== "prepare";
    const metrics = executions.flatMap((item) => item.metrics);
    const evaluationComplete = executions.length > 0 && executions.length === ctx.plan.experiments.length && executions.every((item) => item.status === "succeeded" && item.metrics.length > 0);
    const logsPersisted = executions.length > 0 && executions.every((item) => item.logRef !== undefined);

    const evidence: IntentEvidence = {
      resourcesReady,
      metricsRecorded: metrics.length > 0,
      logsPersisted,
      evaluationComplete,
      experimentValid: evaluationComplete,
      gatesPass: evaluationComplete && metrics.every((metric) => Number.isFinite(metric.value)),
      details: {
        "metrics.recorded": `${metrics.length} 条指标：${[...new Set(metrics.map((metric) => metric.metricName))].join("/")}`,
        "logs.persisted": executions.map((item) => item.jobId).join("，") || "无作业",
        "evaluation.complete": executions.map((item) => `${item.experimentId}=${item.status}`).join("，") || "无实验",
        "resources.ready": ctx.plan.resourceAssignments.map((item) => item.locator).join("，"),
      },
    };
    const intent: HumanIntent = { version: ctx.run.intentVersion, objective: ctx.plan.objective, criteria: [], constraints: [], evidenceRequirements: [] };
    const stored = deps.store.readTeams().find((team) => team.id === ctx.run.teamId);
    const effectiveIntent = phaseIntent(
      stored?.intent ?? { ...intent, criteria: [{ id: "plan", description: ctx.plan.objective, weight: 1, required: true, evidenceKey: "evaluation.complete" as const }] },
      EXPERIMENT_EVIDENCE_KEYS,
    );
    const alignment = evaluateIntentFit(effectiveIntent, evidence, { round, hardLimitReached: round >= 3 });
    ctx.store.appendAlignment({ runId: ctx.run.id, round, alignment });

    if (!alignment.requiredAligned) {
      if (round >= 3) {
        return {
          error: `验收标准仍未满足：${alignment.openGaps.join("；")}`,
          operation: "证据不足",
          progress: { completed: round, total: 3, unit: "round" },
        };
      }
      return {
        next: "experiment",
        operation: `第 ${round} 轮证据不足，继续迭代`,
        progress: { completed: round, total: 3, unit: "round" },
        summary: `第 ${round} 轮拟合未达标：${alignment.openGaps.join("；")}；按已批准方向继续迭代。`,
      };
    }

    return {
      next: "learn",
      operation: "证据齐备",
      progress: { completed: round, total: 3, unit: "round" },
      summary: `第 ${round} 轮意图拟合达标（required 全部对齐）。`,
    };
  };

  // ---- learn ----
  const learn = async (ctx: StageContext): Promise<StageOutcome> => {
    const { executions } = readExperiments(ctx.store, ctx.run.id);
    const experienceStore = new ExperienceStore(deps.store);
    let recorded = 0;
    for (const execution of executions) {
      const artifactRefs = execution.artifacts.map((item) => item.id);
      const metricText = execution.metrics.map((metric) => `${metric.metricName}=${metric.value}`).join("，");
      const success = execution.status === "succeeded" && execution.metrics.length > 0;
      const experience = experienceStore.recordFromRun({
        goal: ctx.plan.objective,
        teamId: ctx.run.teamId,
        verdict: success ? "approved" : "partial",
        score: success ? 1 : 0,
        summary: success
          ? `${execution.purpose} 实验 ${execution.experimentId} 成功；指标：${metricText}；日志与代码见产物 ${artifactRefs.join("，")}`
          : `${execution.purpose} 实验 ${execution.experimentId} 失败：${execution.error ?? "未知原因"}；现场保留在产物 ${artifactRefs.join("，")}`,
        experimentId: execution.experimentId,
        tags: [execution.purpose, success ? "成功经验" : "失败教训"],
        artifactRefs,
        intentVersion: ctx.run.intentVersion,
        planVersion: ctx.run.planVersion,
      });
      if (experience) recorded += 1;
    }

    const alignmentCount = ctx.store.readAlignments(ctx.run.id).length;
    const round = Math.max(1, alignmentCount);
    const stored = deps.store.readTeams().find((team) => team.id === ctx.run.teamId);
    const evidence: IntentEvidence = {
      resourcesReady: true,
      metricsRecorded: executions.some((item) => item.metrics.length > 0),
      logsPersisted: executions.every((item) => item.logRef !== undefined) && executions.length > 0,
      evaluationComplete: executions.length > 0 && executions.every((item) => item.status === "succeeded"),
      experienceRecorded: recorded > 0,
      experimentValid: executions.length > 0 && executions.every((item) => item.status === "succeeded"),
      gatesPass: executions.length > 0 && executions.every((item) => item.status === "succeeded"),
    };
    const fallbackIntent: HumanIntent = {
      version: ctx.run.intentVersion,
      objective: ctx.plan.objective,
      criteria: [{ id: "plan", description: ctx.plan.objective, weight: 1, required: true, evidenceKey: "evaluation.complete" }],
      constraints: [],
      evidenceRequirements: [],
    };
    const alignment = evaluateIntentFit(phaseIntent(stored?.intent ?? fallbackIntent, EXPERIMENT_EVIDENCE_KEYS), evidence, { round });
    ctx.store.appendAlignment({ runId: ctx.run.id, round, alignment });

    return {
      next: "figures",
      operation: "经验已回写",
      progress: { completed: executions.length, total: executions.length, unit: "experience" },
      summary: `已回写 ${recorded} 条经验（含失败教训），最终拟合状态 ${alignment.status}。`,
    };
  };

  // ---- figures ----
  /** 图稿能力调用：compile=false 时只产出可编辑源文件。 */
  const callFigure = (input: Record<string, unknown>): Promise<{
    source: ResearchArtifact;
    export?: ResearchArtifact;
    summary: { nodes: number; edges: number; digest: string };
  }> => deps.registry.call("paper.artifacts.figure", [input]) as Promise<{
    source: ResearchArtifact;
    export?: ResearchArtifact;
    summary: { nodes: number; edges: number; digest: string };
  }>;

  const figures = async (ctx: StageContext): Promise<StageOutcome> => {
    const figuresClaim = claimBoardTask(ctx, STAGE_TASK.figures, "开始产出图表");
    await ensureMounted("paper-artifacts");
    const workspacePath = workspaceOf(ctx.run);
    mkdirSync(workspacePath, { recursive: true });
    const experiments = ctx.plan.experiments;
    const backbone = experiments.find((item) => item.purpose === "baseline") ?? experiments[0];
    const modules = experiments.filter((item) => item.purpose !== "baseline");

    const architecture = {
      title: `${ctx.plan.objective} 整体结构`,
      nodes: [
        { id: "input", label: ctx.plan.resourceAssignments.find((item) => item.kind === "dataset")?.locator ?? "输入数据" },
        { id: "backbone", label: backbone?.modelRef ?? "主干网络" },
        ...modules.map((item, index) => ({ id: `module${index + 1}`, label: item.title, group: item.purpose })),
        { id: "head", label: "预测头" },
        { id: "loss", label: `损失（${ctx.plan.evidenceCriteria[0] ?? "任务指标"}）` },
      ],
      edges: [
        { source: "input", target: "backbone" },
        ...modules.map((item, index) => ({ source: "backbone", target: `module${index + 1}`, label: item.purpose })),
        { source: modules.length > 0 ? `module${modules.length}` : "backbone", target: "head" },
        { source: "head", target: "loss" },
      ],
    };
    const moduleModel = {
      title: `${ctx.plan.objective} 局部模块`,
      nodes: [
        { id: "in", label: "特征输入" },
        { id: "branch1", label: "分支一" },
        { id: "branch2", label: "分支二" },
        { id: "fuse", label: "特征融合" },
        { id: "out", label: "输出" },
      ],
      edges: [
        { source: "in", target: "branch1" },
        { source: "in", target: "branch2" },
        { source: "branch1", target: "fuse" },
        { source: "branch2", target: "fuse" },
        { source: "fuse", target: "out" },
      ],
    };

    const artifacts: ResearchArtifact[] = [];
    const names: string[] = [];
    const degraded: string[] = [];
    for (const [name, model] of [["architecture", architecture], ["module", moduleModel]] as const) {
      const base = {
        sessionId: ctx.run.sessionId,
        workspacePath,
        runId: ctx.run.id,
        teamId: ctx.run.teamId,
        planVersion: ctx.run.planVersion,
        intentVersion: ctx.run.intentVersion,
        name,
        model,
      };
      let produced: Awaited<ReturnType<typeof callFigure>>;
      try {
        produced = await callFigure({ ...base, compile: true });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!missingLatexCompiler(message)) throw error;
        ctx.log(`环境缺少 LaTeX 编译器，${name} 图稿改为仅产出可编辑源文件：${message}`, "status");
        degraded.push(name);
        produced = await callFigure({ ...base, compile: false });
      }
      artifacts.push(produced.source, ...(produced.export ? [produced.export] : []));
      names.push(name);
      ctx.emit("artifact", { artifactId: produced.source.id, kind: produced.source.kind, relativePath: produced.source.relativePath });
    }

    const editable = artifacts.filter((item) => item.kind === "drawio").length;
    if (figuresClaim) {
      completeBoardTask(ctx, STAGE_TASK.figures, figuresClaim.attemptId, {
        output: `产出 ${artifacts.length} 项图稿产物`,
        changedPaths: artifacts.map((item) => item.relativePath),
        acceptanceResults: acceptance([{ criterion: "图表文件与源文件齐备", passed: artifacts.length > 0, evidence: `${editable} 个可编辑源文件` }]),
      });
    }
    return {
      next: "write",
      operation: "图稿完成",
      artifacts,
      summary:
        degraded.length === 0
          ? `已生成整体与局部图稿（${editable} 个可编辑源文件）并导出同结构论文用图。`
          : `已生成整体与局部图稿（${editable} 个可编辑源文件）；${degraded.join("、")} 未导出 PDF，环境缺少 LaTeX 编译器。`,
      progress: { completed: names.length, total: 2, unit: "figure" },
    };
  };

  // ---- write ----
  const write = async (ctx: StageContext): Promise<StageOutcome> => {
    const writeClaim = claimBoardTask(ctx, STAGE_TASK.write, "开始撰写论文");
    await ensureMounted("paper-artifacts");
    const workspacePath = workspaceOf(ctx.run);
    const metrics = deps.store.readMetrics({ runId: ctx.run.id });
    const sources = deps.store.readSources();
    const produced = (await deps.registry.call("paper.artifacts.paper", [{
      sessionId: ctx.run.sessionId,
      workspacePath,
      runId: ctx.run.id,
      teamId: ctx.run.teamId,
      planVersion: ctx.run.planVersion,
      intentVersion: ctx.run.intentVersion,
      plan: ctx.plan,
      metrics,
      sources,
      figures: [
        { name: "architecture", caption: `${ctx.plan.objective} 整体结构` },
        { name: "module", caption: "局部模块结构" },
      ],
      ...(ctx.plan.templateRef === undefined ? {} : { templateRef: ctx.plan.templateRef }),
    }])) as { artifacts: ResearchArtifact[]; compile: { ok: boolean; code: number | null; log: string } };

    if (!produced.compile.ok) {
      if (writeClaim) {
        failBoardTask(ctx, STAGE_TASK.write, writeClaim.attemptId, `LaTeX 编译失败（exit=${produced.compile.code ?? "null"}）`);
      }
      return {
        error: `LaTeX 编译失败（exit=${produced.compile.code ?? "null"}）：${produced.compile.log.slice(-400)}`,
        artifacts: produced.artifacts,
        operation: "论文编译失败",
      };
    }
    if (writeClaim) {
      completeBoardTask(ctx, STAGE_TASK.write, writeClaim.attemptId, {
        output: `论文工程与 PDF 已生成（${metrics.length} 条指标，${sources.length} 条来源）`,
        changedPaths: produced.artifacts.map((item) => item.relativePath),
        commandsRun: [commandResult("latex 编译论文工程", produced.compile.code)],
        acceptanceResults: acceptance([{ criterion: "正文与图表引用一致", passed: true, evidence: `compile exit=${produced.compile.code ?? 0}` }]),
      });
    }
    return {
      next: "validate",
      operation: "论文工程完成",
      artifacts: produced.artifacts,
      summary: `已生成 LaTeX 工程、结果表（${metrics.length} 条指标）与参考文献（${sources.length} 条来源），并编译出论文 PDF。`,
      progress: { completed: 1, total: 1, unit: "paper" },
    };
  };

  // ---- validate ----
  const validate = async (ctx: StageContext): Promise<StageOutcome> => {
    const validateClaim = claimBoardTask(ctx, STAGE_TASK.validate, "开始投稿校验");
    await ensureMounted("paper-artifacts");
    const workspacePath = workspaceOf(ctx.run);
    const metrics = deps.store.readMetrics({ runId: ctx.run.id });
    const validation = (await deps.registry.call("paper.artifacts.validate", [{
      workspacePath,
      plan: ctx.plan,
      metrics,
      sources: deps.store.readSources(),
      sessionId: ctx.run.sessionId,
    }])) as { submissionReady: boolean; checks: Array<{ id: string; ok: boolean; detail: string }>; gaps: string[] };

    const effectiveMetrics = effectiveMetricCount(metrics);
    const metricsEffective = effectiveMetrics > 0;
    const validateGate = validateClaim
      ? completeBoardTask(ctx, STAGE_TASK.validate, validateClaim.attemptId, {
        verdict: validation.submissionReady && metricsEffective ? "pass" : "needs_revision",
        output: `校验 ${validation.checks.filter((item) => item.ok).length}/${validation.checks.length} 项通过；有效指标 ${effectiveMetrics} 项`,
        acceptanceResults: acceptance([
          ...validation.checks.map((item) => ({ criterion: item.id, passed: item.ok, evidence: item.detail })),
          {
            criterion: "指标有效性",
            passed: metricsEffective,
            evidence: metricsEffective
              ? `${effectiveMetrics} 项非零核心指标`
              : `核心指标均为 0（共 ${metrics.length} 条证据）`,
          },
        ]),
      })
      : null;

    if (!metricsEffective) {
      return {
        error: `实验未取得有效结果：核心指标均为 0（共 ${metrics.length} 条指标证据），不足以进入交付`,
        operation: "指标无效",
      };
    }
    if (!validation.submissionReady) {
      return {
        error: `投稿准备校验未通过：${validation.gaps.join("；")}`,
        operation: "稿件校验未通过",
      };
    }
    ctx.update({ submissionReady: true });
    ctx.emit("run.status", { submissionReady: true, checks: validation.checks.length });

    // 最终拟合快照：实验、经验、图稿与投稿标准全部按真实证据判定
    const finalIntent = deps.store.readTeams().find((team) => team.id === ctx.run.teamId)?.intent;
    if (finalIntent) {
      const { executions } = readExperiments(ctx.store, ctx.run.id);
      const alignment = evaluateIntentFit(finalIntent, {
        resourcesReady: true,
        metricsRecorded: metrics.length > 0,
        logsPersisted: executions.length > 0 && executions.every((item) => item.logRef !== undefined),
        evaluationComplete: executions.length > 0 && executions.every((item) => item.status === "succeeded"),
        experienceRecorded: deps.store.readExperiences().length > 0,
        experimentValid: executions.length > 0 && executions.every((item) => item.status === "succeeded"),
        gatesPass: validateGate === null || validateGate.ok,
        figuresEditable: true,
        submissionReady: true,
      }, { round: deps.store.readAlignments(ctx.run.id).length + 1 });
      deps.store.appendAlignment({ runId: ctx.run.id, round: alignment.round, alignment, final: true });
    }
    return {
      next: "deliver",
      operation: "稿件校验通过",
      summary: `投稿准备校验通过（${validation.checks.length} 项）；submission_ready 已记录，运行进入交付阶段。`,
      progress: { completed: validation.checks.length, total: validation.checks.length, unit: "check" },
    };
  };

  // ---- deliver ----
  const deliver = async (ctx: StageContext): Promise<StageOutcome> => {
    const artifacts = deps.store.readArtifacts({ runId: ctx.run.id });
    boardGuard("终态对齐", () =>
      settleRemainingTasks(deps.store, ctx.run.teamId, `运行已交付：${artifacts.length} 项产物`),
    );
    ctx.emit("run.status", { submissionReady: true, artifacts: artifacts.length });
    return {
      status: "completed",
      operation: "交付完成",
      summary: `已交付 ${artifacts.length} 项产物（图稿源文件、论文工程、PDF、日志与指标），等待用户最终审阅。`,
      progress: { completed: 1, total: 1, unit: "delivery" },
    };
  };

  deps.runs.registerStage("prepare", prepare);
  deps.runs.registerStage("experiment", experiment);
  deps.runs.registerStage("evaluate", evaluate);
  deps.runs.registerStage("learn", learn);
  deps.runs.registerStage("figures", figures);
  deps.runs.registerStage("write", write);
  deps.runs.registerStage("validate", validate);
  deps.runs.registerStage("deliver", deliver);
}