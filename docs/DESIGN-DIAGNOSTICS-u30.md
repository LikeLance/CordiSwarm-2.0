# 架构设计：越用越准的 Agent 故障诊断——经验记忆自进化根因定位与归因分析（u-e30）

- 文档类型：增量架构设计（对应赛题 u-e30；在 `docs/DESIGN-DISTRIBUTED-SWARM.md` u-j10/u-e9 与 `docs/DESIGN-RECOVERY-u36.md` u-e36 之上增量推进）
- 作者：软件团队架构师（高见远）
- 范围：仅描述本轮增量；既有契约（24 混沌用例 / 19 个 `cluster.*` RPC / 397 用例测试 / 黄金哈希 / audit 检查项）不变
- 决策基线：主理人已拍板设计边界（确定性规则 + 评分机制、故障注入复用 chaos/FaultPlan、RPC 扩展沿用 snake_case、前端混沌视图下加诊断子页且组件文件 ≤3、零新增依赖、audit 新增诊断指标检查项）

---

## 1. 增量方案说明（对照复用映射表逐项说明）

### 1.1 运行轨迹统一结构化建模 → 新增 `diagnostics/trace.ts`（TraceSpan + TraceExporter）

**复用**：`DeterministicScheduler.eventLog()`（`scheduler.ts:235-242`，事件序列基座）+ `scheduler.now()` 逻辑步（唯一时间源）+ `canonicalJson/fnv1aHex`（`determinism.ts`，轨迹指纹与摘要基座）+ `ClusterNode.state/vv/stateRoot`（节点状态快照）+ swarm 三角色 `attempts`（`coordinator.ts:157-160`，决策轨迹可映射为编排层 span）+ `StepBoundary/TxRecord`（步骤与事务边界）。

**新增缺口**：统一 **TraceSpan 模型**，双层面覆盖：
- **编排层 span**：`task-decompose`（任务分解）/ `skill-dispatch`（Skill 调度）/ `context-pass`（上下文传递）；
- **Skill 执行层 span**：`skill-input` / `skill-output` / `tool-call`（API/工具调用）/ `anomaly`（异常信息）。

事件驱动收集（每个 span 由确定性代码路径产生，`TraceExporter.record()` 一次调用落一条），`traceId` 内 `seq` 从 0 递增保证确定性，`ref = fnv1aHex(canonicalJson(span))` 为不可变指纹，`digest(traceId)` 为整条轨迹的 FNV-1a 摘要（黄金哈希输入）。

**P1 降级**：不做跨进程分布式 trace 汇聚（进程内模拟口径与既有一致）；不做采样/降采样。

### 1.2 分层智能诊断 → 新增 `anomaly.ts` + `link-tracer.ts` + `classifier.ts`

**复用**：chaos/recovery 已能注入多种故障（`FaultPlan` 8 类 × 3 参数 + `RECOVERY_MATRIX` 4 类）；`ClusterNode.alive/crash/restart`（节点级失败语义）；`StepBoundary.state`（done/pending/running）作为步骤状态基线。

**新增缺口**：三层诊断管线，全部**确定性规则 + 评分**（主理人边界 1）：
1. **异常检测 `AnomalyDetector`**：从 `TraceSpan[]` 检出失败 span，按 6 种异常模式（节点失败 / 步骤超时 / 输出漂移 / 上下文丢失 / 工具调用异常 / 依赖链断裂）逐模式打分（0-1），输出 `failedNodes` 与 `patterns` 频次；
2. **链路追踪 `LinkTracer`**：沿 `parentId` 链与 `dependency` 传播方向回溯，构造从根因 span 到症状 span 的传播路径 `FaultLink[]`，输出影响范围（impactedNodes / impactedSpans）；
3. **根因分类 `RootCauseClassifier`**：≥6 类根因（Skill 逻辑错误 / Prompt 缺陷 / 上下文丢失 / 外部依赖异常 / 模型幻觉 / 工具调用错误 / 兜底 unknown），按规则表逐条命中加权打分（权重由自进化策略提供，冷启动为默认权重），取最高分类型为结论。「模型幻觉」用确定性特征模拟判定：输出与上下文不一致哈希 + 重复/漂移签名（见 §7.4）。

### 1.3 经验驱动自进化 → 新增 `experience.ts` + `evolver.ts`

**复用**：`swarm/experience.ts` 的 validate/dedup/retrieve top-k 思路（`experience.ts:12-119`）+ `swarm/feedback.ts` 的 Rank/Dedup/Limit 被动反馈注入思路（`feedback.ts:32-74`）。

**新增缺口**：
- **诊断经验沉淀 `DiagnosisExperienceStore`**：把「诊断轨迹指纹 + 根因结论 + 诊断成功/失败反馈」结构化落为 `DiagnosisExperience`（`traceSignature` + `rootCauseType` + `outcome` + `score`），支持按轨迹指纹/故障类型检索 top-k 辅助本次归因（作为分类打分先验）；
- **诊断策略自优化 `DiagnosisEvolver`**：基于历史成败自动调整分类规则权重（正确 +δ、错误 -δ，δ 为固定学习步长，确定性）+ 调整检索 top-k 与置信阈值；每次进化后对故障库全量重测，输出准确率序列 `accuracySeries`，直至收敛（连续 m 轮提升或稳定）——实现「越用越准、多轮收敛、无退化」。

**确定性纪律**：诊断模块位于 `distributed/`，禁 `Date.now`/`Math.random`/`crypto.randomBytes`；诊断经验不用时间戳排序，用 `round`（自进化轮次）作排序键（与 swarm 侧 `createdAt` 隔离）。

### 1.4 结构化诊断报告 + 可视化 → 新增 `report.ts` + 前端诊断子页

**复用**：`TieredRecoveryReport` 的报告字段约定（snake_case 落盘 `runtime/reports/`）+ `ClusterRuntime` RPC 门面模式（`cluster.ts`）+ 前端 `ClusterWorkspace` 子视图框架（`ClusterSubView` 五合一）+ `cluster-types.ts` 前后端字段一一对应约定。

**新增缺口**：
- **`DiagnosticReport`**：故障现象（failedNodes/failedSpans/anomalyPatterns/symptom）+ 根因结论（rootCauses/rootCauseType）+ 故障类型（groundTruthType 标注）+ 影响范围（impactScope）+ 诊断依据（evidence：anomalyScores/links/matchedRules/retrievedExperiences）+ 置信度（confidence）+ 量化指标（detectionAccuracy/attributionAccuracy/improvePct/cv/noRegression/manualEffort）；
- 新 RPC `cluster.diag_run / cluster.diag_report / cluster.diag_evolve / cluster.trace_export / cluster.diag_library`（snake_case，既有 19 个签名不变）；
- 前端「混沌视图 → 诊断」子页：span 瀑布 + 异常节点标记 + 根因分类结论 + 冷启动 vs 自进化后前后对比。新增组件文件 **1 个**（`DiagnosticsView.vue`）+ 修改 `ClusterWorkspace.vue` 加 tab = 2 个组件文件，**≤3，P0 保留**。

### 1.5 故障注入复用 → 新增 `fault-library.ts`（诊断故障库）

**复用**：`FaultPlan`/`SchedulerFaults` 注入机制（`scheduler.ts`）+ `RECOVERY_MATRIX` 数据驱动表风格（`chaos.ts:351-359`）+ `TxCoordinator`/`ClusterNode.crash`。

**新增缺口**：**诊断故障库 `DIAG_FAULT_LIBRARY`**——6 类根因 × 每类 ≥2 组参数 = ≥12 用例，每用例一个确定性注入脚本/参数表，产出带 `groundTruth`（真实根因类型 + 失败节点集合）的 `TraceFixture`，供检测准确率/归因准确率做机器比对。**不新造注入框架**：场景 B 直接复用 `SchedulerFaults` 网络类故障与 `crash()` 节点故障；场景 A 在 swarm 三角色轨迹构造时按参数表篡改确定性字段。

### 1.6 量化指标 → 指标门禁测试 + audit 检查项

- **覆盖 ≥5 类故障类型**：`covered_types`（`DIAG_FAULT_LIBRARY.rootType` 去重数）≥6；
- **失败节点/异常模式识别准确率 ≥85%**：`detection_accuracy`（真实失败 span 命中率 + 异常模式判定正确率，与 ground truth 机器比对）；
- **根因归因准确率 ≥80%**：`attribution_accuracy`（分类结论 == groundTruthType 的比例）；
- **自进化提升 ≥30% 且多轮收敛无退化**：`improve_pct`（evolved - cold）/ cold ×100 ≥30；`no_regression`；
- **同一故障重复诊断 ≥5 次 CV ≤10%**：同 faultId 派生 5 个 seed 变体跑诊断，`cv`（accuracy 标准差/均值）≤10%；
- **≥2 差异化场景端到端**：`scenarios` 报告覆盖 `swarm-closed-loop` 与 `pipeline-inference`；
- **人工介入降幅 ≥50%**：`manual_effort.reduction_pct`（基线全量人工核对步数 vs 诊断后需人工处理步数）。
- audit 新增 `diag-metrics` 检查项（读 `diagnostics-report.json` 校验全部七指标，与 `recovery-metrics` 同风格）。

### 1.7 P1 降级

| 项目 | 处置 |
|---|---|
| 前端诊断视图**交互式** drill-down（点击 span 展开原始 JSON 等） | P1：本轮只读展示（span 瀑布 + 徽标 + 前后对比柱），store 预留 `diag` 字段，交互下轮 |
| 跨任务诊断经验与 swarm `ExperienceStore` **互通** | P1：本轮独立 `DiagnosisExperienceStore`（字段异构、确定性约束不同），互通下轮 |
| 场景 B 对 **pipeline.json 全部 ≥40 任务**的完整复现 | P1：本轮取流水线关键子链（≥8 任务、依赖深度 ≥4 即可复现既有场景契约），完整复现下轮 |

---

## 2. 文件清单

### 2.1 新增（22 个）

| 相对路径 | 职责 |
|---|---|
| `runtime/src/distributed/diagnostics/trace.ts` | TraceSpan 模型（编排层 + Skill 执行层双面）+ TraceExporter（事件驱动收集 / traceId 确定性 / digest / jsonl 落盘） |
| `runtime/src/distributed/diagnostics/anomaly.ts` | AnomalyDetector：6 种异常模式检测 + 失败节点识别 + 逐模式评分 |
| `runtime/src/distributed/diagnostics/link-tracer.ts` | LinkTracer：沿 parent/依赖链回溯传播路径 + 影响范围统计 |
| `runtime/src/distributed/diagnostics/classifier.ts` | RootCauseClassifier：≥6 类根因规则表 + 加权打分 + 混淆矩阵 |
| `runtime/src/distributed/diagnostics/experience.ts` | DiagnosisExperience + DiagnosisExperienceStore（沉淀/去重/检索 top-k，round 排序） |
| `runtime/src/distributed/diagnostics/evolver.ts` | DiagnosisEvolver：分类规则权重自优化 + 策略快照 + 收敛判定 + EvolutionOutcome |
| `runtime/src/distributed/diagnostics/report.ts` | DiagnosticReport 组装 + 七指标计算（accuracy/cv/improve/manualEffort 等，纯函数） |
| `runtime/src/distributed/diagnostics/fault-library.ts` | DIAG_FAULT_LIBRARY：6 类根因 × ≥2 组 = ≥12 用例 + 确定性注入脚本（数据驱动表） |
| `runtime/src/distributed/diagnostics/pipeline.ts` | DiagPipeline：检测→追踪→分类三层编排 + runMatrix 矩阵执行器（产出 diagnostics-report.json） |
| `runtime/src/distributed/diagnostics/scenarios/swarm-closed-loop.ts` | 场景 A：swarm 三角色闭环轨迹 → TraceFixture（attempts/决策轨迹映射编排层 span） |
| `runtime/src/distributed/diagnostics/scenarios/pipeline-inference.ts` | 场景 B：分布式推理流水线轨迹 → TraceFixture（复用 SchedulerFaults/crash 注入） |
| `runtime/tests/unit/trace.test.ts` | TraceSpan 建模 / span 命名 / digest 确定性 / jsonl 落盘单测 |
| `runtime/tests/unit/anomaly.test.ts` | 6 种异常模式命中 + 失败节点识别单测 |
| `runtime/tests/unit/link-tracer.test.ts` | 传播路径构造 / 影响范围统计单测 |
| `runtime/tests/unit/classifier.test.ts` | 每类根因规则命中 + 加权打分 + unknown 兜底单测 |
| `runtime/tests/unit/diag-evolver.test.ts` | 权重更新确定性 / 收敛判定 / 策略快照单测 |
| `runtime/tests/property/diagnostics-accuracy.test.ts` | 七指标统计断言（分类 ≥85% / 归因 ≥80% / CV ≤10% / 提升 ≥30% / 降幅 ≥50%） |
| `runtime/tests/chaos/diag-fault-matrix.test.ts` | 诊断故障库数据驱动用例组（走 DiagPipeline，含复用 FaultPlan 注入） |
| `runtime/tests/integration/diagnostics-scenarios.test.ts` | 2 场景端到端 + 人工介入降幅口径 |
| `runtime/tests/e2e/diagnostics-closed-loop.test.ts` | 注入→检测→追踪→分类→沉淀→再诊断全链路闭环 |
| `runtime/tests/golden/diag-digest.json` | 诊断轨迹 / 报告摘要确定性黄金哈希 |
| `web/src/components/cluster/DiagnosticsView.vue` | 诊断子页：span 瀑布 + 异常标记 + 根因结论 + 冷启动/自进化前后对比 |

### 2.2 修改（13 个，全部为扩展式修改）

| 相对路径 | 修改内容 |
|---|---|
| `runtime/src/distributed/cluster.ts` | ClusterRuntime 新增 5 个方法：diagRun / diagReport / diagEvolve / traceExport / diagLibrary（内部组装 diagnostics 模块，不改既有 19 个方法签名） |
| `runtime/src/server.ts` | route() 新增 5 个 `cluster.*` RPC；CLI 新增 `diag` 分支（跑矩阵 + 落盘 diagnostics-report.json） |
| `runtime/src/swarm/audit.ts` | runAudit 新增「诊断指标」检查项 `diag-metrics`（读 diagnostics-report.json 校验七指标） |
| `runtime/package.json` | scripts 新增 `diag`（`node src/server.ts diag`）；`audit` 前置依赖文档更新 |
| `runtime/tests/golden/golden-digest.ts` | 新增 `computeDiagEntries()` + `writeDiagGoldenFile()`（诊断轨迹 digest 黄金条目） |
| `.github/workflows/ci.yml` | 新增 diag job（`npm run diag` + 归档 diagnostics-report.json；chaos job 保持不变） |
| `web/src/lib/cluster-types.ts` | 新增 DiagnosticReport / TraceSpan / Anomaly / RootCause / EvolutionOutcome / DiagFaultSpec 前端类型（与后端 JSON 字段一一对应）+ `ClusterSubView` 增 `'diagnostics'` |
| `web/src/stores/cluster.ts` | 新增 diag / diagReport / diagEvolve 状态与轮询动作（既有字段不动） |
| `web/src/test-fixtures.ts` | cluster.diag_* 组件测试夹具 |
| `web/src/lib/labels.ts` | 诊断视图中文文案表（span 类型 / 根因类型 / 异常模式 / 指标标签） |
| `web/src/components/cluster/ClusterWorkspace.vue` | 子视图集合新增「诊断」tab（切换 DiagnosticsView） |
| `docs/MECHANISM-COMPLETENESS.md` | 增补 u-e30 章节（§8，独立 commit） |

> 统计：新增 22（11 源码 + 10 测试/黄金 + 1 前端组件），修改 13。**零新增依赖**。

---

## 3. 数据结构与接口（关键 TS 定义）

```ts
// ── diagnostics/trace.ts ─────────────────────────────────────────
export type TraceLayer = "orchestration" | "skill-execution";

/** 编排层：task-decompose / skill-dispatch / context-pass；执行层：skill-input / skill-output / tool-call / anomaly */
export type SpanKind =
  | "task-decompose" | "skill-dispatch" | "context-pass"
  | "skill-input" | "skill-output" | "tool-call" | "anomaly";

export interface TraceSpan {
  spanId: string;             // `${traceId}:${seq}`，确定性生成
  traceId: string;            // 一次诊断运行标识（`trace:<scenario>:<faultId>:<variantSeed>`）
  seq: number;                // 0 递增的确定性序号
  parentId: string | null;    // 父 span（链路追踪沿此回溯）
  layer: TraceLayer;
  kind: SpanKind;
  nodeId: string;             // 执行节点
  agentId: string;            // 执行 Agent
  taskId: string;
  skillId?: string;           // Skill 执行层必填
  beginStep: number;          // 逻辑步（scheduler.now()，禁止 Date.now）
  endStep?: number;
  status: "ok" | "failed" | "pending";
  input?: unknown;            // 输入摘要（canonicalJson 化）
  output?: unknown;           // 输出摘要
  error?: { code: string; message: string };   // 异常信息（code 为确定性错误码）
  contextHash?: string;       // 上下文快照哈希（上下文丢失检测依据）
  ref: string;                // fnv1aHex(canonicalJson(span))，不可变指纹
}

/** 事件驱动收集器：每条 span 一次 record() 落定，禁止事后修改 */
export class TraceExporter {
  constructor(opts: { seed: number; scenario: string; faultId: string });
  record(span: Omit<TraceSpan, "spanId" | "ref">): TraceSpan;
  spans(): TraceSpan[];                            // 按 seq 升序
  traceId(): string;
  digest(): string;                                // FNV-1a(canonicalJson(spans)) —— 黄金哈希输入
  exportJsonl(outDir: string): string;             // 落盘 `<traceId>.jsonl`（确定性逐行 JSON）
}

// ── diagnostics/anomaly.ts ────────────────────────────────────────
export type AnomalyPattern =
  | "node-failure"      // 节点失败（failed span 且节点状态异常/死亡）
  | "step-timeout"      // 步骤超时（failed 且 endStep 缺失超阈值）
  | "output-drift"      // 输出漂移（output 与上下文哈希不一致，模型幻觉特征）
  | "context-loss"      // 上下文丢失（context-pass 与 skill-input 的 contextHash 不一致）
  | "tool-error"        // 工具调用异常（tool-call span error 存在）
  | "dependency-chain"; // 依赖链断裂（父 span failed 且子 span pending）

export interface Anomaly {
  id: string;            // `anom:<spanId>`
  spanId: string;
  nodeId: string;
  pattern: AnomalyPattern;
  score: number;         // 0-1，确定性打分
  evidence: string[];    // 命中证据（如 "contextHash:mismatch:a≠b"）
}

export interface AnomalyReport {
  traceId: string;
  anomalies: Anomaly[];
  failedNodes: string[];
  patterns: Record<AnomalyPattern, number>;   // 各模式命中频次
  hitCount: number;       // 命中真实失败 span 数（与 groundTruth 比对）
  totalCount: number;     // 真实失败 span 总数
  detectionAccuracy: number;  // hitCount / max(totalCount,1)（指标 2 分母）
}

export class AnomalyDetector {
  constructor(opts: { timeoutSteps?: number; driftThreshold?: number; seed: number });
  detect(spans: TraceSpan[]): AnomalyReport;    // 纯函数、确定性、禁随机
}

// ── diagnostics/link-tracer.ts ────────────────────────────────────
export interface LinkNode { spanId: string; nodeId: string; kind: SpanKind; step: number; status: string; }
export interface FaultLink {
  id: string;              // `link:<rootSpanId>`
  rootSpanId: string;      // 根因 span（链路起点）
  rootNodeId: string;
  path: LinkNode[];        // 根因 → 症状传播路径（沿 parentId/依赖回溯）
  hopCount: number;        // 传播跳数
  score: number;           // 路径置信度（沿 path 各 span 异常分均值）
}
export interface LinkTraceResult {
  traceId: string;
  links: FaultLink[];
  impactedNodes: string[];   // 影响范围：路径上全部节点
  impactedSpans: string[];
  impactedTasks: string[];
}

export class LinkTracer {
  trace(spans: TraceSpan[], anomalies: Anomaly[]): LinkTraceResult;   // 确定性
}

// ── diagnostics/classifier.ts ─────────────────────────────────────
export type RootCauseType =
  | "skill-logic"        // Skill 逻辑错误
  | "prompt-defect"      // Prompt 缺陷
  | "context-loss"       // 上下文丢失
  | "external-dep"       // 外部依赖异常
  | "model-hallucination"// 模型幻觉
  | "tool-call"          // 工具调用错误
  | "unknown";           // 兜底

export interface ClassifierRule {
  name: string;                 // 如 "ctx-hash-mismatch" / "tool-api-error" / "drift-signature"
  pattern: AnomalyPattern;      // 依赖的异常模式
  target: RootCauseType;        // 命中的根因类型
  weight: number;               // 权重（由策略提供，冷启动=默认）
  evidence: string;
}

export interface RootCause {
  rootSpanId: string;
  type: RootCauseType;
  score: number;             // 归一化置信度（命中加权和 / 总权重）
  hitCount: number;
  matchedRules: string[];    // 命中的规则名
  rationale: string[];       // 确定性依据（可读）
}

export interface ClassificationReport {
  traceId: string;
  causes: RootCause[];
  coveredTypes: RootCauseType[];         // 本轮覆盖的根因类型（指标 1）
  attributionAccuracy: number;           // 分类结论 == groundTruthType 的比例（指标 3）
  confusion: Record<string, Record<string, number>>;   // 混淆矩阵（机器可核对）
}

export class RootCauseClassifier {
  constructor(opts: { rules: ClassifierRule[]; seed: number });
  classify(spans: TraceSpan[], anomalies: Anomaly[], links: LinkTraceResult,
           priors?: Array<{ type: RootCauseType; weight: number }>): ClassificationReport;
}

// ── diagnostics/experience.ts ─────────────────────────────────────
export interface DiagnosisExperience {
  id: string;                  // `dexp:<faultId>:<round>`
  traceSignature: string;      // 轨迹指纹：fnv1aHex(canonicalJson(spans 特征))（检索键）
  faultId: string;
  rootCauseType: RootCauseType;
  diagnosticPath: string[];    // 诊断轨迹（检测→追踪→分类的规则/结论链）
  outcome: "correct" | "wrong";// 诊断成功/失败反馈（与 groundTruth 比对）
  score: number;
  round: number;               // 自进化轮次（确定性排序键，替代 createdAt）
}
export class DiagnosisExperienceStore {
  record(exp: DiagnosisExperience): boolean;               // 校验 + 去重（同 traceSignature+outcome 判重）
  retrieve(query: { signature: string; faultId?: string }, k?: number): DiagnosisExperience[];
  list(): DiagnosisExperience[];
}

// ── diagnostics/evolver.ts ────────────────────────────────────────
export interface EvolverStrategy {
  ruleWeights: Record<string, number>;   // 规则名 → 权重（自优化对象）
  topK: number;                          // 经验检索 top-k（冷启动 0）
  confidenceThreshold: number;           // 低置信根因标记阈值
  rounds: number;
}
export interface EvolutionOutcome {
  rounds: number;
  accuracySeries: number[];              // 每轮 attributionAccuracy（收敛曲线）
  cv: number;                            // 同一故障重复诊断 accuracy 变异系数（指标 5）
  improvePct: number;                    // (evolved - cold) / cold ×100（指标 4）
  noRegression: boolean;                 // 每轮 ≥ 上轮 - tolerance（无显著退化）
}
export class DiagnosisEvolver {
  constructor(opts: { store: DiagnosisExperienceStore; library: DiagFaultSpec[]; seed: number;
                      lr?: number; maxRounds?: number; noRegressionTolerance?: number });
  coldStart(): EvolverStrategy;                       // 默认权重 + topK=0
  step(strategy: EvolverStrategy): EvolverStrategy;   // 按历史成败 ±lr 更新权重（确定性）
  run(fixtureFactory: (fault: DiagFaultSpec, variantSeed: number) => TraceFixture,
      rounds?: number): { series: EvolverStrategy[]; outcome: EvolutionOutcome };
}

// ── diagnostics/report.ts ─────────────────────────────────────────
export interface DiagnosticReport {
  reportId: string;              // `diag:<traceId>`
  traceId: string;
  scenario: "swarm-closed-loop" | "pipeline-inference";
  faultId: string;
  groundTruthType: RootCauseType;            // 注入真实根因（故障库标注，机器可核对）
  phenomenon: { failedNodes: string[]; failedSpans: string[]; anomalyPatterns: AnomalyPattern[]; symptom: string };
  rootCauses: RootCause[];
  rootCauseType: RootCauseType;              // 结论：最高分类型
  impactScope: { impactedNodes: string[]; impactedSpans: string[]; impactedTasks: string[] };
  evidence: { anomalyScores: Anomaly[]; links: FaultLink[];
              matchedRules: string[]; retrievedExperiences: Array<{ expId: string; score: number }> };
  confidence: number;                        // 最高分根因置信度 0-1
  accuracy: { detectionAccuracy: number; attributionAccuracy: number };
  evolution: { rounds: number; improvePct: number; cv: number; noRegression: boolean };
  manualEffort: { baselineManualSteps: number; manualSteps: number; reductionPct: number };
  traceDigest: string;                       // 轨迹摘要（黄金哈希输入）
}

// ── diagnostics/fault-library.ts ──────────────────────────────────
export interface TraceFixture {
  traceId: string;
  seed: number;
  scenario: string;
  spans: TraceSpan[];
  groundTruth: { faultId: string; rootType: RootCauseType; failedNodes: string[]; failedSpans: string[] };
}
export interface DiagFaultSpec {
  id: string;
  rootType: RootCauseType;                   // ground truth 根因（coveredTypes 计数源）
  scenario: "swarm-closed-loop" | "pipeline-inference";
  layer: TraceLayer;                         // 注入层
  params: Record<string, number | string[]>; // 注入参数表
  /** 确定性注入脚本：接收基础轨迹构建器，按参数篡改 span 字段/节点状态，产出带 groundTruth 的 fixture */
  inject(base: (variantSeed: number) => TraceSpan[], opts: { seed: number }): TraceFixture;
}
/** 数据驱动故障库：6 类根因 × ≥2 组参数 = ≥12 用例（新增用例只加表行） */
export const DIAG_FAULT_LIBRARY: readonly DiagFaultSpec[];

// ── diagnostics/pipeline.ts ───────────────────────────────────────
export class DiagPipeline {
  constructor(opts: { exporter: TraceExporter; detector: AnomalyDetector; tracer: LinkTracer;
                      classifier: RootCauseClassifier; store: DiagnosisExperienceStore; seed: number });
  run(fixture: TraceFixture, strategy: EvolverStrategy): DiagnosticReport;   // 单次诊断
  runMatrix(opts: { strategy: EvolverStrategy; library?: DiagFaultSpec[]; variants?: number }): DiagnosticsReport;
}
export interface DiagnosticsReport {   // diagnostics-report.json（audit 数据源）
  generatedAt: string;
  scenario: string;                    // "swarm-closed-loop"
  total: number; passed: number;
  coldStart: { detectionAccuracy: number; attributionAccuracy: number };
  evolved: { detectionAccuracy: number; attributionAccuracy: number };
  coveredTypes: RootCauseType[];
  evolution: { rounds: number; improvePct: number; cv: number; noRegression: boolean };
  manualEffort: { baselineManualSteps: number; manualSteps: number; reductionPct: number };
  cases: DiagnosticReport[];
}
export function runDiagnostics(opts?: { seeds?: number[]; rounds?: number }): DiagnosticsReport;
```

**与既有类型的关系**：`TraceSpan` 独立新增，但 `spanId` 命名遵循 `StepBoundary.stepId`（`taskId:seq`）同族约定；`beginStep/endStep` 复用 `scheduler.now()` 逻辑步语义；`nodeId` 对齐 `ClusterNode.id`；场景 B 的 `tool-call` span 复用 `TxCoordinator`/`SchedulerFaults` 注入语义；`DiagnosticReport.accuracy` 与 `ChaosCase.consistencyRate` 同属「机器可核对指标」族。swarm 侧 `Attempt`（决策轨迹）与 `Experience`（跨任务经验）**不修改**，仅被场景 A 读取映射为编排层 span。

**调用关系**：`ClusterRuntime` 新增持有 `DiagPipeline`（内含 exporter/detector/tracer/classifier/store/evolver），是 5 个新 RPC 与 `runDiagnostics` 矩阵的唯一门面；`runDiagnostics` 复用 `DIAG_FAULT_LIBRARY`（数据驱动）与两个场景 fixture 构建器；`DiagnosisEvolver.run` 以 `DiagPipeline.runMatrix` 为评估函数驱动收敛。

---

## 4. 程序调用流程（时序图）

### 4.1 轨迹捕获（编排层 + 执行层 span 落盘）

```mermaid
sequenceDiagram
    participant A as 场景构建器(scenarios/*)
    participant E as TraceExporter(trace.ts)
    participant S as DeterministicScheduler/Coordinator
    participant F as DIAG_FAULT_LIBRARY(注入)
    A->>S: 推进执行（调度器步进 / swarm dispatch）
    loop 每步执行
        S->>E: record(task-decompose / skill-dispatch / context-pass) —— 编排层 span
        S->>E: record(skill-input / skill-output / tool-call) —— 执行层 span
    end
    F->>A: 按参数表注入故障（篡改 contextHash / error / crash 节点）→ 追加 anomaly span
    A->>E: 产出 TraceFixture{spans, groundTruth}
    E->>E: digest = FNV-1a(canonicalJson(spans))，span.ref 逐条冻结
    E-->>A: fixture.traceId = trace:<scenario>:<faultId>:<variantSeed>
    Note over E: 确定性：seq 递增、beginStep=逻辑步、无 Date.now/Math.random<br/>exportJsonl 落盘 <traceId>.jsonl（trace_export 数据源）
```

### 4.2 分层诊断管线（检测 → 追踪 → 分类）

```mermaid
sequenceDiagram
    participant P as DiagPipeline
    participant D as AnomalyDetector
    participant T as LinkTracer
    participant C as RootCauseClassifier
    participant X as DiagnosisExperienceStore
    P->>P: run(fixture, strategy)
    P->>D: detect(spans)
    D->>D: 逐 span 判定 6 种模式（超时/漂移/上下文哈希不一致/工具错误…）打分
    D-->>P: AnomalyReport{failedNodes, patterns, detectionAccuracy}
    P->>T: trace(spans, anomalies)
    T->>T: 沿 parentId/依赖回溯构造 FaultLink[]（根因→症状传播路径）
    T-->>P: LinkTraceResult{links, impactedNodes/Spans/Tasks}
    P->>X: retrieve(traceSignature, topK)
    X-->>P: 历史结论先验 priors[{type,weight}]
    P->>C: classify(spans, anomalies, links, priors)
    C->>C: 规则表逐条命中加权打分（权重来自 strategy.ruleWeights）
    C-->>P: ClassificationReport{causes, coveredTypes, attributionAccuracy, confusion}
    P->>P: 组装 DiagnosticReport（现象/结论/影响范围/依据/置信度/指标）
    Note over P: 反欺骗：accuracy 全部与 fixture.groundTruth 机器比对，无合成门禁
```

### 4.3 自进化闭环（诊断 → 经验沉淀 → 策略更新 → 再诊断）

```mermaid
sequenceDiagram
    participant P as DiagPipeline
    participant S as DiagnosisExperienceStore
    participant V as DiagnosisEvolver
    participant L as DIAG_FAULT_LIBRARY
    P->>P: 冷启动 runMatrix(默认权重, topK=0)
    P->>P: 逐用例与 groundTruth 比对 → outcome=correct|wrong
    P->>S: record(DiagnosisExperience{traceSignature, rootCauseType, outcome, round})
    S->>S: validate + dedup（同签名+outcome 判重）→ 落库
    V->>V: step(strategy)：正确 +lr、错误 -lr 更新规则权重；topK 递增；阈值收敛
    loop 多轮直至收敛
        V->>P: runMatrix(新策略)
        P-->>V: accuracySeries.push(attributionAccuracy)
        V->>V: 连续 m 轮提升/稳定 → 收敛；每轮 ≥ 上轮 - tolerance 保无退化
    end
    V-->>V: EvolutionOutcome{rounds, accuracySeries, cv, improvePct, noRegression}
    V-->>P: evolved 策略 + 经验先验 → 再诊断（准确率应 ≥ 冷启动 +30%）
    Note over S: 确定性：权重更新按固定 ±lr、经验按 round 排序，无随机源<br/>同一故障 variantSeed 重复诊断 ≥5 次 → cv ≤ 10%（指标 5）
```

---

## 5. 有序任务列表

> 每批完成后执行 `cd runtime && npm run build && npm run test` 验证增量；黄金文件用 `GOLDEN_UPDATE=1 npm run golden` 显式更新。

### 批次一：轨迹建模基座

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| V01 | TraceSpan 模型 + TraceExporter（span 命名 / 双层面 / digest / exportJsonl）+ 单测 | `diagnostics/trace.ts`、`tests/unit/trace.test.ts` | — | 运行轨迹统一结构化建模（编排层 + Skill 执行层） | 单测通过：seq 递增确定性、同 seed 两次 digest 相同、span.ref 不可变、jsonl 落盘行序稳定 |
| V02 | golden 扩展：diag 轨迹摘要黄金条目 | `tests/golden/golden-digest.ts`、`tests/golden/diag-digest.json` | V01 | 诊断轨迹确定性 | `npm run golden` 通过；`GOLDEN_UPDATE=1` 可显式更新 |

### 批次二：诊断故障库 + 场景

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| V03 | DIAG_FAULT_LIBRARY：6 类根因 × ≥2 组 = ≥12 用例（数据驱动注入脚本 + groundTruth 标注） | `diagnostics/fault-library.ts` | V01 | 覆盖 ≥5 类典型故障类型 | 单测（随 V04 起）：`coveredTypes` 去重数 ≥6；每用例 groundTruth.failedSpans 非空且 traceId 确定性 |
| V04 | 场景 A fixture 构建器（swarm 三角色 attempts → 编排层 span 映射） | `diagnostics/scenarios/swarm-closed-loop.ts` | V03 | 差异化场景 1 端到端 | 同 seed 两次 fixture.digest 相同；场景 A 用例数 ≥6（6 类各至少 1 例） |
| V05 | 场景 B fixture 构建器（推理流水线 + 复用 SchedulerFaults/crash 注入） | `diagnostics/scenarios/pipeline-inference.ts` | V03 | 差异化场景 2 端到端 / 故障注入复用 | 同 seed 两次 fixture.digest 相同；场景 B 用例数 ≥6；注入走既有 FaultPlan 机制不新造 |

### 批次三：分层诊断管线

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| V06 | AnomalyDetector（6 种异常模式 + 失败节点识别 + 评分）+ 单测 | `diagnostics/anomaly.ts`、`tests/unit/anomaly.test.ts` | V01/V03 | 全局轨迹异常检测 | 单测通过：每模式命中证据可复核；detectionAccuracy 与 groundTruth 比对正确 |
| V07 | LinkTracer（传播路径 + 影响范围）+ 单测 | `diagnostics/link-tracer.ts`、`tests/unit/link-tracer.test.ts` | V06 | 故障链路追踪 | 单测通过：path 沿 parentId 回溯正确、impacted 集合与预期一致 |
| V08 | RootCauseClassifier（≥6 类规则表 + 加权打分 + 混淆矩阵）+ 单测 | `diagnostics/classifier.ts`、`tests/unit/classifier.test.ts` | V06/V07 | 根因分类 ≥5 类 | 单测通过：6 类各命中一例、unknown 兜底、score 归一化、confusion 可核对 |

### 批次四：自进化闭环

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| V09 | DiagnosisExperienceStore（沉淀/去重/检索 top-k）+ 单测 | `diagnostics/experience.ts`、`tests/unit/diag-evolver.test.ts`（前半） | V08 | 经验记忆沉淀与检索 | 单测通过：去重判据生效、round 排序稳定、retrieve 打分确定性 |
| V10 | DiagnosisEvolver（权重 ±lr 更新 / 收敛判定 / 策略快照）+ 单测 | `diagnostics/evolver.ts`、`tests/unit/diag-evolver.test.ts`（后半） | V09 | 诊断策略自优化 / 越用越准 / 无退化 | 单测通过：同 seed 两次 step 结果一致；连续轮次 accuracy 不降；收敛时 noRegression=true |

### 批次五：报告 + 管线 + 矩阵 + CLI

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| V11 | DiagnosticReport 组装 + 七指标纯函数（accuracy/cv/improve/manualEffort/reductionPct） | `diagnostics/report.ts` | V08/V10 | 结构化诊断报告 / 量化指标口径 | report 字段齐全；reductionPct 口径：1 − manualSteps/baselineManualSteps，纯函数可单测 |
| V12 | DiagPipeline.run + runMatrix + runDiagnostics（落盘 diagnostics-report.json） | `diagnostics/pipeline.ts` | V06–V11 | 分层诊断管线编排 | 单测/集成：矩阵 total ≥12、七指标字段齐全、同 seed 两次 digest 相同 |
| V13 | ClusterRuntime 5 方法 + server.ts 5 个 RPC + CLI `diag` 分支 + package.json script | `distributed/cluster.ts`、`src/server.ts`、`runtime/package.json` | V12 | 诊断对外能力 | `npm run diag` 落盘 diagnostics-report.json；既有 19 个 RPC 签名不变；server 路由冒烟通过 |

### 批次六：指标门禁 + 混沌 + 集成 + e2e

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| V14 | property 测试：七指标统计断言（分类 ≥85% / 归因 ≥80% / CV ≤10% / 提升 ≥30% / 降幅 ≥50%） | `tests/property/diagnostics-accuracy.test.ts` | V12 | 全部量化指标（统计断言） | ≥300 组合全绿（6 类 × 5 variant × ≥10 seed）；失败打印 seed |
| V15 | 混沌联动：诊断故障库数据驱动用例组（复用 FaultPlan 注入路径） | `tests/chaos/diag-fault-matrix.test.ts` | V12 | 故障注入复用 + 数据驱动 | 每用例 traceDigest 确定性、coveredTypes 覆盖 ≥6 类、全 pass |
| V16 | integration：2 场景端到端 + 人工介入降幅口径 + 黄金回归 | `tests/integration/diagnostics-scenarios.test.ts`、`tests/golden/diag-digest.json` | V14/V15 | ≥2 差异化场景端到端 / 人工介入降幅 ≥50% | 两场景各 ≥6 用例全绿；reductionPct ≥50；diag digest 黄金一致 |
| V17 | e2e：注入→检测→追踪→分类→经验沉淀→再诊断全链路闭环 | `tests/e2e/diagnostics-closed-loop.test.ts` | V16 | 自进化闭环端到端 | 闭环断言：evolved.attributionAccuracy ≥ cold +30%、cv ≤10%、digest 可复现 |

### 批次七：audit + 前端

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| V18 | audit 新增 `diag-metrics` 检查项（读 diagnostics-report.json 校验七指标） | `src/swarm/audit.ts` | V14 | 指标机器可验证 | `npm run audit` 该检查项 pass；detail 含七指标复核 |
| V19 | 前端诊断子页：span 瀑布 + 异常标记 + 根因结论 + 前后对比 + store/types/fixtures/labels | `DiagnosticsView.vue`、`ClusterWorkspace.vue`、`stores/cluster.ts`、`lib/cluster-types.ts`、`test-fixtures.ts`、`lib/labels.ts` | V13 | 可视化协同与前后对比 | `cd web && npm run build`（vue-tsc）0 错误；组件文件数 2 ≤ 3；字段与后端一致 |

### 批次八：赛题文档 + CI

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| V20 | MECHANISM-COMPLETENESS.md 增补 u-e30 章节（§8，含复杂度表 + 每条指标标注验证项），独立 commit | `docs/MECHANISM-COMPLETENESS.md` | V14–V16 | 机制完整性文档 | `npm run audit` 中 `doc-references` 检查项通过 |
| V21 | CI 新增 diag job（npm run diag + 归档 diagnostics-report.json） | `.github/workflows/ci.yml` | V13 | 持续回归 | CI 配置含 diag job 与归档路径 |

**共 21 个任务、8 个批次。**

---

## 6. 验收映射表（七项量化指标 → 机器可验证项）

| u-e30 指标 | 设计口径 | 机器可验证项（测试名 / 报告字段 / audit 检查项） |
|---|---|---|
| 覆盖 ≥5 类典型故障类型并准确分类 | `covered_types` = `DIAG_FAULT_LIBRARY.rootType` 去重数 ≥6（skill-logic / prompt-defect / context-loss / external-dep / model-hallucination / tool-call） | `tests/unit/classifier.test.ts`「6 类各命中一例」；报告字段 `covered_types`；audit `diag-metrics` 校验 `covered_types.length ≥ 6` |
| 失败节点/异常模式识别准确率 ≥85% | `detection_accuracy` = 命中真实失败 span 数 / 真实失败 span 总数（与 fixture.groundTruth 机器比对） | `tests/property/diagnostics-accuracy.test.ts`「detectionAccuracy ≥0.85（≥300 组合）」；报告字段 `coldStart/evolved.detectionAccuracy`；audit `diag-metrics` 校验 `≥ 0.85` |
| 根因归因准确率 ≥80% | `attribution_accuracy` = 分类结论 == groundTruthType 的用例比例（混淆矩阵可核对） | `tests/property/diagnostics-accuracy.test.ts`「attributionAccuracy ≥0.80」；报告字段 `attributionAccuracy`；audit `diag-metrics` 校验 `≥ 0.80` |
| 自进化后提升 ≥30%，多轮持续上升或收敛、无显著退化 | `improve_pct = (evolved − cold) / cold ×100 ≥ 30`；`no_regression` = 每轮 accuracy ≥ 上轮 − tolerance（3pp） | `tests/property/diagnostics-accuracy.test.ts`「improvePct ≥30 / noRegression=true」；`tests/e2e/diagnostics-closed-loop.test.ts`；报告字段 `evolution.improvePct / noRegression`；audit `diag-metrics` |
| 同一故障重复诊断 ≥5 次，关键指标 CV ≤10% | 同 faultId 派生 5 个 variantSeed，同策略诊断，`cv = std(accuracy)/mean(accuracy) ≤ 0.10` | `tests/property/diagnostics-accuracy.test.ts`「cv ≤10（≥5 次重复）」；报告字段 `evolution.cv`；audit `diag-metrics` 校验 `≤ 0.10` |
| ≥2 个差异化应用场景端到端 | 场景 A `swarm-closed-loop`（swarm 三角色闭环）+ 场景 B `pipeline-inference`（推理流水线）各 ≥6 用例 | `tests/integration/diagnostics-scenarios.test.ts`；报告字段 `scenario`（两场景报告并存）；audit `diag-metrics` 校验 `scenarios 覆盖 ≥2` |
| 人工排障介入工作量降低 ≥50% | `reduction_pct = 1 − manualSteps/baselineManualSteps ≥ 0.50`；baseline = 全量 span 人工核对（span 数 × 2 步）；manualSteps = 诊断后待人工项（异常数 + 漏检数 + 低置信根因数） | `tests/integration/diagnostics-scenarios.test.ts`「reductionPct ≥50」；报告字段 `manualEffort.reductionPct`；audit `diag-metrics` 校验 `≥ 0.50` |

**反欺骗约束（约束 2）**：所有指标断言针对机制本身——`detectionAccuracy/attributionAccuracy` 统计自「真实故障注入（DIAG_FAULT_LIBRARY.groundTruth）→ 诊断管线 → 机器比对」全流程，groundTruth 由注入脚本标注、非人工填写；`improvePct` 来自同故障库冷启动/自进化两次真实运行对比；`cv` 来自同 faultId 不同 variantSeed 的真实重复诊断；`reductionPct` 由 `report.ts` 纯函数按 span/异常/漏检/低置信计数计算。无合成门禁冒充。

---

## 7. 共享知识（跨文件约定，本轮新增）

1. **span 命名**：`spanId = <traceId>:<seq>`（seq 从 0 递增）；`traceId = trace:<scenario>:<faultId>:<variantSeed>`；父链 `parentId` 指向直接父 spanId，链路追踪仅沿此回溯 + `dependency` 传播方向（同层依赖按 `skill-dispatch → skill-input → skill-output` 时序推导）。
2. **双层面字段约定**：编排层 span 必填 `taskId`（可无 skillId）；Skill 执行层 span 必填 `skillId`；`tool-call` 必填 `error.code`（异常信息结构化）；`context-pass` 必填 `contextHash`，`skill-input` 的 `contextHash` 与父 `context-pass` 不一致即判上下文丢失。
3. **诊断故障库格式**：`DIAG_FAULT_LIBRARY` 数据表（新增用例只加行）字段 `{ id, rootType, scenario, layer, params, inject }`；`id = <rootType>-<变体>`（如 `model-hallucination-drift-a`）；groundTruth 由 `inject()` 内部标注，禁止运行时改写。
4. **模型幻觉确定性特征**：注入侧生成「漂移签名」——输出与输入上下文不一致哈希（`outputHash ≠ expectedHash`）或重复率/漂移率超阈值（`driftThreshold=0.6`）；检测侧 `output-drift` 模式读取该签名，不依赖真实 LLM。
5. **自优化参数默认值**：`lr=0.1`（固定学习步长）、`maxRounds=10`、`noRegressionTolerance=0.03`（3pp）、`topK` 冷启动 0 / 进化后 3、`confidenceThreshold=0.6`；CV 口径 `cv = std/mean`（同 faultId 5 个 variantSeed）。
6. **seed 派生 contextKey 约定**（沿用 `deriveSeed`）：新增 `"diag:<faultId>"`（用例种子）、`"diag:<faultId>:<variantSeed>"`（重复诊断变体）、`"diagclass:<rule>"`（分类规则 RNG 预留）、`"diagevolve"`（进化器）、`"trace:<scenario>"`（轨迹构建）。
7. **RPC 命名**：新增 5 个 `cluster.*`——`cluster.diag_run / cluster.diag_report / cluster.diag_evolve / cluster.trace_export / cluster.diag_library`（snake_case，既有 19 个签名不变）。
8. **报告字段**（snake_case，落盘 `runtime/reports/diagnostics-report.json`）：`scenario / total / passed / covered_types / cold_start{detection_accuracy,attribution_accuracy} / evolved{...} / evolution{rounds,improve_pct,cv,no_regression} / manual_effort{baseline_manual_steps,manual_steps,reduction_pct} / cases[]`；case 含 `report_id / trace_id / fault_id / ground_truth_type / root_cause_type / phenomenon / impact_scope / confidence / accuracy / trace_digest`。轨迹落盘 `runtime/reports/traces/<traceId>.jsonl`。
9. **audit 检查项 id**：新增 `diag-metrics`（读 diagnostics-report.json 校验七指标），与既有 `recovery-metrics` 同风格（pass + detail 字符串）。
10. **既有契约红线**：`chaos-report.json`（24 用例）、`recovery-report.json`、19 个 `cluster.*` RPC、既有黄金 `event-digest.json`/`recovery-digest.json`、既有 audit 检查项一律不动；新增一律独立文件/字段。

---

## 8. 待明确事项（5 条）

1. **自进化收敛的轮次/阈值默认值**：设计默认 `maxRounds=10`、`noRegressionTolerance=0.03`、`lr=0.1`（§7.5）。是否接受这些取值（决定 CI 时长与收敛稳定性），或需要更长轮次证明「多轮持续上升」？
2. **人工介入降幅的口径**：设计默认 `baselineManualSteps = span数 × 2`、`manualSteps = 异常数 + 漏检数 + 低置信根因数`（§6 末行）。是否接受该计数口径，或需引入「人工排障步骤类型表」更细粒度定义？
3. **重复诊断的变异口径**：CV 指标按「同 faultId 派生 5 个 variantSeed（轨迹细节不同、故障模式相同）」统计，因策略确定性导致 5 次结果高度接近（CV≈0 亦达标）。是否接受该口径，还是要求 5 次完全同 seed（则 CV 恒为 0，指标失真）？
4. **场景 B 的流水线规模**：设计默认取关键子链（≥8 任务、依赖深度 ≥4），不完整复现 `pipeline.json` 全部 ≥40 任务（P1 降级，见 §1.7）。是否接受？
5. **诊断经验持久化位置**：设计默认独立 `DiagnosisExperienceStore`（内存 + 报告落盘），不写入 swarm `SwarmStore.experiences.jsonl`。是否接受，或需要落盘 `runtime/store/diagnostics-experiences.jsonl` 供跨进程复用？
