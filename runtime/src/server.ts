/** CordiSwarm 运行时 RPC 服务器与 CLI 演示入口。
 *
 * - startServer()：node:http 监听 127.0.0.1，提供 GET /health 与 POST /rpc。
 * - runDemo()：注册并挂载 6 个能力，跑 validate + recipe-search 打印结果后卸载退出。
 * - 直运行：`node src/server.ts`（服务）/ `node src/server.ts demo`（演示）
 *   / `node src/server.ts e2e`（闭环）/ `node src/server.ts run`（单次运行报告）
 *   / `node src/server.ts bench`（基准报告）/ `node src/server.ts audit`（独立审计）
 *   / `node src/server.ts chaos`（混沌矩阵）/ `node src/server.ts recovery`（恢复矩阵，u-e36）
 *   / `node src/server.ts diag`（诊断矩阵 + 自进化，u-e30）/ `node src/server.ts eval`（评测套件，u-e31）。
 */

import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { loadConfig, type RuntimeConfig } from "./config.ts";
import { checkDesktopUpdate, DesktopInstallerCache } from "./desktop-updates.ts";
import { EXECUTION_SETTINGS_KEY, parseExecutionSettings } from "./swarm/execution-settings.ts";
import { Kernel, type KernelContext } from "./kernel.ts";
import { CapabilityRegistry } from "./capabilities/registry.ts";
import { registerBuiltinCapabilities } from "./capabilities/builtins.ts";
import { buildRunSummary } from "./swarm/run-summary.ts";
import { setSharedProcessJobManager } from "./plugins/experiment-runner.ts";

import type { ValidateResult } from "./plugins/kb-engine.ts";
import type { RecipeHit } from "./plugins/kb-recipes.ts";
import { SwarmCoordinator } from "./swarm/coordinator.ts";
import { createDefaultBrain, DeterministicBrain, LLMBrain } from "./swarm/brain.ts";
import { isThinkingEffort, LlmProviderManager, requireStoredProvider } from "./providers/registry.ts";
import { dshWebRouteCount, matchDshWebRoute, setDshCompatBridges } from "./dsh-compat/web-routes.ts";
import type { ChatMessage } from "./providers/types.ts";
import type { TeamRunSummary } from "./swarm/types.ts";
import { runBenchmark } from "./swarm/benchmark.ts";
import { runAudit } from "./swarm/audit.ts";
import { getCompetitionGoal } from "./swarm/competition-goals.ts";
import { runComparison } from "./distributed/benchmark-compare.ts";
import { runChaosMatrix } from "./distributed/chaos.ts";
import { runRecoveryMatrix } from "./distributed/chaos.ts";
import { runDiagnostics } from "./distributed/diagnostics/pipeline.ts";
import { toDiagnosticsReportJson } from "./distributed/diagnostics/report.ts";
import { runEvalSuite } from "./distributed/evaluation/runner.ts";
import { readJsonFile, writeJsonAtomic } from "./shared/json-store.ts";
import { documentBuffer } from "./shared/documents.ts";
import {
  addWorkspaceFolder,
  createWorkspace,
  createSubdirectory,
  importWorkspaceAttachments,
  listDirEntries,
  listWorkspaces,
} from "./workspace/manager.ts";
import { runAgentCli } from "./cli/agent-cli.ts";
import { SwarmStore } from "./swarm/store.ts";
import { ProcessJobManager } from "./distributed/process-job.ts";
import { ResearchRunService, createRunRecord } from "./swarm/research-run.ts";
import { AgentSessionService } from "./swarm/agent-session.ts";
import { memberStateDoc, TeamClusterService, teamIdOf } from "./swarm/team-cluster.ts";
import type { ClusterMessageKind, MemberStatus } from "./swarm/team-cluster.ts";
import { agentCardOf, buildA2ATopology, messageToA2A, teamToA2AExport } from "./swarm/a2a.ts";
import { createTrainingCodeGenerator, registerResearchStages, readExperiments } from "./swarm/research-stages.ts";
import { createApproval, decideApproval, planDigest, redactError, redactText } from "./swarm/approval.ts";
import { RuntimeError, shortId } from "./swarm/types.ts";
import type {
  Approval,
  ResearchArtifact,
  ResearchPlan,
  ResearchRun,
  RunEvent,
  RuntimeErrorCode,
  Session,
  SessionMessage,
} from "./swarm/types.ts";

export const VERSION = "0.1.0";

/** store 键白名单：只允许字母数字点横杠，防路径穿越 */
const STORE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function parseChatMessages(value: unknown): ChatMessage[] | null {
  if (!Array.isArray(value)) return null;
  const messages: ChatMessage[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) return null;
    const record = item as { role?: unknown; content?: unknown };
    if ((record.role !== "system" && record.role !== "user" && record.role !== "assistant") || typeof record.content !== "string") return null;
    messages.push({ role: record.role, content: record.content });
  }
  return messages;
}

/** store 数据目录（runtime/store），文件即项目内 JSON，随项目打包迁移 */
function storeDirOf(cfg: RuntimeConfig): string {
  return cfg.storeDir;
}

/** 读取项目内 store 文件，不存在返回 null */
function storeRead(cfg: RuntimeConfig, key: string): unknown {
  const file = path.join(storeDirOf(cfg), `${key}.json`);
  return readJsonFile(file, null);
}

/** 原子写入项目内 store 文件（先写 .tmp 再 rename，避免半写） */
function storeWrite(cfg: RuntimeConfig, key: string, value: unknown): void {
  writeJsonAtomic(path.join(storeDirOf(cfg), `${key}.json`), value);
}

export interface ServerHandle {
  server: import("node:http").Server;
  registry: CapabilityRegistry;
  coordinator: SwarmCoordinator;
  llm: LlmProviderManager;
  services: ResearchServices;
  port: number;
  close(): Promise<void>;
}

/** 会话、作业与科研运行的共享服务组合（RPC、CLI 与前端共用同一实例）。 */
export interface ResearchServices {
  store: SwarmStore;
  jobs: ProcessJobManager;
  runs: ResearchRunService;
  sessions: AgentSessionService;
  cluster: TeamClusterService;
}

let researchServices: ResearchServices | null = null;

/** 按 storeDir 惰性创建共享服务；同一 store 只存在一个实例。 */
function getResearchServices(
  cfg: RuntimeConfig,
  store?: SwarmStore,
  coordinator?: SwarmCoordinator,
  llm?: LlmProviderManager,
  registry?: CapabilityRegistry,
): ResearchServices {
  const target = store ?? new SwarmStore(cfg.storeDir);
  if (researchServices && researchServices.store.dir === target.dir) return researchServices;
  const jobs = new ProcessJobManager({ store: target, cfg });
  const runs = new ResearchRunService({ store: target, cfg, jobs });
  const sessions = new AgentSessionService({
    store: target,
    cfg,
    runs,
    ...(llm ? { llm } : {}),
    ...(registry ? { registry } : {}),
    ...(coordinator
      ? {
          planner: (input: Parameters<NonNullable<ConstructorParameters<typeof AgentSessionService>[0]["planner"]>>[0]) =>
            coordinator.planResearch(input),
          teamCreator: (goal: string, opts: { intent: unknown }) => coordinator.createTeam(goal, { intent: opts.intent }),
        }
      : {}),
  });
  runs.onApplyMessages(async (messages, ctx) => {
    await sessions.applyRunMessages(messages, ctx);
  });
  if (registry) {
    registerResearchStages({
      store: target,
      cfg,
      registry,
      runs,
      ...(llm ? { codeGenerator: createTrainingCodeGenerator(llm, cfg) } : {}),
      researchTeam: {
        prepareContext: (plan) => sessions.prepareResearchContext(plan),
        prepareExperiments: (plan) => sessions.prepareResearchExperiments(plan),
        prepareValidation: (plan, summary) => sessions.prepareResearchValidation(plan, summary),
        start: (task) => sessions.startResearchTask(task),
        wait: (task) => sessions.waitForResearchTask(task),
      },
    });
  }
  researchServices = { store: target, jobs, runs, sessions, cluster: new TeamClusterService({ store: target }) };
  return researchServices;
}

/** 运行时测试与多次启动场景下重置共享服务。 */
export function resetResearchServices(): void {
  researchServices = null;
}

/** 计划评审的规范参数指纹：同一 clientRequestId 下参数变化返回 VERSION_CONFLICT。 */
function paramsHash(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function requireString(params: Record<string, unknown>, key: string, method: string): string {
  const value = params[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new RuntimeError("INVALID_INPUT", `${method} 需要 params.${key} 为非空字符串`);
  }
  return value;
}

function optionalLimit(params: Record<string, unknown>): number {
  const value = params.limit;
  const limit = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : 100;
  return Math.max(1, Math.min(limit, 500));
}

/** 幂等包装：同 ID 同参数返回原结果，参数变化返回 VERSION_CONFLICT。 */
async function withReceipt<T>(
  services: ResearchServices,
  input: { sessionId: string; method: string; clientRequestId: string; params: unknown },
  compute: () => T | Promise<T>,
): Promise<T> {
  const existing = services.store.readRequestReceipt(input.sessionId, input.method, input.clientRequestId);
  if (existing) {
    if (existing.paramsHash !== paramsHash(input.params)) {
      throw new RuntimeError("VERSION_CONFLICT", `${input.method} 的 clientRequestId 已用于不同参数`);
    }
    return existing.result as T;
  }
  const result = await compute();
  services.store.saveRequestReceipt({
    key: `${input.sessionId}:${input.method}:${input.clientRequestId}`,
    sessionId: input.sessionId,
    method: input.method,
    clientRequestId: input.clientRequestId,
    paramsHash: paramsHash(input.params),
    result,
    createdAt: new Date().toISOString(),
  });
  return result;
}

/** 方案：按已批准计划版本返回唯一运行。 */
function ensureRun(input: {
  services: ResearchServices;
  plan: ResearchPlan;
  status: ResearchRun["status"];
}): ResearchRun {
  const existing = input.services.store.findRunByPlan(input.plan.teamId, input.plan.id, input.plan.version);
  if (existing) return existing;
  return createRunRecord({
    teamId: input.plan.teamId,
    sessionId: input.plan.sessionId,
    planId: input.plan.id,
    planVersion: input.plan.version,
    intentVersion: input.plan.intentVersion,
    status: input.status,
    stage: "prepare",
  });
}

/** 计划审批的记录：同一计划版本只保留一条待决/已决审批。 */
function approvalForPlan(services: ResearchServices, plan: ResearchPlan): Approval {
  const digest = planDigest(plan);
  const existing = services.store
    .readApprovals({ sessionId: plan.sessionId, teamId: plan.teamId })
    .filter((approval) => approval.kind === "plan" && approval.subjectVersion === plan.version);
  const matched = existing.find((approval) => approval.actionDigest === digest) ?? existing[0];
  if (matched) return matched;
  return createApproval({
    id: `approval-${plan.id}-v${plan.version}`,
    sessionId: plan.sessionId,
    teamId: plan.teamId,
    kind: "plan",
    subjectVersion: plan.version,
    summary: `批准科研计划 v${plan.version}：${plan.objective}${plan.figureStandard ? `；配图标准：${plan.figureStandard}` : ""}`,
    digest,
  });
}

/** 最终/最近一次意图拟合：运行摘要包含拟合状态与未覆盖差距。 */
function alignmentView(store: SwarmStore, runId: string): Record<string, unknown> | null {
  const records = store.readAlignments(runId);
  if (records.length === 0) return null;
  const final = records.filter((record) => record.final === true).at(-1);
  const record = final ?? records.at(-1)!;
  const alignment = record.alignment as {
    status?: string;
    score?: number;
    requiredAligned?: boolean;
    openGaps?: string[];
    nextActions?: string[];
    fits?: Array<{ criterionId: string; status: string; evidence: string }>;
  };
  return {
    round: record.round,
    final: record.final === true,
    status: alignment.status ?? "unknown",
    score: alignment.score ?? 0,
    requiredAligned: alignment.requiredAligned === true,
    openGaps: alignment.openGaps ?? [],
    nextActions: alignment.nextActions ?? [],
    fits: alignment.fits ?? [],
    recordedAt: record.recordedAt,
  };
}

/** 读取运行视图。 */
function runView(run: ResearchRun, store?: SwarmStore): Record<string, unknown> {
  return {
    runId: run.id,
    teamId: run.teamId,
    sessionId: run.sessionId,
    planId: run.planId,
    planVersion: run.planVersion,
    intentVersion: run.intentVersion,
    version: run.version,
    status: run.status,
    stage: run.stage,
    activeOperation: run.activeOperation ?? null,
    progress: run.progress ?? null,
    error: run.error ?? null,
    jobRefs: run.jobRefs,
    artifactRefs: run.artifactRefs,
    submissionReady: run.submissionReady === true,
    budget: run.budget ?? null,
    lastAppliedMessageSequence: run.lastAppliedMessageSequence,
    updatedAt: run.updatedAt,
    ...(store ? { alignment: alignmentView(store, run.id) } : {}),
  };
}

const TEXT_ARTIFACT_KINDS: ResearchArtifact["kind"][] = ["file", "log", "metrics", "latex", "bibliography", "code", "other"];
const BINARY_CONTENT_TYPE: Partial<Record<ResearchArtifact["kind"], string>> = {
  pdf: "application/pdf",
  drawio: "application/xml",
  figure: "image/png",
  dataset: "application/octet-stream",
  weights: "application/octet-stream",
  checkpoint: "application/octet-stream",
};

function artifactMediaType(artifact: ResearchArtifact): string {
  const ext = path.extname(artifact.relativePath).toLowerCase();
  const types: Record<string, string> = { ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml", ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".md": "text/plain; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".csv": "text/csv; charset=utf-8", ".json": "text/plain; charset=utf-8", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation", ".zip": "application/zip" };
  return types[ext] ?? BINARY_CONTENT_TYPE[artifact.kind] ?? "text/plain; charset=utf-8";
}

/** 产物下载引用：归属校验后返回后端路径与内容类型。 */
export function artifactDownload(input: { services: ResearchServices; sessionId: string; artifactId: string }): {
  artifact: ResearchArtifact;
  file: string;
  contentType: string;
  text: boolean;
} {
  const artifact = input.services.store.readArtifact(input.artifactId);
  if (!artifact) throw new RuntimeError("NOT_FOUND", `产物不存在：${input.artifactId}`);
  if (artifact.sessionId !== input.sessionId) {
    throw new RuntimeError("ACCESS_DENIED", "产物不属于该会话");
  }
  const file = input.services.store.resolveArtifactPath(artifact);
  return {
    artifact,
    file,
    contentType: artifactMediaType(artifact),
    text: artifactMediaType(artifact).startsWith("text/") || TEXT_ARTIFACT_KINDS.includes(artifact.kind) && !/\.(pdf|png|jpe?g|gif|webp|svg|docx|xlsx|pptx|zip)$/i.test(artifact.relativePath),
  };
}

/**
 * 集群协同唯一入口：运行时由 "cluster" Cordis 插件持有，RPC 与 CLI 都经插件服务调用，
 * 未挂载时按需挂载（能力清单里可见，可被 capability.mount/unmount 管理）。
 */
async function callClusterService(
  registry: CapabilityRegistry,
  ctx: KernelContext,
  operation: string,
  args: unknown[] = [],
): Promise<unknown> {
  if (!registry.isMounted("cluster")) await registry.mount("cluster", ctx);
  return registry.call(`cluster.runtime.${operation}`, args);
}

/** 能力服务入口：插件未挂载时按需挂载，再把位置参数交给插件 provider。 */
async function callPluginService(
  registry: CapabilityRegistry,
  ctx: KernelContext,
  plugin: string,
  serviceMethod: string,
  args: unknown[] = [],
): Promise<unknown> {
  if (!registry.isMounted(plugin)) await registry.mount(plugin, ctx);
  return registry.call(serviceMethod, args);
}

/** 解析会话真实团队归属；显式 teamId 不得覆盖会话或成员事实。 */
function scopedTeamId(
  services: ResearchServices,
  sessionId: string,
  requestedTeamId?: string,
): string {
  const requested = requestedTeamId?.trim() ? requestedTeamId : undefined;
  const session = sessionId ? services.store.readSession(sessionId) : null;
  const member = sessionId ? services.cluster.memberOfSession(sessionId) : null;
  const actual = member?.teamId ?? session?.teamId;
  if (requested && actual && requested !== actual) {
    throw new RuntimeError("ACCESS_DENIED", `teamId 不属于该会话：${requested}`);
  }
  return requested ?? actual ?? (sessionId ? teamIdOf(sessionId) : "");
}

/** POST /rpc 方法路由：能力挂载/卸载/状态 + 通用 "service.method" 转发 + swarm.* 协调 + store.* 项目内数据 */
async function route(
  registry: CapabilityRegistry,
  ctx: KernelContext,
  coordinator: SwarmCoordinator,
  llm: LlmProviderManager,
  cfg: RuntimeConfig,
  port: number,
  method: string,
  params: unknown,
  services: ResearchServices,
): Promise<unknown> {
  const p = (params ?? {}) as Record<string, unknown>;
  switch (method) {
    case "user.memory.get":
    case "user.memory.update":
      return callPluginService(registry, ctx, "user-memory", method, method.endsWith(".update") ? [p] : []);
    case "audio.transcribe": {
      const settings = storeRead(cfg, "speech-input") as { provider?: string; model?: string; language?: string; endpointPath?: string } | null;
      return llm.transcribe({ provider: settings?.provider, model: settings?.model || "whisper-1", language: settings?.language || "zh", endpointPath: settings?.endpointPath, audio: requireString(p, "audio", method), mime: requireString(p, "mime", method) });
    }
    case "agent.session.execution-mode": {
      if (p.executionMode !== "plan" && p.executionMode !== "goal") throw new RuntimeError("INVALID_INPUT", "执行模式应为 plan 或 goal");
      return { session: services.sessions.setExecutionMode(requireString(p, "sessionId", method), p.executionMode) };
    }
    case "agent.session.create": {
      const title = typeof p.title === "string" ? p.title : undefined;
      const workspaceId = typeof p.workspaceId === "string" ? p.workspaceId : undefined;
      const presetId = typeof p.presetId === "string" ? p.presetId : undefined;
      const accessMode = typeof p.accessMode === "string" ? p.accessMode : undefined;
      const sandbox = typeof p.sandbox === "string" ? p.sandbox : undefined;
      const approval = typeof p.approval === "string" ? p.approval : undefined;
      const mode = p.mode === "project_init" || p.mode === "research" ? p.mode : undefined;
      const session = services.sessions.create({
        ...(title === undefined ? {} : { title }),
        ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(presetId === undefined ? {} : { presetId }),
        ...(accessMode === undefined ? {} : { accessMode }),
        ...(sandbox === undefined ? {} : { sandbox }),
        ...(approval === undefined ? {} : { approval }),
        ...(mode === undefined ? {} : { mode }),
        ...(p.executionMode === "plan" || p.executionMode === "goal" ? { executionMode: p.executionMode } : {}),
      });
      return { session };
    }

    case "agent.preset.list":
      return services.sessions.presets();

    case "agent.session.preset": {
      const sessionId = requireString(p, "sessionId", method);
      const presetId = requireString(p, "presetId", method);
      return { session: services.sessions.setPreset({ sessionId, presetId }) };
    }

    case "agent.session.access": {
      const sessionId = requireString(p, "sessionId", method);
      const accessMode = requireString(p, "accessMode", method);
      return { session: services.sessions.setAccessMode({ sessionId, accessMode }) };
    }

    // ── 权限双旋钮 permission.*（运行时由 "permission" Cordis 插件提供）──
    case "permission.get":
      return callPluginService(registry, ctx, "permission", "permission.policy.get", [
        requireString(p, "sessionId", method),
      ]);

    case "permission.set": {
      const sessionId = requireString(p, "sessionId", method);
      const patch = {
        ...(typeof p.sandbox === "string" ? { sandbox: p.sandbox } : {}),
        ...(typeof p.approval === "string" ? { approval: p.approval } : {}),
      };
      return callPluginService(registry, ctx, "permission", "permission.policy.set", [sessionId, patch]);
    }

    case "agent.session.log": {
      const sessionId = requireString(p, "sessionId", method);
      return services.sessions.log({ sessionId, limit: optionalLimit(p) });
    }

    case "agent.session.activity":
      return { sessions: services.sessions.activity(), sampledAt: new Date().toISOString() };

    case "agent.session.list": {
      const workspaceId = typeof p.workspaceId === "string" ? p.workspaceId : undefined;
      const query = typeof p.query === "string" ? p.query : undefined;
      const offset = typeof p.offset === "number" ? p.offset : undefined;
      return services.sessions.list({
        ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(query === undefined ? {} : { query }),
        ...(offset === undefined ? {} : { offset }),
        limit: optionalLimit(p) ?? 50,
      });
    }

    // ── Agent 团队集群 swarm.team.*（成员树、成员状态与团队内通信）──
    case "swarm.team.open": {
      const sessionId = requireString(p, "sessionId", method);
      const teamId = scopedTeamId(services, sessionId, typeof p.teamId === "string" ? p.teamId : undefined);
      const name = typeof p.name === "string" ? p.name : undefined;
      const description = typeof p.description === "string" ? p.description : undefined;
      const goal = typeof p.goal === "string" ? p.goal : undefined;
      return {
        member: services.cluster.open({
          teamId,
          sessionId,
          ...(name === undefined ? {} : { name }),
          ...(description === undefined ? {} : { description }),
          ...(goal === undefined ? {} : { goal }),
        }),
      };
    }

    case "swarm.team.spawn": {
      const parentId = requireString(p, "parentId", method);
      const parentTeamId = services.cluster.teamOf(parentId);
      if (typeof p.teamId === "string" && p.teamId.trim() !== "" && p.teamId !== parentTeamId) {
        throw new RuntimeError("ACCESS_DENIED", `teamId 不属于父成员：${p.teamId}`);
      }
      const teamId = parentTeamId;
      const name = requireString(p, "name", method);
      const session = services.sessions.create({
        title: name,
        ...(typeof p.workspaceId === "string" ? { workspaceId: p.workspaceId } : {}),
        ...(typeof p.presetId === "string" ? { presetId: p.presetId } : {}),
        ...(typeof p.accessMode === "string" ? { accessMode: p.accessMode } : {}),
        ...(typeof p.sandbox === "string" ? { sandbox: p.sandbox } : {}),
        ...(typeof p.approval === "string" ? { approval: p.approval } : {}),
      });
      const member = services.cluster.spawn({
        teamId,
        parentId,
        sessionId: session.id,
        name,
        ...(typeof p.description === "string" ? { description: p.description } : {}),
        ...(typeof p.resumable === "boolean" ? { resumable: p.resumable } : {}),
        ...(typeof p.taskTitle === "string" ? { taskTitle: p.taskTitle } : {}),
      });
      services.sessions.notifySubagent("SubagentStart", { sessionId: session.id, agentId: member.id, agentType: name });
      return { member, session };
    }

    case "swarm.team.members": {
      const sessionId = typeof p.sessionId === "string" ? p.sessionId : "";
      const teamId = scopedTeamId(services, sessionId, typeof p.teamId === "string" ? p.teamId : undefined);
      const limit = optionalLimit(p);
      return services.cluster.snapshot({
        teamId,
        ...(limit === undefined ? {} : { messageLimit: limit }),
      });
    }

    case "swarm.team.list":
      return { teams: services.cluster.list() };

    // ── A2A 协议绑定（Agent Teams 扩展：画布拓扑与 AgentCard 发现）──
    case "a2a.agent_card": {
      const memberId = requireString(p, "memberId", method);
      const teams = services.cluster.list();
      for (const team of teams) {
        const snapshot = services.cluster.snapshot({ teamId: team.teamId, messageLimit: 1 });
        const member = snapshot.members.find((item) => item.id === memberId);
        if (member) return { card: agentCardOf(member), extensionId: "https://cordiswarm.local/extensions/agent-teams.v1" };
      }
      throw new RuntimeError("NOT_FOUND", `成员不存在：${memberId}`);
    }

    case "a2a.topology": {
      const sessionId = typeof p.sessionId === "string" ? p.sessionId : "";
      const teamId = scopedTeamId(services, sessionId, typeof p.teamId === "string" ? p.teamId : undefined);
      const positions = (typeof p.positions === "object" && p.positions !== null && !Array.isArray(p.positions)
        ? (p.positions as Record<string, { x?: unknown; y?: unknown }>)
        : {}) as Record<string, { x?: number; y?: number }>;
      const clean: Record<string, { x: number; y: number }> = {};
      for (const [id, value] of Object.entries(positions)) {
        const x = Number(value?.x);
        const y = Number(value?.y);
        if (Number.isFinite(x) && Number.isFinite(y)) clean[id] = { x, y };
      }
      const snapshot = services.cluster.snapshot({ teamId, messageLimit: 50 });
      return buildA2ATopology({
        teamId,
        goal: snapshot.goal,
        members: snapshot.members,
        messages: snapshot.messages,
        tasks: snapshot.tasks,
        counts: snapshot.counts,
        positions: clean,
      });
    }

    case "a2a.export": {
      const sessionId = typeof p.sessionId === "string" ? p.sessionId : "";
      const teamId = scopedTeamId(services, sessionId, typeof p.teamId === "string" ? p.teamId : undefined);
      const snapshot = services.cluster.snapshot({ teamId, messageLimit: 50 });
      return teamToA2AExport({
        teamId,
        goal: snapshot.goal,
        members: snapshot.members,
        messages: snapshot.messages,
        tasks: snapshot.tasks,
      });
    }

    case "a2a.message": {
      const teamId = requireString(p, "teamId", method);
      const from = requireString(p, "from", method);
      const body = requireString(p, "body", method);
      const kind = (typeof p.kind === "string" ? p.kind : "note") as ClusterMessageKind;
      const to = typeof p.to === "string" ? p.to : null;
      const message = services.sessions.postTeamMessage({ teamId, from, to, kind, body });
      return { message, a2a: messageToA2A(message) };
    }

    case "swarm.team.message": {
      const teamId = requireString(p, "teamId", method);
      const from = requireString(p, "from", method);
      const body = requireString(p, "body", method);
      const kind = (typeof p.kind === "string" ? p.kind : "note") as ClusterMessageKind;
      const to = typeof p.to === "string" ? p.to : null;
      return { message: services.sessions.postTeamMessage({ teamId, from, to, kind, body }) };
    }

    case "swarm.team.member_status": {
      const memberId = requireString(p, "memberId", method);
      const status = requireString(p, "status", method) as MemberStatus;
      const summary = typeof p.summary === "string" ? p.summary : undefined;
      return {
        member: services.cluster.setStatus({
          memberId,
          status,
          ...(summary === undefined ? {} : { summary }),
        }),
      };
    }

    case "swarm.team.resume": {
      const memberId = requireString(p, "memberId", method);
      return { member: services.cluster.resume({ memberId }) };
    }

    case "swarm.team.publish": {
      const sessionId = typeof p.sessionId === "string" ? p.sessionId : "";
      const teamId = scopedTeamId(services, sessionId, typeof p.teamId === "string" ? p.teamId : undefined);
      const members = services.cluster.snapshot({ teamId }).members;
      return callClusterService(registry, ctx, "publishMembers", [memberStateDoc(members)]);
    }

    case "agent.message.send": {
      const sessionId = requireString(p, "sessionId", method);
      const text = requireString(p, "text", method);
      const clientRequestId = requireString(p, "clientRequestId", method);
      const attachments = Array.isArray(p.attachments)
        ? (p.attachments as unknown[])
            .map((item) => (item && typeof item === "object" ? (item as { path?: unknown }).path : undefined))
            .filter((path): path is string => typeof path === "string" && path.trim() !== "")
            .map((path) => ({ path }))
        : [];
      // 普通消息不创建蜂群；只有显式团队工具或科研流程才建立成员集群。
      return withReceipt(
        services,
        { sessionId, method, clientRequestId, params: { sessionId, text, attachments } },
        () => services.sessions.send({ sessionId, text, clientRequestId, ...(attachments.length > 0 ? { attachments } : {}) }),
      );
    }

    case "project.init.draft": {
      const sessionId = requireString(p, "sessionId", method);
      await services.sessions.requestCharterDraft(sessionId);
      return { ok: true };
    }

    case "project.init.confirm": {
      const sessionId = requireString(p, "sessionId", method);
      return services.sessions.confirmProjectInit(sessionId);
    }

    case "agent.session.delete": {
      return services.sessions.deleteSession(requireString(p, "sessionId", method));
    }
    case "agent.session.cancel": {
      const sessionId = requireString(p, "sessionId", method);
      return services.sessions.cancel({ sessionId });
    }

    case "agent.session.get": {
      const sessionId = requireString(p, "sessionId", method);
      const afterMessageSequence = typeof p.afterMessageSequence === "number" ? Math.max(0, Math.floor(p.afterMessageSequence)) : 0;
      const beforeSequence = typeof p.beforeSequence === "number" ? Math.max(0, Math.floor(p.beforeSequence)) : undefined;
      const view = services.sessions.get({
        sessionId,
        afterMessageSequence,
        tail: p.tail === true,
        ...(beforeSequence === undefined ? {} : { beforeSequence }),
        limit: optionalLimit(p),
      });
      return {
        session: view.session,
        teamId: view.teamId,
        plan: view.plan,
        planVersion: view.plan?.version ?? null,
        run: view.run ? runView(view.run, services.store) : null,
        approval: view.approval ? { ...view.approval, tool: undefined } : null,
        messages: view.messages,
        artifactRefs: view.artifactRefs,
        artifacts: services.store.readArtifacts({ sessionId }).map(({ id, relativePath, kind, bytes }) => ({ id, relativePath, kind, bytes })),
        lastSequence: view.lastSequence,
        nextMessageSequence: view.nextMessageSequence,
        hasMore: view.hasMore,
        hasEarlier: view.hasEarlier,
        previousMessageSequence: view.previousMessageSequence,
        stats: view.stats,
        pendingClarification: view.pendingClarification,
        turn: view.turn,
      };
    }

    case "swarm.plan.review": {
      const teamId = requireString(p, "teamId", method);
      const planId = requireString(p, "planId", method);
      const clientRequestId = requireString(p, "clientRequestId", method);
      const version = typeof p.version === "number" ? p.version : NaN;
      const decision = p.decision;
      if (!Number.isInteger(version)) throw new RuntimeError("INVALID_INPUT", "swarm.plan.review 需要 params.version 为整数");
      if (decision !== "approve" && decision !== "revise") {
        throw new RuntimeError("INVALID_INPUT", "swarm.plan.review 需要 params.decision 为 approve 或 revise");
      }
      const plan = services.store.readPlan(planId, version);
      if (!plan || plan.teamId !== teamId) throw new RuntimeError("NOT_FOUND", `计划不存在：${planId} v${version}`);
      const latest = services.store.readPlan(planId);
      if (latest && latest.version !== plan.version) {
        throw new RuntimeError("VERSION_CONFLICT", `计划 ${planId} 当前版本为 ${latest.version}，提交版本为 ${plan.version}`);
      }
      return withReceipt(
        services,
        { sessionId: plan.sessionId, method, clientRequestId, params: { teamId, planId, version, decision, feedback: p.feedback ?? null } },
        () => {
          const approval = approvalForPlan(services, plan);
          if (decision === "approve") {
            if (approval.status === "approved") {
              const existing = services.store.findRunByPlan(teamId, plan.id, plan.version);
              if (existing) return { approval, runId: existing.id, runVersion: existing.version, status: existing.status };
            }
            const approved = decideApproval(approval, {
              decision: "approve",
              currentVersion: plan.version,
              ...(typeof p.feedback === "string" ? { feedback: p.feedback } : {}),
            });
            const run = ensureRun({ services, plan, status: "queued" });
            const committed = services.store.commitApprovalAndRun({
              approval: approved,
              run: { ...run, status: "queued", stage: "prepare",
                lastAppliedMessageSequence: services.store.lastMessageSequence(plan.sessionId) },
            });
            services.runs.start({
              teamId: plan.teamId,
              sessionId: plan.sessionId,
              planId: plan.id,
              planVersion: plan.version,
              intentVersion: plan.intentVersion,
            });
            const session = services.store.readSession(plan.sessionId);
            if (session) services.sessions.ensureResearchMembersForPlan(session, plan.teamId);
            return {
              approval: committed.approval,
              runId: committed.run.id,
              runVersion: committed.run.version,
              status: committed.run.status,
            };
          }
          const revised = decideApproval(approval, {
            decision: "reject",
            ...(typeof p.feedback === "string" ? { feedback: p.feedback } : {}),
          });
          const base = ensureRun({ services, plan, status: "awaiting_approval" });
          const committed = services.store.commitApprovalAndRun({
            approval: revised,
            run: { ...base, status: "awaiting_approval" },
          });
          return {
            approval: committed.approval,
            runId: committed.run.id,
            runVersion: committed.run.version,
            status: committed.run.status,
          };
        },
      );
    }

    case "swarm.run.start": {
      const teamId = requireString(p, "teamId", method);
      const planId = requireString(p, "planId", method);
      const clientRequestId = requireString(p, "clientRequestId", method);
      const planVersion = typeof p.planVersion === "number" ? p.planVersion : NaN;
      if (!Number.isInteger(planVersion)) throw new RuntimeError("INVALID_INPUT", "swarm.run.start 需要 params.planVersion 为整数");
      const plan = services.store.readPlan(planId, planVersion);
      if (!plan || plan.teamId !== teamId) throw new RuntimeError("NOT_FOUND", `计划不存在：${planId} v${planVersion}`);
      return withReceipt(
        services,
        { sessionId: plan.sessionId, method, clientRequestId, params: { teamId, planId, planVersion } },
        () => {
          const approval = services.store
            .readApprovals({ sessionId: plan.sessionId, teamId })
            .find((item) => item.kind === "plan" && item.subjectVersion === planVersion && item.status === "approved");
          if (!approval) throw new RuntimeError("APPROVAL_REQUIRED", `计划 ${planId} v${planVersion} 尚未获得批准`);
          const existing = services.store.findRunByPlan(teamId, planId, planVersion);
          if (existing) {
            services.runs.start({
              teamId,
              sessionId: plan.sessionId,
              planId,
              planVersion,
              intentVersion: plan.intentVersion,
            });
            return { runId: existing.id, status: existing.status, version: existing.version };
          }
          const created = services.runs.start({
            teamId,
            sessionId: plan.sessionId,
            planId,
            planVersion,
            intentVersion: plan.intentVersion,
          });
          return { runId: created.id, status: created.status, version: created.version };
        },
      );
    }

    case "swarm.run.results": {
      const run = services.runs.get(requireString(p, "runId", method));
      if (p.sessionId !== undefined && p.sessionId !== run.sessionId)
        throw new RuntimeError("ACCESS_DENIED", "运行不属于该会话");
      const plan = services.store.readPlan(run.planId, run.planVersion);
      const filter = { runId: run.id };
      const jobs = services.store.readJobs(filter);
      const artifacts = services.store.readArtifacts({ ...filter, sessionId: run.sessionId });
      const metrics = services.store.readMetrics(filter);
      const { executions, attempts, failures = {} } = readExperiments(services.store, run.id);
      const experiments = (plan?.experiments ?? []).map(exp => {
        const execution = executions.find(x => x.experimentId === exp.id);
        const job = jobs.filter(x => x.experimentId === exp.id).at(-1);
        const latest = !job || execution?.jobId === job.id ? execution : undefined;
        return {
          id: exp.id, title: exp.title, purpose: exp.purpose, expected: exp.metrics,
          status: latest?.status ?? job?.status ?? "pending", attempt: attempts[exp.id] ?? 0, failureCount: failures[exp.id] ?? 0,
          error: latest?.detail ?? latest?.error ?? job?.error, jobId: job?.id,
          metrics: latest?.metrics ?? (job && job.status !== "succeeded" ? [] : metrics.filter(m => m.experimentId === exp.id)),
          artifacts: (latest?.artifacts ?? artifacts.filter(a => a.experimentId === exp.id))
            .map(({ id, kind, relativePath }) => ({ id, kind, relativePath })),
        };
      });
      return { run: runView(run, services.store), experiments, failureCount: Object.values(failures).reduce((a, n) => a + n, 0) };
    }

    case "swarm.run.export": {
      const run = services.runs.get(requireString(p, "runId", method));
      const sessionId = requireString(p, "sessionId", method);
      if (run.sessionId !== sessionId) throw new RuntimeError("ACCESS_DENIED", "运行不属于该会话");
      const format = p.format === "md" || p.format === "csv" || p.format === "pdf" || p.format === "docx" ? p.format : null;
      if (!format) throw new RuntimeError("INVALID_INPUT", "format 必须是 md、csv、pdf 或 docx");
      const plan = services.store.readPlan(run.planId, run.planVersion);
      const jobs = services.store.readJobs({ runId: run.id });
      const artifacts = services.store.readArtifacts({ runId: run.id, sessionId });
      const metrics = services.store.readMetrics({ runId: run.id });
      const { executions, attempts, failures = {} } = readExperiments(services.store, run.id);
      const experiments = (plan?.experiments ?? []).map(exp => {
        const execution = executions.find(x => x.experimentId === exp.id);
        const job = jobs.filter(x => x.experimentId === exp.id).at(-1);
        const latest = !job || execution?.jobId === job.id ? execution : undefined;
        return {
          id: exp.id,
          title: exp.title,
          purpose: exp.purpose,
          status: latest?.status ?? job?.status ?? "pending",
          attempt: attempts[exp.id] ?? 0,
          failureCount: failures[exp.id] ?? 0,
          error: latest?.detail ?? latest?.error ?? job?.error ?? "",
          metrics: latest?.metrics ?? metrics.filter(item => item.experimentId === exp.id),
          artifacts: (latest?.artifacts ?? artifacts.filter(item => item.experimentId === exp.id)).map(item => ({ id: item.id, kind: item.kind, relativePath: item.relativePath })),
        };
      });
      const lines = experiments.flatMap(exp => {
        const header = `实验：${exp.title}（${exp.id}）\n状态：${exp.status}，尝试 ${exp.attempt} 次，失败 ${exp.failureCount} 次`;
        const metricLines = exp.metrics.map((item) => `- ${item.metricName || "指标"} = ${String(item.value)} ${item.unit ?? ""}`);
        return [header, ...(exp.error ? [`错误：${exp.error}`] : []), ...(metricLines.length ? metricLines : ["- 暂无已登记指标"]), `证据：${exp.artifacts.map(item => item.relativePath).join("、") || "暂无"}`, ""];
      });
      const csvRows = ["experiment_id,experiment_title,status,metric,value,unit,artifact_path"];
      for (const exp of experiments) {
        for (const item of exp.metrics) {
          const values = [exp.id, exp.title, exp.status, item.metricName, item.value, item.unit ?? "", exp.artifacts[0]?.relativePath ?? ""];
          csvRows.push(values.map(value => `"${String(value).replaceAll('"', '""')}"`).join(","));
        }
        if (!exp.metrics.length) csvRows.push([exp.id, exp.title, exp.status, "", "", "", exp.artifacts[0]?.relativePath ?? ""].map(value => `"${String(value).replaceAll('"', '""')}"`).join(","));
      }
      const title = `实验结果 ${run.id}`;
      const markdown = `# ${title}\n\n运行状态：${run.status}\n计划版本：${run.planVersion}\n\n${lines.join("\n")}`;
      const content = format === "md" ? markdown : format === "csv" ? csvRows.join("\n") + "\n" : markdown;
      const session = services.store.readSession(sessionId);
      const workspacePath = session?.workspacePath || path.join(cfg.agentWorkspaceRoot, sessionId);
      const relativePath = `exports/实验结果-${run.id}.${format === "md" ? "md" : format === "csv" ? "csv" : format}`;
      const absolutePath = path.join(workspacePath, relativePath.replaceAll("/", path.sep));
      mkdirSync(path.dirname(absolutePath), { recursive: true });
      const buffer = format === "pdf" || format === "docx" ? await documentBuffer({ format, title, content: markdown }) : Buffer.from(content, "utf8");
      writeFileSync(absolutePath, buffer);
      const artifact: ResearchArtifact = {
        id: shortId("artifact"), sessionId, hostId: "local", workspacePath,
        runId: run.id, kind: format === "pdf" ? "pdf" : "file", relativePath,
        hash: "", createdAt: new Date().toISOString(), bytes: buffer.length,
        summary: `实验结果导出 · ${format.toUpperCase()}`,
        previewText: format === "docx" || format === "pdf" ? markdown : content,
      };
      services.store.registerArtifact(artifact);
      return { artifact, absolutePath };
    }

    case "swarm.run.summary": {
      // 运行摘要：真实计量 + 看板阶段分组，供会话顶部的工作流面板使用
      const sessionId = typeof p.sessionId === "string" && p.sessionId !== "" ? p.sessionId : undefined;
      const member = sessionId ? services.cluster.memberOfSession(sessionId) : null;
      const teamId = scopedTeamId(services, sessionId ?? "", typeof p.teamId === "string" ? p.teamId : undefined) || undefined;
      const runs = services.store
        .readRuns({
          ...(teamId === undefined ? {} : { teamId }),
          ...(member?.kind !== "subagent" && sessionId !== undefined ? { sessionId } : {}),
        })
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const run = runs.at(-1);
      if (!run) return { summary: null };
      const plan = services.store.readPlan(run.planId, run.planVersion);
      const members = services.store.readMembers(run.teamId);
      return {
        summary: buildRunSummary({
          teamId: run.teamId,
          sessionId: run.sessionId,
          runId: run.id,
          version: run.version,
          title: plan === null ? run.teamId : plan.objective.slice(0, 80),
          status: run.status,
          stage: run.stage,
          activeOperation: run.activeOperation ?? "",
          submissionReady: run.submissionReady === true,
          progress: {
            completed: run.progress?.completed ?? 0,
            total: run.progress?.total ?? 0,
            unit: run.progress?.unit ?? "",
          },
          usage: services.store.readRunUsage(run.teamId),
          budget: run.budget,
          artifacts: services.store.readArtifacts({ runId: run.id }).length,
          subagents: {
            working: members.filter((member) => member.status === "working").length,
            total: members.filter((member) => member.kind === "subagent").length,
          },
          board: services.store.readTeamBoard(run.teamId),
          updatedAt: run.updatedAt,
        }),
      };
    }

    case "swarm.run.get": {
      const runId = requireString(p, "runId", method);
      return runView(services.runs.get(runId), services.store);
    }

    case "swarm.run.control": {
      const runId = requireString(p, "runId", method);
      const clientRequestId = requireString(p, "clientRequestId", method);
      const action = p.action;
      if (action !== "pause" && action !== "resume" && action !== "stop" && action !== "budget") {
        throw new RuntimeError("INVALID_INPUT", "swarm.run.control 需要 params.action 为 pause/resume/stop/budget");
      }
      const expectedVersion = typeof p.expectedVersion === "number" ? p.expectedVersion : NaN;
      if (!Number.isInteger(expectedVersion)) {
        throw new RuntimeError("INVALID_INPUT", "swarm.run.control 需要 params.expectedVersion 为整数");
      }
      const run = services.runs.get(runId);
      if (action === "budget") {
        const maxSteps = typeof p.maxSteps === "number" ? p.maxSteps : undefined;
        const maxTokens = typeof p.maxTokens === "number" ? p.maxTokens : undefined;
        if (maxSteps === undefined && maxTokens === undefined) {
          throw new RuntimeError("INVALID_INPUT", "swarm.run.control budget 需要 params.maxSteps 或 params.maxTokens");
        }
        return withReceipt(
          services,
          { sessionId: run.sessionId, method, clientRequestId, params: { runId, action, expectedVersion, maxSteps, maxTokens } },
          () => services.runs.setBudget(runId, { maxSteps, maxTokens }, expectedVersion),
        );
      }
      return withReceipt(
        services,
        { sessionId: run.sessionId, method, clientRequestId, params: { runId, action, expectedVersion } },
        () => services.runs.control(runId, action, expectedVersion),
      );
    }

    case "agent.approval.resolve": {
      const sessionId = requireString(p, "sessionId", method);
      const approvalId = requireString(p, "approvalId", method);
      const clientRequestId = requireString(p, "clientRequestId", method);
      const actionDigest = requireString(p, "actionDigest", method);
      const decision = p.decision;
      if (decision !== "approve" && decision !== "reject") {
        throw new RuntimeError("INVALID_INPUT", "agent.approval.resolve 需要 params.decision 为 approve 或 reject");
      }
      const approval = services.store.readApproval(approvalId);
      if (!approval) throw new RuntimeError("NOT_FOUND", `审批不存在：${approvalId}`);
      if (approval.sessionId !== sessionId) throw new RuntimeError("ACCESS_DENIED", "审批不属于该会话");
      return withReceipt(
        services,
        { sessionId, method, clientRequestId, params: { sessionId, approvalId, actionDigest, decision } },
        () => {
          const decided = decideApproval(approval, { decision, expectedDigest: actionDigest });
          services.store.upsertApproval(decided);
          services.sessions.resumeToolApproval(decided);
          return { approval: { ...decided, tool: undefined }, status: decided.status, actionDigest: decided.actionDigest };
        },
      );
    }

    case "swarm.run.events": {
      const runId = typeof p.runId === "string" ? p.runId : "";
      const sessionId = typeof p.sessionId === "string" ? p.sessionId : "";
      if ((runId === "") === (sessionId === "")) {
        throw new RuntimeError("INVALID_INPUT", "swarm.run.events 需要 runId 或 sessionId 恰好一个");
      }
      const limit = optionalLimit(p);
      const afterSequence = typeof p.afterSequence === "number" ? Math.max(0, Math.floor(p.afterSequence)) : 0;
      if (runId) {
        const page = services.runs.events(runId, { afterSequence, limit });
        return { events: page.events, nextSequence: page.nextSequence, hasMore: page.hasMore };
      }
      const member = services.cluster.memberOfSession(sessionId);
      const teamId = scopedTeamId(services, sessionId, typeof p.teamId === "string" ? p.teamId : undefined) || undefined;
      // 主会话与 SSE 共用会话游标，包含创建运行前的计划事件。子代理按所属团队查找主运行。
      if (member?.kind !== "subagent" && !p.teamId) {
        return services.store.readRunEvents(sessionId, { afterSequence, limit });
      }
      const run = services.store
        .readRuns({
          ...(teamId === undefined ? {} : { teamId }),
          ...(member?.kind !== "subagent" ? { sessionId } : {}),
        })
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .at(-1);
      const page = run
        ? services.store.readRunEvents(run.sessionId, { afterSequence, limit, runId: run.id })
        : { events: [], nextSequence: afterSequence, hasMore: false };
      return { events: page.events, nextSequence: page.nextSequence, hasMore: page.hasMore };
    }

    case "swarm.artifact.read": {
      const sessionId = requireString(p, "sessionId", method);
      const artifactId = requireString(p, "artifactId", method);
      const download = artifactDownload({ services, sessionId, artifactId });
      const artifact = download.artifact;
      if (!download.text) {
        return {
          artifact,
          absolutePath: download.file,
          encoding: "binary" as const,
          ...(artifact.previewText ? { previewText: artifact.previewText } : {}),
          contentType: download.contentType,
          hash: artifact.hash,
          bytes: artifact.bytes ?? null,
          downloadPath: `/artifact/${encodeURIComponent(sessionId)}/${encodeURIComponent(artifactId)}`,
        };
      }
      const total = artifact.bytes ?? 0;
      const offset = Math.max(0, Math.min(typeof p.offset === "number" ? Math.floor(p.offset) : 0, total));
      const limit = Math.max(1, Math.min(typeof p.limit === "number" ? Math.floor(p.limit) : 64 * 1024, 1024 * 1024));
      const buffer = readFileSync(download.file);
      const slice = buffer.subarray(offset, offset + limit);
      return {
        artifact,
        absolutePath: download.file,
        encoding: "text" as const,
        downloadPath: `/artifact/${encodeURIComponent(sessionId)}/${encodeURIComponent(artifactId)}`,
        contentType: download.contentType,
        offset,
        nextOffset: offset + slice.length,
        totalBytes: buffer.length,
        hasMore: offset + slice.length < buffer.length,
        content: redactText(slice.toString("utf8")),
      };
    }

    case "llm.providers":
      return llm.list();

    case "llm.status":
      return llm.status();

    case "llm.select": {
      const p = (params ?? {}) as { provider?: unknown; model?: unknown; apiKey?: unknown; protocol?: unknown; thinkingEffort?: unknown };
      if (typeof p.provider !== "string") {
        throw new Error('llm.select 需要 params 形如 { "provider": "local-llm", "model": "Spark-X2.5-4B" }');
      }
      const effort = p.thinkingEffort;
      return llm.select({
        provider: p.provider,
        model: typeof p.model === "string" ? p.model : undefined,
        apiKey: typeof p.apiKey === "string" ? p.apiKey : undefined,
        protocol: typeof p.protocol === "string" ? p.protocol as import("./providers/types.ts").LlmProtocol : undefined,
        thinkingEffort: isThinkingEffort(p.thinkingEffort) ? p.thinkingEffort : undefined,
      });
    }

    case "llm.provider.upsert":
      return llm.upsertProvider(requireStoredProvider(params));

    case "llm.provider.install": {
      const id = requireString((params ?? {}) as Record<string, unknown>, "id", "llm.provider.install");
      return llm.installFromPreset(id);
    }

    case "llm.provider.remove": {
      const p = (params ?? {}) as { id?: unknown };
      if (typeof p.id !== "string" || !p.id.trim()) {
        throw new RuntimeError("INVALID_INPUT", "llm.provider.remove 需要 params.id 为非空字符串");
      }
      return llm.removeProvider(p.id.trim());
    }

    case "llm.provider.test":
      return llm.testProvider(requireString((params ?? {}) as Record<string, unknown>, "id", "llm.provider.test"));

    case "llm.provider.models":
      return llm.providerModels(requireString((params ?? {}) as Record<string, unknown>, "id", "llm.provider.models"));

    case "llm.provider.preview":
      return llm.previewModels(params);

    case "llm.chat": {
      const p = (params ?? {}) as { messages?: unknown; temperature?: unknown; maxTokens?: unknown; sessionId?: unknown };
      const messages = parseChatMessages(p.messages);
      if (!messages) {
        throw new Error('llm.chat 需要 params 形如 { "messages": [{ "role": "user", "content": "..." }] }');
      }
      return llm.chat(messages, {
        temperature: typeof p.temperature === "number" ? p.temperature : undefined,
        maxTokens: typeof p.maxTokens === "number" ? p.maxTokens : undefined,
        ...(typeof p.sessionId === "string" && p.sessionId.trim() ? { sessionId: p.sessionId.trim() } : {}),
      });
    }

    case "ollama.status":
      return llm.ollamaStatus();

    case "ollama.start":
      return llm.ollamaStart();

    case "ollama.stop":
      return llm.ollamaStop();

    case "workspace.list":
      return {
        home: cfg.jobWorkspaceRoot ?? path.join(cfg.storeDir, "workspaces"),
        platform: process.platform,
        items: listWorkspaces(cfg),
      };

    case "workspace.create": {
      const p = (params ?? {}) as { name?: unknown; path?: unknown };
      if (typeof p.name !== "string") {
        throw new Error('workspace.create 需要 params 形如 { "name": "MyLab" }');
      }
      return createWorkspace(p.name, typeof p.path === "string" ? p.path : undefined, cfg);
    }

    case "workspace.add": {
      const p = (params ?? {}) as { path?: unknown };
      if (typeof p.path !== "string") {
        throw new Error('workspace.add 需要 params 形如 { "path": "/home/user/proj" }');
      }
      return addWorkspaceFolder(p.path, cfg);
    }

    case "workspace.mkdir": {
      const p = (params ?? {}) as { path?: unknown; name?: unknown };
      if (typeof p.path !== "string" || typeof p.name !== "string") {
        throw new Error('workspace.mkdir 需要 params 形如 { "path": "/home/user", "name": "new-lab" }');
      }
      return createSubdirectory(p.path, p.name, cfg);
    }

    case "workspace.list_dir": {
      const p = (params ?? {}) as { path?: unknown; limit?: unknown };
      if (typeof p.path !== "string") {
        throw new Error('workspace.list_dir 需要 params 形如 { "path": "..." }');
      }
      const limit = typeof p.limit === "number" && p.limit > 0 ? Math.min(500, p.limit) : 200;
      return { entries: listDirEntries(p.path, limit, cfg) };
    }

    case "workspace.attachment.import": {
      const p = (params ?? {}) as { workspaceId?: unknown; roots?: unknown; files?: unknown };
      if (typeof p.workspaceId !== "string" || !Array.isArray(p.roots) || !Array.isArray(p.files)) {
        throw new Error('workspace.attachment.import 需要 workspaceId、roots 和 files');
      }
      const roots = p.roots.map((item) => {
        const value = item as { name?: unknown; kind?: unknown };
        if (typeof value?.name !== "string" || (value.kind !== "file" && value.kind !== "dir")) {
          throw new Error("附件条目缺少名称或类型");
        }
        return { name: value.name, kind: value.kind as "file" | "dir" };
      });
      const files = p.files.map((item) => {
        const value = item as { relativePath?: unknown; contentBase64?: unknown };
        if (typeof value?.relativePath !== "string" || typeof value.contentBase64 !== "string") {
          throw new Error("附件文件缺少相对路径或内容");
        }
        return { relativePath: value.relativePath, contentBase64: value.contentBase64 };
      });
      return { attachments: importWorkspaceAttachments(p.workspaceId, roots, files, cfg) };
    }

    case "runtime.status":
      return {
        version: VERSION,
        port,
        mounted: registry.list(),
        registered: registry.describe(),
        swarmReady: true,
      };

    case "store.read": {
      const p = (params ?? {}) as { key?: unknown };
      if (typeof p.key !== "string" || !STORE_KEY_RE.test(p.key)) {
        throw new Error("store.read 需要 params 形如 { \"key\": \"web-ui\" }（key 仅允许字母数字._-）");
      }
      return { value: storeRead(cfg, p.key) };
    }

    case "store.write": {
      const p = (params ?? {}) as { key?: unknown; value?: unknown; merge?: boolean };
      if (typeof p.key !== "string" || !STORE_KEY_RE.test(p.key)) {
        throw new Error("store.write 需要 params 形如 { \"key\": \"web-ui\", \"value\": {...} }");
      }
      const value = p.key === EXECUTION_SETTINGS_KEY ? parseExecutionSettings(p.value) : p.key === "web-ui" && p.merge === true
        ? { ...((storeRead(cfg, p.key) ?? {}) as object), ...(p.value as object) } : p.value;
      storeWrite(cfg, p.key, value);
      const file = path.join(storeDirOf(cfg), `${p.key}.json`);
      return { ok: true, file };
    }

    case "swarm.create_team": {
      const p = (params ?? {}) as { goal?: unknown; projectId?: unknown; intent?: unknown };
      if (typeof p.goal !== "string") {
        throw new Error('swarm.create_team 需要 params 形如 { "goal": "..." }（goal 必须为非空字符串）');
      }
      return coordinator.createTeam(p.goal, {
        ...(p.projectId ? { projectId: String(p.projectId) } : {}),
        ...(p.intent !== undefined ? { intent: p.intent } : {}),
      });
    }

    case "swarm.dispatch": {
      const p = (params ?? {}) as { teamId?: unknown };
      if (typeof p.teamId !== "string") {
        throw new Error('swarm.dispatch 需要 params 形如 { "teamId": "..." }');
      }
      return coordinator.dispatch(p.teamId);
    }

    case "swarm.status":
      return coordinator.status();

    case "swarm.archive":
      return coordinator.archive();

    case "swarm.blackboard":
      return coordinator.blackboard();

    case "swarm.evolution":
      return coordinator.evolution();

    case "swarm.experiences":
      return coordinator.experiences();

    case "swarm.capabilities":
      return coordinator.capabilities();

    case "capability.list":
      return registry.list();

    case "capability.panels":
      return { panels: registry.panels() };

    case "capability.dock":
      return { panes: registry.dockPanes() };

    case "capability.mount": {
      const p = (params ?? {}) as { name?: unknown };
      if (typeof p.name !== "string") {
        throw new Error('capability.mount 需要 params 形如 { "name": "kb-recipes" }');
      }
      await registry.mount(p.name, ctx);
      return registry.list();
    }

    case "capability.unmount": {
      const p = (params ?? {}) as { name?: unknown };
      if (typeof p.name !== "string") {
        throw new Error('capability.unmount 需要 params 形如 { "name": "kb-recipes" }');
      }
      await registry.unmount(p.name);
      return registry.list();
    }

    // ── 集群协同 cluster.*（运行时由 "cluster" Cordis 插件持有，RPC 只做入参校验）──
    case "cluster.create": {
      const p = (params ?? {}) as { seed?: unknown; nodeCount?: unknown };
      return callClusterService(registry, ctx, "create", [
        {
          ...(typeof p.seed === "number" ? { seed: p.seed } : {}),
          ...(typeof p.nodeCount === "number" ? { nodeCount: p.nodeCount } : {}),
        },
      ]);
    }

    case "cluster.run": {
      const p = (params ?? {}) as { steps?: unknown };
      return callClusterService(registry, ctx, "run", [typeof p.steps === "number" ? p.steps : undefined]);
    }

    case "cluster.status":
      return callClusterService(registry, ctx, "status");

    case "cluster.snapshot":
      return callClusterService(registry, ctx, "snapshot", [(params as { step?: number })?.step]);

    case "cluster.topology":
      return callClusterService(registry, ctx, "topology");

    case "cluster.node_state":
      return callClusterService(registry, ctx, "nodeState");

    case "cluster.consensus_run": {
      const p = (params ?? {}) as { engine?: unknown; f?: unknown; byzantine?: unknown; maxRounds?: unknown };
      return callClusterService(registry, ctx, "consensusRun", [
        {
          engine: p.engine === "pbft" ? "pbft" : "gossip",
          f: typeof p.f === "number" ? p.f : undefined,
          byzantine: Array.isArray(p.byzantine) ? (p.byzantine as string[]) : undefined,
          maxRounds: typeof p.maxRounds === "number" ? p.maxRounds : undefined,
        },
      ]);
    }

    case "cluster.schedule_run": {
      const p = (params ?? {}) as { seed?: unknown; generations?: unknown };
      return callClusterService(registry, ctx, "scheduleRun", [
        {
          seed: typeof p.seed === "number" ? p.seed : undefined,
          generations: typeof p.generations === "number" ? p.generations : undefined,
        },
      ]);
    }

    case "cluster.bench_run": {
      const p = (params ?? {}) as { seeds?: unknown; outDir?: unknown };
      return callClusterService(registry, ctx, "benchRun", [
        {
          seeds: Array.isArray(p.seeds) ? (p.seeds as number[]) : undefined,
          outDir: typeof p.outDir === "string" ? p.outDir : undefined,
        },
      ]);
    }

    case "cluster.bench_report": {
      const p = (params ?? {}) as { outDir?: unknown };
      return callClusterService(registry, ctx, "benchReport", [typeof p.outDir === "string" ? p.outDir : undefined]);
    }

    case "cluster.chaos_inject": {
      const p = (params ?? {}) as { seeds?: unknown };
      return callClusterService(registry, ctx, "chaosInject", [
        { seeds: Array.isArray(p.seeds) ? (p.seeds as number[]) : undefined },
      ]);
    }

    case "cluster.chaos_report":
      return callClusterService(registry, ctx, "chaosReport");

    case "cluster.events": {
      const p = (params ?? {}) as { limit?: unknown };
      return callClusterService(registry, ctx, "events", [typeof p.limit === "number" ? p.limit : undefined]);
    }

    case "cluster.checkpoint": {
      const p = (params ?? {}) as { taskId?: unknown; steps?: unknown; captureCostSteps?: unknown };
      return callClusterService(registry, ctx, "checkpoint", [
        {
          taskId: p.taskId,
          steps: Array.isArray(p.steps) ? p.steps : undefined,
          captureCostSteps: typeof p.captureCostSteps === "number" ? p.captureCostSteps : undefined,
        },
      ]);
    }

    case "cluster.suspend": {
      const p = (params ?? {}) as { taskId?: unknown; steps?: unknown; captureCostSteps?: unknown };
      return callClusterService(registry, ctx, "suspend", [
        {
          taskId: p.taskId,
          steps: Array.isArray(p.steps) ? p.steps : undefined,
          captureCostSteps: typeof p.captureCostSteps === "number" ? p.captureCostSteps : undefined,
        },
      ]);
    }

    case "cluster.resume": {
      const p = (params ?? {}) as { taskId?: unknown };
      return callClusterService(registry, ctx, "resume", [{ taskId: p.taskId }]);
    }

    case "cluster.isolate": {
      const p = (params ?? {}) as { nodeId?: unknown; reason?: unknown };
      return callClusterService(registry, ctx, "isolate", [{ nodeId: p.nodeId, reason: p.reason }]);
    }

    case "cluster.circuit_status":
      return callClusterService(registry, ctx, "circuitStatus");

    case "cluster.recovery": {
      const p = (params ?? {}) as { kind?: unknown; targets?: unknown; step?: unknown; components?: unknown };
      return callClusterService(registry, ctx, "recovery", [
        {
          kind: p.kind,
          targets: Array.isArray(p.targets) ? p.targets : undefined,
          step: typeof p.step === "number" ? p.step : undefined,
          components: Array.isArray(p.components) ? p.components : undefined,
        },
      ]);
    }

    case "cluster.recovery_report":
      return callClusterService(registry, ctx, "recoveryReport");

    case "cluster.diag_run": {
      const p = (params ?? {}) as { seed?: unknown; rounds?: unknown };
      return callClusterService(registry, ctx, "diagRun", [
        {
          seed: typeof p.seed === "number" ? p.seed : undefined,
          rounds: typeof p.rounds === "number" ? p.rounds : undefined,
        },
      ]);
    }

    case "cluster.diag_report":
      return callClusterService(registry, ctx, "diagReport");

    case "cluster.diag_evolve": {
      const p = (params ?? {}) as { seed?: unknown; rounds?: unknown };
      return callClusterService(registry, ctx, "diagEvolve", [
        {
          seed: typeof p.seed === "number" ? p.seed : undefined,
          rounds: typeof p.rounds === "number" ? p.rounds : undefined,
        },
      ]);
    }

    case "cluster.trace_export": {
      const p = (params ?? {}) as { seed?: unknown; faultId?: unknown; variantSeed?: unknown; outDir?: unknown };
      return callClusterService(registry, ctx, "traceExport", [
        {
          seed: typeof p.seed === "number" ? p.seed : undefined,
          faultId: typeof p.faultId === "string" ? p.faultId : undefined,
          variantSeed: typeof p.variantSeed === "number" ? p.variantSeed : undefined,
          outDir: typeof p.outDir === "string" ? p.outDir : undefined,
        },
      ]);
    }

    case "cluster.diag_library":
      return callClusterService(registry, ctx, "diagLibrary");

    case "cluster.eval_run": {
      const p = (params ?? {}) as { seed?: unknown; rounds?: unknown };
      return callClusterService(registry, ctx, "evalRun", [
        {
          seed: typeof p.seed === "number" ? p.seed : undefined,
          rounds: typeof p.rounds === "number" ? p.rounds : undefined,
        },
      ]);
    }

    case "cluster.eval_report":
      return callClusterService(registry, ctx, "evalReport");

    case "cluster.drift_run": {
      const p = (params ?? {}) as { seed?: unknown };
      return callClusterService(registry, ctx, "driftRun", [{ seed: typeof p.seed === "number" ? p.seed : undefined }]);
    }

    case "cluster.eval_evolve": {
      const p = (params ?? {}) as { seed?: unknown; rounds?: unknown };
      return callClusterService(registry, ctx, "evalEvolve", [
        {
          seed: typeof p.seed === "number" ? p.seed : undefined,
          rounds: typeof p.rounds === "number" ? p.rounds : undefined,
        },
      ]);
    }

    case "cluster.eval_suite": {
      const p = (params ?? {}) as { seed?: unknown };
      return callClusterService(registry, ctx, "evalSuite", [{ seed: typeof p.seed === "number" ? p.seed : undefined }]);
    }

    // ── 会话画布 swarm.canvas.*（运行时由 "canvas" Cordis 插件提供）──
    case "swarm.canvas.snapshot": {
      const teamId = typeof p.teamId === "string" ? p.teamId : undefined;
      if (!registry.isMounted("canvas")) await registry.mount("canvas", ctx);
      return registry.call("swarm.canvas.snapshot", [teamId === undefined ? {} : { teamId }]);
    }

    case "swarm.canvas.stage_logs":
      return callPluginService(registry, ctx, "canvas", "swarm.canvas.stage_logs", [
        {
          ...(typeof p.teamId === "string" ? { teamId: p.teamId } : {}),
          stage: requireString(p, "stage", method),
        },
      ]);

    // ── 会话行操作 session.ops.*（运行时由 "session-ops" Cordis 插件提供）──
    case "session.ops.rename":
      return callPluginService(registry, ctx, "session-ops", "session.ops.rename", [
        requireString(p, "sessionId", method),
        requireString(p, "title", method),
      ]);

    case "session.ops.fork":
      return callPluginService(registry, ctx, "session-ops", "session.ops.fork", [
        requireString(p, "sessionId", method),
        typeof p.messageId === "string" ? p.messageId : undefined,
      ]);

    case "session.ops.archive":
      return callPluginService(registry, ctx, "session-ops", "session.ops.archive", [
        requireString(p, "sessionId", method),
      ]);

    case "session.ops.restore":
      return callPluginService(registry, ctx, "session-ops", "session.ops.restore", [
        requireString(p, "sessionId", method),
      ]);

    case "session.ops.archived":
      return callPluginService(registry, ctx, "session-ops", "session.ops.archived", [
        typeof p.limit === "number" ? p.limit : undefined,
      ]);

    case "session.ops.search":
      return callPluginService(registry, ctx, "session-ops", "session.ops.search", [
        requireString(p, "query", method),
        typeof p.limit === "number" ? p.limit : undefined,
      ]);

    // ── 工作区行操作 workspace.ops.*（运行时由 "workspace-ops" Cordis 插件提供）──
    case "workspace.ops.rename":
      return callPluginService(registry, ctx, "workspace-ops", "workspace.ops.rename", [
        requireString(p, "workspaceId", method),
        requireString(p, "name", method),
      ]);

    case "workspace.ops.remove":
      return callPluginService(registry, ctx, "workspace-ops", "workspace.ops.remove", [
        requireString(p, "workspaceId", method),
      ]);

    case "workspace.ops.browse":
      return callPluginService(registry, ctx, "workspace-ops", "workspace.ops.browse", [
        typeof p.path === "string" ? p.path : undefined,
      ]);

    // ── 技能库 skill.*（运行时由 "skill" Cordis 插件提供）──
    case "skill.list":
      return callPluginService(registry, ctx, "skill", "skill.registry.list", []);

    case "skill.read":
      return callPluginService(registry, ctx, "skill", "skill.registry.read", [
        requireString(p, "skillId", method),
      ]);

    case "skill.match":
      return callPluginService(registry, ctx, "skill", "skill.registry.match", [
        requireString(p, "query", method),
        typeof p.limit === "number" ? p.limit : undefined,
      ]);

    case "skill.create":
      return callPluginService(registry, ctx, "skill", "skill.registry.create", [
        requireString(p, "name", method),
        typeof p.description === "string" ? p.description : "",
        requireString(p, "content", method),
        Array.isArray(p.tags) ? p.tags : undefined,
      ]);

    case "skill.update":
      return callPluginService(registry, ctx, "skill", "skill.registry.update", [
        requireString(p, "skillId", method),
        p.patch ?? {},
      ]);

    case "skill.remove":
      return callPluginService(registry, ctx, "skill", "skill.registry.remove", [
        requireString(p, "skillId", method),
      ]);

    // ── DSH 技能导入 skill.import.*（运行时由 "skill-import" Cordis 插件提供）──
    case "skill.import.scan":
    case "skill.import.preview":
    case "skill.import.import":
      return callPluginService(registry, ctx, "skill-import", method, [p]);

    // ── DSH hooks 桥 hooks.bridge.*（运行时由 "hooks" Cordis 插件提供）──
    case "hooks.bridge.list":
      return callPluginService(registry, ctx, "hooks", "hooks.bridge.list", []);

    case "hooks.bridge.add":
      return callPluginService(registry, ctx, "hooks", "hooks.bridge.add", [p]);

    case "hooks.bridge.remove":
      return callPluginService(registry, ctx, "hooks", "hooks.bridge.remove", [
        requireString(p, "id", method),
      ]);

    case "hooks.bridge.setEnabled":
      return callPluginService(registry, ctx, "hooks", "hooks.bridge.setEnabled", [
        requireString(p, "id", method),
        p.enabled === true,
      ]);

    case "hooks.bridge.fire":
      return callPluginService(registry, ctx, "hooks", "hooks.bridge.fire", [p]);

    case "hooks.bridge.recent":
      return callPluginService(registry, ctx, "hooks", "hooks.bridge.recent", [
        typeof p.limit === "number" ? p.limit : undefined,
      ]);

    // ── DSH 插件包宿主 dsh.host.*（运行时由 "dsh-compat" Cordis 插件提供）──
    case "dsh.host.load":
      return callPluginService(registry, ctx, "dsh-compat", "dsh.host.load", [
        requireString(p, "packageDir", method),
        typeof p.config === "object" && p.config !== null ? (p.config as Record<string, unknown>) : {},
      ]);

    case "dsh.host.list":
      return callPluginService(registry, ctx, "dsh-compat", "dsh.host.list", []);

    case "dsh.host.contributions":
      return callPluginService(registry, ctx, "dsh-compat", "dsh.host.contributions", [
        typeof p.name === "string" ? p.name : undefined,
      ]);

    case "dsh.host.unload":
      return callPluginService(registry, ctx, "dsh-compat", "dsh.host.unload", [
        requireString(p, "name", method),
      ]);

    case "dsh.host.listeners":
      return callPluginService(registry, ctx, "dsh-compat", "dsh.host.listeners", []);

    // ── 上下文预算 context.budget.*（运行时由 "context" Cordis 插件提供）──
    case "context.budget.usage":
      return callPluginService(registry, ctx, "context", "context.budget.usage", [
        requireString(p, "sessionId", method),
      ]);

    case "context.budget.snapshot":
      return callPluginService(registry, ctx, "context", "context.budget.snapshot", [
        requireString(p, "sessionId", method),
      ]);

    case "context.budget.inject":
      return callPluginService(registry, ctx, "context", "context.budget.inject", [
        requireString(p, "sessionId", method),
        {
          name: requireString(p, "name", method),
          content: requireString(p, "content", method),
          ...(typeof p.form === "string" ? { form: p.form } : {}),
          ...(typeof p.summary === "string" ? { summary: p.summary } : {}),
        },
      ]);

    case "context.budget.listInjections":
      return callPluginService(registry, ctx, "context", "context.budget.listInjections", [
        requireString(p, "sessionId", method),
        typeof p.limit === "number" ? p.limit : undefined,
      ]);

    case "context.budget.compress":
      return callPluginService(registry, ctx, "context", "context.budget.compress", [
        requireString(p, "sessionId", method),
        typeof p.keepLast === "number" ? { keepLast: p.keepLast } : {},
      ]);

    // ── 作业控制台 jobs.console.*（运行时由 "jobs" Cordis 插件提供）──
    case "jobs.console.list":
      return callPluginService(registry, ctx, "jobs", "jobs.console.list", [p]);

    case "jobs.console.get":
      return callPluginService(registry, ctx, "jobs", "jobs.console.get", [
        { jobId: requireString(p, "jobId", method) },
      ]);

    case "jobs.console.read":
    case "jobs.console.follow":
      return callPluginService(registry, ctx, "jobs", method, [
        {
          jobId: requireString(p, "jobId", method),
          ...(typeof p.offset === "number" ? { offset: p.offset } : {}),
          ...(typeof p.limit === "number" ? { limit: p.limit } : {}),
        },
      ]);

    case "jobs.console.kill":
      return callPluginService(registry, ctx, "jobs", "jobs.console.kill", [
        { jobId: requireString(p, "jobId", method) },
      ]);

    case "jobs.console.wait":
      return callPluginService(registry, ctx, "jobs", "jobs.console.wait", [
        {
          jobId: requireString(p, "jobId", method),
          ...(typeof p.timeoutMs === "number" ? { timeoutMs: p.timeoutMs } : {}),
        },
      ]);

    // ── 外部 MCP 服务器 mcp.*（运行时由 "mcp" Cordis 插件提供）──
    case "mcp.list":
      return callPluginService(registry, ctx, "mcp", "mcp.client.list", []);

    case "mcp.add":
      return callPluginService(registry, ctx, "mcp", "mcp.client.add", [p]);

    case "mcp.remove":
      return callPluginService(registry, ctx, "mcp", "mcp.client.remove", [
        requireString(p, "serverId", method),
      ]);

    case "mcp.tools":
      return callPluginService(registry, ctx, "mcp", "mcp.client.tools", [
        typeof p.serverId === "string" ? p.serverId : undefined,
      ]);

    case "mcp.call":
      return callPluginService(registry, ctx, "mcp", "mcp.client.call", [
        requireString(p, "serverId", method),
        requireString(p, "tool", method),
        p.arguments ?? {},
      ]);

    // ── 资源获取 resource.fetch.*（运行时由 "resource-fetch" Cordis 插件提供）──
    case "resource.fetch.plan":
    case "resource.fetch.download":
    case "resource.fetch.progress":
    case "resource.fetch.list":
    case "resource.fetch.verify":
      return callPluginService(registry, ctx, "resource-fetch", method, [p]);

    // ── 联网检索 web.net.*（运行时由 "web" Cordis 插件提供）──
    case "web.fetch":
      return callPluginService(registry, ctx, "web", "web.net.fetch", [
        {
          url: requireString(p, "url", method),
          ...(typeof p.maxBytes === "number" ? { maxBytes: p.maxBytes } : {}),
          ...(typeof p.timeoutMs === "number" ? { timeoutMs: p.timeoutMs } : {}),
        },
      ]);

    case "web.search":
      return callPluginService(registry, ctx, "web", "web.net.search", [
        {
          query: requireString(p, "query", method),
          ...(typeof p.source === "string" ? { source: p.source } : {}),
          ...(typeof p.limit === "number" ? { limit: p.limit } : {}),
        },
      ]);

    case "web.status":
      return callPluginService(registry, ctx, "web", "web.net.status", []);

    // ── 失败回流知识库 knowledge.feedback.*（运行时由 "knowledge-feedback" Cordis 插件提供）──
    case "knowledge.feedback.collect":
      return callPluginService(registry, ctx, "knowledge-feedback", "knowledge.feedback.collect", [
        {
          ...(typeof p.sessionId === "string" ? { sessionId: p.sessionId } : {}),
          ...(typeof p.runId === "string" ? { runId: p.runId } : {}),
          ...(typeof p.limit === "number" ? { limit: p.limit } : {}),
        },
      ]);

    case "knowledge.feedback.distill":
      return callPluginService(registry, ctx, "knowledge-feedback", "knowledge.feedback.distill", [
        { runId: requireString(p, "runId", method), lesson: p.lesson },
      ]);

    case "knowledge.feedback.suggest":
      return callPluginService(registry, ctx, "knowledge-feedback", "knowledge.feedback.suggest", [
        { query: requireString(p, "query", method), ...(typeof p.limit === "number" ? { limit: p.limit } : {}) },
      ]);

    // ── 图稿工坊 figure.workshop.*（运行时由 "figure" Cordis 插件提供）──
    case "figure.workshop.outline":
    case "figure.workshop.write":
    case "figure.workshop.read":
    case "figure.workshop.latex":
    case "figure.workshop.check":
    case "figure.workshop.export":
      return callPluginService(registry, ctx, "figure", method, [
        {
          ...p,
          sessionId: requireString(p, "sessionId", method),
          name: requireString(p, "name", method),
        },
      ]);

    default:
      // 其余视为 "service.method"：params 为位置参数数组；先按需挂载声明该服务的能力
      await registry.ensureServiceMounted(method, ctx);
      return registry.call(method, Array.isArray(params) ? params : []);
  }
}

/** 静态文件根：web/dist（前端构建产物，与 runtime 同仓，随项目打包迁移） */
function webDistDir(cfg: RuntimeConfig): string {
  return path.join(cfg.repoRoot, "web", "dist");
}

/** SPA 静态资源 MIME */
const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json",
};

/**
 * DSH 客户端插件资产根：settings.yaml 的 ui.dshAssetDirs → CORDISWARM_DSH_ASSETS_DIR → ~/.cordiswarm/dsh-client。
 * 前端 DSH 宿主按 /dsh-assets 前缀取回平台产物与插件客户端 bundle。
 */
export function dshAssetRoots(cfg: RuntimeConfig): string[] {
  const configured = (cfg.project.ui as { dshAssetDirs?: unknown }).dshAssetDirs;
  const fromConfig = Array.isArray(configured) ? configured.filter((item): item is string => typeof item === "string") : [];
  const fromEnv = (process.env.CORDISWARM_DSH_ASSETS_DIR ?? "")
    .split(path.delimiter)
    .map((item) => item.trim())
    .filter((item) => item !== "");
  const roots = [...fromConfig, ...fromEnv, path.join(homedir(), ".cordiswarm", "dsh-client")].map((dir) => path.resolve(dir));
  return [...new Set(roots)].filter((dir) => existsSync(dir));
}

/** 托管 DSH 资产：多根顺序取首个命中文件，解析后越出根目录的路径直接跳过。 */
function serveDshAsset(cfg: RuntimeConfig, res: import("node:http").ServerResponse, pathname: string): void {
  const relative = decodeURIComponent(pathname.replace(/^\/dsh-assets\/?/, ""));
  for (const root of dshAssetRoots(cfg)) {
    const resolved = path.resolve(root, relative);
    const rel = path.relative(root, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
    if (!existsSync(resolved) || !statSync(resolved).isFile()) continue;
    const ext = path.extname(resolved).toLowerCase();
    // 资产按指纹不敏感：短期强缓存，宿主重复装载时不再整包重下
    res.writeHead(200, { "content-type": STATIC_MIME[ext] ?? "application/octet-stream", "cache-control": "public, max-age=3600" });
    res.end(readFileSync(resolved));
    return;
  }
  res.writeHead(404, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ ok: false, error: "DSH 资产未找到：" + relative }));
}

/** 提供静态文件（含 SPA fallback 到 index.html）；web/dist 不存在时给出可读提示 */
function serveStatic(cfg: RuntimeConfig, req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, pathname: string): void {
  const root = webDistDir(cfg);
  const base = pathname === "/" ? "index.html" : pathname.replace(/^\//, "");
  const rootAbs = path.resolve(root);
  const resolved = path.resolve(rootAbs, base);
  // 防穿越：解析后必须仍在 root 内（relative 判定，排除同级前缀目录）
  const rel = path.relative(rootAbs, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "404 Not Found" }));
    return;
  }
  if (!existsSync(resolved)) {
    // SPA fallback：未知路径回 index.html（客户端路由接管）
    if (existsSync(path.join(root, "index.html"))) {
      res.writeHead(200, { "content-type": STATIC_MIME[".html"] });
      res.end(readFileSync(path.join(root, "index.html")));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "web/dist 未构建。请在 web/ 下执行 npm run build 后重试。" }));
    return;
  }
  const ext = path.extname(resolved).toLowerCase() || ".html";
  res.writeHead(200, { "content-type": STATIC_MIME[ext] ?? "application/octet-stream" });
  res.end(readFileSync(resolved));
}

/** 启动 RPC 服务器：注册 6 插件（不挂载），监听 127.0.0.1:port，并托管 web/dist。 */
export async function startServer(opts: {
  port?: number;
  desktopToken?: string;
  desktopVersion?: string;
  registry?: CapabilityRegistry;
  coordinator?: SwarmCoordinator;
  cfg?: RuntimeConfig;
  llm?: LlmProviderManager;
} = {}): Promise<ServerHandle> {
  const cfg = opts.cfg ?? loadConfig({ storeDir: opts.coordinator?.store.dir });
  const llm = opts.llm ?? new LlmProviderManager(cfg);
  const registry = opts.registry ?? new CapabilityRegistry();
  const kernel = new Kernel();
  const ctx = kernel.ctx;
  // 协调器复用 server 的 registry 与 kernel ctx，保证同一实例、状态一致
  const coordinator = opts.coordinator ?? new SwarmCoordinator({
    registry,
    ctx,
    cfg,
    llm,
    brain: new LLMBrain({ resolve: () => llm.resolveRuntime() }),
  });
  if (opts.coordinator) coordinator.setLlm(llm);
  const services = getResearchServices(cfg, coordinator.store, coordinator, llm, registry);
  setSharedProcessJobManager(cfg.storeDir, services.jobs);
  // DSH 插件兼容层桥接：设置落盘、会话只读投影与 LLM 供应商读取面都走真实实例
  setDshCompatBridges({
    settingsFile: path.join(cfg.storeDir, "dsh-settings.json"),
    llm: {
      listProviders: () => llm.list().providers,
      providerInfo: (provider: string) => llm.list().providers.find((item) => item.id === provider) ?? null,
      listModels: (provider: string) => Promise.resolve(llm.list().providers.find((item) => item.id === provider)?.models ?? []),
      current: () => llm.status(),
    },
    sessions: {
      list: (input) => services.sessions.list(input),
      get: (input) => {
        const sessionId = typeof input.sessionId === "string" ? input.sessionId : "";
        return services.sessions.get({
          sessionId,
          ...(typeof input.afterMessageSequence === "number" ? { afterMessageSequence: input.afterMessageSequence } : {}),
          ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
          ...(input.tail === true ? { tail: true } : {}),
        });
      },
    },
  });
  registerBuiltinCapabilities(registry, cfg);
  const port = opts.port ?? cfg.rpcPort;
  /** 活动的事件订阅：Runtime 关闭时统一结束，避免悬挂连接。 */
  const activeStreams = new Set<import("node:http").ServerResponse>();
  let installers: DesktopInstallerCache | undefined;
  let desktopOffer: Awaited<ReturnType<typeof checkDesktopUpdate>> = null;

  const server = createServer(async (req, res) => {
    if (opts.desktopToken) {
      const authenticated = req.headers["x-cordiswarm-desktop"] === opts.desktopToken;
      // WKWebView can set headers on the initial navigation only. Its cookie store is private to this window.
      const mac = process.platform === "darwin";
      const cookie = "cordiswarm=" + opts.desktopToken;
      const validCookie = mac && req.headers.cookie?.split(/;\s*/).includes(cookie);
      if (!authenticated && !validCookie) {
        res.writeHead(403);
        res.end();
        return;
      }
      if (mac && authenticated && req.method === "GET") {
        res.setHeader("Set-Cookie", cookie + "; Path=/; HttpOnly; SameSite=Strict");
        res.setHeader("Content-Security-Policy", "connect-src 'self'; img-src 'self' data: blob: https:; frame-src 'none'");
      }
    }
    const pathname = (req.url ?? "/").split("?")[0];
    if (opts.desktopToken && opts.desktopVersion && req.method === "GET" &&
        (pathname === "/desktop/version" || pathname === "/desktop/update")) {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "application/json");
      try {
        const update = pathname === "/desktop/update" ? await checkDesktopUpdate(opts.desktopVersion) : undefined;
        if (update !== undefined) desktopOffer = update;
        res.end(JSON.stringify({ version: opts.desktopVersion, update }));
      } catch {
        res.writeHead(503);
        res.end(JSON.stringify({ version: opts.desktopVersion }));
      }
      return;
    }
    if (installers && (pathname === "/desktop/download" || pathname === "/desktop/reveal")) {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "application/json");
      try {
        if (req.method === "POST" && pathname === "/desktop/download") {
          let body = "";
          for await (const chunk of req) body += chunk;
          const requested = JSON.parse(body) as { version?: string };
          if (!desktopOffer || requested.version !== desktopOffer.version) throw new Error("请重新检查更新后再下载");
          installers.start(desktopOffer);
        } else if (req.method === "POST" && pathname === "/desktop/reveal") {
          await installers.reveal();
        } else if (req.method !== "GET" || pathname !== "/desktop/download") {
          res.writeHead(405); res.end(); return;
        }
        res.end(JSON.stringify(installers.status));
      } catch (error) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }
    // 跨源接入：允许 .design / web 前端在开发态访问控制面（生产同源 /rpc 亦兼容）
    const cors = {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "content-type",
    };

    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    if (req.method === "GET" && pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json", ...cors });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }

    if (req.method === "POST" && pathname === "/rpc/stream") {
      let body = "";
      for await (const chunk of req) body += chunk;
      let parsed: { method?: unknown; params?: unknown };
      try {
        parsed = body ? (JSON.parse(body) as { method?: unknown; params?: unknown }) : {};
      } catch (err) {
        res.writeHead(400, { "content-type": "application/json", ...cors });
        res.end(JSON.stringify({ ok: false, error: `JSON 解析失败：${String(err)}` }));
        return;
      }
      if (parsed.method === "agent.turn.stream") {
        const sp = (parsed.params ?? {}) as { sessionId?: unknown; afterSequence?: unknown };
        const streamSessionId = typeof sp.sessionId === "string" ? sp.sessionId : "";
        if (!streamSessionId) {
          res.writeHead(400, { "content-type": "application/json", ...cors });
          res.end(JSON.stringify({ ok: false, error: "agent.turn.stream 需要 params.sessionId" }));
          return;
        }
        if (!services.store.readSession(streamSessionId)) {
          res.writeHead(404, { "content-type": "application/json", ...cors });
          res.end(JSON.stringify({ ok: false, error: `会话不存在：${streamSessionId}`, code: "NOT_FOUND" }));
          return;
        }
        res.writeHead(200, {
          ...cors,
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        if (typeof res.flushHeaders === "function") res.flushHeaders();
        activeStreams.add(res);
        const turnSend = (event: Record<string, unknown>): void => {
          if (!res.writableEnded) {
            const type = typeof event.type === "string" ? event.type : "message";
            res.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
          }
        };
        const requestedCursor = typeof sp.afterSequence === "number" ? Math.max(0, Math.floor(sp.afterSequence)) : 0;
        const page = services.sessions.stream.read(streamSessionId, requestedCursor);
        if (page.missed) {
          turnSend({ type: "reconnect_required", latestSequence: page.latestSequence });
        } else {
          for (const event of page.events) turnSend(event);
        }
        const unsubscribe = services.sessions.stream.subscribe(streamSessionId, (event) => turnSend(event));
        // 心跳：注释行不进入事件解析，只用于保活与客户端 idle 检测
        const heartbeat = setInterval(() => {
          if (!res.writableEnded) res.write(": ping\n\n");
        }, 15_000);
        res.on("close", () => {
          activeStreams.delete(res);
          clearInterval(heartbeat);
          unsubscribe();
        });
        return;
      }
      if (parsed.method === "swarm.run.stream") {
        const rp = (parsed.params ?? {}) as { runId?: unknown; sessionId?: unknown; afterSequence?: unknown };
        const streamRunId = typeof rp.runId === "string" ? rp.runId : "";
        const paramSessionId = typeof rp.sessionId === "string" ? rp.sessionId : "";
        if ((streamRunId === "") === (paramSessionId === "")) {
          res.writeHead(400, { "content-type": "application/json", ...cors });
          res.end(JSON.stringify({ ok: false, error: "swarm.run.stream 需要 runId 或 sessionId 恰好一个" }));
          return;
        }
        let streamSessionId = paramSessionId;
        if (streamRunId) {
          try {
            streamSessionId = services.runs.get(streamRunId).sessionId;
          } catch (err) {
            res.writeHead(404, { "content-type": "application/json", ...cors });
            res.end(JSON.stringify({ ok: false, error: redactError(err).message, code: "NOT_FOUND" }));
            return;
          }
        }
        res.writeHead(200, {
          ...cors,
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        });
        if (typeof res.flushHeaders === "function") res.flushHeaders();
        activeStreams.add(res);
        res.on("close", () => activeStreams.delete(res));
        const sendEvent = (event: Record<string, unknown>): void => {
          if (!res.writableEnded) {
            const type = typeof event.type === "string" ? event.type : "message";
            res.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
          }
        };
        let cursor = typeof rp.afterSequence === "number" ? Math.max(0, Math.floor(rp.afterSequence)) : 0;
        let closed = false;
        // 心跳与 agent.turn.stream 一致：长任务期间可能长时间没有事件，靠注释行保活，
        // 客户端据此区分"仍在运行"与"对端已死"。
        const heartbeat = setInterval(() => {
          if (!res.writableEnded) res.write(": ping\n\n");
        }, 15_000);
        const stopStream = (): void => {
          closed = true;
          clearInterval(timer);
          clearInterval(heartbeat);
          if (!res.writableEnded) res.end();
        };
        const pump = (): void => {
          if (closed || res.writableEnded) return;
          const page = services.store.readRunEvents(streamSessionId, {
            afterSequence: cursor,
            ...(streamRunId ? { runId: streamRunId } : {}),
            limit: 500,
          });
          if (page.hasMore) {
            sendEvent({
              type: "reconnect_required",
              afterSequence: cursor,
              latestSequence: services.store.lastEventSequence(streamSessionId),
            });
            stopStream();
            return;
          }
          for (const event of page.events) {
            sendEvent(event as unknown as Record<string, unknown>);
            cursor = event.sequence;
          }
          if (streamRunId) {
            const current = services.store.readRun(streamRunId);
            if (current && ["completed", "failed", "stopped"].includes(current.status) && page.events.length === 0) {
              sendEvent({ type: "end", runId: streamRunId, status: current.status, sequence: cursor });
              stopStream();
            }
          }
        };
        const timer = setInterval(pump, 250);
        res.on("close", () => {
          closed = true;
          clearInterval(timer);
          clearInterval(heartbeat);
        });
        pump();
        return;
      }
      if (parsed.method !== "llm.chat.stream") {
        res.writeHead(400, { "content-type": "application/json", ...cors });
        res.end(JSON.stringify({ ok: false, error: "stream endpoint 只支持 llm.chat.stream、swarm.run.stream 与 agent.turn.stream" }));
        return;
      }
      const p = (parsed.params ?? {}) as { messages?: unknown; temperature?: unknown; maxTokens?: unknown };
      const messages = parseChatMessages(p.messages);
      if (!messages) {
        res.writeHead(400, { "content-type": "application/json", ...cors });
        res.end(JSON.stringify({ ok: false, error: 'llm.chat.stream 需要 params.messages 数组' }));
        return;
      }
      res.writeHead(200, {
        ...cors,
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
      if (typeof res.flushHeaders === "function") res.flushHeaders();
      const send = (event: unknown): void => {
        if (!res.writableEnded) {
          const type = typeof event === "object" && event !== null && "type" in event ? String((event as { type: unknown }).type) : "message";
          res.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
        }
      };
      // 生成期间可能长时间不出 token，用心跳保活，避免客户端把慢模型误判为断连。
      const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(": ping\n\n");
      }, 15_000);
      try {
        await llm.chatStream(
          messages,
          {
            temperature: typeof p.temperature === "number" ? p.temperature : undefined,
            maxTokens: typeof p.maxTokens === "number" ? p.maxTokens : undefined,
          },
          send,
        );
      } finally {
        clearInterval(heartbeat);
      }
      if (!res.writableEnded) res.end();
      return;
    }

    if (req.method === "POST" && pathname === "/rpc") {
      let body = "";
      for await (const chunk of req) body += chunk;
      let parsed: { method?: unknown; params?: unknown };
      try {
        parsed = body ? (JSON.parse(body) as { method?: unknown; params?: unknown }) : {};
      } catch (err) {
        res.writeHead(200, { "content-type": "application/json", ...cors });
        res.end(JSON.stringify({ ok: false, error: `JSON 解析失败：${String(err)}` }));
        return;
      }
      const method = typeof parsed.method === "string" ? parsed.method : "";
      try {
        const result = await route(registry, ctx, coordinator, llm, cfg, actualPort(), method, parsed.params, services);
        res.writeHead(200, { "content-type": "application/json", ...cors });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        const failure = redactError(err);
        res.writeHead(200, { "content-type": "application/json", ...cors });
        res.end(
          JSON.stringify({
            ok: false,
            error: failure.message,
            ...(failure instanceof RuntimeError ? { code: failure.code } : {}),
          }),
        );
      }
      return;
    }

    // 产物下载引用：归属校验后按实际路径返回内容
    if (req.method === "GET" && pathname.startsWith("/artifact/")) {
      const segments = pathname.split("/").filter(Boolean);
      if (segments.length !== 3) {
        res.writeHead(404, { "content-type": "application/json", ...cors });
        res.end(JSON.stringify({ ok: false, error: "产物引用格式为 /artifact/<sessionId>/<artifactId>" }));
        return;
      }
      try {
        const download = artifactDownload({
          services,
          sessionId: decodeURIComponent(segments[1]),
          artifactId: decodeURIComponent(segments[2]),
        });
        const buffer = readFileSync(download.file);
        res.writeHead(200, {
          "content-type": download.contentType,
          "content-length": buffer.length,
          "content-disposition": (new URL(req.url ?? "/", "http://localhost").searchParams.has("download") ? "attachment" : "inline") + "; filename*=UTF-8''" + encodeURIComponent(path.basename(download.artifact.relativePath)),
          ...(download.contentType.startsWith("text/html") || download.contentType === "image/svg+xml" ? { "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:" } : {}),
          "x-artifact-hash": download.artifact.hash,
          ...cors,
        });
        res.end(buffer);
      } catch (err) {
        const failure = redactError(err);
        const code = failure instanceof RuntimeError ? failure.code : "NOT_FOUND";
        res.writeHead(code === "ACCESS_DENIED" ? 403 : 404, { "content-type": "application/json", ...cors });
        res.end(JSON.stringify({ ok: false, error: failure.message, code }));
      }
      return;
    }

    // DSH 插件通过 ctx.webServer.register 注册的路由优先于静态托管（/health 与 /rpc 已在前面处理）
    if (dshWebRouteCount() > 0) {
      const pluginRoute = matchDshWebRoute(pathname, req.method ?? "GET");
      if (pluginRoute !== null) {
        await pluginRoute.handler(req, res);
        return;
      }
    }

    // 其余 GET 一律走静态托管（SPA）；/dsh-assets 前缀先走 DSH 客户端插件资产
    if (req.method === "GET") {
      if (pathname === "/dsh-assets" || pathname.startsWith("/dsh-assets/")) {
        serveDshAsset(cfg, res, pathname);
        return;
      }
      serveStatic(cfg, req, res, pathname);
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: `未找到路由：${req.method ?? "?"} ${pathname}` }));
  });

  const actualPort = (): number => {
    const addr = server.address();
    return typeof addr === "object" && addr !== null ? addr.port : port;
  };

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", onError);
      resolve();
    });
  });

  // 仅由成功绑定端口的实例接管未完成的运行。
  if (opts.desktopToken && opts.desktopVersion) {
    installers = new DesktopInstallerCache(path.join(cfg.storeDir, "updates"), opts.desktopVersion);
  }
  void services.runs.recover().catch(error => console.error("[server] 运行恢复失败", error));
  return {
    server,
    registry,
    coordinator,
    llm,
    services,
    port: actualPort(),
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const stream of activeStreams) {
          if (!stream.writableEnded) stream.end();
        }
        server.close(async (err) => {
          if (err) {
            reject(err);
            return;
          }
          await services.sessions.shutdown();
          await services.runs.shutdown();
          await services.jobs.shutdown();
          await installers?.close();
          resolve();
        });
        server.closeAllConnections?.();
      }),
  };
}

/** CLI 演示：挂载 6 能力 → validate + recipe-search → 打印 JSON 摘要 → 卸载退出。 */
export async function runDemo(): Promise<void> {
  const config = loadConfig();
  const registry = new CapabilityRegistry();
  registerBuiltinCapabilities(registry, config);
  const kernel = new Kernel();
  const ctx = kernel.ctx;

  const names = registry.describe().map((c) => c.name);
  try {
    for (const name of names) {
      await registry.mount(name, ctx);
      console.log(`[demo] mounted ${name}`);
    }

    const validate = (await registry.call("kb.engine.validate", [])) as ValidateResult;
    console.log(`[demo] ${validate.summary}`);

    const recipes = (await registry.call("kb.recipes.search", [
      "bootstrap ci 医学影像分类",
      { stage: "validation" },
    ])) as RecipeHit[];
    const top1 = recipes[0];
    console.log(`[demo] top1=${top1?.id ?? "(none)"} score=${top1?.score ?? 0} ${top1?.title ?? ""}`);

    console.log("[demo] result=" + JSON.stringify({ validate, topRecipe: top1 ?? null }, null, 2));

    for (const name of names) {
      await registry.unmount(name);
      console.log(`[demo] unmounted ${name}`);
    }
  } catch (err) {
    console.error("[demo] 失败：", err);
    process.exitCode = 1;
  }
}

/** e2e 直运行：建队 → dispatch → 打印三角色终态 / verdict / metrics+gates / digest / lessons。
 * 强制 DeterministicBrain，保证离线确定性（即便存在 DEEPSEEK_API_KEY 也不参与）。 */
export async function runE2E(): Promise<void> {
  const cfg = loadConfig();
  const coordinator = new SwarmCoordinator({ cfg, brain: new DeterministicBrain() });
  const goal = process.argv[3] ?? "医学影像二分类统计报告验证";
  const { team, tasks } = await coordinator.createTeam(goal);
  console.log(`[e2e] team id=${team.id} goal=${team.goal} status=${team.status}`);
  console.log(`[e2e] tasks ${tasks.map((t) => `${t.role}:${t.id}`).join(", ")}`);

  const summary: TeamRunSummary = await coordinator.dispatch(team.id);

  for (const role of ["explorer", "worker", "validator"] as const) {
    const t = summary.tasks.find((x) => x.role === role);
    if (t) console.log(`[e2e] role=${role} task.id=${t.id} status=${t.status}`);
  }
  console.log(`[e2e] verdict=${summary.verdict}`);
  const exp = summary.experiment;
  if (exp) {
    const m = exp.metrics;
    console.log(
      `[e2e] metrics auc=${m.auc.toFixed(4)} ci95=[${m.ci95[0].toFixed(4)},${m.ci95[1].toFixed(4)}] ` +
        `accuracy=${m.accuracy.toFixed(4)} f1=${m.f1.toFixed(4)}`,
    );
    console.log(`[e2e] gates pass=${exp.gates.pass} reasons=${JSON.stringify(exp.gates.reasons)}`);
  }
  console.log(`[e2e] digest.goals=${JSON.stringify(summary.digest.goals)}`);
  console.log(`[e2e] lessons=${summary.lessons.length}`);
  console.log(
    `[e2e] alignment status=${summary.alignment?.status ?? "unknown"} ` +
      `score=${summary.alignment?.score ?? 0} gaps=${summary.alignment?.openGaps.length ?? 0}`,
  );

  if (summary.verdict === "approved") {
    console.log("[e2e] VERDICT=APPROVED");
  } else {
    console.error("[e2e] VERDICT=INVALIDATED");
    process.exitCode = 1;
  }
}

/** 工程化报告输出目录：repoRoot/runtime/reports */
function defaultReportDir(cfg: RuntimeConfig): string {
  return path.join(cfg.repoRoot, "runtime", "reports");
}

/** 把 CLI 传入的目标参数解析为蜂群 goal：命中赛题 id（如 u-e30）时取其 goal 正文，否则原样使用 */
function resolveGoal(arg: string | undefined): {
  goal: string;
  goalId?: string;
  goalTitle?: string;
} {
  const raw = arg ?? "医学影像二分类统计报告验证";
  const matched = getCompetitionGoal(raw);
  return matched
    ? { goal: matched.goal, goalId: matched.id, goalTitle: matched.title }
    : { goal: raw };
}

/** CLI 单次运行：建队 → dispatch → 写入按团队隔离的运行报告。 */
export async function runCLI(opts: { goal?: string; out?: string } = {}): Promise<void> {
  const cfg = loadConfig();
  // CLI 蜂群使用默认大脑：配置 DEEPSEEK_API_KEY(+可选 DEEPSEEK_BASE_URL) 时走本地/远程 LLM,否则回落 DeterministicBrain
  const coordinator = new SwarmCoordinator({ cfg, brain: createDefaultBrain(cfg) });
  const resolved = resolveGoal(opts.goal);
  const { team } = await coordinator.createTeam(resolved.goal);
  const summary: TeamRunSummary = await coordinator.dispatch(team.id);
  const experiences = await coordinator.experiences();
  const report = {
    generatedAt: new Date().toISOString(),
    goal: resolved.goal,
    goalId: resolved.goalId,
    goalTitle: resolved.goalTitle,
    teamId: team.id,
    verdict: summary.verdict,
    intent: summary.team.intent,
    experiment: summary.experiment,
    alignment: summary.alignment,
    goalMode: summary.goalMode,
    feedbackCount: summary.feedbackCount,
    attempts: summary.attempts.length,
    experiences: experiences.length,
    digest: summary.digest,
  };
  const out = opts.out ?? path.join(defaultReportDir(cfg), "runs", `${team.id}.json`);
  writeJsonAtomic(out, report);
  console.log(
    `[run] goalId=${resolved.goalId ?? "(custom)"} verdict=${summary.verdict} report=${out}`,
  );
}

/** CLI benchmark：多目标闭环聚合报告 + 四策略分布式对比报告（T14） */
export async function runBenchmarkCLI(
  opts: { rounds?: number; out?: string } = {},
): Promise<void> {
  const cfg = loadConfig();
  const out = opts.out ?? path.join(defaultReportDir(cfg), "benchmark-report.json");
  const reportDir = path.dirname(out);
  const report = await runBenchmark({ rounds: opts.rounds, out });
  console.log(
    `[bench] rounds=${report.rounds} approved=${report.approved} invalidated=${report.invalidated} ` +
      `crashes=${report.crashes} avgAuc=${report.avgAuc} avgDurationMs=${report.avgDurationMs} report=${out}`,
  );
  if (report.crashes > 0) process.exitCode = 1;
  // 分布式对比管线（T14）：四策略 × 五指标 × mean+CI，产出 JSON 与 Markdown
  const comparison = await runComparison({ outDir: reportDir });
  const jsonPath = path.join(reportDir, "benchmark-comparison.json");
  const mdPath = path.join(reportDir, "benchmark-comparison.md");
  console.log(
    `[bench] comparison strategies=${comparison.strategies.length} seeds=${comparison.seeds.length} ` +
      `bft.makespan=${comparison.strategies.find((s) => s.strategy === "bft-optimizer")?.makespan.mean.toFixed(1)} ` +
      `reports=${jsonPath} / ${mdPath}`,
  );
}

/** CLI audit：独立审计报告（非 ok 时置退出码 1） */
export async function runAuditCLI(
  opts: { rounds?: number; out?: string } = {},
): Promise<void> {
  const cfg = loadConfig();
  const out = opts.out ?? path.join(defaultReportDir(cfg), "audit-report.json");
  const report = await runAudit({ rounds: opts.rounds, out, reportsDir: path.dirname(out) });
  console.log(`[audit] ok=${report.ok} rounds=${report.rounds} report=${out}`);
  if (!report.ok) process.exitCode = 1;
}

/** CLI chaos：故障注入矩阵 24 用例（T15，R07/R34），非全绿时置退出码 1；同时产出恢复矩阵报告（U09） */
export function runChaosCLI(opts: { seeds?: number[]; out?: string } = {}): void {
  const cfg = loadConfig();
  const out = opts.out ?? path.join(defaultReportDir(cfg), "chaos-report.json");
  const report = runChaosMatrix({ seeds: opts.seeds });
  writeJsonAtomic(out, report);
  // 恢复矩阵联动（u-e36 U09/U13）：独立 recovery-report.json，不动既有混沌契约
  const recovery = runRecoveryMatrix({ seeds: opts.seeds });
  const recoveryOut = path.join(path.dirname(out), "recovery-report.json");
  writeJsonAtomic(recoveryOut, recovery);
  console.log(
    `[chaos] total=${report.total} passed=${report.passed}` +
      ` kinds=${new Set(report.cases.map((c) => c.kind)).size} report=${out}` +
      ` recovery=${recovery.passed}/${recovery.total} recovery-report=${recoveryOut}`,
  );
  if (report.passed !== report.total || recovery.passed !== recovery.total) process.exitCode = 1;
}

/** CLI recovery：恢复矩阵 4 类故障 × 参数组（u-e36 U13），非全绿时置退出码 1 */
export function runRecoveryCLI(opts: { seeds?: number[]; out?: string } = {}): void {
  const cfg = loadConfig();
  const out = opts.out ?? path.join(defaultReportDir(cfg), "recovery-report.json");
  const report = runRecoveryMatrix({ seeds: opts.seeds });
  writeJsonAtomic(out, report);
  console.log(
    `[recovery] total=${report.total} passed=${report.passed}` +
      ` kinds=${new Set(report.cases.map((c) => c.kind)).size} report=${out}`,
  );
  if (report.passed !== report.total) process.exitCode = 1;
}

/** CLI diag：诊断矩阵 + 自进化闭环（u-e30），落盘 diagnostics-report.json（snake_case），非全绿时置退出码 1 */
export function runDiagCLI(opts: { seeds?: number[]; out?: string } = {}): void {
  const cfg = loadConfig();
  const out = opts.out ?? path.join(defaultReportDir(cfg), "diagnostics-report.json");
  const report = runDiagnostics({ seeds: opts.seeds, outDir: path.dirname(out) });
  writeJsonAtomic(out, toDiagnosticsReportJson(report));
  console.log(
    `[diag] total=${report.total} passed=${report.passed}` +
      ` cold=${report.coldStart.attributionAccuracy.toFixed(3)}` +
      ` evolved=${report.evolved.attributionAccuracy.toFixed(3)}` +
      ` improve=${report.evolution.improvePct.toFixed(1)}% cv=${report.evolution.cv.toFixed(3)}` +
      ` scenarios=${report.scenario} report=${out}`,
  );
  if (report.passed !== report.total) process.exitCode = 1;
}

/** CLI eval：评测全链路（u-e31 W14），runEvalSuite 落盘 eval-report.json（snake_case），失败用例>0 时置退出码 1 */
export function runEvalCLI(): void {
  const cfg = loadConfig();
  const json = runEvalSuite({ outDir: defaultReportDir(cfg) });
  const five = json.five_dim;
  const failed = json.cases.filter((c) => !c.passed).length;
  const evo = json.evolution;
  const me = json.manual_effort;
  console.log(
    `[eval] suite_composite=${json.suite.composite.toFixed(4)}` +
      ` five_dim=corr${five.correctness.toFixed(2)}/rel${five.reliability.toFixed(2)}/cons${five.consistency.toFixed(2)}/res${five.resource.toFixed(2)}/roi${five.roi.toFixed(2)}` +
      ` spearman=${json.spearman_oracle.rho.toFixed(4)}(n=${json.spearman_oracle.n})` +
      ` drift=${json.drift.accuracy.toFixed(3)}/fp${json.drift.false_positive_rate.toFixed(3)}` +
      ` comp_id=${json.component_identification.accuracy.toFixed(3)} root=${json.root_attribution.accuracy.toFixed(3)}` +
      ` evolve=rounds${evo.rounds} improve=${evo.improve_pct.toFixed(1)}% cv=${evo.cv.toFixed(3)} noReg=${evo.no_regression}` +
      ` reduction=${me.reduction_pct.toFixed(2)} cases=${json.cases.length - failed}/${json.cases.length}` +
      ` report=${path.join(defaultReportDir(cfg), "eval-report.json")}`,
  );
  if (failed > 0) process.exitCode = 1;
}

/** 直运行入口：主模块执行时（且非 vitest 环境）启动服务 / 演示 / e2e。 */
const isMainModule =
  typeof import.meta.main === "boolean"
    ? import.meta.main
    : process.argv[1] !== undefined &&
      (process.argv[1].endsWith("server.ts") || process.argv[1].endsWith("server.js")) &&
      process.env.VITEST !== "true";

if (isMainModule) {
  if (process.argv[2] === "demo") {
    void runDemo();
  } else if (process.argv[2] === "e2e") {
    void runE2E();
  } else if (process.argv[2] === "run") {
    void runCLI({ goal: process.argv[3] });
  } else if (process.argv[2] === "bench") {
    void runBenchmarkCLI({
      rounds: process.env.BENCH_ROUNDS ? Number(process.env.BENCH_ROUNDS) : undefined,
    });
  } else if (process.argv[2] === "audit") {
    void runAuditCLI({
      rounds: process.env.AUDIT_ROUNDS ? Number(process.env.AUDIT_ROUNDS) : undefined,
    });
  } else if (process.argv[2] === "chaos") {
    runChaosCLI();
  } else if (process.argv[2] === "recovery") {
    runRecoveryCLI();
  } else if (process.argv[2] === "diag") {
    runDiagCLI();
  } else if (process.argv[2] === "eval") {
    runEvalCLI();
  } else if (
    ["agent", "research", "session", "skill", "job", "permission", "plugin", "mcp", "benchmark"].includes(process.argv[2] ?? "")
  ) {
    void runAgentCli(process.argv.slice(2)).then((code) => {
      process.exitCode = code;
    });
  } else {
    startServer()
      .then((handle) => {
        // 客户端断开（ECONNRESET/aborted）等 promise 噪声不得打崩进程：记录后继续
        process.on("unhandledRejection", (reason) => {
          const message = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
          if (message.includes("ECONNRESET") || message.includes("aborted")) return; // 断连属正常事件，静默
          console.error(`[server] unhandledRejection: ${message}`);
        });
        // 启动恢复：重启前未完成的 turn 继续处理
        try {
          const recovered = researchServices?.sessions.recoverPendingTurns() ?? 0;
          if (recovered > 0) console.log(`[server] 启动恢复：重新处理 ${recovered} 个未完成会话`);
        } catch (error) {
          console.error(`[server] 启动恢复失败：${error instanceof Error ? error.message : String(error)}`);
        }
        console.log(`[server] listening on http://127.0.0.1:${handle.port}`);
      })
      .catch((err) => {
        console.error("[server] 启动失败：", err);
        process.exitCode = 1;
      });
  }
}

export default startServer;
