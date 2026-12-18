import type { Role, Decision, BrainInput, DecisionAction } from "./types.ts";
import type { RuntimeConfig } from "../config.ts";
import type { LlmProtocol, ProviderKind, ProviderRuntimeConfig, ThinkingEffort } from "../providers/types.ts";
import { chatCompletion } from "../providers/client.ts";
import { DEFAULT_PROVIDER, getProviderPreset } from "../providers/presets.ts";
import { loadConfig } from "../config.ts";

/**
 * M3 Task 3：角色大脑。
 *
 * 大脑负责把同一份 BrainInput（role/goal/stageContext/黑板快照）转化为决策
 * (Decision)。提供两种实现：
 * - DeterministicBrain：模板决策，纯本地、零成本，用于无 API Key 时的调度。
 * - LLMBrain：基于 DeepSeek chat 的大模型决策，异常时自动降级到 fallback
 *   （缺省 DeterministicBrain），保证调度永不中断。
 */

/** 大脑：根据输入作出决策的抽象 */
export interface Brain {
  readonly kind: "deterministic" | "llm";
  decide(input: BrainInput): Promise<Decision>;
}

/** LLM 调用器：接收 BrainInput，返回任意可 JSON 化的内容（chat 响应体或 Decision） */
export type LlmClient = (input: BrainInput) => Promise<unknown>;

const VALID_ACTIONS: readonly DecisionAction[] = [
  "assign",
  "advance",
  "refine",
  "pivot",
  "submit",
  "score",
  "approve",
  "revise",
];

const VALID_ROLES: readonly Role[] = ["explorer", "worker", "validator"];

/** goal 截断（探索者模板 target 用） */
const GOAL_CAP = 40;

/** 研究目标语义体检：过短/寒暄类输入不得自动高分通过。 */
export function assessResearchGoal(goal: string): { ok: boolean; score: number; reason: string } {
  const t = goal.trim();
  if (!t) return { ok: false, score: 0, reason: "目标为空" };
  if (t.length < 6) return { ok: false, score: 0.1, reason: "目标过短，无法形成可验证科研任务" };
  const casual = /^(你好|您好|hello|hi|hey|test|测试|哈+|嗨+|在吗|干嘛|ok|okay)[\s!！?？。.]*$/i;
  if (casual.test(t)) return { ok: false, score: 0.15, reason: "输入不是可验证的科研目标" };

  const hints = ["实验", "对比", "验证", "校验", "统计", "模型", "分析", "研究", "假设", "基准", "评测", "分类", "回归", "聚类", "算法", "数据", "指标", "复现", "消融", "闭环", "存档", "审计", "一致性", "报告", "experiment", "eval", "benchmark", "study", "compare", "metric", "audit", "archive"];
  const lower = t.toLowerCase();
  const hits = hints.filter((k) => lower.includes(k)).length;
  let score = 0.28;
  if (t.length >= 12) score += 0.12;
  if (t.length >= 24) score += 0.14;
  if (t.length >= 40) score += 0.1;
  score += Math.min(0.28, hits * 0.08);
  if (/[?？]|如何|怎样|能否|是否|对比|验证|设计/.test(t)) score += 0.1;
  score = Math.min(1, score);
  const ok = score >= 0.45;
  return {
    ok,
    score,
    reason: ok ? "目标具备可验证科研语义" : "目标缺少可验收科研语义，请补充对比对象、指标或验证方式",
  };
}

/** 模板决策大脑：按角色返回动作；validator 分数绑定目标语义，不再固定 0.85。 */
export class DeterministicBrain implements Brain {
  readonly kind = "deterministic" as const;

  async decide(input: BrainInput): Promise<Decision> {
    const role = input.role;
    if (role === "validator") {
      const goalFit = assessResearchGoal(input.goal);
      if (!goalFit.ok) {
        return {
          role,
          action: "revise",
          score: 0.3,
          summary: `目标校验未通过：${goalFit.reason}`,
          source: "deterministic",
        };
      }
      const score = Number((0.62 + 0.28 * goalFit.score).toFixed(4));
      return {
        role,
        action: score >= 0.6 ? "approve" : "revise",
        score,
        summary: `目标语义评分 ${score.toFixed(2)}（${goalFit.reason}）`,
        source: "deterministic",
      };
    }
    if (role === "worker") {
      return { role, action: "submit", summary: "运行合成微型实验并提交指标结果", source: "deterministic" };
    }
    // explorer
    return {
      role,
      action: "advance",
      summary: "基于知识图谱检索结果收敛研究方向",
      target: input.goal.slice(0, GOAL_CAP),
      source: "deterministic",
    };
  }
}

/** 解析后对象的 score 数字化处理 */
function toScore(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v))) {
    return Number(v);
  }
  return undefined;
}

/** 从思考前缀、代码块或尾部说明中提取决策 JSON。 */
function parseDecisionJson(content: string): Record<string, unknown> | undefined {
  const text = content.trim();
  const candidates = [text];
  const thinkEnd = text.lastIndexOf("</think>");
  if (thinkEnd >= 0) candidates.unshift(text.slice(thinkEnd + "</think>".length).trim());
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.unshift(fenced[1].trim());
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) candidates.push(text.slice(start, end + 1));

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // 继续尝试下一个候选片段。
    }
  }
  return undefined;
}

/**
 * 把 LLM/客户端返回的任意内容归一化为 Decision。
 * - 兼容直接返回 Decision / 任意对象；
 * - 兼容 DeepSeek 风格 {choices:[{message:{content:"{...}"}}]}，先提取 content 再 JSON.parse。
 * - action 非法或缺失 → 抛错，交由调用方降级。
 */
function normalizeDecision(raw: unknown, fallbackRole: Role): Decision {
  // 1) 若为 chat 响应体，先提取 content 并解析为 JSON
  let node: unknown = raw;
  if (typeof raw === "string") {
    node = parseDecisionJson(raw) ?? raw;
  }
  if (typeof raw === "object" && raw !== null) {
    const choices = (raw as Record<string, unknown>)["choices"];
    if (Array.isArray(choices) && choices.length > 0 && typeof choices[0] === "object" && choices[0] !== null) {
      const message = (choices[0] as Record<string, unknown>)["message"];
      if (typeof message === "object" && message !== null) {
        const content = (message as Record<string, unknown>)["content"];
        if (typeof content === "string") {
          node = parseDecisionJson(content) ?? node;
        }
      }
    }
  }

  const rec =
    typeof node === "object" && node !== null ? (node as Record<string, unknown>) : {};

  const action = rec["action"];
  if (typeof action !== "string" || !VALID_ACTIONS.includes(action as DecisionAction)) {
    throw new Error(`LLM 返回的 action 非法或缺失: ${String(action)}`);
  }

  const candidateRole = rec["role"];
  const role: Role =
    typeof candidateRole === "string" && VALID_ROLES.includes(candidateRole as Role)
      ? (candidateRole as Role)
      : fallbackRole;

  return {
    role,
    action: action as DecisionAction,
    target: typeof rec["target"] === "string" ? rec["target"] : undefined,
    summary: typeof rec["summary"] === "string" ? rec["summary"] : "",
    score: toScore(rec["score"]),
  };
}

const SYSTEM_PROMPT =
  '你是科研蜂群的角色大脑。请把 HumanIntent 作为目标参照，把 IntentAlignment 中的 gap 和 nextActions 作为下一轮拟合方向，根据输入（role/goal/stageContext/黑板/意图合同/拟合状态）返回严格 JSON，结构：{"role":"...","action":"...","target":"...","summary":"...","score":0.0}，action 取 assign/advance/refine/pivot/submit/score/approve/revise，score 仅 validator 需要';

/** 基于 DeepSeek 的大模型大脑；任何异常自动降级到 fallback 大脑 */
export class LLMBrain implements Brain {
  readonly kind = "llm" as const;

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string | undefined;
  private readonly protocol: LlmProtocol;
  private readonly providerKind: ProviderKind;
  private readonly client: LlmClient | undefined;
  private readonly fallback: Brain;
  /** 运行时供应商解析器：跨请求动态读取当前供应商（多供应商切换生效） */
  private readonly resolve: (() => ProviderRuntimeConfig) | undefined;

  constructor(opts: {
    apiKey?: string;
    baseUrl?: string;
    model?: string;
    protocol?: LlmProtocol;
    kind?: ProviderKind;
    client?: LlmClient;
    fallback?: Brain;
    resolve?: () => ProviderRuntimeConfig;
  }) {
    this.apiKey = opts.apiKey ?? "";
    this.baseUrl = opts.baseUrl ?? "https://api.deepseek.com";
    this.model = opts.model;
    this.protocol = opts.protocol ?? "openai-chat";
    this.providerKind = opts.kind ?? "remote";
    this.client = opts.client;
    this.fallback = opts.fallback ?? new DeterministicBrain();
    this.resolve = opts.resolve;
  }

  /** 当前生效的调用参数：优先动态供应商解析器，否则用构造参数 */
  private runtime(): { apiKey: string; baseUrl: string; model: string; requiresKey: boolean; kind: ProviderRuntimeConfig["kind"]; protocol: ProviderRuntimeConfig["protocol"]; thinkingEffort: ThinkingEffort } {
    const rt = this.resolve?.();
    if (rt) {
      return { apiKey: rt.apiKey, baseUrl: rt.baseUrl, model: rt.model, requiresKey: rt.requiresKey, kind: rt.kind, protocol: rt.protocol, thinkingEffort: rt.thinkingEffort ?? "off" };
    }
    return {
      apiKey: this.apiKey,
      baseUrl: this.baseUrl,
      model: this.model ?? "deepseek-chat",
      requiresKey: true,
      kind: this.providerKind,
      protocol: this.protocol,
      thinkingEffort: /^(low|medium|high)$/i.test(process.env.LLM_THINKING_EFFORT ?? "") ? process.env.LLM_THINKING_EFFORT!.toLowerCase() as ThinkingEffort : "off",
    };
  }

  /** 降级到 fallback 大脑，并保留降级原因供运行摘要显示。 */
  private async degrade(input: BrainInput, reason: string): Promise<Decision> {
    console.warn(`LLMBrain 降级: ${reason}`);
    return { ...(await this.fallback.decide(input)), source: "deterministic", fallbackReason: reason };
  }

  async decide(input: BrainInput): Promise<Decision> {
    // a) 注入 client：直接调用
    if (this.client) {
      try {
        return { ...normalizeDecision(await this.client(input), input.role), source: "llm" };
      } catch (e) {
        return await this.degrade(input, `client 失败：${(e as Error).message}`);
      }
    }

    const rt = this.runtime();
    // b) 有 apiKey 或本地供应商（无需密钥）：走原生 fetch 调 chat completions
    if (rt.apiKey || !rt.requiresKey) {
      try {
        const raw = await this.callChatCompletion(input, rt);
        return { ...normalizeDecision(raw, input.role), source: "llm" };
      } catch (e) {
        return await this.degrade(input, `chat 调用失败：${(e as Error).message}`);
      }
    }

    // 无 client 也无 key：直接降级
    return await this.degrade(input, "未配置供应商凭据");
  }

  private async callChatCompletion(
    input: BrainInput,
    rt: { apiKey: string; baseUrl: string; model: string; kind: ProviderRuntimeConfig["kind"]; protocol: ProviderRuntimeConfig["protocol"]; thinkingEffort: ThinkingEffort },
  ): Promise<unknown> {
    // 角色决策必须可快速降级：本地小模型 thinking 过久时用短超时避免卡死整条 dispatch
    const timeoutMs = rt.kind === "local" ? 20_000 : 30_000;
    const result = await chatCompletion({
      baseUrl: rt.baseUrl,
      apiKey: rt.apiKey,
      model: rt.model,
      protocol: rt.protocol,
      kind: rt.kind,
      thinking: rt.thinkingEffort,
      timeoutMs,
      maxTokens: 512,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: JSON.stringify(input) },
      ],
    });
    return result.content;
  }
}

/**
 * 便捷工厂：根据配置返回合适的大脑。
 * - 注入 resolve（ProviderManager）→ 动态读取当前供应商，支持 RPC 运行时切换。
 * - 未注入 resolve → 按配置默认供应商（LLM_PROVIDER，缺省 deepseek）
 *   从预设读取 baseUrl/model/apiKey；无 key 且为远程供应商时回退 DeterministicBrain。
 */
export function createDefaultBrain(
  cfg?: RuntimeConfig,
  opts: { client?: LlmClient; forceDeterministic?: boolean; resolve?: () => ProviderRuntimeConfig } = {},
): Brain {
  const resolved = cfg ?? loadConfig();
  const fallback: Brain | undefined = opts.forceDeterministic ? undefined : new DeterministicBrain();

  if (opts.resolve) {
    return new LLMBrain({ client: opts.client, fallback, resolve: opts.resolve });
  }

  const preset = getProviderPreset(resolved.llmProvider) ?? getProviderPreset(DEFAULT_PROVIDER)!;
  const apiKey =
    preset.id === "deepseek"
      ? (resolved.deepseekApiKey ?? "")
      : preset.apiKeyEnv
        ? (process.env[preset.apiKeyEnv] ?? "")
        : "";
  if (!apiKey && preset.requiresKey && !opts.client) {
    return new DeterministicBrain();
  }
  return new LLMBrain({
    apiKey,
    baseUrl: resolved.llmBaseUrl || (preset.id === "deepseek" ? resolved.deepseekBaseUrl : "") || preset.baseUrl,
    model: resolved.llmModel || preset.defaultModel,
    protocol: (preset.protocols ?? [preset.protocol]).includes(resolved.llmProtocol as LlmProtocol) ? resolved.llmProtocol as LlmProtocol : preset.protocol,
    kind: preset.kind,
    client: opts.client,
    fallback,
  });
}
