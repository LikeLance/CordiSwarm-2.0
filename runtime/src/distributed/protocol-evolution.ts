/** u-j14 自演进智能体通信协议实验。
 *
 * 目标：在同一套确定性场景中比较静态协议与自演进协议的消息体积、语义准确度、
 * 端到端延迟、通信-计算并行度，并输出结构化 schema 与演进轨迹。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../config.ts";
import { canonicalJson, fnv1aHex, subRng } from "./determinism.ts";

export type ProtocolAgentRole = "planner" | "executor" | "critic";
export type ProtocolEncoding = "text" | "structured" | "latent";
export type ProtocolMode = "request-response" | "publish-subscribe" | "stream";
export type ProtocolSemantic =
  | "sequential-planning"
  | "parallel-build"
  | "streaming-review";

export interface ProtocolAgent {
  id: string;
  role: ProtocolAgentRole;
  framework: string;
  nativeEncodings: ProtocolEncoding[];
  nativeModes: ProtocolMode[];
}

export interface ProtocolNetwork {
  rttSteps: number;
  bandwidthBytesPerStep: number;
  lossRate: number;
  jitterSteps: number;
}

export interface ProtocolScenario {
  id: string;
  title: string;
  semantic: ProtocolSemantic;
  agents: ProtocolAgentRole[];
  payloadTokens: number;
  structuredFields: string[];
  latentDims: number;
  urgency: number;
  dependencyUrgency: number;
  computeCostSteps: number;
  computeParallelism: number;
  network: ProtocolNetwork;
  misunderstanding: {
    ambiguity: number;
    missingField: number;
    latentDrift: number;
  };
}

export interface ProtocolStrategy {
  encoding: ProtocolEncoding;
  mode: ProtocolMode;
  priority: number;
  concurrency: number;
  schemaRichness: number;
}

export interface ScenarioMetric {
  scenarioId: string;
  encoding: ProtocolEncoding;
  mode: ProtocolMode;
  priority: number;
  concurrency: number;
  messageBytes: number;
  semanticAccuracy: number;
  endToEndLatency: number;
  commComputeParallelism: number;
  compatibility: Array<{
    agentId: string;
    role: ProtocolAgentRole;
    framework: string;
    native: boolean;
  }>;
  misunderstandings: string[];
}

export interface AggregateMetric {
  messageBytes: number;
  semanticAccuracy: number;
  endToEndLatency: number;
  commComputeParallelism: number;
}

export interface ProtocolEvolutionRound {
  round: number;
  metrics: ScenarioMetric[];
  aggregate: AggregateMetric;
  decisions: Array<{
    scenarioId: string;
    encoding: ProtocolEncoding;
    mode: ProtocolMode;
    priority: number;
    concurrency: number;
    basis: string[];
  }>;
}

export interface ProtocolEvolutionReportJson {
  scenario: "u-j14-protocol-evolution";
  generated_at: string;
  config: {
    seed: number;
    rounds: number;
    agent_count: number;
    scenario_count: number;
    run_command: string;
  };
  heterogeneous_agents: Array<{
    role: ProtocolAgentRole;
    framework: string;
    encodings: ProtocolEncoding[];
    modes: ProtocolMode[];
  }>;
  schemas: {
    protocol_envelope_v1: Record<string, string>;
    task_payload_v1: Record<string, string>;
    evolution_record_v1: Record<string, string>;
  };
  before: AggregateMetric;
  after: AggregateMetric;
  comparison: {
    message_compression_rate: number;
    semantic_accuracy_delta: number;
    latency_reduction_rate: number;
    parallelism_delta: number;
  };
  scenarios: ScenarioMetric[];
  evolution_trajectory: ProtocolEvolutionRound[];
}

export interface RunProtocolEvolutionOptions {
  seed?: number;
  rounds?: number;
  outDir?: string;
  scenarios?: ProtocolScenario[];
}

export const PROTOCOL_RUN_SEED = 20261114;

const DEFAULT_ROUNDS = 4;

export function buildProtocolAgents(): ProtocolAgent[] {
  return [
    {
      id: "agent:planner:cordis",
      role: "planner",
      framework: "CordisPlanner",
      nativeEncodings: ["text", "structured"],
      nativeModes: ["request-response", "stream"],
    },
    {
      id: "agent:executor:langchain",
      role: "executor",
      framework: "LangChainExecutor",
      nativeEncodings: ["structured", "latent"],
      nativeModes: ["request-response", "publish-subscribe", "stream"],
    },
    {
      id: "agent:critic:autogen",
      role: "critic",
      framework: "AutoGenCritic",
      nativeEncodings: ["text", "structured", "latent"],
      nativeModes: ["request-response", "publish-subscribe", "stream"],
    },
  ];
}

export function buildProtocolScenarios(): ProtocolScenario[] {
  return [
    {
      id: "scenario:research-plan",
      title: "科研方案拆解",
      semantic: "sequential-planning",
      agents: ["planner", "executor", "critic"],
      payloadTokens: 720,
      structuredFields: ["goal", "hypothesis", "method", "dataset", "metric", "risk"],
      latentDims: 96,
      urgency: 0.48,
      dependencyUrgency: 0.82,
      computeCostSteps: 28,
      computeParallelism: 0.38,
      network: { rttSteps: 3, bandwidthBytesPerStep: 980, lossRate: 0.02, jitterSteps: 1 },
      misunderstanding: { ambiguity: 0.31, missingField: 0.24, latentDrift: 0.16 },
    },
    {
      id: "scenario:parallel-implementation",
      title: "并行代码实现",
      semantic: "parallel-build",
      agents: ["planner", "executor", "critic"],
      payloadTokens: 960,
      structuredFields: ["task", "dependency", "tool", "input", "output", "owner", "check"],
      latentDims: 128,
      urgency: 0.71,
      dependencyUrgency: 0.54,
      computeCostSteps: 44,
      computeParallelism: 0.86,
      network: { rttSteps: 4, bandwidthBytesPerStep: 860, lossRate: 0.04, jitterSteps: 2 },
      misunderstanding: { ambiguity: 0.24, missingField: 0.29, latentDrift: 0.21 },
    },
    {
      id: "scenario:streaming-review",
      title: "长结果流式审阅",
      semantic: "streaming-review",
      agents: ["planner", "executor", "critic"],
      payloadTokens: 1850,
      structuredFields: ["claim", "evidence", "diff", "confidence", "trace"],
      latentDims: 192,
      urgency: 0.83,
      dependencyUrgency: 0.68,
      computeCostSteps: 58,
      computeParallelism: 0.74,
      network: { rttSteps: 6, bandwidthBytesPerStep: 720, lossRate: 0.05, jitterSteps: 3 },
      misunderstanding: { ambiguity: 0.21, missingField: 0.18, latentDrift: 0.27 },
    },
  ];
}

export function runProtocolEvolution(
  opts: RunProtocolEvolutionOptions = {},
): ProtocolEvolutionReportJson {
  const seed = opts.seed ?? PROTOCOL_RUN_SEED;
  if (!Number.isInteger(seed) || seed < 0) {
    throw new Error(`runProtocolEvolution 需要 seed 形如非负整数（收到：${String(seed)}）`);
  }
  const rounds = opts.rounds ?? DEFAULT_ROUNDS;
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 20) {
    throw new Error(`runProtocolEvolution 需要 rounds 形如 1-20 的整数（收到：${String(rounds)}）`);
  }

  const agents = buildProtocolAgents();
  const scenarios = opts.scenarios ?? buildProtocolScenarios();
  const baseline = scenarios.map((s) =>
    evaluateScenario(s, agents, {
      encoding: "text",
      mode: "request-response",
      priority: 1,
      concurrency: 1,
      schemaRichness: 0.25,
    }, seed, 0),
  );
  const before = aggregateMetrics(baseline);

  const trajectory: ProtocolEvolutionRound[] = [
    {
      round: 0,
      metrics: baseline,
      aggregate: before,
      decisions: baseline.map((m) => ({
        scenarioId: m.scenarioId,
        encoding: m.encoding,
        mode: m.mode,
        priority: m.priority,
        concurrency: m.concurrency,
        basis: ["静态文本信封", "串行请求响应"],
      })),
    },
  ];

  let previous = baseline;
  for (let round = 1; round <= rounds; round++) {
    const metrics = scenarios.map((scenario) => {
      const history = previous.filter((m) => m.scenarioId === scenario.id);
      return evaluateScenario(
        scenario,
        agents,
        selectEvolvedStrategy(scenario, round, history),
        seed,
        round,
      );
    });
    trajectory.push({
      round,
      metrics,
      aggregate: aggregateMetrics(metrics),
      decisions: metrics.map((m) => ({
        scenarioId: m.scenarioId,
        encoding: m.encoding,
        mode: m.mode,
        priority: m.priority,
        concurrency: m.concurrency,
        basis: decisionBasis(scenarios.find((s) => s.id === m.scenarioId)!, m),
      })),
    });
    previous = metrics;
  }

  const finalRound = trajectory[trajectory.length - 1];
  const after = finalRound.aggregate;
  const report: ProtocolEvolutionReportJson = {
    scenario: "u-j14-protocol-evolution",
    generated_at: deterministicProtocolGeneratedAt(seed, rounds, scenarios),
    config: {
      seed,
      rounds,
      agent_count: agents.length,
      scenario_count: scenarios.length,
      run_command: "cd runtime && node node_modules/typescript/bin/tsc -p tsconfig.json && node dist/distributed/protocol-evolution.js",
    },
    heterogeneous_agents: agents.map((a) => ({
      role: a.role,
      framework: a.framework,
      encodings: a.nativeEncodings,
      modes: a.nativeModes,
    })),
    schemas: {
      protocol_envelope_v1: {
        trace_id: "string",
        from: "agent id",
        to: "agent id | topic",
        mode: "request-response | publish-subscribe | stream",
        encoding: "text | structured | latent",
        priority: "1..5",
        schema_id: "string",
        payload_ref: "string",
        vector_ref: "string?",
      },
      task_payload_v1: {
        goal: "string",
        required_fields: "string[]",
        dependencies: "string[]",
        deadline_steps: "number",
        compute_hint: "number",
        evidence: "Record<string, unknown>",
      },
      evolution_record_v1: {
        round: "number",
        scenario_id: "string",
        selected_mode: "ProtocolMode",
        selected_encoding: "ProtocolEncoding",
        metric_delta: "Record<string, number>",
        misunderstandings: "string[]",
      },
    },
    before,
    after,
    comparison: {
      message_compression_rate: round6(1 - after.messageBytes / before.messageBytes),
      semantic_accuracy_delta: round6(after.semanticAccuracy - before.semanticAccuracy),
      latency_reduction_rate: round6(1 - after.endToEndLatency / before.endToEndLatency),
      parallelism_delta: round6(after.commComputeParallelism - before.commComputeParallelism),
    },
    scenarios: finalRound.metrics,
    evolution_trajectory: trajectory,
  };

  const outDir = opts.outDir ?? path.join(loadConfig().repoRoot, "runtime", "reports");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, "protocol-evolution-report.json"), JSON.stringify(report, null, 2), "utf8");
  return report;
}

function selectEvolvedStrategy(
  scenario: ProtocolScenario,
  round: number,
  history: ScenarioMetric[],
): ProtocolStrategy {
  const last = history[history.length - 1];
  const misunderstandings = new Set(last?.misunderstandings ?? []);
  const encoding = selectEncoding(scenario, misunderstandings);
  const mode = selectMode(scenario);
  const priority = clampInt(
    1 + Math.round(scenario.urgency * 2 + scenario.dependencyUrgency * 2),
    1,
    5,
  );
  const agentCount = scenario.agents.length;
  const baseConcurrency =
    mode === "request-response"
      ? 1 + Math.floor(scenario.computeParallelism * 1.2)
      : 1 + Math.floor(scenario.computeParallelism * agentCount);
  const congestionCap = scenario.network.lossRate > 0.045 ? agentCount - 1 : agentCount;
  return {
    encoding,
    mode,
    priority,
    concurrency: clampInt(baseConcurrency, 1, Math.max(1, congestionCap)),
    schemaRichness: clamp(0.56 + round * 0.09 + misunderstandings.size * 0.035, 0.4, 0.96),
  };
}

function selectEncoding(
  scenario: ProtocolScenario,
  misunderstandings: Set<string>,
): ProtocolEncoding {
  if (scenario.semantic === "streaming-review") {
    return misunderstandings.has("latent-drift") ? "structured" : "latent";
  }
  if (
    scenario.semantic === "parallel-build" ||
    scenario.structuredFields.length >= 6 ||
    misunderstandings.has("missing-field") ||
    misunderstandings.has("ambiguous-text")
  ) {
    return "structured";
  }
  return "text";
}

function selectMode(scenario: ProtocolScenario): ProtocolMode {
  if (scenario.semantic === "parallel-build") return "publish-subscribe";
  if (scenario.semantic === "streaming-review") return "stream";
  return "request-response";
}

function evaluateScenario(
  scenario: ProtocolScenario,
  agents: ProtocolAgent[],
  strategy: ProtocolStrategy,
  seed: number,
  round: number,
): ScenarioMetric {
  const selectedAgents = agents.filter((a) => scenario.agents.includes(a.role));
  const payloadBytes = encodedPayloadBytes(scenario, strategy.encoding, strategy.schemaRichness);
  const copies = messageCopies(scenario, strategy.mode, payloadBytes, strategy.concurrency);
  const seedNoise = deterministicNoise(seed, scenario.id, round);
  const compatibility = selectedAgents.map((agent) => ({
    agentId: agent.id,
    role: agent.role,
    framework: agent.framework,
    native:
      agent.nativeEncodings.includes(strategy.encoding) &&
      agent.nativeModes.includes(strategy.mode),
  }));
  const adapterCount = compatibility.filter((c) => !c.native).length;
  const messageBytes = Math.round(payloadBytes * copies + adapterCount * 96);
  const semanticAccuracy = round6(
    clamp(
      encodingFidelity(scenario, strategy) *
        modeFit(scenario, strategy.mode) *
        (1 - scenario.network.lossRate * 0.35) -
        adapterCount * 0.012 +
        seedNoise * 0.006,
      0,
      1,
    ),
  );
  const commComputeParallelism = round6(parallelismScore(scenario, strategy));
  const transferSteps = messageBytes / scenario.network.bandwidthBytesPerStep;
  const roundTripSteps =
    networkRounds(scenario, strategy.mode, payloadBytes, strategy.concurrency) *
    (scenario.network.rttSteps + scenario.network.jitterSteps * 0.45) /
    (1 + strategy.priority * 0.18);
  const computeSteps =
    scenario.computeCostSteps /
    (1 + (strategy.concurrency - 1) * scenario.computeParallelism * 0.68);
  const overlapCredit =
    computeSteps *
    commComputeParallelism *
    (strategy.mode === "request-response" ? 0.18 : strategy.mode === "publish-subscribe" ? 0.42 : 0.55);
  const lossPenalty = scenario.network.lossRate * (payloadBytes / 120) * (6 - strategy.priority);
  const baseLatency = roundTripSteps + transferSteps + computeSteps + lossPenalty - overlapCredit;
  const endToEndLatency = round6(Math.max(1, baseLatency * (1 + seedNoise * 0.03)));
  return {
    scenarioId: scenario.id,
    encoding: strategy.encoding,
    mode: strategy.mode,
    priority: strategy.priority,
    concurrency: strategy.concurrency,
    messageBytes,
    semanticAccuracy,
    endToEndLatency,
    commComputeParallelism,
    compatibility,
    misunderstandings: misunderstandingsOf(scenario, strategy, semanticAccuracy),
  };
}

function encodedPayloadBytes(
  scenario: ProtocolScenario,
  encoding: ProtocolEncoding,
  schemaRichness: number,
): number {
  if (encoding === "text") {
    return Math.round(180 + scenario.payloadTokens * 5.6 + scenario.structuredFields.length * 24);
  }
  if (encoding === "structured") {
    const schemaBytes = scenario.structuredFields.length * (34 + schemaRichness * 22);
    return Math.round(220 + scenario.payloadTokens * (1.15 - schemaRichness * 0.18) + schemaBytes);
  }
  return Math.round(180 + scenario.latentDims * 4 + scenario.structuredFields.length * 18);
}

function messageCopies(
  scenario: ProtocolScenario,
  mode: ProtocolMode,
  payloadBytes: number,
  concurrency: number,
): number {
  const peers = Math.max(1, scenario.agents.length - 1);
  if (mode === "request-response") return peers * 2;
  if (mode === "publish-subscribe") return 1 + peers * 0.85 + Math.ceil(peers / Math.max(1, concurrency)) * 0.35;
  const chunks = Math.max(2, Math.ceil(payloadBytes / 640));
  return chunks * (0.58 + peers * 0.42);
}

function networkRounds(
  scenario: ProtocolScenario,
  mode: ProtocolMode,
  payloadBytes: number,
  concurrency: number,
): number {
  if (mode === "request-response") return scenario.agents.length;
  if (mode === "publish-subscribe") return 2 + Math.ceil(scenario.agents.length / Math.max(1, concurrency)) * 0.5;
  return 1.25 + Math.ceil(payloadBytes / 640) / Math.max(1, concurrency);
}

function encodingFidelity(scenario: ProtocolScenario, strategy: ProtocolStrategy): number {
  if (strategy.encoding === "text") {
    return 0.88 - scenario.misunderstanding.ambiguity * 0.25 + strategy.schemaRichness * 0.03;
  }
  if (strategy.encoding === "structured") {
    return 0.9 + strategy.schemaRichness * 0.09 - scenario.misunderstanding.missingField * 0.08;
  }
  const streamBonus = scenario.semantic === "streaming-review" ? 0.08 : 0;
  return 0.82 + streamBonus + strategy.schemaRichness * 0.04 - scenario.misunderstanding.latentDrift * 0.14;
}

function modeFit(scenario: ProtocolScenario, mode: ProtocolMode): number {
  if (scenario.semantic === "parallel-build") {
    if (mode === "publish-subscribe") return 0.985;
    if (mode === "stream") return 0.9;
    return 0.78;
  }
  if (scenario.semantic === "streaming-review") {
    if (mode === "stream") return 0.975;
    if (mode === "publish-subscribe") return 0.86;
    return 0.74;
  }
  if (mode === "request-response") return 0.975;
  if (mode === "stream") return 0.86;
  return 0.8;
}

function parallelismScore(scenario: ProtocolScenario, strategy: ProtocolStrategy): number {
  const agentFactor = strategy.concurrency / Math.max(1, scenario.agents.length);
  const modeBase =
    strategy.mode === "request-response"
      ? 0.22
      : strategy.mode === "publish-subscribe"
        ? 0.48
        : 0.56;
  const score =
    modeBase +
    scenario.computeParallelism * agentFactor * 0.55 +
    strategy.priority * 0.018 -
    scenario.network.lossRate * 0.45;
  return clamp(score, 0, 1);
}

function misunderstandingsOf(
  scenario: ProtocolScenario,
  strategy: ProtocolStrategy,
  accuracy: number,
): string[] {
  const out: string[] = [];
  if (strategy.encoding === "text" && scenario.misunderstanding.ambiguity > 0.25) out.push("ambiguous-text");
  if (strategy.encoding !== "structured" && scenario.misunderstanding.missingField > 0.22) out.push("missing-field");
  if (strategy.encoding === "latent" && scenario.misunderstanding.latentDrift > 0.25 && accuracy < 0.92) out.push("latent-drift");
  if (strategy.mode === "request-response" && scenario.computeParallelism > 0.7) out.push("serial-bottleneck");
  if (accuracy < 0.9) out.push("semantic-gap");
  return out;
}

function aggregateMetrics(metrics: ScenarioMetric[]): AggregateMetric {
  const n = Math.max(1, metrics.length);
  return {
    messageBytes: Math.round(metrics.reduce((s, m) => s + m.messageBytes, 0)),
    semanticAccuracy: round6(metrics.reduce((s, m) => s + m.semanticAccuracy, 0) / n),
    endToEndLatency: round6(metrics.reduce((s, m) => s + m.endToEndLatency, 0) / n),
    commComputeParallelism: round6(metrics.reduce((s, m) => s + m.commComputeParallelism, 0) / n),
  };
}

function decisionBasis(scenario: ProtocolScenario, metric: ScenarioMetric): string[] {
  const basis: string[] = [];
  if (scenario.semantic === "parallel-build") basis.push("扇出任务采用主题发布");
  if (scenario.semantic === "streaming-review") basis.push("长结果采用增量传输");
  if (scenario.dependencyUrgency > 0.75) basis.push("强依赖任务提高优先级");
  if (scenario.computeParallelism > 0.7) basis.push("计算阶段开放并发");
  if (metric.encoding === "structured") basis.push("必填字段进入 schema");
  if (metric.encoding === "latent") basis.push("高体积语义载荷使用向量摘要");
  return basis.length > 0 ? basis : ["语义路由与历史误解共同评分"];
}

function deterministicProtocolGeneratedAt(
  seed: number,
  rounds: number,
  scenarios: ProtocolScenario[],
): string {
  return `protocol:${fnv1aHex(canonicalJson({ seed, rounds, scenarios: scenarios.map((s) => s.id) }))}`;
}

function deterministicNoise(seed: number, scenarioId: string, round: number): number {
  const rng = subRng(seed, `protocol-evolution:${scenarioId}:round:${round}`);
  return rng() * 2 - 1;
}

const isMainModule =
  typeof import.meta.main === "boolean"
    ? import.meta.main
    : process.argv[1] !== undefined &&
      (process.argv[1].endsWith("protocol-evolution.ts") ||
        process.argv[1].endsWith("protocol-evolution.js")) &&
      process.env.VITEST !== "true";

if (isMainModule) {
  const json = runProtocolEvolution();
  console.log(
    `[protocol] scenarios=${json.config.scenario_count}` +
      ` agents=${json.config.agent_count}` +
      ` compression=${(json.comparison.message_compression_rate * 100).toFixed(1)}%` +
      ` accuracy_delta=${json.comparison.semantic_accuracy_delta.toFixed(4)}` +
      ` latency_reduction=${(json.comparison.latency_reduction_rate * 100).toFixed(1)}%` +
      ` parallelism_delta=${json.comparison.parallelism_delta.toFixed(4)}` +
      ` report=${path.join(loadConfig().repoRoot, "runtime", "reports", "protocol-evolution-report.json")}`,
  );
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function clampInt(v: number, lo: number, hi: number): number {
  return Math.round(clamp(v, lo, hi));
}

function round6(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}
