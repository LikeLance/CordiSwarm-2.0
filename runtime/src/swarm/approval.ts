import { createHash } from "node:crypto";
import { RuntimeError } from "./types.ts";
import type { Approval, ApprovalKind, ResearchPlan } from "./types.ts";

/**
 * 审批与脱敏。
 *
 * - 审批绑定主体版本与动作摘要：计划审批绑定 planVersion，高风险操作绑定
 *   具体命令、参数、路径和目标版本；请求变化即摘要变化，需要重新确认。
 * - 密钥只由后端解析；注册到本模块的密钥值在日志、事件、Rails 观测和错误
 *   信息中统一替换，避免外发内容泄露凭据。
 */

/** 危险动作描述：命令、参数、路径与目标版本共同决定摘要。 */
export interface ActionDescriptor {
  kind: "command" | "write" | "delete" | "config";
  command?: string;
  args?: string[];
  paths?: string[];
  targetVersion?: number;
  hostId?: string;
}

/** 稳定序列化：对象键排序后输出，保证同一请求得到同一摘要。 */
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
}

function sha256(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

/** 动作摘要：绑定具体命令、参数、路径与目标版本。 */
export function actionDigest(action: ActionDescriptor): string {
  return sha256({
    kind: action.kind,
    command: action.command ?? "",
    args: action.args ?? [],
    paths: (action.paths ?? []).map((item) => item.replace(/\\/g, "/")),
    targetVersion: action.targetVersion ?? 0,
    hostId: action.hostId ?? "",
  });
}

/** 计划摘要：绑定计划版本与内容，版本或内容变化都需要重新确认。 */
export function planDigest(
  plan: Pick<ResearchPlan, "id" | "version" | "objective" | "hypotheses" | "experiments" | "resourceAssignments">,
): string {
  return sha256({
    id: plan.id,
    version: plan.version,
    objective: plan.objective,
    hypotheses: plan.hypotheses.map((item) => ({ id: item.id, statement: item.statement, status: item.status })),
    experiments: plan.experiments.map((item) => ({
      id: item.id,
      title: item.title,
      purpose: item.purpose,
      datasetRef: item.datasetRef,
      modelRef: item.modelRef,
      codePath: item.codePath,
      evaluationCommand: item.evaluationCommand,
    })),
    resourceAssignments: plan.resourceAssignments.map((item) => ({ id: item.id, locator: item.locator })),
  });
}

/** 新建一条待决审批。 */
export function createApproval(input: {
  id: string;
  sessionId: string;
  teamId?: string;
  kind: ApprovalKind;
  subjectVersion: number;
  summary: string;
  digest: string;
  clientRequestId?: string;
  now?: string;
}): Approval {
  return {
    id: input.id,
    sessionId: input.sessionId,
    ...(input.teamId === undefined ? {} : { teamId: input.teamId }),
    kind: input.kind,
    subjectVersion: input.subjectVersion,
    actionDigest: input.digest,
    status: "pending",
    summary: input.summary,
    requestedAt: input.now ?? new Date().toISOString(),
    ...(input.clientRequestId === undefined ? {} : { clientRequestId: input.clientRequestId }),
  };
}

/**
 * 决策一条审批。
 * - 摘要不匹配（请求已变化）返回 VERSION_CONFLICT。
 * - 主体版本已推进（陈旧批准）返回 VERSION_CONFLICT。
 * - 相同决策的重复确认返回原结果；相反决策返回 INVALID_INPUT。
 */
export function decideApproval(
  approval: Approval,
  opts: {
    decision: "approve" | "reject";
    expectedDigest?: string;
    currentVersion?: number;
    feedback?: string;
    now?: string;
  },
): Approval {
  if (approval.status !== "pending") {
    const decided = approval.status === "approved" ? "approve" : "reject";
    if (decided === opts.decision) return approval;
    throw new RuntimeError(
      "INVALID_INPUT",
      `审批 ${approval.id} 已${approval.status === "approved" ? "批准" : "拒绝"}，不能改为相反决策`,
    );
  }
  if (opts.expectedDigest !== undefined && opts.expectedDigest !== approval.actionDigest) {
    throw new RuntimeError("VERSION_CONFLICT", "审批摘要不匹配：请求内容已变化，需要重新确认");
  }
  if (opts.currentVersion !== undefined && opts.currentVersion !== approval.subjectVersion) {
    throw new RuntimeError(
      "VERSION_CONFLICT",
      `审批 ${approval.id} 绑定版本 ${approval.subjectVersion}，当前版本为 ${opts.currentVersion}`,
    );
  }
  const decidedAt = opts.now ?? new Date().toISOString();
  return {
    ...approval,
    status: opts.decision === "approve" ? "approved" : "rejected",
    decidedAt,
    ...(opts.feedback === undefined ? {} : { feedback: opts.feedback }),
  };
}

/** 取用一条已批准的审批；缺失或未决返回 APPROVAL_REQUIRED，被拒返回 ACCESS_DENIED。 */
export function requireApproval(approvals: Approval[], digest: string): Approval {
  const candidates = approvals.filter((approval) => approval.actionDigest === digest);
  if (candidates.length === 0) {
    throw new RuntimeError("APPROVAL_REQUIRED", `高风险操作缺少审批：${digest.slice(0, 12)}`);
  }
  // 同一摘要存在多条记录时以最近一次决策为准。
  const matched = candidates.reduce((best, item) =>
    (item.decidedAt ?? item.requestedAt) >= (best.decidedAt ?? best.requestedAt) ? item : best,
  );
  if (matched.status === "rejected") {
    throw new RuntimeError("ACCESS_DENIED", `高风险操作已被拒绝：${matched.summary}`);
  }
  if (matched.status !== "approved") {
    throw new RuntimeError("APPROVAL_REQUIRED", `高风险操作等待确认：${matched.summary}`);
  }
  return matched;
}

// ---- 密钥注册与脱敏 ----

const registeredSecrets = new Set<string>();

/** 登记后端解析出的密钥值；重复登记幂等。 */
export function registerSecrets(values: Iterable<string | undefined>): void {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length >= 6) registeredSecrets.add(value.trim());
  }
}

/** 当前已登记的密钥值快照。 */
export function secretValues(): string[] {
  return [...registeredSecrets];
}

const SECRET_KEY_PATTERN = /("?(?:api[_-]?key|apikey|token|password|secret|authorization)"?\s*[:=]\s*"?)([^\s",}]+)/gi;
const BEARER_PATTERN = /(bearer\s+)[A-Za-z0-9._\-]{8,}/gi;
const OPENAI_STYLE_KEY = /\bsk-[A-Za-z0-9._\-]{8,}/g;

/** 文本脱敏：已登记密钥、Bearer 令牌与常见 Key 形态统一替换。 */
export function redactText(text: string, extra: Iterable<string> = []): string {
  let output = text;
  for (const secret of [...registeredSecrets, ...extra]) {
    if (secret.length < 6) continue;
    output = output.split(secret).join("***");
  }
  return output
    .replace(BEARER_PATTERN, "$1***")
    .replace(SECRET_KEY_PATTERN, "$1***")
    .replace(OPENAI_STYLE_KEY, "***");
}

/** 深层脱敏：日志、事件与 Rails 观测共用同一替换规则。 */
export function redactValue<T>(value: T, extra: Iterable<string> = []): T {
  if (typeof value === "string") return redactText(value, extra) as unknown as T;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, extra)) as unknown as T;
  if (value !== null && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      output[key] = /secret|password|token|api[_-]?key/i.test(key) && typeof item === "string" && item.length > 0
        ? "***"
        : redactValue(item, extra);
    }
    return output as unknown as T;
  }
  return value;
}

/** 对错误统一脱敏并保持 RuntimeError 的错误码。 */
export function redactError(error: unknown): Error {
  if (error instanceof RuntimeError) return new RuntimeError(error.code, redactText(error.message), error.approvalId);
  return new Error(redactText(error instanceof Error ? error.message : String(error)));
}
