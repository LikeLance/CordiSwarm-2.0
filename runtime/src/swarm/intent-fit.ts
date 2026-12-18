import type { FeedbackItem } from "./types.ts";

/** 人类意图可绑定的运行时证据键。 */
export type IntentEvidenceKey =
  | "gates.pass"
  | "experiment.valid"
  | "tasks.converged"
  | "experience.recorded"
  | "resources.ready"
  | "metrics.recorded"
  | "logs.persisted"
  | "evaluation.complete"
  | "figures.editable"
  | "submission.ready";

export const INTENT_EVIDENCE_KEYS: IntentEvidenceKey[] = [
  "gates.pass",
  "experiment.valid",
  "tasks.converged",
  "experience.recorded",
  "resources.ready",
  "metrics.recorded",
  "logs.persisted",
  "evaluation.complete",
  "figures.editable",
  "submission.ready",
];

/** 人类给出的一个可验收标准。 */
export interface IntentCriterion {
  id: string;
  description: string;
  weight: number;
  required: boolean;
  evidenceKey?: IntentEvidenceKey;
}

/** 研究目标的可执行人类意图合同。 */
export interface HumanIntent {
  /** 目标版本：用户每次改变目标内容时递增。 */
  version: number;
  objective: string;
  criteria: IntentCriterion[];
  constraints: string[];
  evidenceRequirements: string[];
}

/** 本轮可供拟合器读取的运行证据。 */
export interface IntentEvidence {
  gatesPass?: boolean;
  experimentValid?: boolean;
  tasksConverged?: boolean;
  experienceRecorded?: boolean;
  /** 计划资源已就绪并记录来源。 */
  resourcesReady?: boolean;
  /** 已从真实评估文件记录任务自定义指标。 */
  metricsRecorded?: boolean;
  /** 实验日志已持久化。 */
  logsPersisted?: boolean;
  /** 评估证据完整（指标、划分、评估命令一致）。 */
  evaluationComplete?: boolean;
  /** 图稿源文件可编辑且与模型一致。 */
  figuresEditable?: boolean;
  /** 稿件达到投稿准备完成。 */
  submissionReady?: boolean;
  details?: Partial<Record<IntentEvidenceKey, string>>;
}

export type IntentFitStatus = "aligned" | "gap" | "unknown";

/** 单项标准的拟合结果。 */
export interface IntentFit {
  criterionId: string;
  description: string;
  evidenceKey?: IntentEvidenceKey;
  status: IntentFitStatus;
  score: number;
  evidence: string;
  gap?: string;
  nextAction: string;
}

/** 一轮人类意图拟合快照。 */
export interface IntentAlignment {
  objective: string;
  round: number;
  status: "aligned" | "adjusting" | "blocked";
  score: number;
  requiredAligned: boolean;
  fits: IntentFit[];
  openGaps: string[];
  nextActions: string[];
}

const EVIDENCE_ACCESSORS: Record<IntentEvidenceKey, keyof IntentEvidence> = {
  "gates.pass": "gatesPass",
  "experiment.valid": "experimentValid",
  "tasks.converged": "tasksConverged",
  "experience.recorded": "experienceRecorded",
  "resources.ready": "resourcesReady",
  "metrics.recorded": "metricsRecorded",
  "logs.persisted": "logsPersisted",
  "evaluation.complete": "evaluationComplete",
  "figures.editable": "figuresEditable",
  "submission.ready": "submissionReady",
};

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function positiveWeight(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 1;
}

function isEvidenceKey(value: unknown): value is IntentEvidenceKey {
  return typeof value === "string" && INTENT_EVIDENCE_KEYS.includes(value as IntentEvidenceKey);
}

/** 默认合同把现有质量门、实验产物和三角色收敛变成人类目标的可验证参照。 */
export function defaultHumanIntent(objective: string): HumanIntent {
  return {
    version: 1,
    objective: objective.trim(),
    criteria: [
      {
        id: "quality-gate",
        description: "实验结果满足质量门，并且结论与门禁证据一致",
        weight: 1,
        required: true,
        evidenceKey: "gates.pass",
      },
      {
        id: "traceable-evidence",
        description: "实验产物完整、可读取、可复核",
        weight: 1,
        required: true,
        evidenceKey: "experiment.valid",
      },
      {
        id: "role-convergence",
        description: "Explorer、Worker、Validator 围绕同一目标完成收敛",
        weight: 1,
        required: true,
        evidenceKey: "tasks.converged",
      },
    ],
    constraints: ["结论必须由运行产物和门禁证据支撑"],
    evidenceRequirements: ["experiment.metrics", "experiment.gates", "predictions.csv", "task.status"],
  };
}

/** 校验并规范化人类意图输入。 */
export function normalizeHumanIntent(objective: string, raw?: unknown): HumanIntent {
  const fallback = defaultHumanIntent(objective);
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("intent 必须是对象");
  }

  const input = raw as Record<string, unknown>;
  const normalizedObjective = text(input.objective) || fallback.objective;
  if (!normalizedObjective) throw new Error("intent.objective 必须是非空字符串");

  const rawCriteria = input.criteria;
  if (!Array.isArray(rawCriteria) || rawCriteria.length === 0) {
    throw new Error("intent.criteria 必须是非空数组");
  }

  const criteria = rawCriteria.map((item, index): IntentCriterion => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`intent.criteria[${index}] 必须是对象`);
    }
    const criterion = item as Record<string, unknown>;
    const id = text(criterion.id);
    const description = text(criterion.description);
    if (!id || !description) {
      throw new Error(`intent.criteria[${index}] 需要 id 和 description`);
    }
    const evidenceKey = criterion.evidenceKey;
    if (evidenceKey === undefined) {
      throw new Error(`intent.criteria[${index}] 必须绑定 evidenceKey`);
    }
    if (!isEvidenceKey(evidenceKey)) {
      throw new Error(`intent.criteria[${index}].evidenceKey 不受支持：${String(evidenceKey)}`);
    }
    return {
      id,
      description,
      weight: positiveWeight(criterion.weight),
      required: criterion.required !== false,
      ...(evidenceKey === undefined ? {} : { evidenceKey }),
    };
  });

  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.map(text).filter(Boolean) : [];

  const rawVersion = input.version;
  const version =
    typeof rawVersion === "number" && Number.isInteger(rawVersion) && rawVersion > 0 ? rawVersion : 1;

  return {
    version,
    objective: normalizedObjective,
    criteria,
    constraints: strings(input.constraints),
    evidenceRequirements: strings(input.evidenceRequirements),
  };
}

function evidenceValue(intentKey: IntentEvidenceKey, evidence: IntentEvidence): boolean | undefined {
  const value = evidence[EVIDENCE_ACCESSORS[intentKey]];
  return typeof value === "boolean" ? value : undefined;
}

/** 根据当前运行证据计算人类意图拟合结果。 */
export function evaluateIntentFit(
  intent: HumanIntent,
  evidence: IntentEvidence,
  options: { round?: number; hardLimitReached?: boolean } = {},
): IntentAlignment {
  const fits = intent.criteria.map((criterion): IntentFit => {
    if (!criterion.evidenceKey) {
      return {
        criterionId: criterion.id,
        description: criterion.description,
        status: "unknown",
        score: 0,
        evidence: "未绑定可验证证据",
        gap: "该标准缺少 evidenceKey，无法把人的要求映射到运行产物",
        nextAction: "补充可运行证据键或由 Validator 增加验证器",
      };
    }

    const value = evidenceValue(criterion.evidenceKey, evidence);
    const detail = evidence.details?.[criterion.evidenceKey] ?? `${criterion.evidenceKey}=${String(value)}`;
    if (value === true) {
      return {
        criterionId: criterion.id,
        description: criterion.description,
        evidenceKey: criterion.evidenceKey,
        status: "aligned",
        score: 1,
        evidence: detail,
        nextAction: "保持当前证据链并进入下一项",
      };
    }
    if (value === false) {
      return {
        criterionId: criterion.id,
        description: criterion.description,
        evidenceKey: criterion.evidenceKey,
        status: "gap",
        score: 0,
        evidence: detail,
        gap: `标准「${criterion.description}」未满足`,
        nextAction: `围绕 ${criterion.evidenceKey} 调整下一轮执行，并重新提交证据`,
      };
    }
    return {
      criterionId: criterion.id,
      description: criterion.description,
      evidenceKey: criterion.evidenceKey,
      status: "unknown",
      score: 0,
      evidence: "本轮尚未产生该证据",
      gap: `标准「${criterion.description}」仍缺少运行证据`,
      nextAction: `先生成 ${criterion.evidenceKey} 证据，再继续拟合`,
    };
  });

  const weightSum = intent.criteria.reduce((sum, criterion) => sum + criterion.weight, 0);
  const score = weightSum === 0
    ? 0
    : Number(
        (fits.reduce((sum, fit, index) => sum + fit.score * intent.criteria[index].weight, 0) / weightSum).toFixed(4),
      );
  const requiredAligned = intent.criteria.every(
    (criterion, index) => !criterion.required || fits[index].status === "aligned",
  );
  const hasGap = fits.some((fit, index) => intent.criteria[index].required && fit.status === "gap");
  const hasUnknown = fits.some((fit, index) => intent.criteria[index].required && fit.status === "unknown");
  const status = requiredAligned
    ? "aligned"
    : options.hardLimitReached && (hasGap || hasUnknown)
      ? "blocked"
      : "adjusting";

  return {
    objective: intent.objective,
    round: options.round ?? 0,
    status,
    score,
    requiredAligned,
    fits,
    openGaps: fits.filter((fit) => fit.gap).map((fit) => fit.gap!),
    nextActions: fits.filter((fit) => fit.status !== "aligned").map((fit) => fit.nextAction),
  };
}

/** 把意图差距转成下一轮可注入的被动反馈。 */
export function intentFeedback(
  alignment: IntentAlignment,
  options: { includeUnknown?: boolean } = {},
): FeedbackItem[] {
  return alignment.fits.flatMap((fit) => {
    const include = fit.status === "gap" || (options.includeUnknown === true && fit.status === "unknown");
    if (!include) return [];
    return [{
      source: "intent" as const,
      kind: fit.status === "gap" ? "error" as const : "warning" as const,
      message: `${fit.gap ?? "意图标准待证"}；下一步：${fit.nextAction}`,
      priority: fit.status === "gap" ? 3 : 2,
      groupKey: `intent:${fit.criterionId}:${fit.status}`,
    }];
  });
}
