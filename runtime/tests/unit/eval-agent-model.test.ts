/** EvaluableAgent 建模 / 候选覆盖 / digest 确定性单测（u-e31 W01）+ 确定性执行器补测（u-e31 W04）。 */

import { describe, expect, it } from "vitest";
import { BUILTIN_PROFILES } from "../../src/distributed/profiles.ts";
import { auditForbidden } from "../../src/distributed/determinism.ts";
import {
  EVAL_SEED,
  EVAL_TUNABLE_REFS,
  agentDigest,
  buildEvaluableAgents,
  clampTunable,
  defaultTunables,
  tunableRef,
  tunableValue,
  withTunableValues,
} from "../../src/distributed/evaluation/agent-model.ts";
import type { AgentLayerKind, ComponentTunable, EvaluableAgent } from "../../src/distributed/evaluation/agent-model.ts";
import { EVAL_CASE_LIBRARY, seededCases, casesForScenario } from "../../src/distributed/evaluation/eval-case.ts";
import type { EvalCase } from "../../src/distributed/evaluation/eval-case.ts";
import { runAgentCase } from "../../src/distributed/evaluation/executor.ts";
import { AnomalyDetector } from "../../src/distributed/diagnostics/anomaly.ts";
import { LinkTracer } from "../../src/distributed/diagnostics/link-tracer.ts";
import { RootCauseClassifier, DEFAULT_RULES } from "../../src/distributed/diagnostics/classifier.ts";
import type { TraceSpan } from "../../src/distributed/diagnostics/trace.ts";

const SEED = EVAL_SEED;
const LAYERS: readonly AgentLayerKind[] = ["orchestration", "prompt", "context", "tools", "skill"];

describe("EvaluableAgent 候选工厂（u-e31 W01）", () => {
  it("≥5 候选；id 形如 evalagent:<scenario>:<i>；场景覆盖 swarm-closed-loop 与 pipeline-inference", () => {
    const agents = buildEvaluableAgents(SEED);
    expect(agents.length).toBeGreaterThanOrEqual(5);
    for (const a of agents) {
      expect(a.id, `候选 ${a.id} id 命名`).toMatch(/^evalagent:(swarm-closed-loop|pipeline-inference):\d+$/);
      expect(a.label.length).toBeGreaterThan(0);
      expect(["model-a", "model-b"]).toContain(a.modelTier);
      expect(["framework-x", "framework-y"]).toContain(a.frameworkTier);
    }
    const scenarios = new Set(agents.map((a) => a.id.split(":")[1]));
    expect(scenarios.has("swarm-closed-loop")).toBe(true);
    expect(scenarios.has("pipeline-inference")).toBe(true);
  });

  it("场景 A 三角色（探索者/执行者/验证者）；场景 B 流水线角色（执行者/聚合者/协调者）；baseProfile 全部源自 BUILTIN_PROFILES", () => {
    const agents = buildEvaluableAgents(SEED);
    const sceneA = agents.filter((a) => a.id.startsWith("evalagent:swarm-closed-loop:"));
    const sceneB = agents.filter((a) => a.id.startsWith("evalagent:pipeline-inference:"));
    expect(sceneA.length).toBeGreaterThanOrEqual(3);
    expect(sceneB.length).toBeGreaterThanOrEqual(2);
    expect(sceneA.map((a) => a.persona)).toEqual(expect.arrayContaining(["探索者", "执行者", "验证者"]));
    expect(sceneB.map((a) => a.persona)).toEqual(expect.arrayContaining(["聚合者", "协调者"]));
    const profileIds = BUILTIN_PROFILES.map((p) => p.id);
    for (const a of agents) {
      expect(a.baseProfile).not.toBeNull();
      expect(profileIds, `候选 ${a.id} 的 baseProfile 须来自 BUILTIN_PROFILES`).toContain(a.baseProfile?.id);
      expect(a.persona).toBe(a.baseProfile?.persona);
      expect(a.tools).toEqual(a.baseProfile?.tools);
    }
    // 人设类别覆盖 ≥3 类、工具集互异
    const personas = new Set(agents.map((a) => a.persona));
    const toolsets = new Set(agents.map((a) => a.tools.join("\u0000")));
    expect(personas.size).toBeGreaterThanOrEqual(3);
    expect(toolsets.size).toBe(agents.length);
  });

  it("每候选 tunables 覆盖 ≥3 层（实际全 5 层）；ref 均在 EVAL_TUNABLE_REFS 词汇表；取值与 bounds 合法", () => {
    const agents = buildEvaluableAgents(SEED);
    for (const a of agents) {
      const layers = new Set(a.tunables.map((t) => t.layer));
      expect(layers.size, `候选 ${a.id} 分层覆盖`).toBeGreaterThanOrEqual(3);
      for (const t of a.tunables) {
        expect(t.ref).toBe(`${t.layer}:${t.ref.split(":")[1]}`);
        expect(EVAL_TUNABLE_REFS, `候选 ${a.id} tunable ${t.ref}`).toContain(t.ref);
        expect(t.value).toBeGreaterThanOrEqual(t.bounds[0]);
        expect(t.value).toBeLessThanOrEqual(t.bounds[1]);
        expect(t.bounds[0]).toBeCloseTo(0.1, 6);
        expect(t.bounds[1]).toBeCloseTo(1.0, 6);
        expect(t.label.length).toBeGreaterThan(0);
      }
      expect(new Set(a.tunables.map((t) => t.ref)).size).toBe(a.tunables.length); // ref 不重复
    }
  });

  it("2×2 档位组合在候选池内全部覆盖（参考组 model-a×framework-x 亦在池内）", () => {
    const agents = buildEvaluableAgents(SEED);
    const combos = new Set(agents.map((a) => `${a.modelTier}|${a.frameworkTier}`));
    expect(combos.has("model-a|framework-x")).toBe(true);
    expect(combos.has("model-a|framework-y")).toBe(true);
    expect(combos.has("model-b|framework-x")).toBe(true);
    expect(combos.has("model-b|framework-y")).toBe(true);
  });

  it("分歧位候选存在：至少一个候选声明特征全面但 context:window < 0.5（Spearman∈[0.8,1) 的分歧位设计）", () => {
    const agents = buildEvaluableAgents(SEED);
    const weak = agents.find((a) => tunableValue(a, "context") < 0.5);
    expect(weak, "应存在上下文弱的分歧位候选").toBeDefined();
    expect(weak?.id).toBe("evalagent:pipeline-inference:2");
  });

  it("冷启动默认 0.5（决策 1）；withTunableValues 提档后不污染原对象", () => {
    const agents = buildEvaluableAgents(SEED);
    const c0 = agents[0];
    for (const l of LAYERS) {
      expect(tunableValue(c0, l)).toBeCloseTo(0.5, 6);
    }
    const boosted = withTunableValues(c0, { "skill:recipe-weights": 1.0 });
    expect(tunableValue(boosted, "skill")).toBeCloseTo(1.0, 6);
    expect(tunableValue(c0, "skill"), "原对象不受提档影响").toBeCloseTo(0.5, 6);
  });

  it("defaultTunables 越界钳制到 [0.1, 1.0]", () => {
    const ts: ComponentTunable[] = defaultTunables({ "context:window": -5, "skill:recipe-weights": 99, "tools:param-order": 0.5 });
    const byRef = new Map(ts.map((t) => [t.ref, t.value]));
    expect(byRef.get("context:window")).toBeCloseTo(0.1, 6);
    expect(byRef.get("skill:recipe-weights")).toBeCloseTo(1.0, 6);
    expect(byRef.get("tools:param-order")).toBeCloseTo(0.5, 6);
    expect(clampTunable(0.3)).toBeCloseTo(0.3, 6);
    expect(clampTunable(Number.NaN)).toBeCloseTo(0.5, 6);
  });

  it("agentDigest 同输入两次相同；克隆 agent digest 一致；不同候选 digest 互异", () => {
    const agents = buildEvaluableAgents(SEED);
    for (const a of agents) {
      expect(agentDigest(a)).toBe(agentDigest(a));
      expect(agentDigest(a)).toBe(agentDigest({ ...a }));
    }
    const digests = new Set(agents.map((a) => agentDigest(a)));
    expect(digests.size).toBe(agents.length);
  });

  it("同 seed 两次建模逐字段一致（含 tunables 顺序与数值）", () => {
    const a = buildEvaluableAgents(SEED);
    const b = buildEvaluableAgents(SEED);
    expect(a).toEqual(b);
    expect(a.map((x) => agentDigest(x))).toEqual(b.map((x) => agentDigest(x)));
  });

  it("seed 非法时抛错；不同 seed 也返回同一确定性参考集（候选池不随 seed 漂移）", () => {
    expect(() => buildEvaluableAgents(-1)).toThrow();
    expect(() => buildEvaluableAgents(1.5)).toThrow();
    expect(buildEvaluableAgents(1)).toEqual(buildEvaluableAgents(2));
    expect(buildEvaluableAgents(1).map((a) => a.id)).toEqual(buildEvaluableAgents(EVAL_SEED).map((a) => a.id));
  });

  it("确定性纪律：建模与 digest 全程不触碰真实时钟 / 全局随机源", () => {
    const audit = auditForbidden(() => {
      const agents = buildEvaluableAgents(SEED);
      for (const a of agents) agentDigest(a);
      tunableRef("skill");
      defaultTunables({});
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// u-e31 W04：确定性执行器 runAgentCase 补测（执行契约 + 缺陷签名发射）
// ────────────────────────────────────────────────────────────────────────────

/** 场景 → 参考 agent（model-a × framework-x；行为/归因口径的标准参照） */
function referenceAgent(agents: EvaluableAgent[], scenario: "swarm-closed-loop" | "pipeline-inference"): EvaluableAgent {
  const a = agents.find((x) => x.id.startsWith(`evalagent:${scenario}:`) && x.modelTier === "model-a" && x.frameworkTier === "framework-x");
  if (a === undefined) throw new Error(`场景 ${scenario} 缺少 model-a×framework-x 参考候选`);
  return a;
}

/** 复用既有 AnomalyDetector + LinkTracer + RootCauseClassifier（DEFAULT_RULES）对轨迹分类 */
function classifyRoot(spans: TraceSpan[]): string {
  const detector = new AnomalyDetector({ seed: SEED });
  const report = detector.detect(spans);
  const links = new LinkTracer().trace(spans, report.anomalies);
  const classifier = new RootCauseClassifier({ rules: [...DEFAULT_RULES], seed: SEED });
  const classified = classifier.classify(spans, report.anomalies, links);
  return classified.causes[0]?.type ?? "unknown";
}

describe("runAgentCase 确定性执行器（u-e31 W04）", () => {
  const agents = buildEvaluableAgents(SEED);

  it("同 (agent, case, variantSeed) 两次执行 traceDigest 相同、answers 一致；全库抽查", () => {
    for (const c of EVAL_CASE_LIBRARY) {
      const agent = referenceAgent(agents, c.scenario);
      const r1 = runAgentCase(agent, c, { variantSeed: 7 });
      const r2 = runAgentCase(agent, c, { variantSeed: 7 });
      expect(r1.traceDigest, `用例 ${c.id} digest 复现`).toBe(r2.traceDigest);
      expect(r1.answers, `用例 ${c.id} answers 复现`).toEqual(r2.answers);
      expect(r1.spans.length, `用例 ${c.id} span 数`).toBe(r2.spans.length);
    }
  });

  it("不同 variantSeed → digest 不同（变体派生）；同一 variant 两次一致", () => {
    const c = EVAL_CASE_LIBRARY[0];
    const agent = referenceAgent(agents, c.scenario);
    const ra = runAgentCase(agent, c, { variantSeed: 1 });
    const rb = runAgentCase(agent, c, { variantSeed: 2 });
    expect(ra.traceDigest).not.toBe(rb.traceDigest);
    expect(ra.traceId).not.toBe(rb.traceId);
  });

  it("clean 用例（model-a×framework-x）全查询命中：matched=total、fatalError=false、valueEarned>0", () => {
    const clean = EVAL_CASE_LIBRARY.filter((c) => c.kind === "clean");
    expect(clean.length).toBeGreaterThanOrEqual(4);
    for (const c of clean) {
      const agent = referenceAgent(agents, c.scenario);
      const r = runAgentCase(agent, c, { variantSeed: SEED });
      expect(r.matchedQueries, `用例 ${c.id} 全命中`).toBe(r.totalQueries);
      expect(r.fatalError, `用例 ${c.id} 无致命错误`).toBe(false);
      expect(r.stepsUsed, `用例 ${c.id} 步数`).toBeLessThanOrEqual(r.stepBudget);
      expect(r.valueEarned, `用例 ${c.id} 有业务价值`).toBeGreaterThan(0);
      expect(r.costUnits).toBeGreaterThan(0);
      expect(r.costBudget).toBeGreaterThan(r.costUnits); // 成功运行 cost 低于预算
    }
  });

  it("defective/adversarial 用例（参考 agent）正确计数：fatal 随根因类型、cost/value 口径确定", () => {
    for (const c of seededCases()) {
      const agent = referenceAgent(agents, c.scenario);
      const r = runAgentCase(agent, c, { variantSeed: SEED });
      expect(r.matchedQueries, `用例 ${c.id} 缺陷层查询失败`).toBeLessThan(r.totalQueries);
      // 首个查询为缺陷档（需 ≥0.75），参考 agent 冷启动 0.5 必失败 → 答案非 oracle
      expect(r.answers[c.task.queries[0].id]).not.toBe(c.task.queries[0].answerHash);
      expect(r.costUnits, `用例 ${c.id} 有成本`).toBeGreaterThan(0);
      // 每个 seeded 用例都含一条可达成查询（落库/日志），仍有部分业务价值
      expect(r.valueEarned, `用例 ${c.id} 有残余价值`).toBeGreaterThan(0);
      expect(r.valueEarned, `用例 ${c.id} 价值未超总预算`).toBeLessThan(c.task.queries.reduce((s, q) => s + q.valueUnit, 0));
      if (c.groundTruth.rootType !== "model-hallucination") {
        expect(r.fatalError, `用例 ${c.id}（${c.groundTruth.rootType}）为致命缺陷`).toBe(true);
      } else {
        expect(r.fatalError, `用例 ${c.id}（model-hallucination）为漂移而非致命`).toBe(false);
      }
    }
  });

  it("确定性纪律：执行器全程不触碰真实时钟 / 全局随机源", () => {
    const audit = auditForbidden(() => {
      for (const c of EVAL_CASE_LIBRARY) {
        const agent = referenceAgent(agents, c.scenario);
        runAgentCase(agent, c, { variantSeed: 3 });
      }
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });

  it("非法 variantSeed 抛错", () => {
    const agent = referenceAgent(agents, "swarm-closed-loop");
    const c = casesForScenario("swarm-closed-loop")[0];
    expect(() => runAgentCase(agent, c, { variantSeed: -1 })).toThrow();
    expect(() => runAgentCase(agent, c, { variantSeed: 1.5 })).toThrow();
  });

  it("缺陷签名发射：seeded 用例轨迹经既有 AnomalyDetector+Classifier 结论 == groundTruth.rootType（W04 执行契约验证）", () => {
    const classified = new Set<string>();
    for (const c of seededCases()) {
      const agent = referenceAgent(agents, c.scenario);
      const r = runAgentCase(agent, c, { variantSeed: SEED });
      const got = classifyRoot(r.spans);
      classified.add(got);
      expect(got, `用例 ${c.id} 期望 rootType=${c.groundTruth.rootType}`).toBe(c.groundTruth.rootType);
    }
    // 根因域覆盖达到设计口径：skill-logic/context-loss/tool-call/model-hallucination/external-dep 均出现
    for (const expectType of ["skill-logic", "context-loss", "tool-call", "model-hallucination", "external-dep"]) {
      expect(classified.has(expectType), `分类结论覆盖 ${expectType}`).toBe(true);
    }
  });
});
