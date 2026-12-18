/** Benchmark 数据集读取：目录或单文件，jsonl/json/csv，自动识别常见字段。 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/** 一道评测题：统一后的最小字段集。 */
export interface BenchmarkItem {
  /** 稳定标识；断点续跑按它去重。 */
  id: string;
  question: string;
  /** 参考答案原文。 */
  expected: string;
  /** 多选题选项；为空表示开放式作答。 */
  choices: string[];
}

/** 数据集读取结果。 */
export interface DatasetLoadResult {
  /** 实际读取的数据文件，与 MANIFEST 同序。 */
  files: string[];
  items: BenchmarkItem[];
}

const SUPPORTED_EXTENSIONS = new Set([".jsonl", ".ndjson", ".json", ".csv"]);

/** 常见字段名（归一化后比较，故不含下划线）。 */
const QUESTION_KEYS = ["question", "input", "prompt", "query", "problem", "instruction", "text", "q", "stem"];
const ANSWER_KEYS = ["answer", "target", "output", "label", "gold", "expected", "solution", "gt", "answerkey", "reference"];
const CHOICE_KEYS = ["choices", "options", "candidates", "choice", "option"];
const ID_KEYS = ["id", "qid", "questionid", "uid", "index", "no"];
const ROW_CONTAINER_KEYS = ["data", "rows", "examples", "questions", "items", "records", "test", "validation", "dev", "samples"];
const LETTER_KEYS = "ABCDEFGHIJ";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** 按候选字段名取值：忽略大小写与下划线/连字符差异。 */
function pickKey(row: Record<string, unknown>, candidates: string[]): string | undefined {
  const byNormalized = new Map<string, string>();
  for (const key of Object.keys(row)) byNormalized.set(normalizeKey(key), key);
  for (const candidate of candidates) {
    const hit = byNormalized.get(candidate);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function hasAnyKey(row: Record<string, unknown>, candidates: string[]): boolean {
  return pickKey(row, candidates) !== undefined;
}

/** 任意标量/数组/对象转文本。 */
function toText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (Array.isArray(value)) return value.map(toText).filter((item) => item.length > 0).join(", ");
  const record = value as Record<string, unknown>;
  for (const key of ["text", "content", "value", "answer"]) {
    if (typeof record[key] === "string") return (record[key] as string).trim();
  }
  return JSON.stringify(value);
}

/** 逗号切分，跳过引号内的逗号与括号内的逗号。 */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  let depth = 0;
  for (const char of text) {
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "[" || char === "(" || char === "{") depth += 1;
    if (char === "]" || char === ")" || char === "}") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim().length > 0) parts.push(current);
  return parts;
}

/** 解析 CSV 单元格里的数组字面量：JSON 数组或 Python 列表字符串。 */
function parseEmbeddedArray(text: string): string[] | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      const items = parsed.map(toText).filter((item) => item.length > 0);
      if (items.length > 0) return items;
    }
  } catch {
    // 非 JSON：继续按 Python 字面量处理
  }
  const items = splitTopLevel(trimmed.slice(1, -1))
    .map((part) => part.trim().replace(/^['"]|['"]$/g, "").trim())
    .filter((part) => part.length > 0);
  return items.length > 0 ? items : null;
}

/** 选项字段转字符串数组。 */
function toChoices(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (typeof value === "string") return parseEmbeddedArray(value) ?? [];
  if (Array.isArray(value)) return value.map(toText).filter((item) => item.length > 0);
  if (isRecord(value)) {
    const keys = Object.keys(value);
    const letters = keys.filter((key) => /^[A-Za-z]$/.test(key)).sort();
    const ordered = letters.length >= 2 ? letters : keys;
    return ordered.map((key) => toText(value[key])).filter((item) => item.length > 0);
  }
  return [];
}

/** 形如 {question, A, B, C, D} 的列式选项。 */
function optionsFromColumns(row: Record<string, unknown>): string[] {
  const byLetter = new Map<string, string>();
  for (const key of Object.keys(row)) {
    if (key.length === 1 && LETTER_KEYS.includes(key.toUpperCase())) {
      byLetter.set(key.toUpperCase(), toText(row[key]));
    }
  }
  if (byLetter.size < 2) return [];
  const ordered = [...byLetter.keys()].sort();
  return ordered.map((letter) => byLetter.get(letter) ?? "").filter((item) => item.length > 0);
}

/** 单行转题目；缺少题干返回 null。 */
function buildItem(row: Record<string, unknown>, fallbackId: string): BenchmarkItem | null {
  const questionKey = pickKey(row, QUESTION_KEYS);
  const question = questionKey === undefined ? "" : toText(row[questionKey]);
  if (question.length === 0) return null;
  const choiceKey = pickKey(row, CHOICE_KEYS);
  let choices = choiceKey === undefined ? [] : toChoices(row[choiceKey]);
  if (choices.length === 0) choices = optionsFromColumns(row);
  const answerKey = pickKey(row, ANSWER_KEYS);
  const expected = answerKey === undefined ? "" : toText(row[answerKey]);
  const idKey = pickKey(row, ID_KEYS);
  const idValue = idKey === undefined ? "" : toText(row[idKey]);
  return { id: idValue.length > 0 ? idValue : fallbackId, question, expected, choices };
}

/** RFC4180 风格的 CSV 行切分。 */
function parseCsvRows(text: string): string[][] {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 1;
        } else quoted = false;
      } else field += char;
      continue;
    }
    if (char === '"') {
      quoted = true;
      continue;
    }
    if (char === ",") {
      row.push(field);
      field = "";
      continue;
    }
    if (char === "\r" || char === "\n") {
      if (char === "\r" && source[index + 1] === "\n") index += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      continue;
    }
    field += char;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function parseCsv(text: string): Record<string, unknown>[] {
  const rows = parseCsvRows(text);
  if (rows.length === 0) return [];
  const header = (rows[0] ?? []).map((cell) => cell.trim());
  const out: Record<string, unknown>[] = [];
  for (const cells of rows.slice(1)) {
    if (cells.length === 1 && (cells[0] ?? "").trim().length === 0) continue;
    const row: Record<string, unknown> = {};
    for (let index = 0; index < header.length; index += 1) row[header[index] ?? ""] = cells[index] ?? "";
    out.push(row);
  }
  return out;
}

/** 从任意 JSON 结构里取出记录数组。 */
function unwrapRows(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.filter(isRecord);
  if (!isRecord(value)) return [];
  for (const key of ROW_CONTAINER_KEYS) {
    if (Array.isArray(value[key])) return (value[key] as unknown[]).filter(isRecord);
  }
  if (hasAnyKey(value, QUESTION_KEYS)) return [value];
  const values = Object.values(value);
  if (values.length > 0 && values.every(isRecord)) return values;
  return [];
}

function parseJsonl(text: string, file: string): Record<string, unknown>[] {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const out: Record<string, unknown>[] = [];
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] ?? "").trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new Error(file + " 第 " + (index + 1) + " 行不是合法 JSON：" + (error instanceof Error ? error.message : String(error)));
    }
    if (isRecord(parsed)) out.push(parsed);
  }
  return out;
}

/** 按扩展名解析单个数据文件。 */
export function parseDatasetFile(file: string): Record<string, unknown>[] {
  const text = readFileSync(file, "utf8");
  const extension = path.extname(file).toLowerCase();
  if (extension === ".csv") return parseCsv(text);
  if (extension === ".jsonl" || extension === ".ndjson") return parseJsonl(text, file);
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw new Error(file + " 不是合法 JSON：" + (error instanceof Error ? error.message : String(error)));
  }
  return unwrapRows(parsed);
}

/** 递归扫描目录下受支持的数据文件，排除 MANIFEST.json。 */
function scanDataFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        walk(full);
        continue;
      }
      if (path.basename(entry.name).toLowerCase() === "manifest.json") continue;
      if (SUPPORTED_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) out.push(full);
    }
  };
  walk(dir);
  return out;
}

/** MANIFEST.json 中登记的相对/绝对数据文件路径。 */
function manifestFiles(dir: string): string[] {
  const manifestPath = path.join(dir, "MANIFEST.json");
  if (!existsSync(manifestPath)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    return [];
  }
  const found: string[] = [];
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      if (!SUPPORTED_EXTENSIONS.has(path.extname(value).toLowerCase())) return;
      const resolved = path.resolve(dir, value);
      if (existsSync(resolved) && statSync(resolved).isFile()) found.push(resolved);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (isRecord(value)) {
      for (const item of Object.values(value)) visit(item);
    }
  };
  visit(parsed);
  return [...new Set(found)];
}

/** 数据集入参解析：文件直接使用，目录优先 MANIFEST 登记项。 */
export function resolveDatasetFiles(input: string): string[] {
  if (!existsSync(input)) throw new Error("数据集不存在：" + input);
  const stat = statSync(input);
  if (stat.isFile()) return [path.resolve(input)];
  if (!stat.isDirectory()) throw new Error("数据集既不是文件也不是目录：" + input);
  const listed = manifestFiles(input);
  if (listed.length > 0) return listed.sort();
  const scanned = scanDataFiles(input);
  if (scanned.length === 0) throw new Error("目录中没有可读取的数据集文件（支持 jsonl/json/csv）：" + input);
  return scanned;
}

/** 读取数据集：目录或单文件，自动识别题干/答案/选项字段。 */
export function loadDataset(input: string): DatasetLoadResult {
  const files = resolveDatasetFiles(input);
  const baseDir = statSync(input).isDirectory() ? path.resolve(input) : path.dirname(path.resolve(input));
  const items: BenchmarkItem[] = [];
  const usedIds = new Set<string>();
  let answerFieldSeen = false;
  let detectedFields: string[] = [];
  for (const file of files) {
    const label = (path.relative(baseDir, file) || path.basename(file)).split(path.sep).join("/");
    const rows = parseDatasetFile(file);
    if (detectedFields.length === 0 && rows.length > 0) detectedFields = Object.keys(rows[0] ?? {});
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index] ?? {};
      if (hasAnyKey(row, ANSWER_KEYS)) answerFieldSeen = true;
      const item = buildItem(row, label + "#" + index);
      if (item === null) continue;
      let id = item.id;
      let suffix = 2;
      while (usedIds.has(id)) {
        id = item.id + "#" + suffix;
        suffix += 1;
      }
      usedIds.add(id);
      items.push({ ...item, id });
    }
  }
  if (!answerFieldSeen) {
    throw new Error("数据集没有识别到参考答案字段（实际字段：" + detectedFields.join(", ") + "）：" + input);
  }
  if (items.length === 0) throw new Error("数据集没有可评测的题目（未识别到题干字段）：" + input);
  return { files, items };
}
