/** 分层诊断管线（u-e30 V12）：DiagPipeline + runMatrix + runDiagnostics。
 *
 * - `run`：检测 → 追踪 → 经验先验 → 分类 → 组装 DiagnosticReport（七指标落位）；
 * - `runMatrix`：全库 × variants 次诊断的矩阵执行器（audit diag-metrics 数据源）；
 * - `runDiagnostics`：顶层入口——冷启动矩阵 + 自进化闭环 + 进化后矩阵，落盘
 *   `runtime/reports/diagnostics-report.json`（snake_case）与轨迹 JSONL。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import path from "node:path";
import { loadConfig } from "../../config.ts";
import { writeJsonAtomic } from "../../shared/json-store.ts";
import { deriveSeed } from "../determinism.ts";
import { AnomalyDetector } from "./anomaly.ts";
import type { AnomalyDetector as AnomalyDetectorType } from "./anomaly.ts";
import { DEFAULT_RULES, RootCauseClassifier } from "./classifier.ts";
import type { RootCauseClassifier as ClassifierType } from "./classifier.ts";
import type { RootCauseType } from "./classifier.ts";
import { computeTraceSignature, DiagnosisExperienceStore } from "./experience.ts";
import type { DiagnosisExperience } from "./experience.ts";
import { DiagnosisEvolver, EVOLVER_DEFAULTS } from "./evolver.ts";
import type { EvolverStrategy } from "./evolver.ts";
import { DIAG_FAULT_LIBRARY, normalTraceBuilder } from "./fault-library.ts";
import type { DiagFaultSpec, TraceFixture } from "./fault-library.ts";
import { LinkTracer } from "./link-tracer.ts";
import type { LinkTracer as LinkTracerType } from "./link-tracer.ts";
import {
  computeAttributionAccuracy,
  computeManualEffort,
  deterministicGeneratedAt,
} from "./report.ts";
import type { DiagnosticReport, DiagnosticsReport } from "./report.ts";
import { toDiagnosticsReportJson } from "./report.ts";
import { traceDigest } from "./trace.ts";

/** 矩阵默认种子（确定性，可被 opts.seeds 覆盖） */
export const DIAG_SEED = 20260930;

/** DiagPipeline 构造参数 */
export interface DiagPipelineOptions {
  detector: AnomalyDetectorType;
  tracer: LinkTracerType;
  classifier: ClassifierType;
  store: DiagnosisExperienceStore;
  seed: number;
}

/** 诊断管线（检测→追踪→检索→分类→报告） */
export class DiagPipeline {
  private readonly detector: AnomalyDetectorType;
  private readonly tracer: LinkTracerType;
  private readonly classifier: ClassifierType;
  private readonly store: DiagnosisExperienceStore;
  private readonly seed: number;

  constructor(opts: DiagPipelineOptions) {
    if (opts === undefined || opts === null || typeof opts !== "object") {
      throw new Error("DiagPipeline 需要 opts 形如 DiagPipelineOptions");
    }
    if (!Number.isInteger(opts.seed) || opts.seed < 0) {
      throw new Error(`DiagPipeline 需要 seed 形如非负整数（收到：${String(opts.seed)}）`);
    }
    this.detector = opts.detector;
    this.tracer = opts.tracer;
    this.classifier = opts.classifier;
    this.store = opts.store;
    this.seed = opts.seed;
  }

  /** 单次诊断：检测 → 追踪 → 经验先验 → 分类 → 组装报告（确定性） */
  run(fixture: TraceFixture, strategy: EvolverStrategy): DiagnosticReport {
    if (fixture === undefined || fixture === null || !Array.isArray(fixture.spans)) {
      throw new Error("DiagPipeline.run 需要 fixture 形如 TraceFixture（spans 非空）");
    }
    if (strategy === undefined || strategy === null || typeof strategy !== "object") {
      throw new Error("DiagPipeline.run 需要 strategy 形如 EvolverStrategy");
    }
    const det = this.detector.detect(fixture.spans, fixture.groundTruth.failedSpans);
    const links = this.tracer.trace(fixture.spans, det.anomalies);
    const retrieved = this.retrieveExperiences(fixture, strategy);
    const priors = this.priorsFrom(retrieved);
    // 分类器按策略权重构造（自进化权重生效；冷启动 = DEFAULT_RULES 权重）
    const clf = new RootCauseClassifier({
      rules: DEFAULT_RULES.map((r) => ({ ...r, weight: strategy.ruleWeights[r.name] ?? r.weight })),
      seed: this.seed,
    });
    const clfReport = clf.classify(fixture.spans, det.anomalies, links, priors, fixture.groundTruth.rootType);

    const top = clfReport.causes[0];
    const matchedRules = new Set<string>();
    for (const c of clfReport.causes) for (const m of c.matchedRules) matchedRules.add(m);
    const missed = det.totalCount - det.hitCount;
    const lowConfidence = top !== undefined && top.score < strategy.confidenceThreshold ? 1 : 0;
    const manualEffort = computeManualEffort({
      spanCount: fixture.spans.length,
      anomalyCount: det.anomalies.length,
      missedCount: missed,
      lowConfidenceRootCauses: lowConfidence,
    });
    const topPattern = this.topPattern(det.anomalies.map((a) => a.pattern));

    return {
      reportId: `diag:${fixture.traceId}`,
      traceId: fixture.traceId,
      scenario: fixture.scenario as DiagnosticReport["scenario"],
      faultId: fixture.groundTruth.faultId,
      groundTruthType: fixture.groundTruth.rootType,
      phenomenon: {
        failedNodes: det.failedNodes,
        failedSpans: det.anomalies.map((a) => a.spanId),
        anomalyPatterns: [...new Set(det.anomalies.map((a) => a.pattern))].sort(),
        symptom: `failed=${det.totalCount} 模式=${topPattern} 结论=${top?.type ?? "unknown"}`,
      },
      rootCauses: clfReport.causes,
      rootCauseType: top?.type ?? "unknown",
      impactScope: {
        impactedNodes: links.impactedNodes,
        impactedSpans: links.impactedSpans,
        impactedTasks: links.impactedTasks,
      },
      evidence: {
        anomalyScores: det.anomalies,
        links: links.links,
        matchedRules: [...matchedRules].sort(),
        retrievedExperiences: retrieved.map((e) => ({ expId: e.id, score: e.score })),
      },
      confidence: top?.score ?? 0,
      accuracy: { detectionAccuracy: det.detectionAccuracy, attributionAccuracy: clfReport.attributionAccuracy },
      evolution: { rounds: strategy.rounds, improvePct: 0, cv: 0, noRegression: true },
      manualEffort,
      traceDigest: traceDigest(fixture.spans),
      spans: fixture.spans,
    };
  }

  /** 矩阵执行器：全库 × variants 次诊断（默认 variants = CV 口径 5 次），汇总七指标 */
  runMatrix(opts: { strategy: EvolverStrategy; library?: DiagFaultSpec[]; variants?: number }): DiagnosticsReport {
    if (opts === undefined || opts === null || typeof opts !== "object") {
      throw new Error("DiagPipeline.runMatrix 需要 opts 形如 { strategy, library?, variants? }");
    }
    const strategy = opts.strategy;
    const library = opts.library ?? [...DIAG_FAULT_LIBRARY];
    const variants = opts.variants ?? EVOLVER_DEFAULTS.variants;
    if (!Number.isInteger(variants) || variants <= 0) {
      throw new Error(`DiagPipeline.runMatrix 需要 variants 形如正整数（收到：${String(variants)}）`);
    }
    if (!Array.isArray(library) || library.length === 0) {
      throw new Error("DiagPipeline.runMatrix 需要 library 形如非空 DiagFaultSpec[]");
    }

    const cases: DiagnosticReport[] = [];
    for (const fault of library) {
      for (let vi = 0; vi < variants; vi++) {
        const variantSeed = deriveSeed(this.seed, `diag:${fault.id}:${vi}`);
        const fixture = fault.inject(normalTraceBuilder(fault, this.seed), { seed: this.seed, variantSeed });
        cases.push(this.run(fixture, strategy));
      }
    }
    const total = cases.length;
    const passed = cases.filter((c) => c.accuracy.attributionAccuracy === 1).length;
    const detectionAccuracy = cases.reduce((s, c) => s + c.accuracy.detectionAccuracy, 0) / total;
    const attributionAccuracy = computeAttributionAccuracy(cases.map((c) => c.accuracy.attributionAccuracy === 1));
    const coveredTypes = [...new Set(this.libraryRootTypes(library))].sort();
    const manualSum = cases.reduce(
      (acc, c) => ({
        baseline: acc.baseline + c.manualEffort.baselineManualSteps,
        manual: acc.manual + c.manualEffort.manualSteps,
      }),
      { baseline: 0, manual: 0 },
    );
    const reductionPct = manualSum.baseline > 0 ? 1 - manualSum.manual / manualSum.baseline : 0;

    return {
      generatedAt: deterministicGeneratedAt(this.seed, `matrix:${library.map((l) => l.scenario).join("+")}`),
      scenario: [...new Set(library.map((l) => l.scenario))].join("+") as string,
      total,
      passed,
      coldStart: { detectionAccuracy, attributionAccuracy },
      evolved: { detectionAccuracy, attributionAccuracy },
      coveredTypes,
      evolution: { rounds: strategy.rounds, improvePct: 0, cv: 0, noRegression: true },
      manualEffort: {
        baselineManualSteps: manualSum.baseline,
        manualSteps: manualSum.manual,
        reductionPct,
      },
      cases,
    };
  }

  /** 种子（确定性约定位） */
  seedValue(): number {
    return this.seed;
  }

  /** 检索可信经验（correct only，topK 由策略控制） */
  private retrieveExperiences(fixture: TraceFixture, strategy: EvolverStrategy): DiagnosisExperience[] {
    if (strategy.topK <= 0) return [];
    return this.store
      .retrieve(
        { signature: computeTraceSignature(fixture.spans), faultId: fixture.groundTruth.faultId },
        strategy.topK,
      )
      .filter((e) => e.outcome === "correct");
  }

  /** 经验先验：同类型合并为一条，权重 = priorWeight */
  private priorsFrom(exps: DiagnosisExperience[]): Array<{ type: RootCauseType; weight: number }> {
    const priors: Array<{ type: RootCauseType; weight: number }> = [];
    const seen = new Set<string>();
    for (const e of exps) {
      if (seen.has(e.rootCauseType)) continue;
      seen.add(e.rootCauseType);
      priors.push({ type: e.rootCauseType, weight: EVOLVER_DEFAULTS.priorWeight });
    }
    return priors;
  }

  /** 频率最高异常模式（确定性 tie-break：AnomalyPattern 字典序） */
  private topPattern(patterns: string[]): string {
    const freq = new Map<string, number>();
    for (const p of patterns) freq.set(p, (freq.get(p) ?? 0) + 1);
    let best = "";
    let bestCount = -1;
    for (const [p, c] of [...freq.entries()].sort()) {
      if (c > bestCount) {
        best = p;
        bestCount = c;
      }
    }
    return best;
  }

  /** 库中覆盖的根因类型（unknown 不入覆盖计数） */
  private libraryRootTypes(library: DiagFaultSpec[]): RootCauseType[] {
    return library.map((l) => l.rootType).filter((t): t is Exclude<RootCauseType, "unknown"> => t !== "unknown");
  }
}

/** 全库 fixtureFactory（与 evolver/pipeline 同口径） */
export function diagFixtureFactory(seed: number): (fault: DiagFaultSpec, variantSeed: number) => TraceFixture {
  return (fault, variantSeed) =>
    fault.inject(normalTraceBuilder(fault, seed), { seed, variantSeed });
}

/**
 * 顶层诊断运行：冷启动矩阵 → 自进化闭环 → 进化后矩阵 → 落盘 diagnostics-report.json。
 * 返回矩阵报告（camelCase 内存形态）；同时写入 `runtime/reports/diagnostics-report.json`
 * （snake_case，audit diag-metrics 数据源）。
 */
export function runDiagnostics(opts?: { seeds?: number[]; rounds?: number; outDir?: string }): DiagnosticsReport {
  const seed = opts?.seeds?.[0] ?? DIAG_SEED;
  const rounds = opts?.rounds;
  if (!Number.isInteger(seed) || seed < 0) {
    throw new Error(`runDiagnostics 需要 seed 形如非负整数（收到：${String(seed)}）`);
  }
  if (rounds !== undefined && (!Number.isInteger(rounds) || rounds <= 0)) {
    throw new Error(`runDiagnostics 需要 rounds 形如正整数（收到：${String(rounds)}）`);
  }

  const store = new DiagnosisExperienceStore();
  const detector = new AnomalyDetector({ seed });
  const tracer = new LinkTracer();
  const classifier = new RootCauseClassifier({ rules: [...DEFAULT_RULES], seed });
  const pipeline = new DiagPipeline({ detector, tracer, classifier, store, seed });
  const evolver = new DiagnosisEvolver({ store, library: [...DIAG_FAULT_LIBRARY], seed, maxRounds: rounds });
  const factory = diagFixtureFactory(seed);

  // 冷启动矩阵（store 空、topK=0，无经验先验）
  const coldReport = pipeline.runMatrix({ strategy: evolver.coldStart() });
  // 自进化闭环（沉淀经验 + 权重自优化）
  const { series, outcome } = evolver.run(factory, rounds);
  // 进化后矩阵（最终策略 + 经验先验）
  const finalStrategy = series[series.length - 1];
  const evolvedReport = pipeline.runMatrix({ strategy: finalStrategy });

  const scenario = "swarm-closed-loop+pipeline-inference";
  const report: DiagnosticsReport = {
    generatedAt: deterministicGeneratedAt(seed, scenario),
    scenario,
    total: evolvedReport.total,
    passed: evolvedReport.passed,
    coldStart: coldReport.coldStart,
    evolved: evolvedReport.evolved,
    coveredTypes: coldReport.coveredTypes,
    evolution: {
      rounds: outcome.rounds,
      improvePct: outcome.improvePct,
      cv: outcome.cv,
      noRegression: outcome.noRegression,
    },
    manualEffort: evolvedReport.manualEffort,
    cases: evolvedReport.cases,
  };

  const outDir = opts?.outDir ?? path.join(loadConfig().repoRoot, "runtime", "reports");
  writeJsonAtomic(path.join(outDir, "diagnostics-report.json"), toDiagnosticsReportJson(report));
  return report;
}
