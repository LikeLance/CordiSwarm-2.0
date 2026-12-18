/** IFEval 评测：真实回答落盘后调用官方 verifier（evaluation_lib）给出 strict/loose 两个口径。 */

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stripThink } from "./scoring.ts";

/** IFEval 数据集一行。 */
export interface IfevalItem {
  key: number;
  prompt: string;
  instruction_id_list: string[];
  kwargs: unknown[];
}

/** 一题的生成结果：真实回答与真实用量。 */
export interface IfevalRow {
  key: number;
  instruction_id_list: string[];
  ok: boolean;
  latencyMs: number;
  content: string;
  truncated?: boolean;
  completionTokens?: number;
  /** 服务端停止原因：stop / length 等。 */
  finishReason?: string;
  error?: string;
}

/** 官方 verifier 的一个口径汇总。 */
export interface IfevalScore {
  file: string;
  prompts: number;
  prompt_correct: number;
  prompt_accuracy: number;
  instruction_correct: number;
  instruction_total: number;
  instruction_accuracy: number;
}

export interface IfevalVerification {
  verifier: string;
  python: string;
  strict: IfevalScore;
  loose: IfevalScore;
}

/** 读取 IFEval 数据集；字段缺失即报错，不静默跳过。 */
export function loadIfevalItems(datasetPath: string, limit?: number): IfevalItem[] {
  const lines = readFileSync(datasetPath, "utf8").split(/\r?\n/).filter((line) => line.trim().length > 0);
  const items = lines.map((line) => {
    const parsed = JSON.parse(line) as Partial<IfevalItem>;
    if (typeof parsed.key !== "number" || typeof parsed.prompt !== "string" || !Array.isArray(parsed.instruction_id_list) || !Array.isArray(parsed.kwargs)) {
      throw new Error("IFEval 数据集字段不完整：" + line.slice(0, 120));
    }
    return { key: parsed.key, prompt: parsed.prompt, instruction_id_list: parsed.instruction_id_list, kwargs: parsed.kwargs };
  });
  return limit === undefined ? items : items.slice(0, Math.max(0, Math.floor(limit)));
}

/** 逐题真实调用，把 responses.jsonl（官方 verifier 的输入）与 generation.jsonl 写入 outDir；逐题落盘，重跑按 key 续跑。 */
export async function runIfeval(input: {
  items: IfevalItem[];
  outDir: string;
  chat(prompt: string): Promise<{ ok: boolean; content: string; latencyMs: number; truncated?: boolean; completionTokens?: number; finishReason?: string; error?: string }>;
  onRow?(row: IfevalRow, index: number): void;
}): Promise<{ rows: IfevalRow[]; files: string[] }> {
  mkdirSync(input.outDir, { recursive: true });
  const responsesPath = path.join(input.outDir, "responses.jsonl");
  const detailPath = path.join(input.outDir, "generation.jsonl");
  const done = new Map<number, IfevalRow>();
  if (existsSync(detailPath)) {
    for (const line of readFileSync(detailPath, "utf8").split(/\r?\n/)) {
      if (line.trim() === "") continue;
      try {
        const row = JSON.parse(line) as IfevalRow;
        if (row.ok === true && typeof row.content === "string" && row.content.length > 0) done.set(row.key, row);
      } catch {
        // 崩溃残留的半行忽略，同 key 以最后一次为准（readResultRows 同一约定）。
      }
    }
  }
  const promptOf = new Map<number, string>(input.items.map((item) => [item.key, item.prompt]));
  const rows: IfevalRow[] = [];
  for (let index = 0; index < input.items.length; index += 1) {
    const item = input.items[index]!;
    const previous = done.get(item.key);
    let row: IfevalRow;
    if (previous !== undefined) {
      row = previous;
    } else {
      const outcome = await input.chat(item.prompt);
      row = {
        key: item.key,
        instruction_id_list: item.instruction_id_list,
        ok: outcome.ok,
        latencyMs: Math.round(outcome.latencyMs),
        content: outcome.content,
        ...(outcome.truncated === undefined ? {} : { truncated: outcome.truncated }),
        ...(outcome.completionTokens === undefined ? {} : { completionTokens: outcome.completionTokens }),
        ...(outcome.finishReason === undefined ? {} : { finishReason: outcome.finishReason }),
        ...(outcome.ok ? {} : { error: outcome.error ?? "模型调用失败" }),
      };
      appendFileSync(responsesPath, JSON.stringify({ key: item.key, prompt: item.prompt, response: stripThink(row.content) }) + "\n", "utf8");
      appendFileSync(detailPath, JSON.stringify(row) + "\n", "utf8");
    }
    rows.push(row);
    input.onRow?.(row, index);
  }
  writeFileSync(
    responsesPath,
    rows.map((row) => JSON.stringify({ key: row.key, prompt: promptOf.get(row.key) ?? "", response: stripThink(row.content) })).join("\n") + "\n",
    "utf8",
  );
  writeFileSync(detailPath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");
  return { rows, files: [responsesPath, detailPath] };
}

const VERIFY_DRIVER = `"""官方 verifier 驱动：直接调用 evaluation_lib 的 strict/loose 两个口径。"""
import argparse
import json
import os
import sys

parser = argparse.ArgumentParser()
parser.add_argument("--verifier", required=True)
parser.add_argument("--input-data", required=True)
parser.add_argument("--responses", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()
args.out = os.path.abspath(args.out)
sys.path.insert(0, args.verifier)

from instruction_following_eval import evaluation_lib  # noqa: E402

inputs = evaluation_lib.read_prompt_list(args.input_data)
prompt_to_response = evaluation_lib.read_prompt_to_response_dict(args.responses)
# 小样本（--limit N）时 responses 只覆盖子集：只校验已回答的题，缺失跳过。
inputs = [item for item in inputs if item.prompt in prompt_to_response]
os.makedirs(args.out, exist_ok=True)
report = {}
for name, func in (("strict", evaluation_lib.test_instruction_following_strict), ("loose", evaluation_lib.test_instruction_following_loose)):
    outputs = [func(item, prompt_to_response) for item in inputs]
    out_path = os.path.join(args.out, "eval_results_" + name + ".jsonl")
    evaluation_lib.write_outputs(out_path, outputs)
    prompts = len(outputs)
    prompt_correct = sum(1 for item in outputs if item.follow_all_instructions)
    instruction_total = sum(len(item.instruction_id_list) for item in outputs)
    instruction_correct = sum(sum(item.follow_instruction_list) for item in outputs)
    report[name] = {
        "file": out_path,
        "prompts": prompts,
        "prompt_correct": prompt_correct,
        "prompt_accuracy": round(prompt_correct / prompts, 4) if prompts else 0.0,
        "instruction_correct": instruction_correct,
        "instruction_total": instruction_total,
        "instruction_accuracy": round(instruction_correct / instruction_total, 4) if instruction_total else 0.0,
    }
print(json.dumps(report, ensure_ascii=False, indent=2))
`;

/** 用官方 evaluation_lib 判分：写驱动脚本、执行、解析两个口径。 */
export function verifyIfeval(input: {
  verifierDir: string;
  datasetPath: string;
  outDir: string;
  /** 额外 import 路径（nltk 等依赖所在目录）。 */
  pythonPaths?: string[];  nltkData?: string;
}): IfevalVerification {
  mkdirSync(input.outDir, { recursive: true });
  const driverPath = path.join(input.outDir, "verify_ifeval.py");
  writeFileSync(driverPath, VERIFY_DRIVER, "utf8");
  const python = process.platform === "win32" ? "python" : "python3";
  const extraPath = [...(input.pythonPaths ?? []), input.verifierDir].join(path.delimiter);
  const result = spawnSync(
    python,
    [driverPath, "--verifier", input.verifierDir, "--input-data", input.datasetPath, "--responses", path.join(input.outDir, "responses.jsonl"), "--out", input.outDir],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PYTHONPATH: process.env.PYTHONPATH ? extraPath + path.delimiter + process.env.PYTHONPATH : extraPath,
        ...(input.nltkData === undefined ? {} : { NLTK_DATA: input.nltkData }),
      },
      timeout: 600_000,
    },
  );
  if (result.status !== 0) {
    throw new Error("官方 verifier 执行失败：" + (result.stderr || result.stdout || String(result.status)).slice(-800));
  }
  const tail = (result.stdout ?? "").trim();
  const start = tail.indexOf("{");
  if (start < 0) throw new Error("官方 verifier 没有输出汇总 JSON：" + tail.slice(-300));
  const report = JSON.parse(tail.slice(start)) as { strict: IfevalScore; loose: IfevalScore };
  return { verifier: path.join(input.verifierDir, "instruction_following_eval/evaluation_lib.py"), python, strict: report.strict, loose: report.loose };
}
