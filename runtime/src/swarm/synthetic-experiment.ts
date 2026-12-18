import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../config.ts";
import type { SwarmStore } from "./store.ts";
import type { ExperimentInput, ExperimentMetrics, GateResult } from "./types.ts";

/**
 * M3 Task 2 的合成微型实验执行器（实验引擎层）。
 *
 * 目标：给定 experimentId，用确定性 PRNG（mulberry32 + FNV-1a 哈希）生成一份
 * 合成样本并算出实验指标（AUC/准确率/F1）与 Bootstrap 置信区间，再据此给出
 * 门控（GateResult）判定位是否通过。核心价值在于「确定性」：
 * 同 experimentId 两次运行的 metrics 与 CSV 完全一致。
 *
 * 数据模型：预测值 pred 由 baseline(0.5) 叠加正样本信号 / 负样本反信号再叠噪声而成，
 * 属于典型的合成二分类场景。signal 由 seed 派生，使其 AUC 稳定落在 ~0.75-0.85
 * （配合 ±0.15 的均匀噪声，signal ~0.04-0.07 时可把类别可分度稳定压在该带内）。
 */

/** 确定性 PRNG：mulberry32。给定相同 seed 返回相同序列。 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a 32 位哈希，返回无符号 32 位整数（number）。 */
export function hashString(s: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * 依据与真实值对齐的 pred/trues 计算分类指标（AUC / 准确率 / F1 / n）。
 * ci95 字段在此置占位 [0,0]，实际置信区间由 bootstrapCi 单独计算后回填。
 */
export function aggregateMetrics(preds: number[], trues: number[]): ExperimentMetrics {
  const n = preds.length;

  // 正负类下标
  const pos: number[] = [];
  const neg: number[] = [];
  for (let i = 0; i < n; i++) {
    (trues[i] === 1 ? pos : neg).push(i);
  }

  // AUC：Mann-Whitney U（对所有 pos/neg 对计数 pos.pred > neg.pred，平手计 0.5）
  let auc = 0;
  if (pos.length > 0 && neg.length > 0) {
    let concordant = 0;
    let ties = 0;
    for (const p of pos) {
      for (const q of neg) {
        if (preds[p] > preds[q]) concordant += 1;
        else if (preds[p] === preds[q]) ties += 1;
      }
    }
    auc = (concordant + 0.5 * ties) / (pos.length * neg.length);
  }

  // Accuracy：pred >= 0.5 判正类
  let correct = 0;
  // 混淆矩阵：tp / fp / fn / tn
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (let i = 0; i < n; i++) {
    const predPositive = preds[i] >= 0.5;
    const isPositive = trues[i] === 1;
    if (predPositive === isPositive) correct += 1;
    if (predPositive && isPositive) tp += 1;
    else if (predPositive && !isPositive) fp += 1;
    else if (!predPositive && isPositive) fn += 1;
  }
  const accuracy = n > 0 ? correct / n : 0;
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;

  return { auc, ci95: [0, 0], accuracy, f1, n };
}

/**
 * 带放回抽样（bootstrap）计算 AUC 的 95% 置信区间。
 * 用 preds/trues 的确定性哈希作为 PRNG seed，保证相同输入得到相同结果。
 * 返回固定 4 位小数的 [lo, hi]。
 */
export function bootstrapCi(
  preds: number[],
  trues: number[],
  iterations: number,
): [number, number] {
  const n = preds.length;
  const rand = mulberry32(hashString(`${preds.join(",")};${trues.join(",")}`));
  const aucs: number[] = [];
  for (let k = 0; k < iterations; k++) {
    const samplePreds: number[] = [];
    const sampleTrues: number[] = [];
    for (let i = 0; i < n; i++) {
      const idx = Math.floor(rand() * n);
      samplePreds.push(preds[idx]);
      sampleTrues.push(trues[idx]);
    }
    aucs.push(aggregateMetrics(samplePreds, sampleTrues).auc);
  }
  aucs.sort((a, b) => a - b);
  const lo = aucs[Math.floor(aucs.length * 0.025)];
  const hi = aucs[Math.floor(aucs.length * 0.975)];
  return [Number(lo.toFixed(4)), Number(hi.toFixed(4))];
}

/** runExperiment 的可选参数 */
export interface RunExperimentOptions {
  /** 覆盖 seed（否则 seed = hashString(experimentId)） */
  seed?: number;
  /** 样本数，缺省取 runExperiment 内部默认（120） */
  samples?: number;
  /** bootstrap 迭代次数 */
  iterations?: number;
  /** AUC 门控阈值，缺省 0.70 */
  aucMin?: number;
  /** ci 下界门控阈值，缺省 0.60 */
  ciLowerMin?: number;
  /** 传入 SwarmStore 时把 predictions.csv / metrics.json 落盘 */
  store?: SwarmStore;
}

/** runExperiment 的返回结果 */
export interface RunExperimentResult {
  metrics: ExperimentMetrics;
  gates: GateResult;
  /** predictions.csv 路径；未落盘时为 "virtual" */
  predictionsFile: string;
  /** 与 predictionsFile 相同的路径（协调层使用） */
  predictionsFilePath: string;
  /** input.json 路径；未落盘时为 "virtual" */
  inputFilePath: string;
}

function clampPred(x: number): number {
  return Math.min(0.999, Math.max(0.001, x));
}

/**
 * 运行一个合成微型实验：生成样本 → 计算指标 → 门控判定 →（可选）落盘。
 * 全程使用单一确定性 PRNG，同 experimentId 两次运行结果一致。
 */
export async function runExperiment(
  experimentId: string,
  opts?: RunExperimentOptions,
): Promise<RunExperimentResult> {
  const cfg = loadConfig();
  validateExperimentId(experimentId);
  const seed = opts?.seed ?? hashString(experimentId);

  // signal 由 seed 派生；结合 ±0.15 均匀噪声，把小信号映射到稳定 AUC ~0.75-0.85
  const signal = 0.04 + (seed % 10) * 0.0035;

  const samples = opts?.samples ?? cfg.experimentSamples ?? 120;
  const iterations = opts?.iterations ?? cfg.bootstrapIterations ?? 1000;
  const aucMin = opts?.aucMin ?? 0.7;
  const ciLowerMin = opts?.ciLowerMin ?? 0.6;
  validateExperimentOptions({ seed, samples, iterations, aucMin, ciLowerMin });

  const rand = mulberry32(seed);
  const preds: number[] = [];
  const trues: number[] = [];
  for (let i = 0; i < samples; i++) {
    // 类别平衡约 45/55（正样本 45%）
    const label = rand() < 0.45 ? 1 : 0;
    const noise = rand() * 0.3 - 0.15;
    const dir = label === 1 ? 1 : -1;
    const pred = clampPred(0.5 + dir * signal + noise);
    preds.push(pred);
    trues.push(label);
  }

  const metrics = aggregateMetrics(preds, trues);
  metrics.ci95 = bootstrapCi(preds, trues, iterations);

  const reasons: string[] = [];
  if (metrics.auc < aucMin) {
    reasons.push(`auc=${metrics.auc.toFixed(4)} < ${aucMin}`);
  }
  if (metrics.ci95[0] < ciLowerMin) {
    reasons.push(`ci95下界=${metrics.ci95[0].toFixed(4)} < ${ciLowerMin}`);
  }
  const gates: GateResult = { pass: reasons.length === 0, reasons };

  let predictionsFile = "virtual";
  let inputFilePath = "virtual";
  if (opts?.store) {
    const dir = opts.store.experimentDir(experimentId);
    mkdirSync(dir, { recursive: true });
    const input: ExperimentInput = {
      id: experimentId,
      seed,
      samples,
      iterations,
      aucMin,
      ciLowerMin,
    };
    const inputPath = path.join(dir, "input.json");
    const csvPath = path.join(dir, "predictions.csv");
    const rows = ["sample_id,pred,true"];
    for (let i = 0; i < samples; i++) {
      rows.push(`${i},${preds[i].toFixed(6)},${trues[i]}`);
    }
    writeFileSync(inputPath, JSON.stringify(input, null, 2), "utf8");
    writeFileSync(csvPath, rows.join("\n") + "\n", "utf8");
    writeFileSync(
      path.join(dir, "metrics.json"),
      JSON.stringify({ id: experimentId, metrics, gates, input: "input.json", predictions: "predictions.csv" }, null, 2),
      "utf8",
    );
    predictionsFile = csvPath;
    inputFilePath = inputPath;
  }

  return { metrics, gates, predictionsFile, predictionsFilePath: predictionsFile, inputFilePath };
}

function validateExperimentId(experimentId: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(experimentId)) {
    throw new Error("experimentId 必须是 1-96 位字母、数字、点、下划线或短横线，且不能包含路径分隔符");
  }
}

function validateExperimentOptions(input: {
  seed: number;
  samples: number;
  iterations: number;
  aucMin: number;
  ciLowerMin: number;
}): void {
  if (!Number.isInteger(input.seed) || input.seed < 0 || input.seed > 0xffffffff) {
    throw new Error(`seed 必须是 0..4294967295 的整数（收到：${String(input.seed)}）`);
  }
  if (!Number.isInteger(input.samples) || input.samples < 2 || input.samples > 1_000_000) {
    throw new Error(`samples 必须是 2..1000000 的整数（收到：${String(input.samples)}）`);
  }
  if (!Number.isInteger(input.iterations) || input.iterations < 1 || input.iterations > 1_000_000) {
    throw new Error(`iterations 必须是 1..1000000 的整数（收到：${String(input.iterations)}）`);
  }
  for (const [name, value] of [["aucMin", input.aucMin], ["ciLowerMin", input.ciLowerMin]] as const) {
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new Error(`${name} 必须是 [0,1] 范围内的有限数字（收到：${String(value)}）`);
    }
  }
}

export default runExperiment;
