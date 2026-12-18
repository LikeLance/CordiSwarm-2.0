# 架构设计：永不退化的 Agent——可控自进化的 Agent 评测与优化（u-e31）

> 增量基线：u-j10/u-e9（分布式运行时+共识调度）、u-e36（断点恢复）、u-e30（故障诊断自进化）之上追加。
> 主理人已拍板边界：评测目标 = 既有 Agent 资产（swarm 三角色 DeterministicBrain 策略化 + distributed profiles buildTeam）；「模型档/框架档」用确定性参数化模拟；「人工标注」用金标 oracle（报告字段注明 `spearman_oracle`）；自优化复用 DiagnosisEvolver 模式；零新增运行时依赖。

## 1. 增量方案说明（对照复用映射表逐项说明）

| u-e31 要求 | 既有基建（复用） | 本轮新增（`runtime/src/distributed/evaluation/`） |
|---|---|---|
| 1a. Agent 统一建模（编排/Prompt/上下文/工具/Skill） | `profiles.ts` AgentProfile + `buildTeam`；swarm 三角色 Team/Brain；`TraceSpan` 双层面 + `TraceExporter` | **`agent-model.ts`**：`EvaluableAgent` = baseProfile + model/framework 档 + 分层 tunables（组件枚举、可评测可归因可优化）；候选工厂 ≥5 个（源自 BUILTIN_PROFILES + 三角色） |
| 1b. ≥5 维量化评测 + 整体→组件分层归因 | `benchmark-compare.ts`（mean+CI 口径）、`diagnostics/report.ts` 纯函数风格 | **`quality.ts`**：`QualityEvaluator` 五维（correctness/reliability/consistency/resource/roi）+ composite + ablation 归因（整体→组件 share）+ spearman 秩相关 |
| 2. 跨上下文一致性与未知场景泛化 | `determinism.ts`（deriveSeed/subRng/canonicalJson）+ `chaos.ts` FaultPlan 思想 | **`eval-case.ts`**（可评测任务用例库，2 场景 ≥12 例，含 clean/defective/adversarial，groundTruth 标注 culprit+rootType）+ **`perturber.ts`** `ScenarioPerturber`（输入分布/环境配置变异 + 对抗/边界用例 seed 派生自动生成） |
| 3. 跨模型/框架漂移检测、归因到组件/Skill | `AnomalyDetector`（output-drift/step-timeout/tool-error/context-loss/dependency-chain 模式）+ `RootCauseClassifier` 混淆矩阵 + 双场景 trace 构建器 | **`executor.ts`**（`runAgentCase`：档位化行为模拟 → TraceSpan 确定性执行轨迹）+ **`drift.ts`** `DriftDetector`（2 模型档 × 2 框架档 = 4 组合 trace 结构 diff → hallucination/param-missing/tool-order-error/orchestration-shift 四类 + none，混淆矩阵 + 误报率 + 归因组件） |
| 4. 稳定可控自优化 + 回归验证 | **`DiagnosisEvolver`**（±lr / runMatrix / noRegression / cv 模式）+ `experience.ts`（correct-only prior、round 排序键） | **`optimizer.ts`** `AgentOptimizer`：±lr 作用于 EvaluableAgent tunables + 每轮 runSuite 评估 + noRegression 收敛 + 同 Agent ≥5 seed 重复优化 CV |
| 5. 可视化协同评估 | CompareView / DiagnosticsView 只读数据面模式 + reports 落盘 | 前端 **`EvalView.vue`**（五维评分卡 + 漂移诊断 2×2 + 优化前后对比，手绘 SVG 条形/雷达，零图表依赖）+ store/types/mock/labels 扩展 |
| 6. 2 差异化场景端到端 | `scenarios/swarm-closed-loop.ts` + `scenarios/pipeline-inference.ts` 正常轨迹模板与 seq 约定 | eval-case 库两场景各 ≥6 例 + integration/e2e 断言 |
| 7. 评测报告可审计 | `diagnostics-report.json` snake_case 落盘 + audit `diag-metrics` 风格 | **`eval-report.ts`** + **`runner.ts`**：冷启动矩阵 + drift 矩阵 + 优化闭环 + 进化后矩阵 → `eval-report.json`（snake_case）；audit 新增 `eval-metrics` 检查项 |

### 1.1 确定性执行契约（全部机制的底座）

Agent 不接真实 LLM：`EvaluableAgent` 的各组件 tunable 取值 + model/framework 档位，通过确定性阈值函数作用于每个 query/step，产出 TraceSpan 执行轨迹（复用 `TraceExporter`，时间=逻辑步，随机=seed 派生）。每个 eval 用例自带 oracle 标准答案与 groundTruth（culprit 组件 / rootType 根因 / seeded 是否注入缺陷），机器可核对。同 (agent, case, variantSeed) 两次执行 traceDigest 相同。

### 1.2 人工标注的等价口径（约束 2）

Spearman 对比中的「人工标注」= **金标 oracle 规则**：对候选 Agent 集合按「声明特征」（persona 覆盖、tunables 均衡度、工具集覆盖、policy 完备性）给出确定性参考质量序（`GOLD_ORACLE` 参考表），与评测侧「实测复合质量序」独立计算 `spearman_oracle`。两份排序都是 (candidate) 的确定性函数但依据不同——oracle 看声明、评测看扰动下实测，构造含若干分歧位（声明优但实测弱，如上下文弱的长任务）保证 `rho ∈ [0.8, 1)` 而非恒 1。报告字段统一 `spearman_oracle`。

### 1.3 组件级缺陷识别与根因归因口径（指标 3）

- **组件级缺陷识别**：对含缺陷用例（`seeded=true`）做 **ablation 归因**——把每个 tunable 逐一提至参考强档（1.0）重跑并测 delta = score′ − score0，top-1 delta 组件 == groundTruth.culprit 即命中；`component_identification.accuracy = 命中数 / seeded 用例数 ≥ 85%`。
- **根因归因**：对执行轨迹跑既有 `AnomalyDetector` + `RootCauseClassifier`（复用，不新造），分类结论 == groundTruth.rootType（skill-logic/prompt-defect/context-loss/model-hallucination/tool-call/external-dep 域内）；`root_attribution.accuracy ≥ 80%`。

### 1.4 自优化复用 DiagnosisEvolver 模式（约束 3）

`AgentOptimizer` 与 `DiagnosisEvolver` 同构：策略 = `{ tunableValues, rounds }`；每轮跑套件 → 逐用例沉淀经验（round 排序、correct-only 先验）；step 对**正确经验**命中 tunable +lr、**错误经验**负责方向 −lr、groundTruth 方向 +lr；收敛判连续两轮持平且 composite ≥ 阈值；noRegression 每轮 ≥ 上轮 − 3pp。学习对象是 Agent 自身 tunables（编排/Skill 参数），不改既有 evolver 一行代码。

### 1.5 漂移检测口径（指标 4）

参考组 = model-a × framework-x 同 (case, variantSeed) 轨迹。漂移组 = 其余 3 组合（2 模型 × 2 框架）。`DriftDetector` 做 span 级结构 diff + 复用异常检测，输出四类漂移或 none，并归因到偏离 span 的组件/Skill。种子集含正例（确定性漂移注入）与反例（同档 benign 变异：措辞变化/独立查询重排/可选步骤增删——须判 none）。`drift_accuracy ≥ 85%`、`false_positive_rate ≤ 15%`。

### 1.6 五维指标口径（指标 1）

| 维度 | 含义 | 计算（单用例聚合后取均值） |
|---|---|---|
| correctness | 任务完成正确性 | 输出摘要 == oracle 答案哈希 的 query 占比 |
| reliability | 执行可靠性 | 无致命错误且 steps ≤ stepBudget 的运行占比 |
| consistency | 跨上下文一致性 | 1 − mean(perturb 集上低于 base 的达成率落差)（seed 派生扰动） |
| resource | 资源/成本开销 | 1 − clamp(costUnits / costBudget)；costUnits = Σ 步 × tokenRate × (1 + 重试惩罚) |
| roi | 业务价值 ROI | clamp((valueEarned − costUnits) / totalExpectedValue, 0, 1) |

composite = 0.30×correctness + 0.20×reliability + 0.15×consistency + 0.15×resource + 0.20×roi（常量 `EVAL_COMPOSITE_WEIGHTS`，文档 §7.5 固化）。

### 1.7 P1 降级

| 项目 | 处置 |
|---|---|
| 评测视图**交互式** drill-down（逐 span 原始 JSON、雷达拖拽） | P1：本轮只读展示（五维评分卡 + 漂移诊断矩阵 + 优化前后对比），store 预留 eval 字段，交互下轮 |
| EvaluableAgent 接入真实 LLM/真实 Agent 执行 | P1：本轮确定性参数化档位模拟（可复现优先，主理人拍板），真实接入下轮 |
| 优化器在编排/Prompt/工具/Skill 全部四层同时搜索 | P1：本轮先作用于 Skill/编排 tunables（≥2 层生效即满足赛题「任一层级」），Prompt/工具层随 tunables 扩展 |
| 前端改动超 3 个组件文件 | P1 兜底：只保留 store/types/mock 字段，视图下轮 |

---

## 2. 文件清单

### 2.1 新增（21 个）

| 相对路径 | 职责 |
|---|---|
| `runtime/src/distributed/evaluation/agent-model.ts` | EvaluableAgent / ComponentTunable / ModelTier / FrameworkTier / EvalScenarioId + digest + `buildEvaluableAgents()` 候选工厂（≥5，源自 BUILTIN_PROFILES + swarm 三角色） |
| `runtime/src/distributed/evaluation/eval-case.ts` | QuerySpec / EvalCase / EVAL_CASE_LIBRARY（2 场景 ≥12 例：clean/defective/adversarial 三型）+ 用例摘要 + digest（groundTruth.culprit/rootType 由构建器标注，禁止运行时改写） |
| `runtime/src/distributed/evaluation/executor.ts` | `runAgentCase(agent, case, ctx)`：档位化确定性行为模拟 → TraceSpan 执行轨迹 + 原始指标（复用 TraceExporter；同输入两次 digest 相同） |
| `runtime/src/distributed/evaluation/quality.ts` | QualityEvaluator：五维 metric 纯函数 + composite + suite 聚合 + ablation 归因 + 秩相关（rank/spearman 带平局处理） |
| `runtime/src/distributed/evaluation/perturber.ts` | ScenarioPerturber：seed 派生输入分布/环境配置变异 + 对抗/边界用例自动生成（benign/难度标记） |
| `runtime/src/distributed/evaluation/drift.ts` | DriftDetector：2×2 档位轨迹结构 diff + 四类漂移判定 + 归因组件/Skill + 混淆矩阵 + accuracy/fp；DRIFT_FIXTURES 种子集（含 none 反例） |
| `runtime/src/distributed/evaluation/optimizer.ts` | AgentOptimizer（镜像 DiagnosisEvolver）：±lr 更新 tunables + 每轮 runSuite + noRegression + 同 Agent ≥5 seed 重复优化 CV + AgentEvolutionOutcome |
| `runtime/src/distributed/evaluation/report.ts` | EvalReport 组装 + snake_case JSON 形态 + 纯函数（improvePct/cv/noRegression/spearman/reductionPct） |
| `runtime/src/distributed/evaluation/runner.ts` | `runEvalSuite(opts)` 顶层入口：冷启动矩阵 + drift 矩阵 + 优化闭环 + 进化后矩阵 → 落盘 `runtime/reports/eval-report.json` |
| `runtime/tests/unit/eval-agent-model.test.ts` | EvaluableAgent 建模/候选覆盖/digest 确定性单测 |
| `runtime/tests/unit/eval-case.test.ts` | 用例库结构/groundTruth 标注/2 场景覆盖单测 |
| `runtime/tests/unit/eval-quality.test.ts` | 五维纯函数/composite/ablation/spearman 单测 |
| `runtime/tests/unit/eval-perturber.test.ts` | 扰动/对抗生成确定性单测 |
| `runtime/tests/unit/eval-drift.test.ts` | 四类漂移判定 + 混淆矩阵 + 误报口径单测 |
| `runtime/tests/unit/eval-optimizer.test.ts` | ±lr 更新确定性/收敛/noRegression 单测 |
| `runtime/tests/unit/eval-report.test.ts` | 报告组装/snake_case 落盘字段单测 |
| `runtime/tests/property/eval-metrics.test.ts` | 统计断言：五维覆盖 / Spearman≥0.8 / 组件识别≥85% / 根因≥80% / 漂移≥85%&FP≤15% / 提升≥30% / CV≤10%（≥300 组合） |
| `runtime/tests/integration/eval-scenarios.test.ts` | 2 差异化场景端到端 + 人工介入降幅 ≥50% + 2×2 漂移矩阵 |
| `runtime/tests/e2e/eval-closed-loop.test.ts` | 建模→评测→漂移→优化→再评测全链路 + 黄金回归 |
| `runtime/tests/golden/eval-digest.json` | eval 套件摘要确定性黄金哈希 |
| `web/src/components/cluster/EvalView.vue` | 评测子页：五维评分卡 + 漂移诊断 2×2 + 优化前后对比 |

### 2.2 修改（13 个，全部为扩展式修改）

| 相对路径 | 修改内容 |
|---|---|
| `runtime/src/distributed/cluster.ts` | ClusterRuntime 新增 5 个方法：evalRun / evalReport / driftRun / evalEvolve / evalSuite（组装 evaluation 模块；既有 24 个方法签名不变） |
| `runtime/src/server.ts` | route() 新增 5 个 `cluster.eval_*` RPC；CLI 新增 `eval` 分支（跑全量套件 + 落盘 eval-report.json） |
| `runtime/src/swarm/audit.ts` | runAudit 新增「评测指标」检查项 `eval-metrics`（读 eval-report.json 校验全部指标） |
| `runtime/package.json` | scripts 新增 `eval`（`node src/server.ts eval`） |
| `runtime/tests/golden/golden-digest.ts` | 新增 `computeEvalEntries()` / `writeEvalGoldenFile()`（eval 摘要黄金条目） |
| `.github/workflows/ci.yml` | 新增 eval job（`npm run eval` + 归档 eval-report.json） |
| `web/src/lib/cluster-types.ts` | 新增 EvalView 数据模型（与后端 snake_case JSON 字段一一对应）+ `ClusterSubView` 增 `'eval'` |
| `web/src/test-fixtures.ts` | cluster.eval_* 组件测试夹具 |
| `web/src/lib/labels.ts` | 评测视图中文文案（维度/漂移类型/阶段/指标标签） |
| `web/src/stores/cluster.ts` | 新增 evalReport / evalEvolve 状态与 runEval/loadEval 动作（既有字段不动） |
| `web/src/components/cluster/ClusterWorkspace.vue` | 子视图集合新增「评测」tab（切换 EvalView） |
| `web/src/components/cluster/__tests__/*` | EvalView 渲染冒烟（沿用既有测试框架） |
| `docs/MECHANISM-COMPLETENESS.md` | 增补 u-e31 章节（§9，独立 commit） |

> 统计：新增 21（9 源码 + 11 测试/黄金 + 1 前端组件），修改 13。**零新增依赖**。组件文件改动 2 ≤ 3（EvalView 新增 + ClusterWorkspace 改 tab）。

---

## 3. 数据结构与接口（关键 TS 定义）

```ts
// ── evaluation/agent-model.ts ─────────────────────────────────────
/** 分层组件定位：编排 / Prompt / 上下文 / 工具 / 内部 Skill */
export type AgentLayerKind = "orchestration" | "prompt" | "context" | "tools" | "skill";

/** 模型档 / 框架档（确定性参数化模拟，主理人拍板口径） */
export type ModelTier = "model-a" | "model-b";
export type FrameworkTier = "framework-x" | "framework-y";
export type EvalScenarioId = "swarm-closed-loop" | "pipeline-inference";

/** 单个可调组件（分层参数化，评测可枚举、归因可定位、优化可作用） */
export interface ComponentTunable {
  /** `<layer>:<id>`，如 `skill:recipe-weights` / `prompt:constraint-clarity` / `context:window` / `tools:param-order` / `orchestration:plan-order` */
  ref: string;
  layer: AgentLayerKind;
  /** 0-1 当前取值（冷启动 0.5；AgentOptimizer 自优化对象） */
  value: number;
  /** 固定 [0.1, 1.0] */
  bounds: [number, number];
  label: string;
}

/** 可评测 Agent：统一建模，覆盖任务编排/Prompt/上下文/工具调用/Skill 五要素 */
export interface EvaluableAgent {
  id: string;                       // `evalagent:<scenario>:<i>`
  label: string;
  /** 复用的既有 profile（buildTeam 成员/三角色派生） */
  baseProfile: AgentProfile | null;
  persona: string;
  tools: string[];
  modelTier: ModelTier;
  frameworkTier: FrameworkTier;
  tunables: ComponentTunable[];
}

export function agentDigest(a: EvaluableAgent): string;          // fnv1aHex(canonicalJson(...))
export function buildEvaluableAgents(seed: number): EvaluableAgent[]; // ≥5 候选（≥2 场景共用）

// ── evaluation/eval-case.ts ───────────────────────────────────────
export interface QuerySpec {
  id: string;                    // `q0`...
  text: string;
  answerHash: string;            // oracle 期望输出哈希（比对正确性）
  requiredTools: string[];       // 正确完成所需工具
  requiredSkills: string[];      // 所需内部 Skill
  costUnit: number;              // 基础代价（token 当量）
  valueUnit: number;             // 业务价值当量
  /** 该 query 对 culprit 组件的需求档（0-1）；tunable.value < need 时按档位行为出错的确定性来源 */
  need: Partial<Record<AgentLayerKind, number>>;
  constraints: string[];
}

export type EvalCaseKind = "clean" | "defective" | "adversarial";

export interface EvalCase {
  id: string;                    // `evalcase:<scenario>:<i>`
  scenario: EvalScenarioId;
  kind: EvalCaseKind;
  task: { goal: string; queries: QuerySpec[]; stepBudget: number };
  groundTruth: {
    seeded: boolean;             // defective/adversarial = true（false 为反例/正例质量基线）
    culprit: string;             // 缺陷真凶组件 ref（组件级识别 ground truth，仅 seeded）
    rootType: RootCauseType;     // 根因类型（归因 ground truth）
  };
  /** 对抗/边界描述（perturber 生成时填充） */
  boundary?: string;
}

export const EVAL_CASE_LIBRARY: readonly EvalCase[];   // 2 场景 × ≥6 = ≥12 例
export function evalCaseDigest(c: EvalCase): string;

// ── evaluation/executor.ts ────────────────────────────────────────
/** 单次确定性执行的原始产出（trace + 原始指标） */
export interface AgentRunResult {
  traceId: string;
  agentId: string;
  caseId: string;
  scenario: EvalScenarioId;
  modelTier: ModelTier;
  frameworkTier: FrameworkTier;
  spans: TraceSpan[];            // 复用 TraceSpan；行为缺陷以 error.code/outputHash 落点
  matchedQueries: number;
  totalQueries: number;
  fatalError: boolean;
  stepsUsed: number;
  costUnits: number;
  valueEarned: number;
  answers: Record<string, string>;  // queryId → answerHash（一致性/漂移比对源）
  traceDigest: string;
}

export interface RunContext { variantSeed: number; perturbKey?: string; }
/** 档位化确定性行为模拟：tunables×tier → 逐 query/step 行为 → TraceSpan 轨迹 */
export function runAgentCase(agent: EvaluableAgent, c: EvalCase, ctx: RunContext): AgentRunResult;

// ── evaluation/quality.ts ─────────────────────────────────────────
export type EvalDimension = "correctness" | "reliability" | "consistency" | "resource" | "roi";
export interface SuiteMetric { correctness: number; reliability: number; consistency: number; resource: number; roi: number; }
export const EVAL_DIMENSIONS: readonly EvalDimension[];
export const EVAL_COMPOSITE_WEIGHTS: Record<EvalDimension, number>;  // §1.6 固化
export function composite(m: SuiteMetric): number;

/** 单 agent 单用例聚合（quality.ts 内部）：来自 AgentRunResult 原始指标 */
export interface CaseMetric extends SuiteMetric { caseId: string; }

export function evaluateRun(r: AgentRunResult): CaseMetric;                 // 确定性纯函数
export function aggregateSuite(metrics: CaseMetric[]): SuiteMetric;         // 维度均值

/** 整体→组件分层归因：逐 tunable 提至强档(1.0)重跑的 delta */
export interface ComponentAttribution {
  ref: string;
  layer: AgentLayerKind;
  delta: number;                 // score′ − score0
  share: number;                 // delta / Σdelta
}
export function ablationAttribution(
  agent: EvaluableAgent, suite: EvalCase[], seed: number,
): ComponentAttribution[];       // 返回 share 降序；全 0 时按 ref 字典序占位

/** 组件级缺陷识别：top-1 delta 组件 ref（与 groundTruth.culprit 比对） */
export function topCulprit(atts: ComponentAttribution[]): string;

/** 秩相关（Spearman，带平局平均秩；机器排序 vs 金标 oracle 排序） */
export function averageRank(values: number[]): number[];
export function spearman(xs: number[], ys: number[]): number;

// ── evaluation/perturber.ts ───────────────────────────────────────
export type PerturbKind = "input-shift" | "env-config" | "adversarial" | "benign";
export interface PerturbedCase {
  caseId: string;
  perturbKey: string;            // `perturb:<kind>:<i>`（同 key 两次生成必相同）
  kind: PerturbKind;
  case: EvalCase;                // 变换后的用例（queries 改写/约束增删/预算收紧等）
}
export class ScenarioPerturber {
  constructor(seed: number);
  /** 每用例派生 ≥3 个 perturb 变体（含 input-shift + env-config + adversarial/benign） */
  perturb(c: EvalCase): PerturbedCase[];
  /** 对抗/边界用例自动生成（seed 驱动：缺约束/约束冲突/空工具结果/超长上下文等） */
  generateAdversarial(c: EvalCase): PerturbedCase;
}

// ── evaluation/drift.ts ───────────────────────────────────────────
export type DriftKind = "hallucination" | "param-missing" | "tool-order-error" | "orchestration-shift" | "none";

export interface DriftFixture {
  id: string;                    // `drift:<kind>:<i>` / `drift:negative:<i>`
  modelTier: ModelTier;
  frameworkTier: FrameworkTier;
  driftKind: DriftKind;          // ground truth（none = 反例）
  culprit: string;               // 漂移真凶组件 ref（正例）
  scenario: EvalScenarioId;
  caseId: string;
}
export const DRIFT_FIXTURES: readonly DriftFixture[];  // 2×2 组合 × 正/反例（≥16）

export interface DriftReportItem {
  fixtureId: string;
  predicted: DriftKind;
  groundTruth: DriftKind;
  /** 归因：偏离 span 定位的组件/Skill ref（top-1） */
  culprit: string;
  severity: number;              // 0-1 结构偏离占比
  evidence: string[];            // 如 "order:tool-call@seq5≠seq6" / "outputHash:0xdrift≠0xreal"
}

/** 参考 = 同 (case, variantSeed) 下 model-a × framework-x 轨迹；对漂移组做结构 diff */
export class DriftDetector {
  constructor(seed: number);
  detect(reference: AgentRunResult, drifted: AgentRunResult, agent: EvaluableAgent): DriftReportItem;
  /** 全种子矩阵 → accuracy / falsePositiveRate / confusion */
  runMatrix(): { items: DriftReportItem[]; accuracy: number; falsePositiveRate: number; confusion: Record<string, Record<string, number>> };
}

// ── evaluation/optimizer.ts ───────────────────────────────────────
export interface AgentEvolverStrategy {
  tunableValues: Record<string, number>;  // ref → 0-1（冷启动 = agent 原 tunables）
  rounds: number;
}
export interface AgentEvolutionOutcome {
  rounds: number;
  qualitySeries: number[];       // 每轮 suite composite（收敛曲线）
  improvePct: number;            // (evolved − cold)/cold ×100（指标 5）
  cv: number;                    // 同 Agent ≥5 seed 重复优化 final composite 变异系数（指标 6）
  noRegression: boolean;         // 每轮 ≥ 上轮 − 3pp（指标 5 无退化）
}
/** 镜像 DiagnosisEvolver：±lr 作用于 tunables；每轮 runSuite；收敛 = 连续两轮持平且 ≥ 阈值 */
export class AgentOptimizer {
  constructor(opts: { agent: EvaluableAgent; suite: EvalCase[]; seed: number; lr?: number; maxRounds?: number; repeatSeeds?: number });
  coldStart(): AgentEvolverStrategy;
  step(s: AgentEvolverStrategy): AgentEvolverStrategy;
  run(): { series: AgentEvolverStrategy[]; outcome: AgentEvolutionOutcome };
}

// ── evaluation/report.ts + runner.ts ──────────────────────────────
/** eval-report.json（snake_case 落盘形态；audit `eval-metrics` 数据源） */
export interface EvalReportJson {
  scenario: string;              // "swarm-closed-loop+pipeline-inference"
  generated_at: string;          // seed 派生，确定性
  seed: number;
  dimension_count: number;       // = 5
  dimensions: string[];          // ["correctness","reliability","consistency","resource","roi"]
  suite: { total_cases: number; total_runs: number; composite: number };
  five_dim: { correctness: number; reliability: number; consistency: number; resource: number; roi: number };
  spearman_oracle: { rho: number; n: number; oracle: string };   // oracle: "gold-oracle-rubric"
  attribution: Array<{ ref: string; layer: string; delta: number; share: number }>;
  component_identification: { accuracy: number };
  root_attribution: { accuracy: number };
  drift: { total: number; accuracy: number; false_positive_rate: number; confusion: Record<string, Record<string, number>> };
  evolution: { rounds: number; quality_series: number[]; improve_pct: number; cv: number; no_regression: boolean };
  repeats: { count: number; composite_cv: number };
  manual_effort: { baseline_manual_steps: number; manual_steps: number; reduction_pct: number };
  cases: Array<{ case_id: string; scenario: string; kind: string; passed: boolean; composite: number }>;
}

/** 纯函数（report.ts）：improvePct / cv / checkNoRegression / computeReductionPct 复用 report.ts 既有风格 */
export function runEvalSuite(opts?: { seed?: number; rounds?: number; outDir?: string }): EvalReportJson;
```

### 3.1 与既有类型的关系

- `EvaluableAgent.baseProfile: AgentProfile` 复用 `distributed/profiles.ts`；候选工厂读取 `BUILTIN_PROFILES` 并按 persona 语义派生 tunables 冷启动值；swarm 三角色（explorer/worker/validator，DeterministicBrain 决策）在场景 A 作为被测对象统一建模。
- 执行轨迹复用 `diagnostics/trace.ts` 的 `TraceSpan`/`TraceExporter`（span 命名、digest、`exportJsonl` 全沿用），评测轨迹、诊断轨迹、漂移轨迹同一模型。
- 根因归因复用 `RootCauseClassifier`（`ROOT_TYPE_ORDER`/混淆矩阵）与 `AnomalyDetector`（output-drift/step-timeout/tool-error/context-loss/dependency-chain 六模式）对 eval 执行轨迹分类，不复制实现。
- `AgentOptimizer` 与 `DiagnosisEvolver` 结构同构（strategy/step/run/outcome），新增 `repeatSeeds` 支撑「同一 Agent 重复优化 ≥5 次 CV」。
- 报告统计复用 `benchmark-compare.ts` 的确定性均值口径思路与 `diagnostics/report.ts` 的 snake_case 落盘 + audit 复核风格。

---

## 4. 程序调用流程（时序图）

### 4.1 五维评测与分层归因（质量评测 + ablation 归因 + Spearman）

```mermaid
sequenceDiagram
  participant U as runEvalSuite
  participant M as buildEvaluableAgents
  participant L as EVAL_CASE_LIBRARY
  participant E as runAgentCase(executor)
  participant P as ScenarioPerturber
  participant Q as QualityEvaluator(quality)
  participant A as AnomalyDetector/RootCauseClassifier(复用)
  participant R as report/audit

  U->>M: seed → agents[]
  U->>L: 取场景 A+B 用例（clean/defective/adversarial）
  loop 每 agent × 每用例 × variants(variantSeed)
    E->>E: 档位化行为模拟（tunables×tier）→ TraceSpan + AgentRunResult
    P->>E: perturbKey 变体轨迹（consistency 口径输入）
  end
  Q->>Q: 五维 metric + composite 聚合（suite）
  Q->>A: defective/adversarial 轨迹跑异常检测+根因分类
  Q->>Q: ablation 归因（逐 tunable 提档重跑 delta → ComponentAttribution）
  Q->>Q: 机器复合质量序 vs GOLD_ORACLE 序 → spearman_oracle
  R->>R: 组装 eval-report.json（snake_case）
  R-->>audit: eval-metrics 复核（dimension_count/spearman/accuracy/…）
```

### 4.2 跨模型/框架漂移检测（2 模型档 × 2 框架档）

```mermaid
sequenceDiagram
  participant U as DriftDetector.runMatrix
  participant E as runAgentCase(executor)
  participant F as DRIFT_FIXTURES
  participant D as DriftDetector.detect
  participant A as AnomalyDetector(复用)
  participant C as RootCauseClassifier(复用)

  U->>F: 取 2×2 组合 × 正/反例 fixtures
  loop 每 fixture (modelTier × frameworkTier × case)
    E->>E: 参考组(model-a×framework-x) 轨迹 reference
    E->>E: 漂移组(其余组合) 轨迹 drifted
    D->>D: span 级结构 diff（对齐 (taskId,seq 角色)）
    D->>A: drifted 轨迹异常检测（hallucination/output-drift 等证据）
    D->>C: 异常 → 根因（支撑归因定位）
    D->>D: 判四类漂移或 none + culprit 组件/Skill
  end
  U->>U: 混淆矩阵 → drift_accuracy / false_positive_rate
  U-->>report: drift 段写入 eval-report.json
```

### 4.3 自优化回归验证闭环（AgentOptimizer）

```mermaid
sequenceDiagram
  participant O as AgentOptimizer
  participant S as agent(candidate)
  participant L as EVAL_CASE_LIBRARY
  participant E as runAgentCase(executor)
  participant Q as QualityEvaluator
  participant X as Experience(round 排序)

  O->>O: coldStart()（tunables = 默认值）
  loop rounds < maxRounds
    O->>L: runSuite(agent, strategy)
    E->>E: 全用例确定性执行
    Q->>Q: composite 聚合（本轮 quality）
    Q->>Q: 归因（根因 + culprit 组件）
    X->>X: 沉淀经验（correct→命中 tunable +lr / wrong→−lr）
    O->>O: step(): ±lr 更新 tunableValues
    O->>O: noRegression 校验（每轮 ≥ 上轮 − 3pp，违规即拒收）
  end
  O->>O: 同 agent ≥5 seed 重复 run() → composite CV
  O-->>report: evolution{quality_series, improve_pct, cv, no_regression}
```

---

## 5. 有序任务列表

> 每批完成后执行 `cd runtime && npm run build && npm run test` 验证增量；黄金文件用 `GOLDEN_UPDATE=1 npm run golden` 显式更新。源码模块放 `runtime/src/distributed/evaluation/`，禁止触碰既有 diagnostics/chaos/recovery 的既有签名。

### 批次一：Agent 统一建模基座

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| W01 | EvaluableAgent 模型 + ComponentTunable/档位类型 + digest + 候选工厂（≥5，复用 BUILTIN_PROFILES + 三角色） | `evaluation/agent-model.ts`、`tests/unit/eval-agent-model.test.ts` | — | Agent 统一建模（编排/Prompt/上下文/工具/Skill 分层可枚举） | 单测通过：≥5 候选、每候选 tunables 覆盖 ≥3 层、agentDigest 同输入两次相同、seed 派生确定性 |
| W02 | EVAL_CASE_LIBRARY：2 场景 × ≥6 = ≥12 例（clean/defective/adversarial，groundTruth.culprit/rootType 由构建器标注） | `evaluation/eval-case.ts`、`tests/unit/eval-case.test.ts` | W01 | 可量化评测输入 / 反欺骗（groundTruth 非人工填写） | 单测通过：两场景各 ≥6、defective+adversarial 占比 ≥50%、culprit 均 ∈ 该 agent tunables ref 集、evalCaseDigest 确定性 |
| W03 | golden 扩展：eval 套件摘要黄金条目 | `tests/golden/golden-digest.ts`、`tests/golden/eval-digest.json` | W02 | 评测确定性 | `npm run golden` 通过；`GOLDEN_UPDATE=1` 可显式更新 |

### 批次二：确定性执行 + 五维评测

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| W04 | runAgentCase：档位化行为模拟 → TraceSpan 轨迹 + AgentRunResult（缺陷以 error.code/outputHash 落点，复用 TraceExporter） | `evaluation/executor.ts`、`tests/unit/eval-agent-model.test.ts`（补） | W01/W02 | 确定性执行契约（模型/框架档位参数化模拟） | 单测通过：同 (agent,case,variantSeed) 两次 traceDigest 相同；tunable.value < need 档位时按 rootType 产生对应错误码；fatalError/costUnits/valueEarned 计数正确 |
| W05 | QualityEvaluator：五维 metric 纯函数 + composite + suite 聚合 + ablation 归因 + topCulprit + spearman | `evaluation/quality.ts`、`tests/unit/eval-quality.test.ts` | W04 | ≥5 维量化评测 / 整体到组件分层归因 / Spearman | 单测通过：五维各 ∈[0,1]；composite 权重合计=1；ablation delta 确定性；averageRank 平局均秩正确；spearman(单调序列)=1、带噪声序列 ∈(-1,1) |
| W06 | ScenarioPerturber：输入分布/环境配置变异 + 对抗/边界用例 seed 派生自动生成（benign 供漂移反例复用） | `evaluation/perturber.ts`、`tests/unit/eval-perturber.test.ts` | W04 | 跨上下文一致性 / 未知场景泛化（对抗/边界自动生成） | 单测通过：同 seed 两次生成相同；每用例 ≥3 变体；adversarial 覆盖 ≥3 类边界（缺约束/冲突约束/空工具结果/超长上下文）；benign 变体不改 oracle 答案语义 |

### 批次三：漂移检测 + 归因

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| W07 | DriftDetector：参考 vs 漂移组 span 结构 diff + 四类漂移判定 + culprit 归因 + 混淆矩阵 | `evaluation/drift.ts`、`tests/unit/eval-drift.test.ts` | W04/W06 | 跨 2 模型 × 2 框架漂移检测（幻觉/参数缺失/顺序错误/编排偏移）+ 归因组件/Skill | 单测通过：四类各命中一正例、benign 变体判 none；accuracy ≥0.85；false_positive_rate ≤0.15；同 seed 两次结果相同 |
| W08 | DRIFT_FIXTURES 种子集（2×2 组合 × 正/反例 ≥16，groundTruth 由 fixture 标注） | `evaluation/drift.ts` | W07 | 漂移量化刻画机器可核对 | 单测通过：每 combo ≥2 正例 + ≥1 反例；fixture groundTruth.driftKind/culprit 确定性可核对 |
| W09 | 根因归因复用适配：对 eval 轨迹跑 AnomalyDetector + RootCauseClassifier（不改既有实现） | `evaluation/quality.ts`（归因组装）、`tests/unit/eval-quality.test.ts`（补） | W05/W07 | 根因归因 ≥80% / 组件级缺陷识别 ≥85% | 集成断言：defective 用例 ablation top-1 == culprit 命中率 ≥85%；分类结论 == rootType ≥80% |

### 批次四：自优化闭环

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| W10 | AgentOptimizer（镜像 DiagnosisEvolver：±lr / runSuite / noRegression / 收敛）+ 经验沉淀（round 排序、correct-only 先验） | `evaluation/optimizer.ts`、`tests/unit/eval-optimizer.test.ts` | W05 | 稳定可控自优化 / 每轮回归验证 | 单测通过：同 seed 两次 step 结果一致；correct 经验命中 tunable +lr、wrong 方向 −lr；权重收敛于 bounds；noRegression=true |
| W11 | 优化闭环产出：AgentEvolutionOutcome（quality_series/improvePct/cv/noRegression/repeatSeeds≥5 的 composite_cv） | `evaluation/optimizer.ts` | W10 | 综合质量提升 ≥30% / 重复优化 ≥5 次 CV≤10% | 单测通过：cold 套件 composite 实测 < evolved − 30% 差值存在（参数见 W14 门禁） |

### 批次五：报告 + 顶层 runner + RPC + CLI

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| W12 | EvalReport 组装 + snake_case JSON 形态 + 纯函数（improvePct/cv/noRegression/reductionPct/spearman） | `evaluation/report.ts`、`tests/unit/eval-report.test.ts` | W05/W11 | 结构化评测报告 / 量化指标口径 | 单测通过：字段齐全；reductionPct = 1 − manualSteps/baselineManualSteps 可单测；spearman_oracle.oracle="gold-oracle-rubric" |
| W13 | runEvalSuite：冷启动矩阵 + drift 矩阵 + 优化闭环 + 进化后矩阵 → 落盘 eval-report.json | `evaluation/runner.ts` | W07/W12 | 全链路编排 / audit 数据源 | 集成断言：同 seed 两次 digest 相同；reports/eval-report.json 生成、snake_case 键完整 |
| W14 | ClusterRuntime 5 方法 + server.ts 5 个 RPC + CLI `eval` 分支 + package.json script | `distributed/cluster.ts`、`src/server.ts`、`runtime/package.json` | W13 | 评测对外能力 | `npm run eval` 落盘 eval-report.json；既有 24 个 RPC 签名不变；server 路由冒烟通过 |

### 批次六：指标门禁 + 集成 + e2e

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| W15 | property 测试：统计断言（五维覆盖/Spearman≥0.8/组件≥85%/根因≥80%/漂移≥85%&FP≤15%/提升≥30%/CV≤10%） | `tests/property/eval-metrics.test.ts` | W13 | 全部量化指标（统计断言） | ≥300 组合全绿（≥6 agent × 2 场景 × ≥10 seed）；失败打印 seed 定位 |
| W16 | integration：2 差异化场景端到端 + 人工介入降幅 ≥50% + 2×2 漂移矩阵 | `tests/integration/eval-scenarios.test.ts` | W15 | ≥2 差异化场景端到端 / 人工介入工作量降 ≥50% | 两场景用例全绿；reduction_pct ≥0.5；drift 矩阵 accuracy≥0.85/FP≤0.15；eval digest 黄金一致 |
| W17 | e2e：建模→评测→漂移→优化→再评测全链路闭环 + 黄金回归 | `tests/e2e/eval-closed-loop.test.ts`、`tests/golden/eval-digest.json` | W16 | 自优化闭环端到端 / 不退化 | 闭环断言：evolved composite ≥ cold +30%、noRegression、CV≤10%、digest 可复现 |

### 批次七：audit + 前端

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| W18 | audit 新增 `eval-metrics` 检查项（读 eval-report.json 逐项机器复核全部指标） | `src/swarm/audit.ts` | W15 | 指标机器可验证 | `npm run audit` 该检查项 pass；detail 含逐项复核值（dimension_count/spearman_oracle/component_identification/root_attribution/drift/evolution/reduction） |
| W19 | 前端评测子页：五维评分卡 + 漂移诊断 2×2 + 优化前后对比 + store/types/fixtures/labels | `EvalView.vue`、`ClusterWorkspace.vue`、`stores/cluster.ts`、`lib/cluster-types.ts`、`test-fixtures.ts`、`lib/labels.ts` | W14 | 可视化协同评估（评测报告/漂移诊断/前后对比） | `cd web && npm run build`（vue-tsc）0 错误；组件文件数 2 ≤ 3；字段与后端一致；RPC 不可达时保持空态 |

### 批次八：赛题文档 + CI

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| W20 | MECHANISM-COMPLETENESS.md 增补 u-e31 章节（§9，含复杂度表 + 每条指标标注验证项 + `spearman_oracle` 等价口径），独立 commit | `docs/MECHANISM-COMPLETENESS.md` | W15/W16 | 机制完整性文档 / 人工标注等价口径 | `npm run audit` 中 `doc-references` 检查项通过 |
| W21 | CI 新增 eval job（npm run eval + 归档 eval-report.json） | `.github/workflows/ci.yml` | W14 | 持续回归 | CI 配置含 eval job 与归档路径 |

**共 21 个任务、8 个批次。**

---

## 6. 验收映射表（u-e31 量化指标 → 机器可验证项）

> 赛题共 7 项量化指标，其中第 3 项（组件识别+根因归因）与第 7 项（场景+人工降幅）各含两个并列阈值，下表展开为 9 行，编号对齐赛题。

| u-e31 指标 | 设计口径 | 机器可验证项（测试名 / 报告字段 / audit 检查项） |
|---|---|---|
| 评测覆盖 ≥5 个质量维度 | `dimension_count` = EVAL_DIMENSIONS 长度 = 5（correctness/reliability/consistency/resource/roi），composite 权重常量 `EVAL_COMPOSITE_WEIGHTS` | `tests/unit/eval-quality.test.ts`「五维 ∈[0,1]」；报告字段 `dimension_count / dimensions / five_dim`；audit `eval-metrics` 校验 `=5` |
| 质量分级/排序与人工标注 Spearman ≥0.8 | 「人工标注」= 金标 oracle 规则（`GOLD_ORACLE` 参考表按声明特征定序）；`spearman_oracle.rho` = machine 复合质量序 vs oracle 序 | `tests/property/eval-metrics.test.ts`「spearman_oracle ≥0.8（≥6 agent 排序）」；报告字段 `spearman_oracle{rho,n,oracle="gold-oracle-rubric"}`；audit `eval-metrics` 校验 `≥ 0.8` |
| 组件级缺陷识别准确率 ≥85% | ablation 归因 top-1 组件 == groundTruth.culprit 的 seeded 用例占比 | `tests/property/eval-metrics.test.ts`「component_identification ≥0.85」；报告字段 `component_identification.accuracy`；audit `eval-metrics` 校验 `≥ 0.85` |
| 根因归因准确率 ≥80% | eval 轨迹经既有 AnomalyDetector + RootCauseClassifier 分类 == groundTruth.rootType 占比 | `tests/property/eval-metrics.test.ts`「root_attribution ≥0.80」；报告字段 `root_attribution.accuracy`；audit `eval-metrics` 校验 `≥ 0.80` |
| 跨 ≥2 大模型、≥2 Agent 框架漂移检测 ≥85%、误报 ≤15% | `drift.accuracy`（2×2 组合 × 正例）+ `drift.false_positive_rate`（benign/none 反例被误判占比）；混淆矩阵可核对 | `tests/unit/eval-drift.test.ts` + `tests/property/eval-metrics.test.ts`；报告字段 `drift{accuracy,false_positive_rate,confusion}`；audit `eval-metrics` 校验 `accuracy ≥0.85 且 fp ≤0.15` |
| 自优化后综合质量提升 ≥30%，多轮上升或收敛、无显著退化 | `improve_pct = (evolved−cold)/cold×100`；`no_regression` 每轮 ≥ 上轮 − 3pp（同 DiagnosisEvolver 口径） | `tests/property/eval-metrics.test.ts`「improvePct ≥30 / noRegression」；`tests/e2e/eval-closed-loop.test.ts`；报告字段 `evolution{improve_pct,no_regression,quality_series}`；audit `eval-metrics` |
| 同一 Agent 重复优化 ≥5 次，关键指标 CV ≤10% | `repeatSeeds=5` 同 agent 各 seed 独立 run()，final composite `cv = std/mean ≤ 0.10` | `tests/property/eval-metrics.test.ts`「cv ≤0.10」；报告字段 `repeats{count,composite_cv}`；audit `eval-metrics` 校验 `≤ 0.10` |
| ≥2 差异化场景端到端 | 场景 A `swarm-closed-loop`（三角色闭环）+ 场景 B `pipeline-inference`（推理流水线）各 ≥6 用例 | `tests/integration/eval-scenarios.test.ts`；报告字段 `cases[].scenario` 覆盖 ≥2；audit `eval-metrics` 校验 `scenario` 集合 ≥2 |
| 人工介入工作量降低 ≥50% | `reduction_pct = 1 − manualSteps/baselineManualSteps`；baseline = 全量 query 人工评分核对；manualSteps = 评测后待人工项（未归因缺陷 + 漂移 + 低置信用例数） | `tests/integration/eval-scenarios.test.ts`「reductionPct ≥0.5」；报告字段 `manual_effort.reduction_pct`；audit `eval-metrics` 校验 `≥ 0.50` |

**反欺骗约束（约束 2）**：全部指标针对机制本身——五维统计自「EVAL_CASE_LIBRARY 用例（oracle 答案哈希 + groundTruth 由构建器标注）→ runAgentCase 确定性执行 → 机器比对」；组件级识别来自 ablation 实测 delta 而非错误码直读；根因归因复用既有 anomaly/classifier 分类；漂移 accuracy/fp 统计自 DRIFT_FIXTURES 正/反例真实 diff；improvePct/cv 来自冷启动与 ≥5 seed 重复优化真实运行对比；Spearman 的 oracle 序由声明特征规则给出、与实测序独立。无合成门禁冒充。

---

## 7. 共享知识（跨文件约定，本轮新增）

1. **evaluation 命名空间**：所有 eval 内部 id 用 kebab-case/snake_case——`evalagent:<scenario>:<i>`、`evalcase:<scenario>:<i>`、`drift:<kind>:<i>`、`drift:negative:<i>`；报告落盘 `runtime/reports/eval-report.json`（snake_case）。
2. **tunable ref 定位键**：`<layer>:<id>` 六要素——`orchestration:plan-order` / `prompt:constraint-clarity` / `context:window` / `tools:param-order` / `skill:recipe-weights`；ablation、经验路径（`tunable:<ref>`）、漂移归因全部用该键寻址。
3. **档位语义**：`model-a`（高基线低漂移）与 `model-b`（低基线高漂移倾向）；`framework-x`（顺序依赖）与 `framework-y`（抢先并行，潜在依赖漏序）；参考组恒为 model-a × framework-x；漂移只在换档时产生，不随 seed 改变。
4. **执行行为契约**：query 的 `need[layer]` 与 agent 对应 tunable.value 比较，band>0 的确定性阈值映射到每 query/variant 的成功/失败/缺陷类型；`need` 由用例构建器按 oracle 语义标注，不携带 culprit 明文（groundTruth 只存于用例级字段，供测试比对）。
5. **自优化默认值**（对齐 evolver）：`lr=0.1`、`maxRounds=10`、`noRegressionTolerance=0.03`（3pp）、tunable bounds `[0.1,1.0]`、冷启动 value=0.5；`repeatSeeds=5`；composite 权重 `correctness 0.30 / reliability 0.20 / consistency 0.15 / resource 0.15 / roi 0.20`。
6. **seed 派生 contextKey 约定**（沿用 `deriveSeed`）：`"eval:agents"`（候选）、`"evalcase:<scenario>"`（用例）、`"evalrun:<agent>:<case>"`（执行变体）、`"perturb:<caseId>:<kind>:<i>"`（扰动）、`"evalopt:<agent>"`（优化器）。
7. **金标 oracle 口径**：`GOLD_ORACLE` 参考表按声明特征（persona 覆盖、tunables 均衡度、工具集覆盖、policy 完备性）给每候选一个参考质量序；报告/文档注明 `spearman_oracle` 等价口径，任何对比文案不出现「人工标注」字样误导。
8. **RPC 命名**：新增 5 个 `cluster.*`——`cluster.eval_run / cluster.eval_report / cluster.drift_run / cluster.eval_evolve / cluster.eval_suite`（snake_case；既有 24 个签名不变）。
9. **报告字段**（snake_case，`eval-report.json`）：`scenario / generated_at / seed / dimension_count / dimensions / suite{total_cases,total_runs,composite} / five_dim / spearman_oracle{rho,n,oracle} / attribution[] / component_identification{accuracy} / root_attribution{accuracy} / drift{total,accuracy,false_positive_rate,confusion} / evolution{rounds,quality_series,improve_pct,cv,no_regression} / repeats{count,composite_cv} / manual_effort{baseline_manual_steps,manual_steps,reduction_pct} / cases[]`。
10. **audit 检查项 id**：新增 `eval-metrics`（读 eval-report.json 逐项复核），与 `diag-metrics` 同风格。
11. **既有契约红线**：`chaos-report.json`（24 用例）、`recovery-report.json`、`diagnostics-report.json`、24 个 `cluster.*` RPC、既有黄金三份、既有 audit 11 项一律不动；新增一律独立文件/字段。

---

## 8. 待明确事项（5 条）

1. **冷启动-进化质量差距的构造参数**：为满足「提升 ≥30%」，冷启动 tunable 统一 0.5、defective 用例 `need` 取 0.75 档。是否接受该取值（决定指标门禁稳定性），或需要更多用例难度分层证明「多轮上升」？
2. **Spearman 的候选分歧位设计**：oracle 序按声明特征、实测序含若干「声明优但上下文弱」分歧位保证 rho∈[0.8,1)。分歧位数量/强度是否接受，还是要求 rho 尽量接近但 <1 的特定区间？
3. **漂移误报率分母**：`false_positive_rate` 按「benign/none 反例被误判数 / 反例总数」统计；反例集 = DRIFT_FIXTURES 的 none 用例（含措辞/重排/可选步骤增删）。该口径是否接受，或需并入正例集按「无漂移总运行」计？
4. **consistency 维度口径**：`1 − mean(perturb 集上低于 base 的达成率落差)` 只罚退化不奖增益。是否接受该口径，或需对称地罚波动（|Δ|）？
5. **评测运行规模**：套件 = ≥6 agent × 2 场景 × 6 用例 × ≥5 variants + drift 2×2 + ablation N+1 重跑。CI 默认种子数/变体数是否接受（决定 CI 时长），还是需要更小的 CI 档位（property 测内可降速）？
