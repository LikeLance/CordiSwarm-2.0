import { splitCommand } from "../shared/command-line.ts";

type ExperimentDependency = { id: string; dependsOn?: readonly string[] };

/** 从模型文本中提取首个完整 JSON 对象；支持代码围栏、前后说明与嵌套对象。 */
export function parseJsonObject(content: string): Record<string, unknown> {
  const text = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  const starts: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "{") starts.push(index);
  }
  for (const start of starts) {
    let depth = 0;
    let quote = "";
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index]!;
      if (quote) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === quote) quote = "";
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        continue;
      }
      if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          try {
            const value: unknown = JSON.parse(text.slice(start, index + 1));
            if (value !== null && typeof value === "object" && !Array.isArray(value)) {
              return value as Record<string, unknown>;
            }
          } catch {
            // 继续尝试模型文本中的下一个完整对象。
          }
          break;
        }
      }
    }
  }
  throw new Error("模型未返回 JSON 对象");
}

/** 对象数组规范化；模型偶尔把单对象包装成对象时按一项处理。 */
export function objectList(value: unknown, field: string): Record<string, unknown>[] {
  const raw = value !== null && typeof value === "object" && !Array.isArray(value) ? [value] : value;
  if (!Array.isArray(raw) || raw.length === 0) throw new Error(`模型计划字段 ${field} 必须是非空对象数组`);
  return raw.map((item, index) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`模型计划字段 ${field}[${index}] 必须是对象`);
    }
    return item as Record<string, unknown>;
  });
}

/** 字符串数组规范化；单字符串按一项处理，数组内仍逐项严格校验。 */
export function stringList(value: unknown, field: string): string[] {
  const raw = typeof value === "string" ? [value] : value;
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((item) => typeof item !== "string" || item.trim() === "")) {
    throw new Error(`模型计划字段 ${field} 必须是非空字符串数组`);
  }
  return raw.map((item) => String(item).trim());
}

function comparableMetric(value: string): string {
  return value.toLocaleLowerCase("en-US").replace(/[^a-z0-9\u4e00-\u9fff]/g, "");
}

/** 指标名按用户输入做大小写与分隔符归一，保留用户给出的规范拼写。 */
export function canonicalMetricName(value: string, allowed: readonly string[]): string | null {
  const target = comparableMetric(value);
  return allowed.find((metric) => comparableMetric(metric) === target) ?? null;
}

function comparablePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "").toLocaleLowerCase("en-US");
}

function comparableResource(value: string): string {
  return value.trim().replace(/^['"]|['"]$/g, "").replace(/\\/g, "/").replace(/\/+$/, "").toLocaleLowerCase("en-US");
}

/** 路径大小写、分隔符与末尾斜杠不同的同一资源按等价处理。 */
export function sameResourceReference(left: string, right: string): boolean {
  return comparableResource(left) === comparableResource(right);
}

/** 调用参数只承载运行选项；脚本路径由 evaluationCommand 固定调用。 */
export function validateExperimentArgs(codePath: string, args: readonly string[]): void {
  if (args.some((arg) => comparablePath(arg) === comparablePath(codePath))) {
    throw new Error(`实验参数不得重复 codePath：${codePath}`);
  }
  if (args.some((arg) => /[<>|;&]/.test(arg))) {
    throw new Error("实验参数不得包含 shell 重定向或管道符");
  }
}

export function validateEvaluationCommand(codePath: string, evaluationCommand: string): string[] {
  const command = evaluationCommand.trim();
  if (!command) throw new Error("缺少可执行计划字段");
  let quote = "";
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    }
  }
  if (quote) throw new Error("评价命令引号未闭合");
  const parts = splitCommand(command);
  if (parts.length < 2) throw new Error("评价命令必须调用 codePath");
  const target = comparablePath(codePath);
  const executable = comparablePath(parts[0]!);
  let index = 1;
  // 只跳过解释器的无值/单值启动选项；首个非选项参数必须是 codePath。
  while (index < parts.length && parts[index]!.startsWith("-")) {
    const option = parts[index]!;
    if (["-c", "-e", "-m", "--require", "--import", "--loader", "--eval"].includes(option)) {
      throw new Error(`评价命令不得通过解释器选项间接调用：${codePath}`);
    }
    index += 1;
    if (["-X", "--check-hash-based-pycs", "--require", "--import", "--loader"].includes(option) && index < parts.length) {
      index += 1;
    }
  }
  const invoked = parts[index];
  if (invoked === undefined || comparablePath(invoked) !== target || executable === target) {
    throw new Error(`评价命令必须直接调用 codePath：${codePath}`);
  }
  return parts;
}

export function orderExperimentsByDependencies<T extends ExperimentDependency>(experiments: readonly T[]): T[] {
  const ids = new Set<string>();
  for (const experiment of experiments) {
    if (!experiment.id.trim()) throw new Error("实验 id 不能为空");
    if (ids.has(experiment.id)) throw new Error(`实验 id 重复：${experiment.id}`);
    ids.add(experiment.id);
  }
  const byId = new Map(experiments.map((experiment) => [experiment.id, experiment]));
  const remaining = new Map(experiments.map((experiment) => [experiment.id, true] as const));
  const ordered: T[] = [];
  while (remaining.size > 0) {
    const ready = experiments.filter((experiment) => {
      if (!remaining.has(experiment.id)) return false;
      return (experiment.dependsOn ?? []).every((dependency) => {
        if (!byId.has(dependency)) throw new Error(`实验依赖不存在：${dependency}`);
        return !remaining.has(dependency);
      });
    });
    if (ready.length === 0) throw new Error("实验依赖存在环");
    for (const experiment of ready) {
      ordered.push(experiment);
      remaining.delete(experiment.id);
    }
  }
  return ordered;
}

const LOWER_BOUND = /(?:不低于|不得低于|至少|大于等于|>=|≥|\d+(?:\.\d+)?\s*以上)/i;
const UPPER_BOUND = /(?:不高于|不得高于|最多|小于等于|<=|≤|\d+(?:\.\d+)?\s*以下)/i;

function numericThresholds(value: string): string[] {
  return [...value.matchAll(/(?:不低于|不高于|至少|最多|大于等于|小于等于|>=|<=|≥|≤)\s*(-?\d+(?:\.\d+)?)|(-?\d+(?:\.\d+)?)\s*(?:以上|以下)/gi)]
    .map((match) => match[1] ?? match[2])
    .filter((threshold): threshold is string => threshold !== undefined);
}

export function evidenceCriterionCovers(criterion: string, acceptance: string): boolean {
  const normalizedCriterion = criterion.trim().toLocaleLowerCase("en-US");
  const normalizedAcceptance = acceptance.trim().toLocaleLowerCase("en-US");
  if (!normalizedCriterion.includes(normalizedAcceptance) && !normalizedAcceptance.includes(normalizedCriterion)) return false;
  if (numericThresholds(normalizedAcceptance).some((threshold) => !numericThresholds(normalizedCriterion).includes(threshold))) return false;
  if (LOWER_BOUND.test(normalizedAcceptance) && !LOWER_BOUND.test(normalizedCriterion)) return false;
  if (UPPER_BOUND.test(normalizedAcceptance) && !UPPER_BOUND.test(normalizedCriterion)) return false;
  return true;
}

export function evidenceCriteriaCoverAcceptance(criteria: readonly string[], acceptance: readonly string[]): boolean {
  return acceptance.every((item) => criteria.some((criterion) => evidenceCriterionCovers(criterion, item)));
}
