import type {
  ProjectCharter,
  ProjectInitDimension,
  ProjectInitEntry,
  ProjectInitOption,
  ProjectInitState,
} from "./types.ts";

/** 六维信息缺口：按此顺序逐维提问；multi 决定该维度的选项题型。 */
export const PROJECT_INIT_DIMENSIONS: readonly {
  key: ProjectInitDimension;
  label: string;
  multi: boolean;
}[] = [
  { key: "goal", label: "目标与价值", multi: true },
  { key: "scope", label: "scope 边界", multi: true },
  { key: "acceptance", label: "验收标准", multi: true },
  { key: "budget", label: "资源与预算", multi: false },
  { key: "risk", label: "风险与坑", multi: true },
  { key: "milestone", label: "里程碑与来源", multi: true },
];

/** 该维度的选项是否允许多选。未知维度按单选处理。 */
export function dimensionAllowsMulti(dimension: ProjectInitDimension): boolean {
  return PROJECT_INIT_DIMENSIONS.find((item) => item.key === dimension)?.multi ?? false;
}

export const PROJECT_INIT_MIN_TURNS = 3;
export const PROJECT_INIT_MAX_TURNS = 30;

/** 纲领七章：charter.json 的键与 charter.md 的小节标题。 */
const CHARTER_SECTIONS: readonly { key: string; title: string }[] = [
  { key: "goals", title: "目标与价值" },
  { key: "scope", title: "scope" },
  { key: "acceptance", title: "验收标准" },
  { key: "budget", title: "资源预算" },
  { key: "risks", title: "踩坑与风险" },
  { key: "milestones", title: "里程碑" },
  { key: "sources", title: "来源" },
];

export function createProjectInit(): ProjectInitState {
  return { phase: "collecting", idea: "", entries: [], pending: null, charter: null };
}

/** 下一维待问的缺口；null 表示六维已问全。 */
export function nextDimension(state: ProjectInitState): ProjectInitDimension | null {
  const asked = new Set(state.entries.map((entry) => entry.dimension));
  return PROJECT_INIT_DIMENSIONS.find((dimension) => !asked.has(dimension.key))?.key ?? null;
}

export function askDimension(
  state: ProjectInitState,
  dimension: ProjectInitDimension,
  question: string,
  options: ProjectInitOption[],
  sources: string[],
  askedAt: string,
): ProjectInitState {
  const next: ProjectInitState = {
    ...state,
    phase: "questioning",
    pending: { dimension, question, options, multi: dimensionAllowsMulti(dimension), sources, askedAt },
  };
  delete next.failure;
  return next;
}

/** 模型按约定返回的提问结构：问题正文、候选选项与题型。 */
export interface ParsedQuestion {
  question: string;
  options: ProjectInitOption[];
  /** 该题是否允许多选；由提问维度决定，不经模型判断。 */
  multi: boolean;
}

/**
 * 从模型输出中取出第一个可解析的 JSON 对象。
 *
 * 模型常在 JSON 前后附解说文字，其中可能含「}」等字符，用「首个 { 到末个 }」
 * 截取会把解说一并框进去导致解析失败。这里按括号配对找出完整对象，逐个尝试解析。
 */
function extractJsonObject(content: string): Record<string, unknown> | null {
  for (let start = content.indexOf("{"); start !== -1; start = content.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < content.length; i += 1) {
      const ch = content[i]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        if (inString) escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          try {
            const decoded = JSON.parse(content.slice(start, i + 1));
            if (typeof decoded === "object" && decoded !== null && !Array.isArray(decoded)) {
              return decoded as Record<string, unknown>;
            }
          } catch {
            /* 该起点不是合法对象，换下一个 { 继续试 */
          }
          break;
        }
      }
    }
  }
  return null;
}

/** 还原 JSON 字符串里的转义，供容错抽取使用。 */
function unescapeText(value: string): string {
  return value
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

/** 按字段名取字符串值，字段本身允许前后有畸形结构。 */
function readField(block: string, name: string): string | null {
  const matched = new RegExp(`"${name}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`).exec(block);
  return matched ? unescapeText(matched[1]!).trim() : null;
}

/**
 * 容错抽取候选项：模型偶尔把「键值后接标签」写成 `"key": "B": "标签"`，
 * 整体 JSON 解析必然失败。这里按 `"key"` 出现位置分块，逐块取 label 与 detail。
 */
function readOptionsLoose(content: string): ProjectInitOption[] {
  const keys: Array<{ key: string; index: number }> = [];
  const keyPattern = /"key"\s*:\s*"([^"]{1,12})"/g;
  for (let matched = keyPattern.exec(content); matched !== null; matched = keyPattern.exec(content)) {
    keys.push({ key: unescapeText(matched[1]!).trim(), index: matched.index });
  }
  return keys.flatMap((entry, i) => {
    const end = i + 1 < keys.length ? keys[i + 1]!.index : content.length;
    const block = content.slice(entry.index, end);
    const label = readField(block, "label") ?? readLabelAfterKeyValue(block);
    if (entry.key === "" || label === null || label === "") return [];
    const detail = readField(block, "detail");
    return [detail ? { key: entry.key, label, detail } : { key: entry.key, label }];
  });
}

/** 畸形形态：`"key": "B": "标签"` —— 冒号代替逗号，紧随字符串即标签。 */
function readLabelAfterKeyValue(block: string): string | null {
  const matched = /"key"\s*:\s*"((?:\\.|[^"\\])*)"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(block);
  return matched ? unescapeText(matched[2]!).trim() : null;
}

/**
 * 解析提问轮次的模型输出。
 *
 * 期望形如 {"question": "...", "options": [{"key": "A", "label": "...", "detail": "..."}]}。
 * 整体解析失败时按字段容错抽取，仍取不到才退化为「整段文本作问题、无选项」，保证提问流程不中断。
 */
export function parseQuestion(content: string, raw: string, multi = false): ParsedQuestion {
  const record = extractJsonObject(content);
  if (record) {
    const question = typeof record.question === "string" ? record.question.trim() : "";
    if (question !== "") {
      const options = Array.isArray(record.options) ? record.options.flatMap(readOption) : [];
      return { question, options, multi };
    }
  }
  const looseQuestion = readField(content, "question");
  const looseOptions = readOptionsLoose(content);
  if (looseQuestion !== null && looseQuestion !== "") {
    return { question: looseQuestion, options: looseOptions, multi };
  }
  const fallback: ParsedQuestion = { question: raw.trim(), options: looseOptions, multi };
  return fallback;
}

/** 单个候选选项：key 与 label 必填，detail 可选。 */
function readOption(value: unknown): ProjectInitOption[] {
  if (typeof value !== "object" || value === null) return [];
  const record = value as Record<string, unknown>;
  const key = typeof record.key === "string" ? record.key.trim() : "";
  const label = typeof record.label === "string" ? record.label.trim() : "";
  if (key === "" || label === "") return [];
  const detail = typeof record.detail === "string" ? record.detail.trim() : "";
  return [detail === "" ? { key, label } : { key, label, detail }];
}

/** 记录一次作答：写入条目并清空 pending。 */
export function recordAnswer(state: ProjectInitState, answer: string, answeredAt: string): ProjectInitState {
  if (!state.pending) return state;
  const entry: ProjectInitEntry = { ...state.pending, answer, answeredAt };
  const next: ProjectInitState = { ...state, entries: [...state.entries, entry], pending: null };
  delete next.failure;
  return next;
}

/** 六维清空才算收敛；轮次下限与上限由 plan 层把关。 */
export function isConverged(state: ProjectInitState): boolean {
  return nextDimension(state) === null && state.entries.length >= PROJECT_INIT_MIN_TURNS;
}

/** 单维提问提示词：只问这一个维度，并以结构化选项给出候选方向。 */
export function questionPrompt(dimension: ProjectInitDimension, idea: string, sources: string[]): string {
  const entry = PROJECT_INIT_DIMENSIONS.find((item) => item.key === dimension);
  const label = entry?.label ?? dimension;
  const multi = entry?.multi ?? false;
  return [
    `项目想法：${idea}`,
    `现在只针对「${label}」提出一个聚焦问题，消除人的想法与 AI 目标之间的 gap。`,
    "请输出一个 JSON 对象，字段：",
    '{"question": "问题正文，具体、可回答、一次只问一件事", "options": [{"key": "A", "label": "选项短语", "detail": "该选项的含义与判定口径，一两句"}]}',
    multi
      ? "这是多选题：options 给 4-5 个可同时成立的候选方向，彼此覆盖不同侧面而非互斥；问题的措辞要让人明白可以选多项。key 用 A/B/C/D/E 顺序编号。"
      : "这是单选题：options 给 3 个互斥的候选方向，只能择其一。key 用 A/B/C 顺序编号。",
    "界面会在选项末尾自动追加「其他看法」自由输入项，options 不要自己生成该末项。",
    "不要输出 JSON 之外的任何文本。",
  ].join("\n");
}

/** 起草提示词：要求模型只输出 JSON，字段与 charter.json 对齐。 */
export function charterPrompt(idea: string, entries: ProjectInitEntry[], feedback = ""): string {
  const answers = entries.map((entry) => `- ${entry.dimension}：${entry.answer}`).join("\n");
  return [
    `项目想法：${idea}`,
    "已确认的信息：",
    answers,
    ...(feedback.trim() === "" ? [] : [`上一版纲领的修改意见：${feedback}`]),
    "请输出项目纲领，只输出一个 JSON 对象，字段：",
    '{"title": string, "goals": [{"name": string, "phase": string, "milestones": string[]}], "scope": string[], "acceptance": string[], "budget": {"resources": string[], "limits": string[]}, "risks": string[], "milestones": string[], "sources": string[]}',
    "不要输出 JSON 之外的任何文本。",
  ].join("\n");
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : [];
}

/** 解析模型输出；JSON 缺失或损坏时用已收集的问答兜底。 */
export function parseCharter(raw: string, entries: ProjectInitEntry[], draftedAt: string): ProjectCharter {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  let parsed: Record<string, unknown> = {};
  if (start >= 0 && end > start) {
    try {
      parsed = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
  }
  const sources = asStringArray(parsed.sources);
  const json: Record<string, unknown> = {
    title: typeof parsed.title === "string" && parsed.title.trim() !== "" ? parsed.title : "未命名项目",
    goals: Array.isArray(parsed.goals) ? parsed.goals : [],
    scope: asStringArray(parsed.scope),
    acceptance: asStringArray(parsed.acceptance),
    budget: parsed.budget && typeof parsed.budget === "object" ? parsed.budget : {},
    risks: asStringArray(parsed.risks),
    milestones: asStringArray(parsed.milestones),
    sources: sources.length > 0 ? sources : [...new Set(entries.flatMap((entry) => entry.sources))],
  };
  return { version: 1, json, markdown: renderCharterMarkdown(json), draftedAt };
}

export function renderCharterMarkdown(json: Record<string, unknown>): string {
  const title = typeof json.title === "string" ? json.title : "未命名项目";
  const lines: string[] = [`# ${title} 项目纲领`, ""];
  for (const section of CHARTER_SECTIONS) {
    lines.push(`## ${section.title}`, "");
    const value = json[section.key];
    if (section.key === "goals") {
      const goals = Array.isArray(value) ? (value as Array<Record<string, unknown>>) : [];
      for (const goal of goals) {
        const name = typeof goal.name === "string" ? goal.name : "未命名目标";
        const phase = typeof goal.phase === "string" ? `（${goal.phase}）` : "";
        lines.push(`- ${name}${phase}`);
        for (const milestone of asStringArray(goal.milestones)) lines.push(`  - 里程碑：${milestone}`);
      }
    } else if (section.key === "budget") {
      const budget = (value ?? {}) as Record<string, unknown>;
      const items = [
        ...asStringArray(budget.resources),
        ...asStringArray(budget.limits).map((limit) => `限制：${limit}`),
      ];
      for (const item of items) lines.push(`- ${item}`);
    } else {
      for (const item of asStringArray(value)) lines.push(`- ${item}`);
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}