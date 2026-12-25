import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { RuntimeConfig } from "../config.ts";
import type { CapabilityRegistry } from "../capabilities/registry.ts";
import type { LlmProviderManager } from "../providers/registry.ts";
import type { ChatMessage, TokenUsage, ToolCall, ToolDefinition } from "../providers/types.ts";
import { shortId } from "../shared/ids.ts";
import { learnUserMemory, userMemoryContext } from "./user-memory.ts";
import { readExecutionSettings } from "./execution-settings.ts";
import { cleanSessionTitle, shouldSummarizeTitle, titlePrompt } from "./session-title.ts";
import { SwarmStore } from "./store.ts";
import { TeamClusterService, teamIdOf } from "./team-cluster.ts";
import { SessionStreamHub } from "./session-stream.ts";
import type { SessionStreamEvent } from "./session-stream.ts";
import type { ClusterMember, ClusterMessageKind, MemberStatus } from "./team-cluster.ts";
import { redactText } from "./approval.ts";
import { createWorkspace, listWorkspaces, writeProjectCharter } from "../workspace/manager.ts";
import type { WorkspaceRecord } from "../workspace/manager.ts";
import { AGENT_PRESETS, DEFAULT_AGENT_PRESET_ID, getAgentPreset, isAccessMode, resolveAgentPreset } from "./presets.ts";
import type { AgentPreset } from "./presets.ts";
import {
  PROJECT_INIT_MAX_TURNS,
  askDimension,
  charterPrompt,
  createProjectInit,
  dimensionAllowsMulti,
  nextDimension,
  parseCharter,
  parseQuestion,
  questionPrompt,
  recordAnswer,
} from "./project-init.ts";
import { splitAssistantMessages } from "./thinking.ts";
import { RuntimeError, accessModeOfSandbox, isSessionApproval, isSessionSandbox, resolveSessionPermission, sandboxOfAccessMode } from "./types.ts";
import { addTask, reopenTask, type BoardTaskKind, type TeamBoardState } from "./team-board.ts";
import { publishNote, resolveDependenciesBySubject } from "./team-board-bridge.ts";
import { orderExperimentsByDependencies } from "./research-plan.ts";
import type {
  Approval,
  MessageAttachment,
  ProjectInitDimension,
  ProjectInitState,
  ResearchPlan,
  ResearchRun,
  ResearchTaskSpec,
  Session,
  SessionAccessMode,
  SessionApproval,
  SessionMessage,
  SessionMessageKind,
  SessionMode,
  SessionPermission,
  SessionSandbox,
  SessionSummary,
  SourceReference,
} from "./types.ts";
import type { HumanIntent } from "./intent-fit.ts";
import type { ResearchRunService } from "./research-run.ts";
import type { SessionStats } from "./types.ts";
import type { HookRunResult } from "../plugins/hooks.ts";

/** 接入生命周期的 DSH hook 事件名（与 plugins/hooks.ts 的 DSH_HOOK_EVENTS 一致）。 */
type HookEventName =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PostToolUse"
  | "Stop"
  | "SubagentStart"
  | "SubagentStop";

/** 计划生成器：由协调器实现真实知识检索与计划草案生成。 */
export type ResearchPlanner = (input: {
  sessionId: string;
  teamId: string;
  goal: string;
  intent: HumanIntent;
  spec: ResearchTaskSpec;
  version?: number;
}) => Promise<{ plan: ResearchPlan; sources: SourceReference[]; serviceError?: string }>;

/** 建队器：科研目标在明确后关联一个 teamId。 */
export type TeamCreator = (goal: string, opts: { intent: unknown }) => Promise<{ team: { id: string } }>;

/** 科研目标分析结果：是否科研语义、缺口与可执行课题输入。 */
export interface ResearchGoalAnalysis {
  isResearch: boolean;
  complete: boolean;
  missing: string[];
  spec: ResearchTaskSpec;
}

/** 一轮工具调用记录，便于把工具结果回传给模型。 */
export interface ToolTurn {
  call: ToolCall;
  ok: boolean;
  content: string;
}

const RESEARCH_KEYWORDS = [
  "实验", "验证", "评测", "评估", "训练", "模型", "数据集", "论文", "创新", "消融", "指标",
  "投稿", "tgrs", "baseline", "benchmark", "ablation", "dataset", "training", "experiment",
  "accuracy", "miou", "iou", "auc", "f1", "psnr", "ssim", "rmse",
];

const METRIC_PATTERN = /(miou|iou|auc|f1|accuracy|准确率|精度|召回|rmse|psnr|ssim|map|dice)/gi;
/** 自定义指标子句：用户以「评价指标：…」形式声明的口径，不能只认预置指标名。 */
const METRIC_CLAUSE_PATTERN = /(?:评价指标|评估指标|度量指标|衡量指标|指标口径|考核指标|metrics?)\s*[：:]\s*([^\n。；;]{2,200})/gi;
/** 数据集子句：路径可以是任意绝对路径，不限于 /data、/datasets、/mnt 前缀。 */
const DATASET_CLAUSE_PATTERN = /(?:数据集(?:或其位置)?|数据来源|数据来自|dataset)\s*[：:]?\s*([^\n。；;]{2,200})/i;
/** 模型子句：模型名（如 deepseek-chat）同样算作已声明的模型来源。 */
const MODEL_CLAUSE_PATTERN = /(?:模型(?:或权重来源|名称|来源)?\s*[：:]|权重(?:来源)?\s*[：:]?|checkpoint\s*[：:])\s*([^\n。；;]{2,200})/i;

/** 子句里的资源引用只保留路径本身：去掉括号说明与尾部标点，非路径的模型名原样保留。 */
/** 明确表示无外部权重的说法：不作为资源路径处理。 */
const NO_EXTERNAL_WEIGHT_PATTERN =
  /(无需|不需要|不使用|不需|没有)\s*(外部|预训练|额外)?\s*(权重|模型权重|checkpoint|pretrain)|从零(实现|训练|搭建)|本地(从零)?(实现|训练)/i;

export function normalizeResourceRef(value: string): string {
  const trimmed = value.trim();
  const located = trimmed.match(/(?:[a-z]:\\[^\s，,。；;：:（）()]+|\/[^\s，,。；;：:（）()]+)/i);
  if (located) return located[0].replace(/[）)。，,;；：:]+$/, "").trim();
  // 无路径且明确声明无需外部权重时，视为没有该资源
  if (NO_EXTERNAL_WEIGHT_PATTERN.test(trimmed)) return "";
  return trimmed.replace(/[）)。，,;；：:]+$/, "").trim();
}
const ACCEPTANCE_PATTERN = /(验收|标准|达到|不低于|超过|不少于|阈值|≥|>=|目标值)/;
const DATASET_PATTERN = /(数据集|数据来自|dataset|data set|[:：]\s*(\/[^\s，,]+|[a-z]:\\[^\s，,]+)|\/(?:data|datasets|mnt|tmp)\/[^\s，,]+)/i;
const MODEL_PATTERN = /(模型|权重|weights|checkpoint|预训练|pretrain)/i;
const JOURNAL_PATTERN = /(tgrs|ieee|期刊|模板|template)/i;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 从会话消息中分析科研语义、缺口与可执行课题输入。 */
export function analyzeResearchGoal(userMessages: string[]): ResearchGoalAnalysis {
  const joined = userMessages.map((item) => item.trim()).filter(Boolean).join("\n");
  const lower = joined.toLowerCase();
  const keywordHits = RESEARCH_KEYWORDS.filter((keyword) => lower.includes(keyword));
  const isResearch = keywordHits.length > 0;

  const namedMetrics = [...new Set((joined.match(METRIC_PATTERN) ?? []).map((item) => item.trim()))];
  const declaredMetrics = [...joined.matchAll(METRIC_CLAUSE_PATTERN)].flatMap((matched) =>
    (matched[1] ?? "")
      .split(/[、,，;；]/)
      .map((item) => item.trim())
      .filter((item) => item.length > 1 && item.length < 60),
  );
  const metrics = [...new Set([...namedMetrics, ...declaredMetrics])];
  const hasAcceptance = ACCEPTANCE_PATTERN.test(joined);
  const hasDataset = DATASET_PATTERN.test(joined);
  const hasModel = MODEL_PATTERN.test(joined);
  const journal = JOURNAL_PATTERN.test(joined) ? "ieee-tgrs" : undefined;

  const datasetMatch = joined.match(/[a-z]:\\[^\s，,。；;：:（）()]+|\/(?:data|datasets|mnt|tmp)\/[^\s，,。；;：:（）()]+/i);
  const modelMatch = [...joined.matchAll(/[a-z]:\\[^\s，,。；;：:（）()]+|\/[^\s，,。；;：:（）()]*\.(?:pth|pt|ckpt|safetensors)/gi)].at(-1)?.[0];
  /** 子句声明的首个条目：作为路径/权重正则之外的兜底来源。 */
  const firstClauseValue = (pattern: RegExp): string =>
    (joined.match(pattern)?.[1] ?? "")
      .split(/[、,，;；]/)
      .map((item) => item.trim())
      .find((item) => item !== "") ?? "";
  const modelClauseValue = firstClauseValue(MODEL_CLAUSE_PATTERN);

  const missing: string[] = [];
  if (!hasDataset) missing.push("训练/评估使用的数据集或其位置");
  if (!hasModel) missing.push("使用的模型或权重来源");
  if (metrics.length === 0) missing.push("评价指标");
  if (!hasAcceptance) missing.push("验收标准（达到什么水平才算完成）");

  const QUESTION_VERB = /(研究|验证|提出|针对|改进|提升|设计|实现|构建|探索|评估|比较|做)/;
  const researchMessages = userMessages.filter((item) =>
    RESEARCH_KEYWORDS.some((keyword) => item.toLowerCase().includes(keyword)),
  );
  const stated = researchMessages.filter((item) => QUESTION_VERB.test(item));
  const question = stated.length > 0
    ? stated[stated.length - 1]
    : researchMessages[0] ?? userMessages[0] ?? joined;

  const spec: ResearchTaskSpec = {
    question: text(question) || joined,
    datasetRef: normalizeResourceRef(datasetMatch?.[0] ?? firstClauseValue(DATASET_CLAUSE_PATTERN)),
    modelRef: normalizeResourceRef(
      /[a-z]:\\|\//i.test(modelClauseValue) ? modelClauseValue : modelMatch ?? modelClauseValue,
    ),
    metrics,
    acceptance: hasAcceptance
      ? joined.split(/[。；;\n]/).map((item) => item.trim()).filter((item) => ACCEPTANCE_PATTERN.test(item))
      : [],
    ...(journal === undefined ? {} : { journal }),
    constraints: [],
  };

  return { isResearch, complete: missing.length === 0, missing, spec };
}

/** 由课题输入构造人类意图合同；同一目标的方向变化递增版本。 */
export function intentFromSpec(goal: string, spec: ResearchTaskSpec, version: number): HumanIntent {
  const criteria = (spec.acceptance.length > 0 ? spec.acceptance : [goal]).map((item, index) => ({
    id: `acceptance-${index + 1}`,
    description: item,
    weight: 1,
    required: true,
    evidenceKey: "experiment.valid" as const,
  }));
  return {
    version,
    objective: spec.question || goal,
    criteria,
    constraints: spec.constraints,
    evidenceRequirements: [...new Set([...spec.metrics, ...spec.acceptance])],
  };
}

/** 单个附件的最大字节数。 */
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;

/** 用户停止生成后写入会话的真实状态消息。 */
const CANCELLED_STATUS = "已停止本轮生成。";

/** 通用会话可用的工具定义。 */
const BOARD_TASK_KINDS = [
  "requirements",
  "implementation",
  "verification",
  "review",
  "repair",
  "integration",
  "work",
] as const;

/** 任务种类白名单：非白名单值按 work 记账。 */
export function isBoardTaskKind(value: unknown): value is BoardTaskKind {
  return typeof value === "string" && (BOARD_TASK_KINDS as readonly string[]).includes(value);
}

const PLAN_TOOLS = new Set(["read", "list", "knowledge", "skill", "web_search", "web_fetch", "artifact", "team_status"]);

function isDocumentRequest(text: string): boolean {
  return /(?:生成|输出|制作|导出|写|create|generate|export|write).{0,50}(?:pdf|word|docx|文档|报告|document|report)/i.test(text);
}

export const AGENT_TOOL_DEFINITIONS: ToolDefinition[] = [
  { name: "document", description: "直接生成包含中文的 PDF 或 Word 文档并登记可预览附件，优先用于用户要求输出文档。无需用户手动打印，也无需本机 Python。", parameters: { type: "object", properties: { path: { type: "string" }, format: { type: "string", enum: ["pdf", "docx"] }, title: { type: "string" }, content: { type: "string", description: "完整文档正文，支持标题与分段" } }, required: ["path", "format", "content"] } },
  {
    name: "read",
    description: "读取会话工作区中的文件内容",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "工作区内的相对路径" },
        offset: { type: "number" },
        limit: { type: "number" },
      },
      required: ["path"],
    },
  },
  {
    name: "list",
    description: "列出会话工作区目录",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: [] },
  },
  {
    name: "write",
    description: "写入会话工作区文件；覆盖已有文件需要用户批准",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "command",
    description: "在会话工作区执行参数化命令；需要用户批准",
    parameters: {
      type: "object",
      properties: {
        executable: { type: "string" },
        args: { type: "array", items: { type: "string" } },
      },
      required: ["executable"],
    },
  },
  {
    name: "knowledge",
    description: "检索研究知识库",
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  },
  {
    name: "skill",
    description: "按需加载科研技能：给出 skillId 返回技能正文，给出 query 返回匹配的候选技能",
    parameters: {
      type: "object",
      properties: {
        skillId: { type: "string", description: "技能 id（来自 skill 候选列表）" },
        query: { type: "string", description: "按关键词匹配技能" },
      },
      required: [],
    },
  },
  {
    name: "web_search",
    description: "联网搜索：默认搜 GitHub 代码库，可指定 bing 或 baidu 网页搜索，返回带真实 URL 的结果",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索词" },
        source: { type: "string", description: "github | bing | baidu，默认 github" },
        limit: { type: "number", description: "返回条数，默认 10" },
      },
      required: ["query"],
    },
  },
  {
    name: "web_fetch",
    description: "抓取网页：跟随重定向，返回真实 HTTP 状态、标题与正文文本",
    parameters: {
      type: "object",
      properties: { url: { type: "string", description: "http/https 地址" } },
      required: ["url"],
    },
  },
  {
    name: "artifact",
    description: "读取本会话已登记产物的一段内容",
    parameters: { type: "object", properties: { artifactId: { type: "string" } }, required: ["artifactId"] },
  },
  {
    name: "team_spawn",
    description: "派生一个子代理执行任务：为它创建独立会话并加入团队集群，子代理在后台并行工作；完成后用 team_wait 汇合结果",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "子代理名称" },
        task: { type: "string", description: "派给它的任务；省略时成员空闲等待 team_task_create 派活" },
        description: { type: "string", description: "子代理职责说明" },
        resumable: { type: "boolean", description: "是否可续接（保留上下文以便再次派发）" },
      },
      required: ["name"],
    },
  },
  {
    name: "team_message",
    description: "向团队成员发送消息；task 类消息会同时投递给该成员的会话继续执行，result 类消息向团队回报结论",
    parameters: {
      type: "object",
      properties: {
        memberId: { type: "string", description: "成员 id（来自 team_spawn 或 team_status）" },
        body: { type: "string", description: "消息内容" },
        kind: { type: "string", description: "task | result | status | note，默认 task" },
      },
      required: ["memberId", "body"],
    },
  },
  {
    name: "team_status",
    description: "读取当前团队的成员状态、计数与自己的收件箱（含子代理回报）",
    parameters: { type: "object", properties: { messageLimit: { type: "number" } }, required: [] },
  },
  {
    name: "team_wait",
    description: "等待团队成员完成（空闲/完成/阻塞）并取回成员状态、最终回答与回报消息",
    parameters: {
      type: "object",
      properties: {
        memberIds: { type: "array", items: { type: "string" }, description: "要等待的成员 id；缺省等待全部直属子代理" },
        timeoutMs: { type: "number", description: "最长等待毫秒数；缺省取运行时配置" },
      },
      required: [],
    },
  },
  {
    name: "team_task_create",
    description: "建一条团队任务：可用 dependsOn 声明前置任务，依赖完成后自动派发给负责成员",
    parameters: {
      type: "object",
      properties: {
        subject: { type: "string", description: "任务标题" },
        description: { type: "string", description: "任务正文（派发给成员时一并投递）" },
        assignee: { type: "string", description: "负责成员 id；省略时落到空闲子代理" },
        dependsOn: { type: "array", items: { type: "string" }, description: "前置任务 id 列表" },
      },
      required: ["subject"],
    },
  },
  {
    name: "team_task_retry",
    description: "重试失败或取消的团队任务，可同时改派给其他成员",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "任务 id（来自 team_task_create 或 team_status）" },
        memberId: { type: "string", description: "改派成员 id；省略沿用原负责成员" },
      },
      required: ["taskId"],
    },
  },
  {
    name: "team_fetch",
    description: "把团队成员的会话工作区文件取回到自己的工作区（team/<成员名>/<路径>），用于交付产物",
    parameters: {
      type: "object",
      properties: {
        memberId: { type: "string", description: "成员 id" },
        path: { type: "string", description: "成员工作区内的相对路径" },
      },
      required: ["memberId", "path"],
    },
  },
];

/** 已结束等待的成员状态：空闲、阻塞、完成。 */
const SETTLED_MEMBER_STATUSES = new Set<MemberStatus>(["idle", "blocked", "done"]);

/** 会话工作区真实路径：与 agent-tools 的工具根目录一致。 */
function sessionWorkspaceRoot(cfg: RuntimeConfig, sessionId: string): string {
  return path.join(cfg.agentWorkspaceRoot, sessionId.replace(/[^a-zA-Z0-9._-]/g, "_"));
}

/** 截断长文本用于团队消息与工具输出。 */
function truncateText(text: string, limit: number): string {
  const value = text.trim();
  return value.length > limit ? `${value.slice(0, limit)}…（已截断）` : value;
}

/** 联网检索工具名：由 "web" 插件提供。 */
const WEB_TOOL_NAMES = new Set(["web_search", "web_fetch"]);

/** 会话视图：计划、消息分页、运行与审批状态。 */
export interface SessionView {
  session: Session;
  teamId: string | null;
  plan: ResearchPlan | null;
  run: ResearchRun | null;
  approval: Approval | null;
  messages: SessionMessage[];
  artifactRefs: string[];
  lastSequence: number;
  nextMessageSequence: number;
  hasMore: boolean;
  /** 会话用量（真实 token 与耗时）；没有记录时为 null */
  stats: (SessionStats & { tokensPerSecond: number; cacheHitRate: number }) | null;
  /** 更早一页的游标（最新一页与上界分页模式返回）；没有更早消息时为 null */
  previousMessageSequence: number | null;
  /** 是否存在更早的消息（最新一页与上界分页模式的有效值） */
  hasEarlier: boolean;
  pendingClarification: string[];
  /** 轮次运行状态：停止按钮与运行提示据此显示 */
  turn: { running: boolean; turnId: string | null; startedAt: string | null };
}

/**
 * 共享会话服务。
 *
 * - 消息先持久化再返回接收确认，随后的处理在后台按会话串行执行。
 * - 通用消息进入真实工具循环；科研消息先澄清缺口，再关联团队并生成待批准计划。
 * - 运行中的补充信息写入会话消息，由运行服务在后续阶段执行前应用。
 */
export interface ResearchMemberTask {
  taskId: string;
  memberId: string;
  memberName: string;
}

export interface ResearchMemberTaskResult {
  status: "completed" | "failed" | "timeout";
  result: string;
}

export class AgentSessionService {
  private readonly store: SwarmStore;
  private readonly cfg: RuntimeConfig;
  private readonly llm?: LlmProviderManager;
  private readonly registry?: CapabilityRegistry;
  private readonly planner?: ResearchPlanner;
  private readonly teamCreator?: TeamCreator;
  private readonly runs?: ResearchRunService;
  private readonly cluster: TeamClusterService;
  private readonly queues = new Map<string, Promise<void>>();
  private readonly processing = new Set<string>();
  /** 每个会话在跑轮次的中止控制器；轮次结束后移除。 */
  private readonly controllers = new Map<string, AbortController>();
  /** 每个会话最近一次后台处理的失败原因；成功轮次开始时清除。 */
  private readonly failures = new Map<string, string>();
  /** 在途的子代理投递（会话 id），用于重启对账区分真实在跑与遗留成员。 */
  private readonly deliveries = new Set<string>();
  /** 成员正在执行的任务 id，用于结束时就地收口任务。 */
  private readonly memberTasks = new Map<string, string>();
  /** 会话轮次事件流：增量、工具与轮次状态按会话广播。 */
  readonly stream = new SessionStreamHub();
  /** 正在执行的轮次：供视图与停止按钮判断运行状态。 */
  private readonly awaitedApprovals = new Map<string, (approved: boolean) => void>();
  private closing = false;
  private readonly resumedApprovals = new Set<string>();
  private readonly turns = new Map<string, { turnId: string; startedAt: string }>();

  constructor(opts: {
    store?: SwarmStore;
    cfg: RuntimeConfig;
    llm?: LlmProviderManager;
    registry?: CapabilityRegistry;
    planner?: ResearchPlanner;
    teamCreator?: TeamCreator;
    runs?: ResearchRunService;
    cluster?: TeamClusterService;
  }) {
    this.cfg = opts.cfg;
    this.store = opts.store ?? new SwarmStore(opts.cfg.storeDir);
    this.llm = opts.llm;
    this.registry = opts.registry;
    this.planner = opts.planner;
    this.teamCreator = opts.teamCreator;
    this.runs = opts.runs;
    this.cluster = opts.cluster ?? new TeamClusterService({ store: this.store });
    // 启动对账：上一进程遗留的工作中成员在这里如实落为阻塞。
    this.reconcileMembers();
  }

  /** 创建持久化空会话：工作区取自运行时注册表，会话归属该工作区。 */
  create(input: {
    title?: string;
    workspaceId?: string;
    presetId?: string;
    /** 访问模式：只读或工作区内可写；非法取值由本方法拒绝 */
    accessMode?: string;
    /** 沙箱模式；缺省由访问模式推导 */
    sandbox?: string;
    /** 审批策略；缺省 ask */
    approval?: string;
    /** 会话模式；缺省 general，project_init 默认使用 planner 预设 */
    mode?: SessionMode;
    executionMode?: "plan" | "goal";
    clientRequestId?: string;
  } = {}): Session {
    const now = new Date().toISOString();
    const workspace = input.workspaceId
      ? listWorkspaces(this.cfg).find((item) => item.id === input.workspaceId) ?? null
      : null;
    if (input.workspaceId && !workspace) {
      throw new RuntimeError("NOT_FOUND", `工作区不存在：${input.workspaceId}`);
    }
    if (input.presetId && !getAgentPreset(input.presetId)) {
      throw new RuntimeError("INVALID_INPUT", `未知的 agent 预设：${input.presetId}`);
    }
    let requestedAccess: SessionAccessMode | undefined;
    if (input.accessMode !== undefined) {
      if (!isAccessMode(input.accessMode)) {
        throw new RuntimeError("INVALID_INPUT", `未知的访问模式：${input.accessMode}`);
      }
      requestedAccess = input.accessMode;
    }
    if (input.sandbox !== undefined && !isSessionSandbox(input.sandbox)) {
      throw new RuntimeError("INVALID_INPUT", `未知的沙箱模式：${input.sandbox}`);
    }
    if (input.approval !== undefined && !isSessionApproval(input.approval)) {
      throw new RuntimeError("INVALID_INPUT", `未知的审批策略：${input.approval}`);
    }
    const mode: SessionMode =
      input.mode === "project_init" || input.mode === "research" ? input.mode : "general";
    const preset = resolveAgentPreset(input.presetId ?? (mode === "project_init" ? "planner" : undefined));
    const presetAccess = requestedAccess ?? preset.accessMode;
    const sandbox: SessionSandbox = input.sandbox === undefined
      ? sandboxOfAccessMode(presetAccess)
      : (input.sandbox as SessionSandbox);
    const approval: SessionApproval = (input.approval as SessionApproval | undefined) ?? "ask";
    const session: Session = {
      id: shortId("sess"),
      mode,
      executionMode: input.executionMode ?? "goal",
      presetId: preset.id,
      accessMode: accessModeOfSandbox(sandbox),
      sandbox,
      approval,
      title: input.title?.trim() || "新会话",
      createdAt: now,
      updatedAt: now,
      processedMessageSequence: 0,
      ...(workspace ? { workspaceId: workspace.id, workspacePath: workspace.path } : {}),
      ...(mode === "project_init" ? { init: createProjectInit() } : {}),
    };
    this.store.upsertSession(session);
    this.store.appendRunEvent({
      sessionId: session.id,
      type: "run.status",
      payload: { status: "created" },
    });
    void this.fireHook("SessionStart", session.id, { source: "startup" });
    return session;
  }

  setExecutionMode(sessionId: string, executionMode: "plan" | "goal"): Session {
    const session = this.store.readSession(sessionId);
    if (!session) throw new RuntimeError("NOT_FOUND", "会话不存在");
    if (this.processing.has(sessionId) || this.controllers.has(sessionId) || this.queues.has(sessionId)) throw new RuntimeError("VERSION_CONFLICT", "请先停止当前轮次，再切换执行模式");
    const next = { ...session, executionMode, updatedAt: new Date().toISOString() };
    this.store.upsertSession(next);
    return next;
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    for (const controller of this.controllers.values()) controller.abort();
    await this.drain();
  }

  resumeToolApproval(approval: Approval): void {
    const waiting = this.awaitedApprovals.get(approval.id);
    if (waiting) {
      waiting(approval.status === "approved");
      return;
    }
    if (this.closing || approval.executedAt || !approval.tool || approval.status !== "approved" || this.resumedApprovals.has(approval.id)) return;
    this.resumedApprovals.add(approval.id);
    const previous = this.queues.get(approval.sessionId) ?? Promise.resolve();
    const next = previous.then(async () => {
      if (this.closing || this.store.readApproval(approval.id)?.executedAt) return;
      const active = this.beginTurn(approval.sessionId);
      const controller = new AbortController();
      this.controllers.set(approval.sessionId, controller);
      try {
        const turn = await this.executeTool(approval.sessionId, { id: approval.id, ...approval.tool! }, controller.signal);
        this.store.upsertApproval({ ...approval, executedAt: new Date().toISOString() });
        this.appendMessage(approval.sessionId, "tool", approval.tool!.name + "：" + turn.content);
        const session = this.store.readSession(approval.sessionId);
        if (session && !controller.signal.aborted) await this.handleGeneral(session, [{ id: approval.id, sessionId: session.id, sequence: 0, kind: "user", content: "用户已确认上一项操作，真实执行结果如下。请据此继续完成原始请求并返回产物，已成功执行的步骤请复用。\n" + turn.content, receivedAt: new Date().toISOString() }], true);
      } finally {
        if (this.controllers.get(approval.sessionId) === controller) this.controllers.delete(approval.sessionId);
        if (this.turns.get(approval.sessionId)?.turnId === active.turnId) this.endTurn(approval.sessionId, active.turnId);
      }
    }).catch(error => this.appendStatus(approval.sessionId, "恢复执行失败：" + String(error))).finally(() => { this.resumedApprovals.delete(approval.id); if (this.queues.get(approval.sessionId) === next) this.queues.delete(approval.sessionId); });
    this.queues.set(approval.sessionId, next);
  }

  /** 切换会话的 agent 预设：下一轮起按新预设组装提示词、工具与能力。 */
  setPreset(input: { sessionId: string; presetId: string }): Session {
    const session = this.store.readSession(input.sessionId);
    if (!session) throw new RuntimeError("NOT_FOUND", `会话不存在：${input.sessionId}`);
    const preset = getAgentPreset(input.presetId);
    if (!preset) throw new RuntimeError("INVALID_INPUT", `未知的 agent 预设：${input.presetId}`);
    const updated: Session = { ...session, presetId: preset.id, updatedAt: new Date().toISOString() };
    this.store.upsertSession(updated);
    this.appendStatus(session.id, `已切换到预设「${preset.name}」，下一轮起生效。`);
    return updated;
  }

  /** 切换会话访问模式：只读会话不暴露写入与命令工具；内部映射到沙箱模式。 */
  setAccessMode(input: { sessionId: string; accessMode: string }): Session {
    const session = this.store.readSession(input.sessionId);
    if (!session) throw new RuntimeError("NOT_FOUND", `会话不存在：${input.sessionId}`);
    if (!isAccessMode(input.accessMode)) {
      throw new RuntimeError("INVALID_INPUT", `未知的访问模式：${input.accessMode}`);
    }
    const updated: Session = {
      ...session,
      accessMode: input.accessMode,
      sandbox: sandboxOfAccessMode(input.accessMode),
      updatedAt: new Date().toISOString(),
    };
    this.store.upsertSession(updated);
    this.appendStatus(
      session.id,
      input.accessMode === "readonly" ? "已切换为只读：不再暴露写入与命令工具。" : "已允许工作区内修改：写入与命令仍需按审批执行。",
    );
    return updated;
  }

  /** 会话权限：显式字段优先，其次既有 accessMode，最后取预设的访问模式。 */
  private permissionOf(sessionId: string, fallbackAccess?: SessionAccessMode): SessionPermission {
    const session = this.store.readSession(sessionId);
    if (session?.sandbox !== undefined || session?.approval !== undefined || session?.accessMode !== undefined) {
      return resolveSessionPermission(session);
    }
    return resolveSessionPermission({ accessMode: fallbackAccess });
  }

  /** 会话日志：文件路径与按写入顺序的全部记录（消息、事件与标题变更）。 */
  log(input: { sessionId: string; limit?: number }): { file: string | null; records: unknown[] } {
    const session = this.store.readSession(input.sessionId);
    if (!session) throw new RuntimeError("NOT_FOUND", `会话不存在：${input.sessionId}`);
    const log = this.store.readSessionLog(session.id);
    const limit = Math.max(1, Math.min(Math.floor(input.limit ?? 200), 1000));
    return { file: log.file, records: log.records.slice(-limit) };
  }

  /** 可用 agent 预设：与 create 接受的值一致。 */
  presets(): { presets: Array<Record<string, unknown>>; default: string } {
    return {
      presets: AGENT_PRESETS.map((preset) => ({
        id: preset.id,
        name: preset.name,
        description: preset.description,
        order: preset.order,
        trust: preset.trust,
        tools: [...preset.tools],
        capabilities: [...preset.capabilities],
        accessMode: preset.accessMode,
        research: preset.research,
        isDefault: preset.id === DEFAULT_AGENT_PRESET_ID,
      })),
      default: DEFAULT_AGENT_PRESET_ID,
    };
  }

  /** 一次读取各索引，列表、任务通知和监控共享同一组状态。 */
  activity() {
    const latest = new Map<string, ResearchRun>();
    for (const run of this.store.readRuns()) {
      const prior = latest.get(run.sessionId);
      if (!prior || run.planVersion > prior.planVersion ||
          (run.planVersion === prior.planVersion && run.updatedAt > prior.updatedAt)) latest.set(run.sessionId, run);
    }
    const approvals = new Map<string, Approval>();
    for (const a of this.store.readApprovals()) {
      if (a.kind === "plan" && a.subjectVersion < (latest.get(a.sessionId)?.planVersion ?? 0)) continue;
      const prior = approvals.get(a.sessionId);
      if (a.status === "pending" && (!prior || a.requestedAt >= prior.requestedAt)) approvals.set(a.sessionId, a);
    }
    const teams = new Map<string,string>();
    const subagents = new Map<string,boolean>();
    const working = new Map<string,number>();
    for (const m of this.store.readMembers()) {
      if (m.kind === "main") teams.set(m.sessionId, m.teamId);
      else {
        subagents.set(m.sessionId, m.status === "working");
        if (m.status === "working") working.set(m.teamId, (working.get(m.teamId) ?? 0) + 1);
      }
    }
    return this.store.readSessions().filter(s => !s.archivedAt).map(s => {
      const run = latest.get(s.id);
      const approval = approvals.get(s.id);
      const pendingInteraction = approval?.kind === "destructive" ? "approval" as const
        : approval?.kind === "plan" || s.init?.phase === "awaiting_approval" ? "plan-review" as const
        : s.pendingClarification?.length || s.init?.pending ? "question" as const : null;
      const subagent = subagents.has(s.id);
      const runningSubagentCount = subagent ? 0 : working.get(teams.get(s.id) ?? s.teamId ?? "") ?? 0;
      const turnRunning = this.turnState(s.id).running || this.processing.has(s.id);
      const waitingForHost = run?.status === "running" && run.activeOperation?.startsWith("等待主机资源") === true;
      const running = run ? !waitingForHost && ["running", "recovering"].includes(run.status)
                          : turnRunning || runningSubagentCount > 0 || subagents.get(s.id) === true;
      return {
        id: s.id, title: s.title, teamId: s.teamId, updatedAt: s.updatedAt,
        running, turnRunning, subagent, runningSubagentCount, pendingInteraction, waitingForHost,
        experimentsCompleted: !!run && ["evaluate","learn","figures","write","validate","deliver"].includes(run.stage) && run.jobRefs.length > 0,
        completed: run?.status === "completed", runStatus: run?.status, runId: run?.id,
        queuePosition: run ? this.runs?.queuePosition(run.id) ?? null : null,
        stage: run?.stage, activeOperation: run?.activeOperation, progress: run?.progress,
        error: run?.error ?? s.init?.failure ?? this.failures.get(s.id), runUpdatedAt: run?.updatedAt,
      };
    });
  }

  /** 历史会话列表：按工作区、关键词与时间列出真实日志。 */
  list(input: { workspaceId?: string; query?: string; limit?: number; offset?: number } = {}): {
    sessions: SessionSummary[];
    total: number;
    workspaces: Array<{ id: string; name: string; path: string; sessions: number }>;
    unassigned: number;
  } {
    const workspace = input.workspaceId?.trim();
    const query = input.query?.trim().toLowerCase();
    const all = this.store.listSessionLogs();
    const registry = listWorkspaces(this.cfg);
    const registered = new Set(registry.map((record) => record.id));
    // 已归档会话不进入默认列表
    const archived = new Set(
      this.store.readSessions().filter((session) => session.archivedAt).map((session) => session.id),
    );
    const visible = all.filter((item) => !archived.has(item.id));
    const idOf = (item: SessionSummary): string | null => {
      if (item.workspaceId && registered.has(item.workspaceId)) return item.workspaceId;
      const match = registry.find((record) => record.path === item.workspacePath);
      return match ? match.id : null;
    };
    // 搜索覆盖标题、团队、最后一条摘要与会话消息正文（目标与轨迹都在会话日志里）
    const matchesMessages = (sessionId: string): boolean => {
      if (!query) return false;
      return this.store
        .readMessages(sessionId, { limit: 500 })
        .messages.some((message) => message.content.toLowerCase().includes(query));
    };
    const matching = visible.filter((item) => {
      if (workspace && idOf(item) !== workspace) return false;
      if (!query) return true;
      if (item.title.toLowerCase().includes(query)) return true;
      if ((item.teamId ?? "").toLowerCase().includes(query)) return true;
      if ((item.lastMessage?.preview ?? "").toLowerCase().includes(query)) return true;
      return matchesMessages(item.id);
    });
    const limit = Math.max(1, Math.min(Math.floor(input.limit ?? 50), 200));
    const offset = Math.max(0, Math.floor(input.offset ?? 0));
    const counts = new Map<string | null, number>();
    for (const item of visible) {
      const id = idOf(item);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const activity = new Map(this.activity().map(item => [item.id, item]));
    const sessions = matching.slice(offset, offset + limit).map(item => ({
      ...item, ...activity.get(item.id), workspaceId: idOf(item),
    }));
    return {
      // 旧会话按工作区路径回填归属，前端只需按 workspaceId 分组
      sessions,
      total: matching.length,
      // 注册表里的工作区都列出（含暂无会话的），会话按工作区分组
      workspaces: registry
        .map((record) => ({
          id: record.id,
          name: record.name,
          path: record.path,
          sessions: counts.get(record.id) ?? 0,
        }))
        .sort((a, b) => b.sessions - a.sessions || a.name.localeCompare(b.name)),
      unassigned: counts.get(null) ?? 0,
    };
  }

  /** 会话视图：计划、消息分页、运行与审批状态。 */
  get(input: {
    sessionId: string;
    afterMessageSequence?: number;
    beforeSequence?: number;
    tail?: boolean;
    limit?: number;
  }): SessionView {
    const session = this.store.readSession(input.sessionId);
    if (!session) throw new RuntimeError("NOT_FOUND", `会话不存在：${input.sessionId}`);
    const limit = Math.max(1, Math.min(Math.floor(input.limit ?? 100), 500));
    const olderMode = input.tail === true || input.beforeSequence !== undefined;
    const page = this.store.readMessages(session.id, {
      ...(input.tail === true
        ? { tail: true }
        : input.beforeSequence === undefined
          ? { afterSequence: input.afterMessageSequence ?? 0 }
          : { beforeSequence: input.beforeSequence }),
      limit,
    });
    const plans = this.store.readPlans({ sessionId: session.id });
    const plan = plans.length > 0 ? plans.reduce((latest, item) => (item.version > latest.version ? item : latest)) : null;
    const runs = this.store.readRuns({ sessionId: session.id });
    // 会话视图的运行按最新计划版本选取：方向变更时旧运行的收尾回写不应改变当前运行归属。
    const run = runs.length > 0
      ? runs.reduce((latest, item) =>
          item.planVersion > latest.planVersion ||
          (item.planVersion === latest.planVersion && item.updatedAt > latest.updatedAt)
            ? item
            : latest,
        )
      : null;
    const approvals = this.store.readApprovals({ sessionId: session.id });
    const approval = approvals.length > 0
      ? approvals
          .slice()
          .filter(a => a.kind !== "plan" || !plan || a.subjectVersion === plan.version)
        .sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending") ||
          (b.decidedAt ?? b.requestedAt).localeCompare(a.decidedAt ?? a.requestedAt))[0] ?? null
      : null;
    const artifactRefs = this.store.readArtifacts({ sessionId: session.id }).map((item) => item.id);
    const lastSequence = this.store.lastEventSequence(session.id);
    const nextMessageSequence = this.store.lastMessageSequence(session.id);
    const recorded = this.store.readSessionStats(session.id);
    const statsView = recorded
      ? {
          ...recorded,
          tokensPerSecond: recorded.llmMs > 0 ? (recorded.completionTokens * 1000) / recorded.llmMs : 0,
          cacheHitRate: recorded.promptTokens > 0 ? recorded.cachedTokens / recorded.promptTokens : 0,
        }
      : null;

    return {
      session,
      teamId: session.teamId ?? null,
      plan,
      run,
      approval,
      messages: page.messages,
      artifactRefs,
      lastSequence,
      nextMessageSequence,
      hasMore: page.hasMore,
      stats: statsView,
      previousMessageSequence: page.previousSequence ?? null,
      hasEarlier: olderMode ? page.hasMore : page.previousSequence !== undefined,
      pendingClarification: session.pendingClarification ?? [],
      turn: this.turnState(session.id),
    };
  }

  /**
   * 追加消息并返回接收确认；处理在后台按会话顺序执行。
   * 用户提交先过 UserPromptSubmit：deny 时不写用户消息、不进入模型，只写一条真实状态消息。
   */
  async send(input: {
    sessionId: string;
    text: string;
    clientRequestId: string;
    attachments?: Array<{ path: string }>;
  }): Promise<{
    messageId: string;
    sequence: number;
    acceptedAt: string;
    kind: SessionMessageKind;
  }> {
    const session = this.store.readSession(input.sessionId);
    if (!session) throw new RuntimeError("NOT_FOUND", `会话不存在：${input.sessionId}`);
    if (!input.text || input.text.trim() === "") {
      throw new RuntimeError("INVALID_INPUT", "agent.message.send 需要非空 text");
    }
    const acceptedAt = new Date().toISOString();
    const denied = this.hookDenyReason(
      await this.fireHook("UserPromptSubmit", session.id, { prompt: input.text }),
    );
    if (!this.store.readSession(session.id)) throw new RuntimeError("NOT_FOUND", "该会话已删除");
    if (denied !== null) {
      const status = this.store.appendMessage({
        id: shortId("msg"),
        sessionId: session.id,
        kind: "status",
        content: redactText(`UserPromptSubmit hook 拒绝了这条提示：${denied}`),
        receivedAt: acceptedAt,
      });
      return { messageId: status.id, sequence: status.sequence, acceptedAt, kind: "status" };
    }
    learnUserMemory(this.cfg.storeDir, input.text);
    const attachments = (input.attachments ?? []).map((item) => this.attachToWorkspace(session.id, item.path));
    const message = this.store.appendMessage({
      id: shortId("msg"),
      sessionId: session.id,
      kind: "user",
      content: input.text,
      receivedAt: acceptedAt,
      clientRequestId: input.clientRequestId,
      ...(attachments.length > 0 ? { attachments } : {}),
    });
    const current = this.store.readSession(session.id) ?? session;
    const title = this.deriveTitle(current, input.text);
    this.store.upsertSession({ ...current, updatedAt: acceptedAt, ...(title ? { title } : {}) });
    if (title) this.store.appendSessionTitle(session.id, title);
    this.enqueue(session.id);
    // 每累计 10 条用户消息：用会话同模型总结一次短标题（异步，失败静默）
    void this.maybeSummarizeTitleByModel(session.id);
    return { messageId: message.id, sequence: message.sequence, acceptedAt, kind: "user" };
  }

  deleteSession(sessionId: string): { deleted: true } {
    const session = this.store.readSession(sessionId);
    if (!session) throw new RuntimeError("NOT_FOUND", "会话已不存在");
    if (this.queues.has(sessionId) || this.turns.has(sessionId) || this.deliveries.has(sessionId)) {
      throw new RuntimeError("INVALID_INPUT", "这段对话仍在生成，请先停止生成或等待回答结束。");
    }
    const active = this.store.readRuns({ sessionId }).some(run =>
      ["queued", "running", "recovering", "pausing", "paused", "stopping", "blocked"].includes(run.status));
    const working = this.store.readMembers().some(member => member.status === "working" &&
      (member.sessionId === sessionId || (session.teamId && member.teamId === session.teamId)));
    if (active || working) {
      throw new RuntimeError("INVALID_INPUT", "会话中还有未结束的任务。请先终止任务或等待完成，也可以选择归档。");
    }
    this.store.deleteSession(sessionId);
    this.stream.clear(sessionId);
    this.failures.delete(sessionId);
    this.titleSummarizedAt.delete(sessionId);
    this.titleFailureNotified.delete(sessionId);
    return { deleted: true };
  }

  /** 停止指定会话正在进行的轮次：中止模型请求，工具循环不再发起新的调用。 */
  cancel(input: { sessionId: string }): { cancelled: boolean } {
    const controller = this.controllers.get(input.sessionId);
    if (!controller || controller.signal.aborted) return { cancelled: false };
    controller.abort();
    return { cancelled: true };
  }

  /**
   * 运行中的补充信息：在后续相关步骤执行前应用。
   * 方向变化时按新的目标生成待确认计划；普通补充只记录应用结果。
   */
  async applyRunMessages(
    messages: SessionMessage[],
    ctx: { run: ResearchRun; plan: ResearchPlan },
  ): Promise<{ intentVersion?: number; plan?: ResearchPlan } | void> {
    const session = this.store.readSession(ctx.run.sessionId);
    if (!session) return;
    const analysis = analyzeResearchGoal(messages.map(message => message.content));
    const directionChanged =
      analysis.isResearch && analysis.complete && analysis.spec.question !== ctx.plan.objective;
    this.store.appendRunEvent({
      sessionId: session.id,
      runId: ctx.run.id,
      type: "run.progress",
      payload: {
        appliedSupplement: messages.length,
        directionChanged,
        lastAppliedSequence: messages[messages.length - 1]?.sequence ?? ctx.run.lastAppliedMessageSequence,
      },
    });
    if (directionChanged) {
      this.appendStatus(session.id, "补充信息改变了研究方向，旧运行将停止，新计划需要确认。");
      // 同一条输入由会话队列生成新计划，阶段驱动仅停止旧运行，避免重复规划。
      await this.stopActiveRun(session.id, "研究方向变化，等待新计划确认");
      return;
    }
    this.appendStatus(session.id, "补充信息已记录，将在后续相关步骤执行前应用。");
  }

  /** 首条用户消息派生会话标题：默认标题或空白标题才改写。 */
  /** 会话标题总结状态：上次总结时的用户消息数与进行中标记。 */
  private readonly titleSummarizedAt = new Map<string, number>();
  private readonly titleInFlight = new Set<string>();
  private readonly titleFailureNotified = new Set<string>();

  /** 每累计 10 条用户消息：用会话同模型总结短标题并写回。 */
  private async maybeSummarizeTitleByModel(sessionId: string): Promise<void> {
    if (this.llm === undefined) return;
    if (this.titleInFlight.has(sessionId) || this.processing.has(sessionId)) return;
    const count = this.store.countUserMessages(sessionId);
    const last = this.titleSummarizedAt.get(sessionId) ?? 0;
    if (!shouldSummarizeTitle(count, last)) return;
    this.titleInFlight.add(sessionId);

    const run = async (): Promise<void> => {
      try {
        const session = this.store.readSession(sessionId);
        if (!session) return;
        const recent = this.store
          .readMessages(sessionId, { limit: 60 })
          .messages.filter((message) => message.kind === "user")
          .map((message) => message.content)
          .slice(-10);
        if (recent.length === 0) return;
        const result = await this.llm!.chat(titlePrompt(session.title, recent), { temperature: 0.3, maxTokens: 64, sessionId });
        if (!result.ok) {
          // 失败轻量可见：每个会话每次触发只提示一次，成功后清除
          if (!this.titleFailureNotified.has(sessionId)) {
            this.titleFailureNotified.add(sessionId);
            this.appendStatus(sessionId, `会话标题自动总结失败：${result.error ?? "模型未返回内容"}`);
          }
          return;
        }
        this.titleFailureNotified.delete(sessionId);
        const cleaned = cleanSessionTitle(result.content);
        if (cleaned === null || cleaned === session.title) return;
        const current = this.store.readSession(sessionId);
        if (!current) return;
        this.store.upsertSession({ ...current, title: cleaned });
        this.store.appendSessionTitle(sessionId, cleaned);
        this.titleSummarizedAt.set(sessionId, count);
        this.titleFailureNotified.delete(sessionId);
        this.appendStatus(sessionId, `已自动总结会话标题：${cleaned}`);
      } catch {
        // 标题总结失败静默：不影响消息流
      } finally {
        this.titleInFlight.delete(sessionId);
      }
    };
    void run();
  }

  private deriveTitle(session: Session, text: string): string | null {
    const current = session.title.trim();
    if (current && current !== "新会话") return null;
    const line = text.replace(/\s+/g, " ").trim();
    if (!line) return null;
    return line.length > 40 ? line.slice(0, 40) : line;
  }

  /**
   * 启动恢复：进程重启会丢失内存队列，扫描「最后一条消息是用户消息」的会话重新入队，
   * 让被打断的 turn（含项目初始化提问）在重启后继续，而不是永远停在「正在准备回答」。
   */
  recoverPendingTurns(): number {
    let recovered = 0;
    try {
      for (const session of this.store.readSessions()) {
        const messages = this.store.readMessages(session.id, { tail: true, limit: 5 }).messages;
        const last = messages[messages.length - 1];
        if (last?.kind !== "user" || session.archivedAt) continue;
        if (session.processedMessageSequence === last.sequence) {
          this.store.upsertSession({ ...session, processedMessageSequence: last.sequence - 1 });
        }
        recovered += 1;
        this.appendStatus(session.id, "服务曾中断，已恢复处理你上一次的输入。");
        this.enqueue(session.id);
      }
    } catch (error) {
      console.error(`启动恢复失败：${error instanceof Error ? error.message : String(error)}`);
    }
    return recovered;
  }

  /** 等待指定会话的后台处理完成（测试与关闭流程使用）。 */
  async drain(sessionId?: string): Promise<void> {
    if (sessionId) {
      await (this.queues.get(sessionId) ?? Promise.resolve());
      return;
    }
    while (this.queues.size > 0) {
      await Promise.all([...this.queues.values()]);
    }
  }

  // ---- 后台处理 ----

  private enqueue(sessionId: string): void {
    const previous = this.queues.get(sessionId) ?? Promise.resolve();
    const next = previous
      .then(() => this.process(sessionId))
      .catch((error) => {
        const message = redactText(error instanceof Error ? error.message : String(error));
        this.failures.set(sessionId, message);
        this.appendStatus(sessionId, `处理失败：${message}`);
      })
      .finally(() => {
        if (this.queues.get(sessionId) === next) this.queues.delete(sessionId);
      });
    this.queues.set(sessionId, next);
  }

  private async process(sessionId: string): Promise<void> {
    if (this.closing || this.processing.has(sessionId)) return;
    this.failures.delete(sessionId);
    this.processing.add(sessionId);
    try {
      while (!this.closing) {
        const session = this.store.readSession(sessionId);
        if (!session) return;
        const cursor = session.processedMessageSequence ?? 0;
        const page = this.store.readMessages(sessionId, { afterSequence: cursor, limit: 500 });
        if (page.messages.length === 0) return;
        const last = page.messages[page.messages.length - 1];
        this.store.upsertSession({ ...session, processedMessageSequence: last.sequence });
        const userMessages = page.messages.filter((message) => message.kind === "user");
        if (userMessages.length === 0) continue;
        const latest = this.store.readSession(sessionId);
        if (!latest) return;
        const initPhase = latest.mode === "project_init" ? latest.init?.phase : undefined;
        if (latest.executionMode === "plan" || isDocumentRequest(userMessages.map(m => m.content).join("\n"))) {
          await this.handleGeneral(latest, userMessages);
        } else if (latest.mode === "project_init" && initPhase !== "created") {
          await this.handleProjectInit(latest, userMessages.map((message) => message.content));
        } else if (latest.mode === "research" || latest.teamId) {
          const inputs = userMessages.map(message => message.content);
          const current = this.store.readRuns({sessionId}).sort((a,b) => b.planVersion - a.planVersion)[0];
          const plan = current && this.store.readPlan(current.planId, current.planVersion);
          const intent = analyzeResearchGoal(inputs);
          if (plan && ["queued", "running", "recovering", "paused", "blocked"].includes(current.status)
              && !(intent.isResearch && intent.complete && intent.spec.question !== plan.objective)) {
            // 长实验中立即确认补充要求，和阶段边界共用进度游标。
            const pending = userMessages.filter(message => message.sequence > current.lastAppliedMessageSequence);
            if (pending.length) {
              const run = this.store.updateRun(current.id, current.version,
                r => ({...r, lastAppliedMessageSequence: pending[pending.length-1].sequence}));
              await this.applyRunMessages(pending, {run,plan});
            }
          } else {
            await this.handleResearch(latest, inputs);
          }
        } else {
          await this.handleGeneral(latest, userMessages);
        }
        await this.fireHook("Stop", sessionId, { stop_hook_active: false });
      }
    } finally {
      this.processing.delete(sessionId);
      // 轮次结束后补一次标题总结：入站时轮次进行中会被跳过，这里自愈补上
      void this.maybeSummarizeTitleByModel(sessionId);
    }
  }

  /**
   * 项目初始化：首条消息记想法并问第一维；其后逐维记录作答，
   * 六维收敛或达到轮次上限时起草纲领。
   */
  private async handleProjectInit(session: Session, inputs: string[]): Promise<void> {
    this.store.addSessionStats(session.id, { turns: inputs.length });
    const preset = resolveAgentPreset(this.store.readSession(session.id)?.presetId ?? session.presetId);
    const current = this.store.readSession(session.id) ?? session;
    let state = current.init ?? createProjectInit();
    const text = inputs.join("\n").trim();

    if (state.phase === "collecting") {
      state = { ...state, idea: text };
    } else if (state.phase === "questioning" && state.pending) {
      state = recordAnswer(state, text, new Date().toISOString());
    } else if (state.phase === "questioning" && !state.pending && state.failure) {
      state = { ...state, idea: state.idea + "\n" + text };
      delete state.failure;
    } else if (state.phase === "awaiting_approval" || (state.phase === "drafting_charter" && state.failure)) {
      this.persistInit(session.id, { ...state, charter: null });
      await this.draftCharter(session, { ...state, phase: "drafting_charter", charter: null }, text);
      return;
    } else {
      this.appendStatus(session.id, "纲领草稿已生成，请在确认卡中选择「确认」或「要求修改」。");
      return;
    }

    this.persistInit(session.id, state);

    if (!this.llm) {
      const reason = "项目初始化未接入模型供应商";
      this.failures.set(session.id, reason);
      this.persistInit(session.id, { ...state, failure: reason });
      this.appendStatus(session.id, `${reason}：请先在设置中选择可用供应商并确认 llm.status。`);
      return;
    }

    const dimension = nextDimension(state);
    if (dimension === null || state.entries.length + 1 >= PROJECT_INIT_MAX_TURNS) {
      await this.draftCharter(session, state);
      return;
    }

    const target: ProjectInitDimension = dimension ?? "milestone";
    const sources = await this.retrieveInitSources(`${state.idea} ${target}`, current.workspacePath);
    const outcome = await this.runInitTurn(session, preset, questionPrompt(target, state.idea, sources));
    if (!outcome.ok) {
      const reason = outcome.error ?? "提问失败";
      this.failures.set(session.id, reason);
      this.persistInit(session.id, { ...state, failure: reason });
      this.appendStatus(session.id, `提问失败：${outcome.error ?? "未知原因"}`);
      return;
    }
    // 对话流只落解析后的题干；原始 JSON 由提问卡消费，不进消息记录。
    const parsed = parseQuestion(outcome.content, outcome.content, dimensionAllowsMulti(target));
    this.appendMessage(session.id, "assistant", parsed.question);
    this.persistInit(
      session.id,
      askDimension(state, target, parsed.question, parsed.options, sources, new Date().toISOString()),
    );
  }

  /** 起草纲领草稿并转入待确认；失败时把原因留在 init.failure 供界面显示与重试。 */
  private async draftCharter(session: Session, state: ProjectInitState, feedback = ""): Promise<void> {
    if (!this.llm) {
      const reason = "项目初始化未接入模型供应商";
      this.failures.set(session.id, reason);
      this.persistInit(session.id, { ...state, failure: reason });
      this.appendStatus(session.id, `${reason}：请先在设置中选择可用供应商并确认 llm.status。`);
      return;
    }
    const preset = resolveAgentPreset(this.store.readSession(session.id)?.presetId ?? session.presetId);
    const outcome = await this.runInitTurn(session, preset, charterPrompt(state.idea, state.entries, feedback));
    if (!outcome.ok) {
      const reason = outcome.error ?? "纲领生成失败";
      this.failures.set(session.id, reason);
      const stored = this.store.readSession(session.id)?.init ?? state;
      this.persistInit(session.id, { ...stored, phase: "drafting_charter", failure: reason });
      this.appendStatus(session.id, `纲领生成失败：${reason}`);
      return;
    }
    const charter = parseCharter(outcome.content, state.entries, new Date().toISOString());
    const next: ProjectInitState = { ...state, phase: "awaiting_approval", charter };
    delete next.failure;
    this.persistInit(session.id, next);
    this.failures.delete(session.id);
    this.appendMessage(session.id, "assistant", `纲领草稿已生成，请确认或提出修改意见。\n\n${charter.markdown}`);
  }

  /** 单轮初始化 LLM 调用：轮次生命周期与 handleGeneral 一致。 */
  private async runInitTurn(
    session: Session,
    preset: AgentPreset,
    userPrompt: string,
  ): Promise<{ ok: boolean; content: string; error?: string }> {
    const controller = new AbortController();
    this.controllers.set(session.id, controller);
    const activeTurn = this.beginTurn(session.id);
    try {
      return await this.streamRound({
        session,
        tools: [],
        messages: [
          { role: "system", content: preset.systemPrompt },
          { role: "user", content: userPrompt },
        ],
        signal: controller.signal,
        turnId: activeTurn.turnId,
        messageId: `stream-${activeTurn.turnId}`,
      });
    } finally {
      if (this.controllers.get(session.id) === controller) this.controllers.delete(session.id);
      this.endTurn(session.id, activeTurn.turnId);
    }
  }

  /** 初始化状态落盘：读最新会话后仅覆盖 init 字段。 */
  private persistInit(sessionId: string, init: ProjectInitState): void {
    const current = this.store.readSession(sessionId);
    if (!current) return;
    this.store.upsertSession({ ...current, init, updatedAt: new Date().toISOString() });
  }

  /** 初始化检索：知识库词面匹配与工作区只读扫描，两者都尽力而为。 */
  private async retrieveInitSources(query: string, workspacePath?: string): Promise<string[]> {
    const sources: string[] = [];
    const registry = this.registry;
    if (registry && query.trim() !== "") {
      try {
        if (!registry.isMounted("kb-engine")) await registry.mount("kb-engine");
        const match = (await registry.call("kb.engine.match", [query])) as { hit?: boolean; id?: string; title?: string };
        if (match?.hit) sources.push(`knowledge:${match.id ?? "hit"}${match.title ? `:${match.title}` : ""}`);
      } catch {
        // 知识库不可用时仍返回工作区扫描结果
      }
    }
    sources.push(...this.scanWorkspaceReadonly(workspacePath ?? this.cfg.repoRoot));
    return sources;
  }

  /** 工作区只读扫描：顶层目录与规范文件，作为提问轮的检索来源。 */
  private scanWorkspaceReadonly(basePath: string): string[] {
    const sources: string[] = [];
    try {
      const dirs = readdirSync(basePath, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .slice(0, 12)
        .map((entry) => entry.name);
      if (dirs.length > 0) sources.push(`workspace:顶层目录 ${dirs.join("、")}`);
      const specs = ["package.json", "AGENTS.md", "USER-REQUIREMENTS.md"].filter((name) =>
        existsSync(path.join(basePath, name)),
      );
      if (specs.length > 0) sources.push(`workspace:规范 ${specs.join("、")}`);
    } catch {
      return [];
    }
    return sources;
  }

  /** 用户确认纲领：创建项目并把会话挂入项目。 */
  async confirmProjectInit(sessionId: string): Promise<{ session: Session; workspace: WorkspaceRecord }> {
    const session = this.store.readSession(sessionId);
    if (!session || session.mode !== "project_init") {
      throw new RuntimeError("NOT_FOUND", `项目初始化会话不存在：${sessionId}`);
    }
    const state = session.init ?? createProjectInit();
    if (state.phase !== "awaiting_approval" || !state.charter) {
      throw new RuntimeError("INVALID_INPUT", "纲领尚未生成，无法确认");
    }
    const title =
      typeof state.charter.json.title === "string" && state.charter.json.title.trim() !== ""
        ? state.charter.json.title.trim()
        : session.title;
    const workspace = createWorkspace(title, undefined, this.cfg);
    writeProjectCharter(workspace.id, state.charter.markdown, state.charter.json, this.cfg);
    const confirmedAt = new Date().toISOString();
    const nextInit: ProjectInitState = {
      ...state,
      phase: "created",
      charter: { ...state.charter, confirmedAt },
    };
    delete nextInit.failure;
    const next: Session = {
      ...session,
      workspaceId: workspace.id,
      workspacePath: workspace.path,
      updatedAt: confirmedAt,
      init: nextInit,
    };
    this.store.upsertSession(next);
    this.appendMessage(session.id, "assistant", `项目已创建：${workspace.name}（${workspace.path}），纲领已写入 charter.md 与 charter.json。`);
    return { session: next, workspace };
  }

  /** 用户主动要求生成纲领：跳过剩余提问直接起草。 */
  async requestCharterDraft(sessionId: string): Promise<void> {
    const session = this.store.readSession(sessionId);
    if (!session || session.mode !== "project_init") {
      throw new RuntimeError("NOT_FOUND", `项目初始化会话不存在：${sessionId}`);
    }
    const state = session.init ?? createProjectInit();
    if (state.phase === "created") throw new RuntimeError("INVALID_INPUT", "项目已创建，无需再次生成纲领");
    if (state.entries.length === 0) throw new RuntimeError("INVALID_INPUT", "请先描述项目想法，再生成纲领");
    if (this.processing.has(sessionId)) throw new RuntimeError("INVALID_INPUT", "当前轮次仍在处理中，请稍后再试");
    const drafting: ProjectInitState = { ...state, phase: "drafting_charter" };
    delete drafting.failure;
    this.persistInit(sessionId, drafting);
    await this.draftCharter(session, state);
  }

  /** 通用路径：真实模型工具循环；模型不可用时如实反馈错误。 */
  private async handleGeneral(session: Session, incoming: SessionMessage[], resuming = false): Promise<void> {
    const inputs = incoming.map(message => message.content);
    if (!resuming) this.store.addSessionStats(session.id, { turns: inputs.length });
    const text = inputs.join("\n");
    const preset = resolveAgentPreset(this.store.readSession(session.id)?.presetId ?? session.presetId);
    const analysis = analyzeResearchGoal(this.recentUserTexts(session.id));
    const internalMember = this.cluster.memberOfSession(session.id)?.kind === "subagent";
    // 子会话收到的是已派发的团队任务，直接执行任务，不把任务文本重新分流为新的科研计划。
    // minimal 等预设不参与科研分流，只走通用工具循环
    const artifactRequest = isDocumentRequest(text);
    const research = !resuming && !artifactRequest && session.executionMode !== "plan" && !internalMember && preset.research && analysis.isResearch;
    if (research && !analysis.complete) {
      this.markResearch(session, analysis);
      return;
    }
    if (research && analysis.complete) {
      const current = this.store.readSession(session.id) ?? session;
      await this.handleResearch(current, inputs);
      return;
    }

    if (!this.llm) {
      this.failures.set(session.id, "通用对话未接入模型供应商");
      this.appendStatus(session.id, "通用对话未接入模型供应商：请先在设置中选择可用供应商并确认 llm.status。");
      return;
    }
    const attachments = incoming.flatMap(message => message.attachments ?? []);
    const userTurn = attachments.length === 0
      ? text
      : `${text}\n\n本轮附件（会话工作区相对路径，可用 read 工具读取）：\n${attachments
          .map((item) => `- ${item.path}（${item.kind}${item.bytes === undefined ? "" : `，${item.bytes} 字节`}）`)
          .join("\n")}`;
    // 排队输入可能早于上一轮回复写入，按消息 ID 排除本轮，保留真正的上一轮回答。
    const currentIds = new Set(incoming.map(message => message.id));
    const history = this.store
      .readMessages(session.id, { tail: true, limit: 200 })
      .messages.filter(message => !currentIds.has(message.id) && (message.kind === "user" || message.kind === "assistant"))
      .slice(-20)
      .map((message) => ({ role: message.kind === "user" ? "user" as const : "assistant" as const, content: message.content }));
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: preset.systemPrompt + "\n用户指定了回复语言时遵循其要求，否则用用户本轮提问的语言回答，保留代码、命令和文件名原文。结合最近的对话理解追问，区分已经完成的操作与仍待执行的步骤。" + userMemoryContext(this.cfg.storeDir) + (session.executionMode === "plan" ? "\n当前为计划模式。只进行读取、检索和方案制定，列出步骤、产物和待确认事项，等待用户切换目标模式后执行。" : "\n当前为目标模式。持续调用工具直到完成用户目标，自行检查真实产物。命令审批由运行时暂停等待并在用户确认后自动恢复，不要反复请求同一动作。用户需要 PDF 或 Word 时优先调用 document 工具交付真实文件。"),
      },
      ...history,
      { role: "user", content: userTurn },
    ];

    const permission = this.permissionOf(session.id, preset.accessMode);
    const tools = AGENT_TOOL_DEFINITIONS
      .filter((tool) => preset.tools.includes(tool.name))
      .filter((tool) => session.executionMode !== "plan" || PLAN_TOOLS.has(tool.name))
      .filter((tool) => permission.sandbox !== "read-only" || !["write", "command", "document"].includes(tool.name));
    if (tools.length === 0) {
      this.appendStatus(session.id, `预设 ${preset.id} 没有可调用工具`);
      return;
    }
    await this.mountPresetCapabilities(preset);
    if (tools.some((tool) => WEB_TOOL_NAMES.has(tool.name))) await this.mountCapability("web");

    const controller = new AbortController();
    this.controllers.set(session.id, controller);
    const activeTurn = this.beginTurn(session.id);
    let toolCallCount = 0;
    let roundLimit = 0;
    try {
      for (let round = 0; ; round += 1) {
        if (this.closing || controller.signal.aborted) break;
        roundLimit = readExecutionSettings(this.cfg.storeDir).toolRoundLimit;
        if (roundLimit > 0 && round >= roundLimit) break;
        const result = await this.streamRound({
          session,
          messages,
          tools,
          signal: controller.signal,
          turnId: activeTurn.turnId,
          messageId: `stream-${activeTurn.turnId}`,
        });
        if (!result.ok) {
          if (controller.signal.aborted) break;
          const reason = `模型调用失败：${result.error ?? "未知错误"}`;
          this.failures.set(session.id, reason);
          this.appendStatus(session.id, reason);
          return;
        }
        const content = result.content.trim();
        if (content) this.appendMessage(session.id, "assistant", content);
        const calls = result.toolCalls ?? [];
        this.store.addSessionStats(session.id, {
          steps: calls.length,
          llmMs: result.latencyMs,
          promptTokens: result.usage?.promptTokens ?? 0,
          completionTokens: result.usage?.completionTokens ?? 0,
          cachedTokens: result.usage?.cachedTokens ?? 0,
        });
        if (calls.length === 0) return;

        messages.push({ role: "assistant", content: result.content, toolCalls: calls });
        let cancelled = false;
        for (const call of calls) {
          // 已停止：当前工具调用执行完再收尾，不发起新的工具调用
          if (controller.signal.aborted) {
            cancelled = true;
            break;
          }
          toolCallCount += 1;
          this.stream.publish(session.id, {
            type: "tool",
            turnId: activeTurn.turnId,
            toolCallId: call.id,
            name: call.name,
            state: "running",
          });
          const turn = await this.executeTool(session.id, call, controller.signal);
          this.stream.publish(session.id, {
            type: "tool",
            turnId: activeTurn.turnId,
            toolCallId: call.id,
            name: call.name,
            state: turn.ok ? "ok" : "error",
            detail: truncateText(turn.content, 300),
          });
          this.appendMessage(session.id, "tool", `${call.name}：${turn.content}`);
          if (!turn.ok && turn.content === "用户拒绝了该操作") {
            this.appendMessage(session.id, "assistant", "已按你的选择取消该操作，未继续执行。");
            return;
          }
          messages.push({
            role: "tool",
            content: turn.content,
            toolCallId: call.id,
            name: call.name,
          });
        }
        if (cancelled) break;
      }
      if (controller.signal.aborted) {
        this.appendStatus(session.id, CANCELLED_STATUS);
      } else {
        // 工具循环达上限：追加一轮无工具收口调用，把工具产出转成最终回答，避免会话以工具调用 JSON 收尾。
        let answered = false;
        try {
          messages.push({ role: "user", content: `已达到用户设置的 ${roundLimit} 轮工具调用上限。请基于以上工具结果说明已完成的工作及剩余步骤，不要再调用工具。` });
          const final = await this.streamRound({
            session,
            messages,
            tools: [],
            signal: controller.signal,
            turnId: activeTurn.turnId,
            messageId: `stream-final-${activeTurn.turnId}`,
          });
          if (!controller.signal.aborted && final.ok && final.content.trim()) {
            this.appendMessage(session.id, "assistant", final.content);
            answered = true;
          }
        } catch {
          // 收口调用失败时沿用原状态提示
        }
        if (controller.signal.aborted) {
          this.appendStatus(session.id, CANCELLED_STATUS);
          return;
        }
        this.appendStatus(
          session.id,
          answered
            ? `工具循环达到你设置的上限（${roundLimit} 轮，共执行 ${toolCallCount} 次工具调用），已汇总当前进度。可在设置 → 运行时 → Agent 执行中调整上限或选择不限制，然后发送消息继续。`
            : `工具循环达到你设置的上限（${roundLimit} 轮，共执行 ${toolCallCount} 次工具调用）。可在设置 → 运行时 → Agent 执行中调整上限或选择不限制，然后发送消息继续。`,
        );
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      this.appendStatus(session.id, CANCELLED_STATUS);
    } finally {
      if (this.controllers.get(session.id) === controller) this.controllers.delete(session.id);
      this.endTurn(session.id, activeTurn.turnId);
    }
  }

  /** 开始一轮：登记运行状态并广播 turn_state。 */
  private beginTurn(sessionId: string): { turnId: string; startedAt: string } {
    const active = { turnId: shortId("turn"), startedAt: new Date().toISOString() };
    this.turns.set(sessionId, active);
    this.stream.publish(sessionId, {
      type: "turn_state",
      turnId: active.turnId,
      running: true,
      startedAt: active.startedAt,
    });
    return active;
  }

  /** 结束一轮：清除运行状态并广播收尾事件。 */
  private endTurn(sessionId: string, turnId: string): void {
    const current = this.turns.get(sessionId);
    if (current && current.turnId === turnId) this.turns.delete(sessionId);
    this.stream.publish(sessionId, { type: "turn_state", turnId, running: false });
    this.stream.publish(sessionId, { type: "done", turnId });
  }

  /** 会话当前轮次状态：运行中时携带轮次 id 与开始时间。 */
  turnState(sessionId: string): { running: boolean; turnId: string | null; startedAt: string | null } {
    const active = this.turns.get(sessionId);
    return active
      ? { running: true, turnId: active.turnId, startedAt: active.startedAt }
      : { running: false, turnId: null, startedAt: null };
  }

  /**
   * 一轮模型调用：优先流式（增量实时推送 content/reasoning），
   * 尚未产生任何增量即失败时回退非流式，保证工具轮次仍可用。
   */
  /** 计量一次模型调用：归属到该会话当前运行（无运行则跳过）。 */
  private meterModelCall(session: Session, usage?: TokenUsage): void {
    try {
      const current = this.store.readSession(session.id) ?? session;
      const scope = current.teamId ?? this.cluster.memberOfSession(session.id)?.teamId ?? teamIdOf(session.id);
      this.store.accumulateRunUsage(scope, usage);
    } catch (error) {
      // 计量失败不影响对话，但留下事件便于排查
      try {
        this.store.appendEvent({ type: "usage.meter_failed", data: { sessionId: session.id, reason: String(error).slice(0, 160) } });
      } catch {
        // 事件也写不进时忽略
      }
    }
  }

  /** 轮次调用包装：真实用量记入运行计量，行为与原始实现一致。 */
  private async streamRound(input: {
    session: Session;
    messages: ChatMessage[];
    tools: ToolDefinition[];
    signal: AbortSignal;
    turnId: string;
    messageId: string;
  }): Promise<{
    ok: boolean;
    content: string;
    toolCalls: ToolCall[];
    latencyMs: number;
    usage?: { promptTokens: number; completionTokens: number; cachedTokens: number };
    error?: string;
  }> {
    const result = await this.streamRoundRaw(input);
    this.meterModelCall(input.session, result.usage);
    return result;
  }

  private async streamRoundRaw(input: {
    session: Session;
    messages: ChatMessage[];
    tools: ToolDefinition[];
    signal: AbortSignal;
    turnId: string;
    messageId: string;
  }): Promise<{
    ok: boolean;
    content: string;
    toolCalls: ToolCall[];
    latencyMs: number;
    usage?: { promptTokens: number; completionTokens: number; cachedTokens: number };
    error?: string;
  }> {
    const { session, messages, tools, signal, turnId, messageId } = input;
    const llm = this.llm;
    if (!llm) return { ok: false, content: "", toolCalls: [], latencyMs: 0, error: "通用对话未接入模型供应商" };
    const started = Date.now();
    if (!this.cfg.sessionStreaming) {
      const plain = await llm.chatWithTools(messages, tools, { signal, sessionId: session.id });
      return {
        ok: plain.ok,
        content: plain.content,
        toolCalls: plain.toolCalls ?? [],
        latencyMs: plain.latencyMs || Date.now() - started,
        ...(plain.usage ? { usage: plain.usage } : {}),
        ...(plain.error ? { error: plain.error } : {}),
      };
    }
    let streamed = false;
    let reasoning = "";
    const result = await llm.chatStreamWithTools(messages, tools, { signal, sessionId: session.id }, (event) => {
      if (event.type === "content_delta" && event.delta) {
        streamed = true;
        // 初始化消息是结构化提问与纲领，前端只展示解析完成的内容。
        if (session.mode === "project_init") return;
        this.stream.publish(session.id, { type: "message_delta", turnId, messageId, kind: "assistant", delta: event.delta });
      }
      if (event.type === "reasoning_delta" && event.delta) {
        streamed = true;
        reasoning += event.delta;
        this.stream.publish(session.id, { type: "message_delta", turnId, messageId, kind: "reasoning", delta: event.delta });
      }
    });
    if (result.ok) {
      if (reasoning && !/<think(?:ing)?>/i.test(result.content)) this.appendMessage(session.id, "reasoning", reasoning);
      return {
        ok: true,
        content: result.content,
        toolCalls: result.toolCalls ?? [],
        latencyMs: result.latencyMs || Date.now() - started,
        ...(result.usage ? { usage: result.usage } : {}),
      };
    }
    if (signal.aborted || streamed) {
      return { ok: false, content: result.content, toolCalls: [], latencyMs: Date.now() - started, ...(result.error ? { error: result.error } : {}) };
    }
    const fallback = await llm.chatWithTools(messages, tools, { signal, sessionId: session.id });
    return {
      ok: fallback.ok,
      content: fallback.content,
      toolCalls: fallback.toolCalls ?? [],
      latencyMs: fallback.latencyMs || Date.now() - started,
      ...(fallback.usage ? { usage: fallback.usage } : {}),
      ...(fallback.error ? { error: fallback.error } : {}),
    };
  }

  /** 把已注册工作区里的文件复制到会话工作区，返回消息附件（会话工作区相对路径）。 */
  private attachToWorkspace(sessionId: string, sourcePath: string): MessageAttachment {
    const input = sourcePath?.trim();
    if (!input) throw new RuntimeError("INVALID_INPUT", "附件路径不能为空");
    const source = path.resolve(input);
    const real = existsSync(source) ? realpathSync(source) : source;
    const inside = listWorkspaces(this.cfg).some((workspace) => {
      const root = path.resolve(workspace.path);
      const realRoot = existsSync(root) ? realpathSync(root) : root;
      return real === realRoot || real.startsWith(realRoot + path.sep);
    });
    if (!inside) throw new RuntimeError("ACCESS_DENIED", `附件必须位于已注册的工作区内：${input}`);
    const stats = statSync(real);
    if (!stats.isFile() && !stats.isDirectory()) throw new RuntimeError("INVALID_INPUT", "附件必须是文件或文件夹");
    const root = path.join(this.cfg.agentWorkspaceRoot, sessionId.replace(/[^a-zA-Z0-9._-]/g, "_"));
    const targetDir = path.join(root, "attachments");
    mkdirSync(targetDir, { recursive: true });
    const baseName = path.basename(real) || "附件";
    const extension = path.extname(baseName);
    const stem = extension ? baseName.slice(0, -extension.length) : baseName;
    const target = path.join(targetDir, existsSync(path.join(targetDir, baseName)) ? `${stem}-${shortId("att")}${extension}` : baseName);
    let bytes = 0;
    if (stats.isFile()) {
      if (stats.size > MAX_ATTACHMENT_BYTES) {
        throw new RuntimeError("INVALID_INPUT", `附件超过 ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MiB`);
      }
      copyFileSync(real, target);
      bytes = stats.size;
    } else {
      const copyDirectory = (sourceDir: string, targetDirectory: string): void => {
        mkdirSync(targetDirectory, { recursive: true });
        for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
          if (entry.isSymbolicLink()) continue;
          const sourceItem = path.join(sourceDir, entry.name);
          const targetItem = path.join(targetDirectory, entry.name);
          if (entry.isDirectory()) {
            copyDirectory(sourceItem, targetItem);
          } else if (entry.isFile()) {
            const itemBytes = statSync(sourceItem).size;
            if (itemBytes > MAX_ATTACHMENT_BYTES) {
              throw new RuntimeError("INVALID_INPUT", `文件 ${entry.name} 超过 ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MiB`);
            }
            copyFileSync(sourceItem, targetItem);
            bytes += itemBytes;
          }
        }
      };
      copyDirectory(real, target);
    }
    const kind: MessageAttachment["kind"] = stats.isDirectory()
      ? "dir"
      : /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(target) ? "image" : "file";
    return { path: path.relative(root, target).replace(/\\/g, "/"), kind, bytes };
  }

  /** 挂载单个能力；失败不影响其余能力与对话本身。 */
  private async mountCapability(name: string): Promise<void> {
    const registry = this.registry;
    if (!registry || registry.isMounted(name)) return;
    try {
      await registry.mount(name);
    } catch (error) {
      console.error(`[preset] 能力 ${name} 挂载失败：`, error);
    }
  }

  /** 挂载预设声明的能力。 */
  private async mountPresetCapabilities(preset: AgentPreset): Promise<void> {
    for (const name of preset.capabilities) await this.mountCapability(name);
  }

  // ---- DSH hooks ----

  /**
   * 触发一次 DSH hook 事件：payload 按 DSH 形状带 session_id / transcript_path / cwd / hook_event_name，
   * 只经 registry 调用已挂载的 hooks 桥；未挂载或执行失败都不阻断会话。
   */
  private async fireHook(
    event: HookEventName,
    sessionId: string,
    extra: Record<string, unknown>,
  ): Promise<HookRunResult[]> {
    const registry = this.registry;
    if (!registry || !registry.isMounted("hooks")) return [];
    const payload: Record<string, unknown> = {
      session_id: sessionId,
      transcript_path: this.store.readSessionLog(sessionId).file ?? "",
      cwd: this.hookCwd(sessionId),
      ...extra,
    };
    try {
      const fired = (await registry.call("hooks.bridge.fire", [{ event, payload }])) as { results?: HookRunResult[] };
      return fired?.results ?? [];
    } catch (error) {
      console.error(`[hooks] ${event} 触发失败：`, error);
      return [];
    }
  }

  /** 会话工作区真实路径：与 agent-tools 的工具根目录一致。 */
  private hookCwd(sessionId: string): string {
    const root = sessionWorkspaceRoot(this.cfg, sessionId);
    if (!existsSync(root)) mkdirSync(root, { recursive: true });
    return root;
  }

  /** 子代理生命周期：派生与结束时触发 DSH 的 SubagentStart / SubagentStop。 */
  notifySubagent(
    event: "SubagentStart" | "SubagentStop",
    input: { sessionId: string; agentId: string; agentType: string },
  ): void {
    void this.fireHook(event, input.sessionId, { agent_id: input.agentId, agent_type: input.agentType });
  }

  /** 首个拒绝原因：结构化 reason 优先，其次 stderr。 */
  private hookDenyReason(results: HookRunResult[]): string | null {
    for (const result of results) {
      if (result.decision !== "deny") continue;
      return (result.output?.reason ?? result.stderr).trim() || "hook 未给出原因";
    }
    return null;
  }

  /** PreToolUse 决策收敛：任一 deny 即拒绝，updatedInput 按顺序覆盖工具参数。 */
  private foldPreToolUse(
    results: HookRunResult[],
  ): { denied: boolean; reason: string; updatedInput?: Record<string, unknown> } {
    const reason = this.hookDenyReason(results);
    let updatedInput: Record<string, unknown> | undefined;
    for (const result of results) {
      if (result.decision === "modify" && result.output?.updatedInput !== undefined) {
        updatedInput = result.output.updatedInput;
      }
    }
    return { denied: reason !== null, reason: reason ?? "", ...(updatedInput === undefined ? {} : { updatedInput }) };
  }

  /** 执行一次工具调用：PreToolUse 先于执行，PostToolUse 收到真实结果摘要。 */
  async executeTool(sessionId: string, call: ToolCall, signal?: AbortSignal): Promise<ToolTurn> {
    const parsed = this.parseToolArguments(call.arguments);
    const pre = this.foldPreToolUse(
      await this.fireHook("PreToolUse", sessionId, {
        tool_name: call.name,
        tool_input: parsed.args,
        tool_use_id: call.id,
      }),
    );
    if (pre.denied) {
      const reason = pre.reason === "" ? "hook 未给出原因" : pre.reason;
      this.appendStatus(sessionId, `PreToolUse hook 拒绝了 ${call.name}：${reason}`);
      return { call, ok: false, content: `调用失败：HOOK_DENIED ${reason}` };
    }
    const args = pre.updatedInput ?? parsed.args;
    const turn = await this.invokeTool(sessionId, call, args, pre.updatedInput === undefined ? parsed.error : null, signal);
    await this.fireHook("PostToolUse", sessionId, {
      tool_name: call.name,
      tool_input: args,
      tool_response: turn.content,
      tool_use_id: call.id,
    });
    return turn;
  }

  /** 解析工具参数：非法 JSON 记错误，非对象按空参数处理。 */
  private parseToolArguments(raw: string | undefined): { args: Record<string, unknown>; error: string | null } {
    try {
      const parsed: unknown = raw ? JSON.parse(raw) : {};
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { args: parsed as Record<string, unknown>, error: null };
      }
      return { args: {}, error: null };
    } catch (error) {
      return { args: {}, error: String(error) };
    }
  }

  /** 实际执行工具；审批缺失或拒绝作为真实结果回传。 */
  private async invokeTool(
    sessionId: string,
    call: ToolCall,
    args: Record<string, unknown>,
    argsError: string | null,
    signal?: AbortSignal,
  ): Promise<ToolTurn> {
    const permission = this.permissionOf(sessionId);
    if (this.store.readSession(sessionId)?.executionMode === "plan" && !PLAN_TOOLS.has(call.name)) return { call, ok: false, content: "计划模式仅允许读取与检索，请切换到目标模式后执行" };
    // 只读沙箱不暴露写入与命令；违规调用直接拒绝并留下真实状态。
    if (["write", "command", "document"].includes(call.name) && permission.sandbox === "read-only") {
      const reason = `沙箱为 read-only：已拒绝 ${call.name} 调用，未写入或执行任何内容。`;
      this.appendStatus(sessionId, reason);
      return { call, ok: false, content: `调用失败：ACCESS_DENIED ${reason}` };
    }
    // 审批策略 never：高风险操作直接拒绝，不发起审批请求。
    if (call.name === "command" && permission.approval === "never") {
      const reason = `审批策略为 never：已拒绝 ${call.name} 调用，未发起审批请求。`;
      this.appendStatus(sessionId, reason);
      return { call, ok: false, content: `调用失败：APPROVAL_REQUIRED ${reason}` };
    }
    if (call.name === "team_spawn") return this.toolTeamSpawn(sessionId, args);
    if (call.name === "team_message") return this.toolTeamMessage(sessionId, args);
    if (call.name === "team_status") return this.toolTeamStatus(sessionId, args);
    if (call.name === "team_wait") return await this.toolTeamWait(sessionId, args, signal);
    if (call.name === "team_task_create") return this.toolTeamTaskCreate(sessionId, args);
    if (call.name === "team_task_retry") return this.toolTeamTaskRetry(sessionId, args);
    if (call.name === "team_fetch") return this.toolTeamFetch(sessionId, args);
    const registry = this.registry;
    if (!registry) return { call, ok: false, content: "工具能力未挂载" };
    const plugin = call.name === "skill" ? "skill" : WEB_TOOL_NAMES.has(call.name) ? "web" : "agent-tools";
    if (!registry.isMounted(plugin)) await registry.mount(plugin);
    if (argsError !== null) return { call, ok: false, content: `参数不是合法 JSON：${argsError}` };
    const params: unknown[] = call.name === "skill" || WEB_TOOL_NAMES.has(call.name) ? [] : [sessionId];
    let service = `agent.tools.${call.name}`;
    if (call.name === "read") params.push(args.path, { offset: args.offset, limit: args.limit });
    else if (call.name === "list") params.push(typeof args.path === "string" ? args.path : ".");
    else if (call.name === "write") params.push(args.path, args.content, { sessionId });
    else if (call.name === "command") params.push(args.executable, args.args ?? [], { sessionId, signal });
    else if (call.name === "document") params.push(args);
    else if (call.name === "knowledge") params.push(args.query);
    else if (call.name === "skill") {
      const skillId = typeof args.skillId === "string" ? args.skillId.trim() : "";
      service = skillId === "" ? "skill.registry.match" : "skill.registry.read";
      params.push(skillId === "" ? args.query : skillId);
    }
    else if (call.name === "web_search") {
      service = "web.net.search";
      params.push(args);
    }
    else if (call.name === "web_fetch") {
      service = "web.net.fetch";
      params.push(args);
    }
    else if (call.name === "artifact") params.push(args.artifactId);
    else return { call, ok: false, content: `未知工具：${call.name}` };

    try {
      const result = await registry.call(service, params);
      const command = result as { exitCode?: number | null };
      if (call.name === "command" && command.exitCode !== 0) return { call, ok: false, content: redactText(JSON.stringify(result)).slice(0, 8000) };
      return { call, ok: true, content: redactText(JSON.stringify(result)).slice(0, 8000) };
    } catch (error) {
      const message = redactText(error instanceof Error ? error.message : String(error));
      const code = error instanceof RuntimeError ? error.code : "";
      if (code === "APPROVAL_REQUIRED" && permission.approval !== "never" && signal && !signal.aborted) {
        const pending = error instanceof RuntimeError && error.approvalId ? this.store.readApproval(error.approvalId) : null;
        if (pending?.status === "pending" && pending.tool && pending.sessionId === sessionId) {
          try {
            const approved = await new Promise<boolean>(resolve => {
              const finish = (value: boolean) => { signal.removeEventListener("abort", onAbort); resolve(value); };
              const onAbort = () => {
                if (!this.closing) this.store.upsertApproval({ ...pending, status: "superseded", decidedAt: new Date().toISOString() });
                finish(false);
              };
              this.awaitedApprovals.set(pending.id, finish);
              signal.addEventListener("abort", onAbort, { once: true });
              this.appendStatus(sessionId, "等待确认操作，批准后自动继续执行");
              this.stream.publish(sessionId, { type: "tool", state: "approval", name: call.name, toolCallId: call.id });
              if (signal.aborted) onAbort();
            });
            if (approved && !signal.aborted) {
              const result = await this.invokeTool(sessionId, call, args, argsError, signal);
              const decided = this.store.readApproval(pending.id);
              if (decided) this.store.upsertApproval({ ...decided, executedAt: new Date().toISOString() });
              return result;
            }
            return { call, ok: false, content: signal.aborted ? "操作已停止" : "用户拒绝了该操作" };
          } finally { this.awaitedApprovals.delete(pending.id); }
        }
      }
      if (permission.approval === "never" && code === "APPROVAL_REQUIRED") {
        this.appendStatus(sessionId, `审批策略为 never：已拒绝 ${call.name}，未发起审批请求。`);
      }
      return { call, ok: false, content: `调用失败：${code === "" ? "" : `${code} `}${message}` };
    }
  }

  /** 派生一个子代理：创建独立会话、加入团队集群，并把任务派给它执行。 */

  /** 当前会话的团队看板：与界面、科研运行共用同一份真值。 */
  private boardFor(sessionId: string): { teamId: string; board: TeamBoardState } | null {
    const session = this.store.readSession(sessionId);
    if (!session) return null;
    const teamId = this.sessionScope(session).teamId;
    const board = this.store.readTeamBoard(teamId);
    return board === null ? null : { teamId, board };
  }

  /** 把派生的子代理登记为看板成员（名称即身份），失败不阻断派生。 */
  private registerBoardMember(sessionId: string, name: string, role: string): void {
    try {
      const found = this.boardFor(sessionId);
      if (!found || found.board.members.some((item) => item.name === name)) return;
      const board = found.board;
      board.members = [
        ...board.members,
        { id: name, name, role: role.trim() === "" ? "成员" : role.trim().slice(0, 24), status: "idle", joinedAt: Date.now() },
      ];
      board.updatedAt = Date.now();
      this.store.upsertTeamBoard(board);
      publishNote(this.store, found.teamId, "captain", name, "成员已就绪，等待任务");
    } catch {
      // 看板登记失败不影响派生
    }
  }

  /** 把模型建的任务同步进看板：依赖按标题映射，保证与界面同源。 */
  private mirrorBoardTask(
    sessionId: string,
    input: { subject: string; dependencies: string[]; assignee: string | null; kind?: unknown; acceptance?: unknown },
  ): string | null {
    try {
      const found = this.boardFor(sessionId);
      if (!found) return null;
      const board = found.board;
      const dependencies = resolveDependenciesBySubject(
        this.cluster.tasks(found.teamId),
        board.tasks,
        input.dependencies,
      );
      const kind = isBoardTaskKind(input.kind) ? input.kind : "work";
      const acceptance = Array.isArray(input.acceptance)
        ? input.acceptance.filter((item): item is string => typeof item === "string" && item.trim() !== "")
        : undefined;
      const task = addTask(
        board,
        {
          subject: input.subject,
          kind,
          dependencies,
          ...(acceptance === undefined ? {} : { acceptance }),
          ...(input.assignee !== null && board.members.some((member) => member.name === input.assignee)
            ? { assignee: input.assignee }
            : {}),
        },
        Date.now(),
      );
      this.store.upsertTeamBoard(board);
      publishNote(this.store, found.teamId, "captain", task.assignee ?? "执行者", `新任务：${task.subject}`, { taskId: task.id });
      return task.id;
    } catch {
      return null;
    }
  }

  /** 重试时同步唤醒看板任务：回到待领取并记录原因。 */
  private reopenBoardTask(sessionId: string, subject: string, reason: string): void {
    try {
      const found = this.boardFor(sessionId);
      if (!found) return;
      const task = found.board.tasks.find((item) => item.subject === subject);
      if (!task) return;
      reopenTask(found.board, task.id, reason, Date.now());
      this.store.upsertTeamBoard(found.board);
    } catch {
      // 看板同步失败不影响重试
    }
  }

  private toolTeamSpawn(sessionId: string, args: Record<string, unknown>): ToolTurn {
    const session = this.store.readSession(sessionId);
    if (!session) return { call: { id: "", name: "team_spawn", arguments: "" }, ok: false, content: "会话不存在" };
    const name = typeof args.name === "string" ? args.name.trim() : "";
    const task = typeof args.task === "string" ? args.task.trim() : "";
    if (!name) {
      return { call: { id: "", name: "team_spawn", arguments: "" }, ok: false, content: "team_spawn 需要 name" };
    }
    const scope = this.sessionScope(session);
    const active = this.cluster.activeSubagentCount(scope.teamId);
    if (active >= this.cfg.maxTeamSubagents) {
      return {
        call: { id: "", name: "team_spawn", arguments: "" },
        ok: false,
        content: `团队子代理已达上限 ${this.cfg.maxTeamSubagents}（当前 ${active}）：等已有成员结束后再派生`,
      };
    }
    const permission = resolveSessionPermission(session);
    const child = this.create({
      title: name,
      presetId: session.presetId,
      accessMode: session.accessMode,
      sandbox: permission.sandbox,
      approval: permission.approval,
      ...(session.workspaceId ? { workspaceId: session.workspaceId } : {}),
    });
    const member = this.cluster.spawn({
      teamId: scope.teamId,
      parentId: scope.memberId,
      sessionId: child.id,
      name,
      description: typeof args.description === "string" ? args.description : task ? task.slice(0, 120) : name,
      resumable: args.resumable === true,
      ...(task ? { taskTitle: task.slice(0, 120) } : {}),
      status: "idle",
    });
    let taskId: string | null = null;
    if (task) {
      const created = this.cluster.createTask({
        teamId: scope.teamId,
        createdBy: scope.memberId,
        subject: task.slice(0, 120),
        description: task,
        assignee: member.id,
      });
      taskId = created.id;
      this.dispatchTask(created.id);
    } else {
      this.cluster.post({
        teamId: scope.teamId,
        from: scope.memberId,
        to: member.id,
        kind: "status",
        body: "成员已就绪，等待任务",
      });
    }
    this.registerBoardMember(sessionId, name, typeof args.description === "string" ? args.description : "");
    this.notifySubagent("SubagentStart", { sessionId: child.id, agentId: member.id, agentType: name });
    return {
      call: { id: "", name: "team_spawn", arguments: "" },
      ok: true,
      content: JSON.stringify({
        memberId: member.id,
        sessionId: child.id,
        name: member.name,
        resumable: member.resumable,
        ...(taskId ? { taskId } : {}),
        hint: "省略 task 的成员等待 team_task_create 派活；用 team_wait 汇合结果",
      }),
    };
  }

  /** 向团队成员发消息；任务类消息同时投递到该成员的会话继续执行。 */
  private toolTeamMessage(sessionId: string, args: Record<string, unknown>): ToolTurn {
    const session = this.store.readSession(sessionId);
    const call: ToolCall = { id: "", name: "team_message", arguments: "" };
    if (!session) return { call, ok: false, content: "会话不存在" };
    const memberId = typeof args.memberId === "string" ? args.memberId : "";
    const body = typeof args.body === "string" ? args.body.trim() : "";
    const kind = typeof args.kind === "string" ? args.kind : "task";
    if (!memberId || !body) return { call, ok: false, content: "team_message 需要 memberId 与 body" };
    const scope = this.sessionScope(session);
    try {
      const message = this.cluster.post({
        teamId: scope.teamId,
        from: scope.memberId,
        to: memberId,
        kind: kind as ClusterMessageKind,
        body,
      });
      if (kind === "task" || kind === "note") this.deliverToMember(memberId, body);
      try {
        const target = this.cluster.snapshot({ teamId: scope.teamId }).members.find((item) => item.id === memberId);
        if (target) publishNote(this.store, scope.teamId, "captain", target.name, body);
      } catch {
        // 看板邮箱写入失败不影响消息投递
      }
      return { call, ok: true, content: JSON.stringify({ messageId: message.id, sequence: message.sequence }) };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { call, ok: false, content: `team_message 失败：${reason}` };
    }
  }

  /** 读取当前团队的成员状态、计数与自己的收件箱。 */
  private toolTeamStatus(sessionId: string, args: Record<string, unknown>): ToolTurn {
    const call: ToolCall = { id: "", name: "team_status", arguments: "" };
    const session = this.store.readSession(sessionId);
    if (!session) return { call, ok: false, content: "会话不存在" };
    const limit = typeof args.messageLimit === "number" ? args.messageLimit : 20;
    const scope = this.sessionScope(session);
    const snapshot = this.cluster.snapshot({ teamId: scope.teamId, messageLimit: limit });
    const inbox = this.cluster.inbox({ teamId: scope.teamId, memberId: scope.memberId, limit });
    return {
      call,
      ok: true,
      content: JSON.stringify({
        teamId: snapshot.teamId,
        memberId: scope.memberId,
        status: snapshot.status,
        counts: snapshot.counts,
        members: snapshot.members.map((member) => ({
          id: member.id,
          name: member.name,
          kind: member.kind,
          parentId: member.parentId,
          status: member.status,
          resumable: member.resumable,
          summary: member.summary ?? null,
        })),
        inbox: inbox.map((message) => ({
          sequence: message.sequence,
          from: message.from,
          to: message.to,
          kind: message.kind,
          body: truncateText(message.body, 2000),
          createdAt: message.createdAt,
        })),
        tasks: this.cluster.tasks(scope.teamId).map((task) => ({
          id: task.id,
          subject: task.subject,
          status: task.status,
          assignee: task.assignee,
          dependencies: task.dependencies,
          attempt: task.attempt,
          result: task.result ? truncateText(task.result, 500) : null,
        })),
        board: (() => {
          const found = this.boardFor(sessionId);
          if (!found) return null;
          return {
            escalated: found.board.escalated === true,
            members: found.board.members.map((member) => ({ name: member.name, role: member.role ?? "", status: member.status })),
            tasks: found.board.tasks.map((task) => ({
              id: task.id,
              subject: truncateText(task.subject, 80),
              kind: task.kind ?? "work",
              status: task.status,
              assignee: task.assignee ?? null,
              dependencies: task.dependencies,
              attempt: task.attempt,
              findings: (task.findings ?? []).map((finding) => finding.problem).slice(0, 3),
            })),
          };
        })(),
      }),
    };
  }

  /** 汇合：等待目标成员结束，取回成员状态、最终回答与回报消息。 */
  private async toolTeamWait(sessionId: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolTurn> {
    const call: ToolCall = { id: "", name: "team_wait", arguments: "" };
    const session = this.store.readSession(sessionId);
    if (!session) return { call, ok: false, content: "会话不存在" };
    const scope = this.sessionScope(session);
    const requested = Array.isArray(args.memberIds)
      ? args.memberIds.filter((id): id is string => typeof id === "string" && id.trim() !== "")
      : [];
    const targets =
      requested.length > 0
        ? requested
            .map((id) => this.store.readMembers().find((member) => member.id === id))
            .filter((member): member is ClusterMember => Boolean(member))
        : this.cluster.childrenOf(scope.teamId, scope.memberId);
    const timeoutMs =
      typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0
        ? Math.floor(args.timeoutMs)
        : this.cfg.teamWaitTimeoutMs;
    const deadline = Date.now() + timeoutMs;
    const settled = (): boolean =>
      targets.every((member) => {
        const current = this.store.readMembers().find((item) => item.id === member.id);
        return current === undefined || SETTLED_MEMBER_STATUSES.has(current.status);
      });
    let timedOut = false;
    while (!settled()) {
      if (signal?.aborted) break;
      if (Date.now() >= deadline) {
        timedOut = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const members = targets.map((member) => {
      const current = this.store.readMembers().find((item) => item.id === member.id);
      return {
        id: member.id,
        name: member.name,
        status: current?.status ?? "done",
        summary: current?.summary ?? null,
        answer: truncateText(this.lastAssistantText(member.sessionId), 4000),
      };
    });
    const results = this.cluster
      .inbox({ teamId: scope.teamId, memberId: scope.memberId, limit: 50 })
      .filter((message) => message.kind === "result")
      .map((message) => ({ from: message.from, body: truncateText(message.body, 4000), createdAt: message.createdAt }));
    return {
      call,
      ok: true,
      content: JSON.stringify({
        teamId: scope.teamId,
        memberId: scope.memberId,
        waited: members.length,
        timedOut,
        aborted: signal?.aborted === true,
        members,
        results,
        tasks: this.cluster.tasks(scope.teamId).map((task) => ({
          id: task.id,
          subject: task.subject,
          status: task.status,
          assignee: task.assignee,
          attempt: task.attempt,
          result: task.result ? truncateText(task.result, 1000) : null,
        })),
      }),
    };
  }

  /** 建团队任务：依赖完成后自动派发给负责成员。 */
  private toolTeamTaskCreate(sessionId: string, args: Record<string, unknown>): ToolTurn {
    const call: ToolCall = { id: "", name: "team_task_create", arguments: "" };
    const session = this.store.readSession(sessionId);
    if (!session) return { call, ok: false, content: "会话不存在" };
    const subject = typeof args.subject === "string" ? args.subject.trim() : "";
    if (!subject) return { call, ok: false, content: "team_task_create 需要 subject" };
    const scope = this.sessionScope(session);
    const dependsOn = Array.isArray(args.dependsOn)
      ? args.dependsOn.filter((id): id is string => typeof id === "string" && id.trim() !== "")
      : [];
    const assignee = typeof args.assignee === "string" && args.assignee.trim() !== "" ? args.assignee.trim() : null;
    try {
      const task = this.cluster.createTask({
        teamId: scope.teamId,
        createdBy: scope.memberId,
        subject,
        ...(typeof args.description === "string" ? { description: args.description } : {}),
        dependencies: dependsOn,
        assignee,
      });
      this.cluster.refreshReady(scope.teamId);
      this.dispatchReadyTasks(scope.teamId);
      const current = this.store.readTeamTasks(scope.teamId).find((item) => item.id === task.id) ?? task;
      const boardTaskId = this.mirrorBoardTask(sessionId, {
        subject,
        dependencies: dependsOn,
        assignee,
        kind: args.kind,
        acceptance: args.acceptance,
      });
      return {
        call,
        ok: true,
        content: JSON.stringify({
          taskId: current.id,
          status: current.status,
          assignee: current.assignee,
          dependencies: current.dependencies,
          ...(boardTaskId === null ? {} : { boardTaskId }),
        }),
      };
    } catch (error) {
      return { call, ok: false, content: `team_task_create 失败：${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** 重试任务：可改派成员，就绪后立即派发。 */
  private toolTeamTaskRetry(sessionId: string, args: Record<string, unknown>): ToolTurn {
    const call: ToolCall = { id: "", name: "team_task_retry", arguments: "" };
    const session = this.store.readSession(sessionId);
    if (!session) return { call, ok: false, content: "会话不存在" };
    const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
    if (!taskId) return { call, ok: false, content: "team_task_retry 需要 taskId" };
    const scope = this.sessionScope(session);
    const memberId = typeof args.memberId === "string" && args.memberId.trim() !== "" ? args.memberId.trim() : undefined;
    try {
      const task = this.cluster.retryTask({ taskId, ...(memberId ? { memberId } : {}) });
      this.dispatchReadyTasks(scope.teamId);
      const current = this.store.readTeamTasks(scope.teamId).find((item) => item.id === task.id) ?? task;
      this.reopenBoardTask(sessionId, current.subject, typeof args.reason === "string" && args.reason.trim() !== "" ? args.reason.trim() : "队长要求重试");
      return {
        call,
        ok: true,
        content: JSON.stringify({
          taskId: current.id,
          status: current.status,
          assignee: current.assignee,
          attempt: current.attempt,
        }),
      };
    } catch (error) {
      return { call, ok: false, content: `team_task_retry 失败：${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** 取回成员工作区文件到自己的工作区。 */
  private toolTeamFetch(sessionId: string, args: Record<string, unknown>): ToolTurn {
    const call: ToolCall = { id: "", name: "team_fetch", arguments: "" };
    const session = this.store.readSession(sessionId);
    if (!session) return { call, ok: false, content: "会话不存在" };
    const memberId = typeof args.memberId === "string" ? args.memberId.trim() : "";
    const relative = typeof args.path === "string" ? args.path.trim() : "";
    if (!memberId || !relative) return { call, ok: false, content: "team_fetch 需要 memberId 与 path" };
    const scope = this.sessionScope(session);
    const member = this.store.readMembers().find((item) => item.id === memberId);
    if (!member || member.teamId !== scope.teamId) return { call, ok: false, content: `成员不属于该团队：${memberId}` };
    const sourceRoot = sessionWorkspaceRoot(this.cfg, member.sessionId);
    const source = path.resolve(sourceRoot, relative);
    const inside = path.relative(sourceRoot, source);
    if (inside === "" || inside.startsWith("..") || path.isAbsolute(inside)) {
      return { call, ok: false, content: "path 必须是成员工作区内的相对路径" };
    }
    if (!existsSync(source) || !statSync(source).isFile()) return { call, ok: false, content: `文件不存在：${relative}` };
    const destRoot = sessionWorkspaceRoot(this.cfg, session.id);
    const folder = member.name.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]+/g, "_");
    const dest = path.join(destRoot, "team", folder, inside);
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(source, dest);
    return {
      call,
      ok: true,
      content: JSON.stringify({
        path: path.relative(destRoot, dest).split(path.sep).join("/"),
        bytes: statSync(dest).size,
        from: member.name,
      }),
    };
  }

  /** 会话的团队与成员身份：成员会话归属所在团队，新会话建立主代理成员。 */
  private sessionScope(session: Session): { teamId: string; memberId: string } {
    const existing = this.cluster.memberOfSession(session.id);
    if (existing) return { teamId: existing.teamId, memberId: existing.id };
    const teamId = session.teamId ?? teamIdOf(session.id);
    const main = this.cluster.open({ teamId, sessionId: session.id, goal: session.title });
    return { teamId, memberId: main.id };
  }

  /** 科研计划落库后幂等实例化队长与三类真实子会话。 */
  ensureResearchMembersForPlan(session: Session, teamId: string): void {
    this.ensureResearchMembers(session, teamId);
  }

  private ensureResearchMembers(session: Session, teamId: string): void {
    const members = this.store.readMembers(teamId);
    const main = members.find((member) => member.kind === "main") ?? this.cluster.open({
      teamId,
      sessionId: session.id,
      name: "队长",
      description: session.title,
      goal: session.title,
    });
    const roles = [
      { name: "explorer", presetId: "planner", description: "探索目标、数据与知识来源" },
      { name: "worker", presetId: "executor", description: "执行计划中的实验与产物" },
      { name: "validator", presetId: "auditor", description: "校验指标、证据与验收标准" },
    ] as const;
    for (const role of roles) {
      if (members.some((member) => member.name === role.name)) continue;
      const child = this.create({
        title: role.name,
        presetId: role.presetId,
        ...(session.workspaceId ? { workspaceId: session.workspaceId } : {}),
        ...(session.accessMode ? { accessMode: session.accessMode } : {}),
        ...(session.sandbox ? { sandbox: session.sandbox } : {}),
        ...(session.approval ? { approval: session.approval } : {}),
      });
      const member = this.cluster.spawn({
        teamId,
        parentId: main.id,
        sessionId: child.id,
        name: role.name,
        description: role.description,
        resumable: true,
        status: "idle",
      });
      this.notifySubagent("SubagentStart", { sessionId: child.id, agentId: member.id, agentType: role.name });
    }
  }

  private researchTaskHandle(task: { id: string; assignee: string | null }): ResearchMemberTask {
    const member = task.assignee ? this.store.readMembers().find((item) => item.id === task.assignee) : undefined;
    if (!member) throw new RuntimeError("NOT_FOUND", `科研任务缺少成员：${task.id}`);
    return { taskId: task.id, memberId: member.id, memberName: member.name };
  }

  private ensureResearchTask(input: {
    plan: ResearchPlan;
    subject: string;
    description: string;
    memberName: string;
    dependencies?: string[];
  }): ResearchMemberTask {
    const session = this.store.readSession(input.plan.sessionId);
    if (!session) throw new RuntimeError("NOT_FOUND", `科研会话不存在：${input.plan.sessionId}`);
    this.ensureResearchMembers(session, input.plan.teamId);
    const existing = this.store.readTeamTasks(input.plan.teamId).find((task) => task.subject === input.subject);
    if (existing) return this.researchTaskHandle(existing);
    const main = this.store.readMembers(input.plan.teamId).find((member) => member.kind === "main");
    const member = this.store.readMembers(input.plan.teamId).find((item) => item.name === input.memberName);
    if (!main || !member) throw new RuntimeError("NOT_FOUND", `科研成员不存在：${input.memberName}`);
    const task = this.cluster.createTask({
      teamId: input.plan.teamId,
      createdBy: main.id,
      subject: input.subject,
      description: input.description,
      ...(input.dependencies === undefined ? {} : { dependencies: input.dependencies }),
      assignee: member.id,
    });
    return this.researchTaskHandle(task);
  }

  prepareResearchContext(plan: ResearchPlan): ResearchMemberTask {
    return this.ensureResearchTask({
      plan,
      subject: `科研计划核对 v${plan.version}`,
      description: [
        `目标：${plan.objective}`,
        `数据：${plan.resourceAssignments.find((item) => item.kind === "dataset")?.locator ?? "无外部数据"}`,
        `模型：${plan.resourceAssignments.find((item) => item.kind === "weights" || item.kind === "model")?.locator ?? "无外部权重"}`,
        `实验：${plan.experiments.map((item) => `${item.id}:${item.title}`).join("；")}`,
        `验收：${plan.evidenceCriteria.join("；")}`,
        "核对目标、数据、指标、依赖与评价命令，输出可执行约束。",
      ].join("\n"),
      memberName: "explorer",
    });
  }

  prepareResearchExperiments(plan: ResearchPlan): Array<{ experimentId: string; task: ResearchMemberTask }> {
    const context = this.prepareResearchContext(plan);
    const taskIds = new Map<string, string>();
    return orderExperimentsByDependencies(plan.experiments).map((experiment) => {
      const subject = `实验执行 ${experiment.id} v${plan.version}`;
      const dependencies = [
        context.taskId,
        ...(experiment.dependsOn ?? []).map((dependency) => {
          const id = taskIds.get(dependency);
          if (!id) throw new RuntimeError("INVALID_INPUT", `实验依赖任务尚未建立：${dependency}`);
          return id;
        }),
      ];
      const task = this.ensureResearchTask({
        plan,
        subject,
        description: [
          `目标：${plan.objective}`,
          `实验：${experiment.id} ${experiment.title}（${experiment.purpose}）`,
          `数据：${experiment.datasetRef}`,
          `模型：${experiment.modelRef}`,
          `代码：${experiment.codePath}`,
          `评价命令：${experiment.evaluationCommand}`,
          `参数：${(experiment.args ?? []).join(" ")}`,
          `指标：${experiment.metrics.join("、")}`,
          `依赖：${(experiment.dependsOn ?? []).join("、") || "无"}`,
          "核验实验实现与执行方案，输出执行注意事项和风险。",
        ].join("\n"),
        memberName: "worker",
        dependencies,
      });
      taskIds.set(experiment.id, task.taskId);
      return { experimentId: experiment.id, task };
    });
  }

  prepareResearchValidation(plan: ResearchPlan, summary: string): ResearchMemberTask {
    const dependencies = orderExperimentsByDependencies(plan.experiments).map((experiment) => {
      const task = this.store.readTeamTasks(plan.teamId).find((item) => item.subject === `实验执行 ${experiment.id} v${plan.version}`);
      if (!task) throw new RuntimeError("NOT_FOUND", `实验任务尚未建立：${experiment.id}`);
      return task.id;
    });
    return this.ensureResearchTask({
      plan,
      subject: `实验结果验证 v${plan.version}`,
      description: [
        `目标：${plan.objective}`,
        `验收：${plan.evidenceCriteria.join("；")}`,
        `结果：${summary}`,
        "逐项核验指标、证据与验收标准，输出通过项、差距和修复建议。",
      ].join("\n"),
      memberName: "validator",
      dependencies,
    });
  }

  startResearchTask(task: ResearchMemberTask): void {
    const current = this.store.readTeamTasks().find((item) => item.id === task.taskId);
    if (current?.status === "ready") this.dispatchTask(current.id);
  }

  async waitForResearchTask(task: ResearchMemberTask, timeoutMs = this.cfg.teamWaitTimeoutMs): Promise<ResearchMemberTaskResult> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const current = this.store.readTeamTasks().find((item) => item.id === task.taskId);
      if (current?.status === "completed") return { status: "completed", result: current.result ?? "" };
      if (current?.status === "failed" || current?.status === "cancelled") {
        return { status: "failed", result: current.result ?? `科研任务状态：${current.status}` };
      }
      if (Date.now() >= deadline) return { status: "timeout", result: `等待成员 ${task.memberName} 超时` };
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  postTeamMessage(input: {
    teamId: string;
    from: string;
    to?: string | null;
    kind: ClusterMessageKind;
    body: string;
  }) {
    const message = this.cluster.post(input);
    if (input.to && (input.kind === "task" || input.kind === "note")) this.deliverToMember(input.to, input.body);
    return message;
  }

  /** 会话最后一条助手正文：成员汇报结果的原始出处。 */
  private lastAssistantText(sessionId: string): string {
    const messages = this.store.readMessages(sessionId, { tail: true, limit: 50 }).messages;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message && message.kind === "assistant" && message.content.trim()) return message.content.trim();
    }
    return "";
  }

  /** 启动对账：把上一进程遗留的工作中成员如实标记为阻塞。 */
  reconcileMembers(reason = "运行重启：投递已中断"): ClusterMember[] {
    const live = [...this.queues.keys(), ...this.processing, ...this.deliveries];
    return this.cluster.reconcileWorking({ liveSessionIds: live, reason });
  }

  /** 派发一条就绪任务：占位为运行中并投递给负责成员；成员在忙时保持就绪等待。 */
  private dispatchTask(taskId: string): void {
    const task = this.store.readTeamTasks().find((item) => item.id === taskId);
    if (!task || task.status !== "ready" || task.assignee === null) return;
    const member = this.store.readMembers().find((item) => item.id === task.assignee);
    if (!member || member.kind === "main") return;
    if (member.status === "working" || this.cluster.runningTaskOf(task.teamId, member.id)) return;
    const started = this.cluster.startTask(taskId);
    const body =
      started.task.description && started.task.description !== started.task.subject
        ? `${started.task.subject}\n\n${started.task.description}`
        : started.task.description ?? started.task.subject;
    this.cluster.post({ teamId: task.teamId, from: started.task.createdBy, to: member.id, kind: "task", body });
    this.deliverToMember(member.id, body, task.id);
  }

  /** 派发全部就绪任务。 */
  private dispatchReadyTasks(teamId: string): void {
    for (const task of this.cluster.readyTasks(teamId)) this.dispatchTask(task.id);
  }

  /** 把文本投递到成员会话继续执行，结束后回投结果并按真实结果回写成员状态。 */
  private deliverToMember(memberId: string, text: string, taskId?: string): void {
    const member = this.store.readMembers().find((item) => item.id === memberId);
    if (!member || member.kind === "main") return;
    const subagent = { sessionId: member.sessionId, agentId: memberId, agentType: member.name };
    this.failures.delete(member.sessionId);
    this.deliveries.add(member.sessionId);
    if (taskId) this.memberTasks.set(memberId, taskId);
    void this.send({ sessionId: member.sessionId, text, clientRequestId: shortId("req") })
      .then(() => this.drain(member.sessionId))
      .then(() => this.settleMember(memberId))
      .catch((error: unknown) => {
        this.settleMember(memberId, error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        this.deliveries.delete(member.sessionId);
        this.notifySubagent("SubagentStop", subagent);
      });
  }

  /** 子代理收尾：把最终回答回投团队并按结果回写成员状态，失败如实记为阻塞。 */
  private settleMember(memberId: string, failure?: string): void {
    const member = this.store.readMembers().find((item) => item.id === memberId);
    if (!member) return;
    const reason = failure ?? this.failures.get(member.sessionId);
    this.failures.delete(member.sessionId);
    const answer = reason ? "" : this.lastAssistantText(member.sessionId);
    const status: MemberStatus = reason ? "blocked" : member.resumable ? "idle" : "done";
    const summary = reason ? truncateText(reason, 200) : answer ? truncateText(answer, 200) : "任务结束";
    this.recordMemberStatus(memberId, status, summary);
    const body = reason ? `任务失败：${reason}` : answer || "任务结束，没有正文输出";
    try {
      this.cluster.post({
        teamId: member.teamId,
        from: member.id,
        to: member.parentId,
        kind: "result",
        body: truncateText(body, 8000),
      });
    } catch {
      // 上级成员已不存在时保留成员状态
    }
    const taskId = this.memberTasks.get(memberId);
    this.memberTasks.delete(memberId);
    if (taskId) {
      try {
        this.cluster.settleTask({ taskId, status: reason ? "failed" : "completed", result: body });
        this.dispatchReadyTasks(member.teamId);
      } catch {
        // 任务已被取消或清理时保留成员状态
      }
    }
  }

  /** 成员状态回写：成员可能已随存储清理，写不进去时保持既有状态。 */
  private recordMemberStatus(memberId: string, status: MemberStatus, summary: string): void {
    try {
      this.cluster.setStatus({ memberId, status, summary });
    } catch {
      // 成员不存在时不再重试
    }
  }

  /** 科研路径：澄清缺口或生成/更新待批准计划。 */
  private async handleResearch(session: Session, inputs: string[]): Promise<{ intentVersion: number; plan: ResearchPlan } | void> {
    const previousPlan = this.store.readPlans({ sessionId: session.id }).reduce<ResearchPlan | null>(
      (latest, item) => (latest === null || item.version > latest.version ? item : latest),
      null,
    );
    const inputAnalysis = analyzeResearchGoal(inputs);
    const analysis = previousPlan !== null && inputAnalysis.isResearch && inputAnalysis.complete
      ? inputAnalysis
      : analyzeResearchGoal([...this.recentUserTexts(session.id), ...inputs]);
    if (!analysis.isResearch) {
      this.appendStatus(session.id, "当前会话已进入科研流程，这条消息没有包含科研语义；如需改为通用对话请新建会话。");
      return;
    }
    if (!analysis.complete) {
      this.markResearch(session, analysis);
      return;
    }
    if (!this.teamCreator || !this.planner) {
      this.appendStatus(session.id, "科研流程未接入建队或计划生成能力。");
      return;
    }

    const updatedSession = this.store.readSession(session.id) ?? session;
    let teamId = updatedSession.teamId;
    const isDirectionChange = previousPlan !== null && analysis.spec.question !== previousPlan.objective;
    if (isDirectionChange) await this.stopActiveRun(session.id, "研究方向变化，等待新计划确认");
    const intentVersion = previousPlan === null
      ? 1
      : isDirectionChange
        ? previousPlan.intentVersion + 1
        : previousPlan.intentVersion;
    const intent = intentFromSpec(analysis.spec.question, analysis.spec, intentVersion);

    if (!teamId) {
      const created = await this.teamCreator(analysis.spec.question, { intent });
      teamId = created.team.id;
    }

    const version = this.store.nextPlanVersion(teamId);
    const drafted = await this.planner({
      sessionId: session.id,
      teamId,
      goal: analysis.spec.question,
      intent,
      spec: analysis.spec,
      version,
    });

    if (drafted.serviceError) {
      const current = this.store.readSession(session.id) ?? session;
      this.store.upsertSession({ ...current, pendingClarification: [] });
      this.appendStatus(session.id, `科研服务不可用：${drafted.serviceError}`);
      return;
    }
    for (const source of drafted.sources) this.store.upsertSource(source);
    this.store.upsertPlan(drafted.plan);
    this.store.upsertTeamIntent(teamId, intent);

    const approval = this.store.readApprovals({ sessionId: session.id }).find(
      (item) => item.kind === "plan" && item.subjectVersion === version,
    ) ?? {
      id: `approval-${drafted.plan.id}-v${version}`,
      sessionId: session.id,
      teamId,
      kind: "plan" as const,
      subjectVersion: version,
      actionDigest: planDigestOf(drafted.plan),
      status: "pending" as const,
      summary: `批准科研计划 v${version}：${drafted.plan.objective}`,
      requestedAt: new Date().toISOString(),
    };
    this.store.upsertApproval(approval);

    const existingRun = this.store.findRunByPlan(teamId, drafted.plan.id, version);
    if (!existingRun) {
      this.store.createRun({
        ...createRunRecord({
          teamId,
          sessionId: session.id,
          planId: drafted.plan.id,
          planVersion: version,
          intentVersion,
        }),
        status: "awaiting_approval",
        stage: "plan",
      });
    }

    const nextSession: Session = {
      ...(this.store.readSession(session.id) ?? updatedSession),
      mode: "research",
      teamId,
      pendingClarification: [],
      title: (this.store.readSession(session.id)?.title ?? session.title) === "新会话" ? analysis.spec.question.slice(0, 40) : (this.store.readSession(session.id)?.title ?? session.title),
    };
    this.store.upsertSession(nextSession);
    this.ensureResearchMembers(nextSession, teamId);
    this.store.appendRunEvent({
      sessionId: session.id,
      teamId,
      type: "run.status",
      payload: { status: "awaiting_approval", planId: drafted.plan.id, planVersion: version, approvalId: approval.id },
    });
    this.appendMessage(
      session.id,
      "assistant",
      formatPlanMessage(drafted.plan, drafted.sources, approval, isDirectionChange ? "research-direction-change" : "research-plan"),
      intentVersion,
    );
    return { intentVersion, plan: drafted.plan };
  }

  private async stopActiveRun(sessionId: string, reason: string): Promise<void> {
    const active = this.store
      .readRuns({ sessionId })
      .filter((run) => ["queued", "running", "pausing", "paused", "recovering", "blocked"].includes(run.status));
    for (const run of active) {
      if (this.runs) await this.runs.control(run.id, "stop", run.version);
      const latest = this.store.readRun(run.id) ?? run;
      this.store.updateRun(run.id, latest.version, (current) => ({ ...current, status: "stopped", error: reason }));
      this.store.appendRunEvent({
        sessionId,
        runId: run.id,
        type: "run.status",
        payload: { status: "stopped", reason },
      });
    }
  }

  private markResearch(session: Session, analysis: ResearchGoalAnalysis): void {
    this.store.upsertSession({
      ...session,
      mode: session.mode === "research" ? "research" : session.mode,
      pendingClarification: analysis.missing,
    });
    this.appendMessage(
      session.id,
      "assistant",
      [
        "为了形成可验收的科研计划，还需要你补充：",
        ...analysis.missing.map((item) => `- ${item}`),
        "",
        "补充后会检索知识库形成带来源的创新候选，并提交实验计划供你确认。",
      ].join("\n"),
    );
  }

  private recentUserTexts(sessionId: string): string[] {
    return this.store
      .readMessages(sessionId, { tail: true, limit: 200 })
      .messages.filter((message) => message.kind === "user")
      .map((message) => message.content);
  }

  /** 追加一条会话消息；assistant 内容中的思考段拆成 reasoning 消息，正文不再包含思考文本。 */
  private appendMessage(
    sessionId: string,
    kind: SessionMessageKind,
    content: string,
    appliedIntentVersion?: number,
  ): SessionMessage[] {
    const records: SessionMessage[] = [];
    for (const part of splitAssistantMessages(kind, content)) {
      records.push(this.store.appendMessage({
        id: shortId("msg"),
        sessionId,
        kind: part.kind,
        content: redactText(part.content),
        receivedAt: new Date().toISOString(),
        ...(appliedIntentVersion === undefined ? {} : { appliedIntentVersion }),
      }));
    }
    for (const message of records) {
      this.stream.publish(sessionId, { type: "message", message } as { type: SessionStreamEvent["type"] } & Record<string, unknown>);
    }
    return records;
  }

  private appendStatus(sessionId: string, content: string): void {
    this.appendMessage(sessionId, "status", content);
  }
}

/** 计划摘要：绑定版本与内容，供审批与展示共用。 */
export function planDigestOf(plan: ResearchPlan): string {
  return planDigest(plan);
}

/** 计划消息正文：创新点、来源、实验与审批要求。 */
export function formatPlanMessage(
  plan: ResearchPlan,
  sources: SourceReference[],
  approval: Approval,
  headline: string,
): string {
  const sourceLines = sources.map((source) => `- ${source.title}（${source.locator}）`);
  return [
    headline === "research-direction-change" ? `研究方向已更新，生成待确认计划 v${plan.version}。` : `已根据你的目标形成待确认计划 v${plan.version}。`,
    "",
    "创新候选：",
    ...plan.hypotheses.map((item) => `- ${item.statement}（依据：${item.rationale}）`),
    ...(sourceLines.length > 0 ? ["", "来源：", ...sourceLines] : []),
    "",
    "实验计划：",
    ...plan.experiments.map((item) => `- [${item.purpose}] ${item.title}；评价：${item.evaluationCommand}；指标：${item.metrics.join("/")}`),
    "",
    `资源：${plan.resourceAssignments.map((item) => `${item.kind}=${item.locator}`).join("，")}`,
    `验收标准：${plan.evidenceCriteria.join("；")}`,
    ...(plan.figureStandard ? [`配图标准：${plan.figureStandard}`] : []),
    "",
    "请在下方查看完整计划并确认：可批准，也可提交修订意见。",
  ].join("\n");
}

// 延迟导入避免与 research-run 的循环依赖
import { planDigest } from "./approval.ts";
import { createRunRecord } from "./research-run.ts";
