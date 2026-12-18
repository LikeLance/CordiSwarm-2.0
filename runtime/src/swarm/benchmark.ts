import path from "node:path";
import { loadConfig, type RuntimeConfig } from "../config.ts";
import { SwarmCoordinator } from "./coordinator.ts";
import { DeterministicBrain, type Brain } from "./brain.ts";
import { SwarmStore } from "./store.ts";
import { nowIso } from "../shared/ids.ts";
import type { TeamRunSummary } from "./types.ts";
import { writeJsonAtomic } from "../shared/json-store.ts";

/**
 * 工程化 benchmark：跑多个独立研究目标的蜂群闭环，聚合出可供论文引用的指标。
 *
 * 输出结构（BenchmarkReport）设计为「可复现 + 可审计」：
 * - 每轮：verdict / gate / goalMode / feedbackCount / 耗时 / 崩溃标记；
 * - 聚合：通过率、平均 AUC/Accuracy/F1、平均耗时、崩溃数、经验沉淀数。
 */

/** 单个研究目标的基准记录 */
export interface BenchRound {
  index: number;
  teamId: string;
  goal: string;
  verdict: "approved" | "invalidated";
  durationMs: number;
  auc?: number;
  accuracy?: number;
  f1?: number;
  gatesPass: boolean;
  goalModeKind?: string;
  alignmentStatus?: string;
  alignmentScore?: number;
  alignmentGaps?: number;
  feedbackCount: number;
  attempts: number;
  crashed: boolean;
  error?: string;
}

/** 聚合后的基准报告 */
export interface BenchmarkReport {
  generatedAt: string;
  rounds: number;
  approved: number;
  invalidated: number;
  approvedRate: number;
  crashes: number;
  avgAuc: number;
  avgAccuracy: number;
  avgF1: number;
  avgDurationMs: number;
  feedbackCountTotal: number;
  experienceCount: number;
  roundsDetail: BenchRound[];
}

export interface BenchmarkOptions {
  /** 轮数（缺省 5；CI 可用 3，论文用 30） */
  rounds?: number;
  /** 研究目标池（轮询取用） */
  goals?: string[];
  /** 隔离 store 目录（缺省用配置） */
  storeDir?: string;
  /** 注入自定义大脑（缺省 DeterministicBrain） */
  brain?: Brain;
  /** 注入自定义配置 */
  cfg?: RuntimeConfig;
  /** 报告输出路径；不传则不落盘 */
  out?: string;
}

/** 默认研究目标池（与合成实验解耦，仅用于判别闭环可运行性） */
export const DEFAULT_BENCH_GOALS = [
  "医学影像二分类统计报告验证",
  "自然语言情感分析统计方法评估",
  "蛋白质结构预测置信度校准",
  "时间序列异常检测基准验证",
  "多模态检索排序指标校准",
] as const;

/** 纯函数：把逐轮细节聚合成报告（便于单测） */
export function aggregateBenchmark(
  detail: BenchRound[],
  generatedAt: string,
  experienceCount: number,
): BenchmarkReport {
  const rounds = detail.length;
  const completed = detail.filter((r) => !r.crashed);
  const approved = completed.filter((r) => r.verdict === "approved").length;
  const invalidated = completed.filter((r) => r.verdict === "invalidated").length;
  const crashes = detail.filter((r) => r.crashed).length;
  const approvedRate = completed.length > 0 ? approved / completed.length : 0;
  const avg = (key: "auc" | "accuracy" | "f1"): number => {
    const vals = completed
      .map((r) => r[key])
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    return vals.length > 0 ? Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(4)) : 0;
  };
  const avgDurationMs =
    completed.length > 0
      ? Math.round(completed.reduce((a, r) => a + r.durationMs, 0) / completed.length)
      : 0;
  const feedbackCountTotal = completed.reduce((a, r) => a + r.feedbackCount, 0);

  return {
    generatedAt,
    rounds,
    approved,
    invalidated,
    approvedRate: Number(approvedRate.toFixed(4)),
    crashes,
    avgAuc: avg("auc"),
    avgAccuracy: avg("accuracy"),
    avgF1: avg("f1"),
    avgDurationMs,
    feedbackCountTotal,
    experienceCount,
    roundsDetail: detail,
  };
}

/** 运行 benchmark：连续跑 rounds 个独立目标，返回聚合报告 */
export async function runBenchmark(
  opts: BenchmarkOptions = {},
): Promise<BenchmarkReport> {
  const rounds = opts.rounds ?? 5;
  const goals = opts.goals ?? [...DEFAULT_BENCH_GOALS];
  const cfg = opts.cfg ?? loadConfig();
  const store = opts.storeDir ? new SwarmStore(opts.storeDir) : new SwarmStore(cfg.storeDir);
  const coordinator = new SwarmCoordinator({
    cfg,
    store,
    brain: opts.brain ?? new DeterministicBrain(),
  });

  const detail: BenchRound[] = [];
  for (let i = 0; i < rounds; i++) {
    const goal = goals[i % goals.length];
    const start = Date.now();
    try {
      const { team } = await coordinator.createTeam(goal);
      const s: TeamRunSummary = await coordinator.dispatch(team.id);
      detail.push({
        index: i,
        teamId: team.id,
        goal,
        verdict: s.verdict,
        durationMs: Date.now() - start,
        auc: s.experiment?.metrics.auc,
        accuracy: s.experiment?.metrics.accuracy,
        f1: s.experiment?.metrics.f1,
        gatesPass: s.experiment?.gates.pass ?? false,
        goalModeKind: s.goalMode?.kind,
        alignmentStatus: s.alignment?.status,
        alignmentScore: s.alignment?.score,
        alignmentGaps: s.alignment?.openGaps.length,
        feedbackCount: s.feedbackCount ?? 0,
        attempts: s.attempts.length,
        crashed: false,
      });
    } catch (err) {
      detail.push({
        index: i,
        teamId: "",
        goal,
        verdict: "invalidated",
        durationMs: Date.now() - start,
        gatesPass: false,
        feedbackCount: 0,
        attempts: 0,
        crashed: true,
        error: String(err),
      });
    }
  }

  const experiences = await coordinator.experiences();
  const report = aggregateBenchmark(detail, nowIso(), experiences.length);

  if (opts.out) {
    writeJsonAtomic(opts.out, report);
  }
  return report;
}

export default runBenchmark;
