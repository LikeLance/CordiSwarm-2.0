# 架构设计：分布式协同（u-j10）与群体优化共识调度（u-e9）

- 文档类型：增量架构设计（对应 `docs/PRD-DISTRIBUTED-SWARM.md`）
- 作者：软件团队架构师（高见远）
- 范围：仅描述本次增量；既有系统契约（130 用例 / 12 RPC 方法 / 前端两视图）不变
- 决策基线：主理人已拍板 Q1–Q5（gossip+类PBFT 双实现、演化调度器、推理流水线场景、自研属性测试生成器、新增 chaos/coverage 命令）

---

## 1. 实现方案与选型说明（对照 PRD A–G 七组）

### A. 分布式运行时与多 Agent 构建（R01–R04）

**选型：新增独立模块目录 `runtime/src/distributed/`，进程内多节点 + 确定性消息调度器。**

- 不复用 `swarm/scheduler.ts`（那是 Cordis 内核事件封装，非消息调度语义），而是新建 `distributed/scheduler.ts` 的 `DeterministicScheduler`：以**逻辑步**为时钟单位，内部维护 `(step, from, seq)` 全序优先队列；延迟/丢包/重复/乱序/分区全部由 seed 派生的故障计划（FaultPlan）驱动。选独立目录的原因：① 与既有 swarm 职责正交（蜂群三角色闭环 vs 分布式多节点运行时），不互相污染；② 约束 3 要求"改动既有文件优先扩展"，新目录天然零侵入。
- 确定性原语**不复制**：直接 `import { mulberry32, hashString } from "../swarm/synthetic-experiment.ts"`（Q4 已拍板复用），`distributed/determinism.ts` 只做薄封装（seed 派生子生成器、事件序列 FNV-1a 摘要、冻结检查工具）。
- `ClusterNode`（distributed/node.ts）：每节点持有本地状态副本 + 版本向量 + 收件箱，状态根哈希 = FNV-1a(规范化 JSON)。N 支持 4/7/16/32，节点身份/角色映射由创建参数逐项给定。
- 全局状态共享（distributed/state-share.ts + version-vector.ts）：每逻辑步按 gossip 邻接表做一轮 anti-entropy 同步；版本向量逐分量 max 合并；一致性检查器比对全部存活节点根哈希。R04 的延迟指标（p95≤3 步 / p100≤6 步 / 消息≤2N）由同步策略保证：每步每节点向全部邻居推送增量，直径≤3 的连通拓扑下单轮传播必然覆盖。
- R01 声明式构建（distributed/profiles.ts）：profile = {persona, tools, policy}，内置 ≥4 份、覆盖 ≥3 类人设与 ≥3 组互异工具集；`buildTeam(profiles, seed)` 产出节点角色与策略分支映射，供测试逐 agent 断言。

### B. 事务与故障恢复（R05–R07）

**选型：两阶段提交（2PC）变体 + 事务日志重放。**

- `TxCoordinator`（distributed/transaction.ts）：begin → 各参与节点 PREPARE（本地试执行、可回滚）→ 全部 yes 则 COMMIT、任一 no 或超步则 ABORT。逻辑步天然提供超时语义（等待窗口 = k 步），不需要真实时钟。
- `TxLog`（distributed/txlog.ts）：每条事务记录含 phase 序列（begin/prepare/commit/abort × nodeId × step），追加写、可确定性重放——重放只按 (txId, phase 序号) 排序，与节点顺序无关（R06）。
- 故障恢复（distributed/recovery.ts）：崩溃节点重启后按三段恢复——①重放自身相关 TxLog 未决事务（未提交一律 ABORT，保证无双提交）；②向任一存活节点拉取状态补丁（版本向量差集）；③一致性检查器确认根哈希一致。R07 的 8 类故障（crash/restart/partition/loss/dup/reorder/delay/byzantine）由 `chaos.ts` 矩阵执行器统一编排。

### C. 共识与冲突消解（R08–R13）

**选型（Q1 已拍板）：统一 `ConsensusEngine` 接口下实现 gossip 聚合与类 PBFT 两个 P0；联邦聚合只留接口。**

- 接口（distributed/consensus/engine.ts）：`propose / round / handle / decided`，统一消息计数与轮次计数，全部消息经 `DeterministicScheduler` 投递（确定性前提）。接口契约测试对两种实现复用同一组用例（R08）。
- gossip 聚合（gossip.ts）：push 风格取值交换 + 多数/最大权重聚合，R09 验收 N=16、10% 丢包 ≤8 轮收敛。
- 类 PBFT（pbft.ts）：pre-prepare → prepare → commit → decided 三阶段 + 视图号；三类拜占庭行为（沉默 / 伪造值 / 双重投票）由 seed 决定行为脚本；R10 验收 N=7 F=2 与 N=4 F=1。
- 联邦聚合（federated.ts）：**仅接口与类型占位**，`throw new Error("P1 未实现")`，不占测试与报告。
- 冲突消解（consensus/arbitrator.ts）：租约 + 优先级仲裁。独占任务/资源冲突按（优先级 desc，claim 逻辑步 asc，nodeId 字典序）确定性裁决；租约 TTL 以逻辑步计。R12 验收互斥违规=0、≤3 轮消解、无死锁。
- 属性测试（R13/R33）落地在 `tests/property/`，生成器自研（见 G 组）。

### D. 群体调度优化器（R14–R16）

**选型（Q2 已拍板）：演化算法。**

- `SwarmSchedulerOptimizer`（distributed/optimizer/evolutionary.ts）：种群 = 任务→节点分配方案（含开始步，满足依赖/资源约束的可行解修复算子）；适应度 = w_local·局部目标 + w_global·全局目标（负载均衡 σ、完成时间、通信轮次加权）；选择/交叉/变异全部用 seed 派生的 mulberry32。同 seed 两次搜索结果哈希相同（R14 前半）。
- `AsyncAggregator`（distributed/optimizer/async-agg.ts，R16）：各节点局部目标更新按 (权重 × 陈旧度衰减) 异步合并进全局目标，容忍延迟更新；与同步聚合在同 seed 下对比通信轮次。
- 负载均衡（R15）不单独成模块：作为优化器适应度项与报告字段（σ、利用率）输出。

### E. 基准实验与赛题交付（R17–R23）

**选型（Q3 已拍板）：P0 仅「多 Agent 推理流水线」场景。**

- 场景定义文件化（distributed/scenarios/pipeline.ts + `runtime/scenarios/pipeline.json`）：任务 ≥40、节点 8、依赖深度 ≥4、资源约束、节点异构能力，全部字段 seed 可再生。
- 对比管线（distributed/benchmark-compare.ts）：四策略 = 中心化调度 / 简单轮询 / gossip 共识 / BFT+优化器，同一 ≥10 seed 集合，产出统一 `BenchmarkComparison` 结构（四指标 × 点估计 + bootstrap 95% CI，bootstrap 复用既有确定性实现思路），同时落盘 JSON（reports/benchmark-comparison.json）与 Markdown。
- R20/R23 文档由任务 T22 产出 `docs/MECHANISM-COMPLETENESS.md`；R21/R22 为 P1 不实现。

### F. 前端「集群协同」（R24–R31）

**选型：第三个顶层工作区，五子视图，沿用 POST /rpc 轮询 + 逻辑步推进。**

- 数据面：新增 Pinia store `web/src/stores/cluster.ts`，RPC 方法走既有 `lib/rpc.ts`；RPC 不可达时保持空态。
- 拓扑/调度图复用 `@vue-flow/core`（已在依赖中）；共识热力矩阵与对比柱状图用纯 Tailwind + SVG 自绘（避免新依赖）。
- R30（Agent 配置器）与 R31（双主题统一）中，R30 为 P1 仅预留 store 动作位；R31 通过只用既有 CSS 变量（`--color-accent` 系）与 `.glass-soft` 达成。

### G. 自动化测试体系（R32–R40）

**选型（Q4/Q5 已拍板）：自研生成器 + 分层 vitest + 新增 chaos/coverage 命令。**

- 分层（R32）：既有 25 个测试文件**原地保留**在 `tests/` 根（计入 unit 层，内容零改动）；新增子目录 `tests/unit|integration|property|chaos|e2e/`。`vitest.config.ts` 用单一 include `tests/**/*.test.ts` 保证一次跑完五层，层级统计按目录前缀归入报告。
- 属性测试生成器（tests/helpers/deterministic-gen.ts）：基于 mulberry32 的整数/枚举/数组/图生成器，失败时打印可复现 seed。
- 覆盖率（R35）：v8 provider，thresholds.global ≥85%，`src/distributed/**` 单独阈值 ≥90%（vitest 2 的 per-glob thresholds；若该版本不支持 per-glob 则在 coverage 命令内做二次校验脚本，见 T01 备注）。
- 确定性回归（R36）：黄金文件 `tests/golden/event-digest.json`，`GOLDEN_UPDATE=1` 为显式更新入口。
- R38（变异测试）/R39（规模回归）为 P1、R40（前端组件测试）为 P2：本次不实现、不引依赖（见待明确事项 1）。

---

## 2. 文件清单

### 2.1 新增（共 47 个）

| 相对路径 | 职责 |
|---|---|
| `runtime/src/distributed/determinism.ts` | 确定性原语薄封装：seed 派生子 PRNG、事件序列 FNV-1a 摘要、canonicalJson、冻结检查 |
| `runtime/src/distributed/types.ts` | Message / ClusterNodeSpec / FaultPlan / NodeRole / 分布式共享类型 |
| `runtime/src/distributed/scheduler.ts` | DeterministicScheduler：逻辑步时钟、全序消息队列、故障注入 |
| `runtime/src/distributed/node.ts` | ClusterNode：本地状态副本、收件箱、状态根哈希 |
| `runtime/src/distributed/version-vector.ts` | VersionVector 合并/比较/差集 |
| `runtime/src/distributed/state-share.ts` | 全局状态共享层：gossip 同步、传播延迟统计、一致性检查器 |
| `runtime/src/distributed/txlog.ts` | TxLog：事务记录、追加写、确定性重放 |
| `runtime/src/distributed/transaction.ts` | TxCoordinator：跨 Agent 多步事务 2PC（提交/回滚/悬挂检测） |
| `runtime/src/distributed/recovery.ts` | 故障恢复协议：日志重放 + 状态补齐 + 悬挂事务处理 |
| `runtime/src/distributed/consensus/engine.ts` | ConsensusEngine 接口 + 统计 + 契约测试公共用例工厂 |
| `runtime/src/distributed/consensus/gossip.ts` | gossip 聚合共识实现 |
| `runtime/src/distributed/consensus/pbft.ts` | 类 PBFT 拜占庭容错共识实现（三类拜占庭行为） |
| `runtime/src/distributed/consensus/federated.ts` | 联邦聚合接口占位（P1，不实现） |
| `runtime/src/distributed/consensus/arbitrator.ts` | 冲突消解仲裁者：租约 / 优先级 / 裁决记录 |
| `runtime/src/distributed/profiles.ts` | 多 Agent 声明式构建：≥4 份内置 profile 与 buildTeam |
| `runtime/src/distributed/optimizer/evolutionary.ts` | SwarmSchedulerOptimizer：演化调度优化器 |
| `runtime/src/distributed/optimizer/async-agg.ts` | AsyncAggregator：异步梯度/目标聚合 |
| `runtime/src/distributed/scenarios/pipeline.ts` | 多 Agent 推理流水线场景生成（读 `runtime/scenarios/pipeline.json`） |
| `runtime/scenarios/pipeline.json` | 场景定义文件：≥40 任务 / 8 节点 / 依赖深度 ≥4 |
| `runtime/src/distributed/benchmark-compare.ts` | 四策略对比管线 + BenchmarkComparison 报告（JSON+MD） |
| `runtime/src/distributed/chaos.ts` | 故障注入矩阵执行器（8 类 × 3 组参数 = 24 用例） |
| `runtime/src/distributed/cluster.ts` | ClusterRuntime 门面：组装节点/调度器/共识/事务，供 RPC 调用 |
| `runtime/tests/helpers/deterministic-gen.ts` | 属性测试确定性生成器（自研，零依赖） |
| `runtime/tests/golden/event-digest.json` | 确定性回归黄金哈希文件 |
| `runtime/tests/unit/deterministic-scheduler.test.ts` | 调度器单测（冻结时钟/随机源、确定性摘要） |
| `runtime/tests/unit/version-vector.test.ts` | 版本向量单测 |
| `runtime/tests/unit/state-share.test.ts` | 状态共享与一致性检查单测（含 N=16 隔离性） |
| `runtime/tests/unit/txlog.test.ts` | 事务日志与重放单测 |
| `runtime/tests/unit/transaction.test.ts` | 2PC 提交/回滚/无双提交单测 |
| `runtime/tests/unit/recovery.test.ts` | 恢复协议单测 |
| `runtime/tests/unit/consensus-gossip.test.ts` | gossip 契约用例 + 收敛单测 |
| `runtime/tests/unit/consensus-pbft.test.ts` | PBFT 契约用例 + 三类拜占庭单测 |
| `runtime/tests/unit/arbitrator.test.ts` | 仲裁者单测 |
| `runtime/tests/unit/profiles.test.ts` | profile 一致性单测 |
| `runtime/tests/unit/optimizer.test.ts` | 优化器确定性/可行性单测 |
| `runtime/tests/unit/async-agg.test.ts` | 异步聚合单测 |
| `runtime/tests/property/consensus-properties.test.ts` | R13 三性质（≥500 组合 × 3 条） |
| `runtime/tests/property/txn-atomicity.test.ts` | R05 事务原子性（≥200 事务 × 3 seed） |
| `runtime/tests/property/state-convergence.test.ts` | R04 状态收敛（100 场景 × 3 seed） |
| `runtime/tests/property/schedule-feasibility.test.ts` | R33 调度解可行性（≥500 例） |
| `runtime/tests/integration/determinism.test.ts` | R36 黄金哈希回归 + 冻结检查 |
| `runtime/tests/integration/state-share-latency.test.ts` | M1 延迟指标（p95/p100/消息数） |
| `runtime/tests/integration/scheduler-baseline.test.ts` | M5–M7 优化器相对基线断言 |
| `runtime/tests/chaos/fault-matrix.test.ts` | R07/R34 24 矩阵用例（数据驱动生成） |
| `runtime/tests/e2e/replay.test.ts` | M10 同 seed 复现端到端 |
| `web/src/lib/cluster-types.ts` | 前端侧报告/快照 TS 类型（与后端 JSON 字段一一对应） |
| `web/src/stores/cluster.ts` | 集群协同 Pinia store（轮询、逻辑步推进、子视图状态） |
| `web/src/components/cluster/ClusterWorkspace.vue` | 集群协同工作区外壳（五子视图切换 + 指标条 + 事件流） |
| `web/src/components/cluster/TopologyView.vue` | 拓扑视图（vue-flow 节点图 + 快照浮层） |
| `web/src/components/cluster/ConsensusView.vue` | 共识视图（轮次时间轴 + 收敛热力矩阵 + 拜占庭标记） |
| `web/src/components/cluster/ScheduleView.vue` | 调度视图（甘特 + 负载条 + 冲突标记） |
| `web/src/components/cluster/CompareView.vue` | 对比视图（分组柱状 + CI 误差棒） |
| `web/src/components/cluster/ChaosView.vue` | 混沌控制台（参数化注入 + 回放 + 导出） |
| `docs/MECHANISM-COMPLETENESS.md` | R20/R23 机制完整性文档（理论正确性 + 复杂度表，标注验证项） |

### 2.2 修改（共 9 个，全部为扩展式修改）

| 相对路径 | 修改内容 |
|---|---|
| `runtime/src/server.ts` | route() 新增 12 个 `cluster.*` 方法；CLI 新增 `chaos` 分支；`bench` 分支追加对比报告输出 |
| `runtime/src/swarm/audit.ts` | runAudit 新增「混沌一致性检查项」（读取 chaos-report.json 校验 24/24 与一致率） |
| `runtime/package.json` | scripts：`test` 加 `--coverage`、新增 `coverage` / `chaos` / `golden`（GOLDEN_UPDATE 入口）；devDependencies 不新增 |
| `runtime/vitest.config.ts` | v8 coverage provider + thresholds（全局 85% / distributed 90%）；include 扩为新旧并容 |
| `.github/workflows/ci.yml` | 新增 chaos 与 coverage job，归档 `chaos-report.json` 与覆盖率报告 |
| `web/src/App.vue` | 顶栏接入第三个工作区「集群协同」 |
| `web/src/components/TopTabs.vue` | tab 集合新增「集群协同」 |
| `web/src/test-fixtures.ts` | cluster.* 组件测试夹具 |
| `web/src/lib/labels.ts` | 新视图中文文案表 |

**统计：新增 57（含 24 测试/辅助文件 + 7 前端 + 21 源码 + 场景 JSON + 黄金文件 + 文档 ×2 + 生成器），修改 9。**

---

## 3. 数据结构与接口（关键 TS 定义）

```ts
// ── runtime/src/distributed/types.ts ─────────────────────────────
export type NodeRole = "explorer" | "worker" | "validator" | "aggregator";
export type FaultKind =
  | "crash" | "restart" | "partition" | "loss" | "dup" | "reorder" | "delay" | "byzantine";

/** 分布式消息：全序键 = (step, from, seq) */
export interface Message {
  id: string;              // `${from}-${seq}`，确定性生成
  from: string;            // 源 nodeId
  to: string;              // 目标 nodeId
  step: number;            // 发送时逻辑步
  seq: number;             // 发送方单调递增序号（去重/乱序判定依据）
  kind: string;            // "sync" | "tx:*" | "consensus:*" | "lease:*" ...
  payload: unknown;
}

/** 故障注入计划：由 seed 派生，构建期一次性生成、运行期只读 */
export interface FaultPlan {
  kind: FaultKind;
  fromStep: number;        // 注入步
  durationSteps: number;   // 持续步
  targets: string[];       // 目标节点
  param?: number;          // 丢包率/延迟步数/分区组等
}

// ── distributed/scheduler.ts ─────────────────────────────────────
export interface SchedulerFaults {
  delaySteps?: number;  lossRate?: number;  dupRate?: number;
  reorderRate?: number; partition?: [string[], string[]][]; byzantine?: string[];
}
export interface StepResult { step: number; delivered: number; dropped: number; events: SchedulerEvent[]; }
export class DeterministicScheduler {
  constructor(opts: { nodes: ClusterNodeLike[]; seed: number; faults?: SchedulerFaults; maxSteps?: number });
  now(): number;                       // 当前逻辑步（禁止 Date.now）
  send(msg: Message): void;            // 入队（故障计划在入队时决定延迟/丢弃/复制/乱序）
  step(count?: number): StepResult[];  // 推进逻辑步，按 (step, from, seq) 全序投递
  eventLog(): SchedulerEvent[];        // 完整确定性事件序列
  digest(): string;                    // FNV-1a(canonicalJson(eventLog)) —— M10 复现凭据
}

// ── distributed/version-vector.ts ────────────────────────────────
export type VersionVector = Record<string, number>;      // nodeId -> 计数器
export function vvMerge(a: VersionVector, b: VersionVector): VersionVector;   // 逐分量 max
export function vvCompare(a: VersionVector, b: VersionVector): "before"|"after"|"concurrent"|"equal";
export function vvDiff(a: VersionVector, b: VersionVector): string[];         // a 落后于 b 的 nodeId 键

// ── distributed/node.ts ──────────────────────────────────────────
export interface ClusterNode {
  readonly id: string;  readonly role: NodeRole;
  state: Record<string, unknown>;              // 本地状态副本
  vv: VersionVector;
  inbox: Message[];
  apply(op: StateOp): void;                    // 更新状态并递增自身计数器
  stateRoot(): string;                         // FNV-1a(canonicalJson(state))
  alive: boolean;                              // crash/restart 由恢复协议维护
}

// ── distributed/state-share.ts ───────────────────────────────────
export interface ShareMetrics { p95: number; p100: number; msgPerRound: number; consistentRate: number; }
export class StateShareLayer {
  constructor(opts: { nodes: ClusterNode[]; scheduler: DeterministicScheduler; neighbors: Record<string, string[]> });
  syncRound(): void;                           // 一个逻辑步的 gossip 同步
  check(): { consistent: boolean; roots: Record<string, string> };  // 存活节点根哈希比对
  metrics(): ShareMetrics;                     // share_latency_p95 / p100 / msg_per_round（M1）
}

// ── distributed/txlog.ts + transaction.ts ────────────────────────
export interface TxStep { nodeId: string; op: StateOp; }
export interface TxRecord {
  txId: string; steps: TxStep[]; participants: string[];
  status: "pending" | "committing" | "committed" | "aborted" | "hanging";
  beginStep: number; endStep?: number;
  log: Array<{ step: number; phase: "begin"|"prepare"|"commit"|"abort"; nodeId?: string; ok?: boolean }>;
}
export class TxCoordinator {
  begin(txId: string, steps: TxStep[]): TxRecord;
  run(txId: string, scheduler: DeterministicScheduler): TxRecord;   // 2PC 推进（prepare→commit/abort）
  hanging(): TxRecord[];                       // 悬挂事务（供恢复协议与报告）
  replay(logs: TxRecord[], nodes: ClusterNode[]): Record<string, string>;  // R06：重放终态哈希
}

// ── distributed/recovery.ts ──────────────────────────────────────
export interface RecoveryReport { injectStep: number; detectStep: number; recoverStep: number; consistencyRate: number; hungTxs: number; }
export function recover(crashed: string[], ctx: { nodes; txCoordinator; stateShare; log }): RecoveryReport;

// ── distributed/consensus/engine.ts ──────────────────────────────
export interface Proposal { id: string; value: string; proposer: string; }
export interface ConsensusStats {
  decided: string | null; rounds: number; messages: number;
  agreementRate: number;   // 存活诚实节点取值一致比例
  valid: boolean;          // 决议等于某个诚实节点提案
}
export interface ConsensusEngine {
  readonly name: "gossip" | "pbft" | "federated";
  propose(p: Proposal): void;
  round(): void;                               // 推进一轮
  handle(msg: Message): void;
  decided(): ConsensusStats;
}
/** 契约测试工厂：对任意实现复用同一组用例（R08） */
export function consensusContractSuite(make: (opts: ConsensusSetup) => ConsensusEngine): void;

// ── distributed/consensus/arbitrator.ts ──────────────────────────
export interface Lease { resource: string; holder: string; expireStep: number; priority: number; }
export interface ArbitrationRecord { step: number; resource: string; claimants: string[]; winner: string; rounds: number; }
export class Arbitrator {
  claim(resource: string, node: string, priority: number, step: number): "granted" | "queued";
  tick(step: number): ArbitrationRecord[];     // 租约到期回收 + 冲突裁决
  violations(): number;                        // 互斥违规计数（应恒为 0）
}

// ── distributed/optimizer/evolutionary.ts ────────────────────────
export interface TaskSpec { id: string; cost: number; deps: string[]; resource: string; }
export interface NodeSpec { id: string; speed: number; capabilities: string[]; }
export interface LoadInstance { tasks: TaskSpec[]; nodes: NodeSpec[]; seed: number; }
export interface Schedule { assignments: Array<{ taskId: string; nodeId: string; startStep: number; endStep: number }>; }
export interface OptimizerResult { best: Schedule; fitness: number; generations: number; commRounds: number; hash: string; }
export class SwarmSchedulerOptimizer {
  constructor(opts: { instance: LoadInstance; seed: number; population?: number; generations?: number; localWeight?: number; globalWeight?: number });
  optimize(): OptimizerResult;                 // 同 seed 两次结果 hash 相同（R14）
  metrics(other: Schedule): { loadStdDev: number; utilization: number; makespan: number };  // R15 报告字段
}

// ── distributed/benchmark-compare.ts ─────────────────────────────
export interface MetricCell { mean: number; ci95: [number, number]; }
export type StrategyName = "centralized" | "round-robin" | "gossip" | "bft-optimizer";
export interface StrategyRow {
  strategy: StrategyName;
  makespan: MetricCell; commRounds: MetricCell; utilization: MetricCell; throughput: MetricCell; completionRate: MetricCell;
}
export interface BenchmarkComparison {
  scenario: string;                       // "pipeline"
  seeds: number[];
  strategies: StrategyRow[];
  relative: Record<string, { pct: number; significant: boolean }>;   // 相对轮询基线，CI 上界 < 0 为显著
  generatedAt: string;
}
export async function runComparison(opts: { seeds?: number[]; outDir?: string }): Promise<BenchmarkComparison>;

// ── distributed/chaos.ts ─────────────────────────────────────────
export interface ChaosCase {
  id: string; kind: FaultKind; params: Record<string, number | string[]>;
  injectStep: number; detectStep: number; recoverStep: number;
  consistencyRate: number; hungTxs: number; doubleCommit: number; pass: boolean;
}
export interface ChaosReport { generatedAt: string; total: number; passed: number; cases: ChaosCase[]; }
export function runChaosMatrix(opts?: { seeds?: number[] }): ChaosReport;   // 8 类 × 3 组参数 = 24 用例
```

调用关系：`ClusterRuntime`（cluster.ts）持有 `DeterministicScheduler + ClusterNode[] + StateShareLayer + TxCoordinator + Arbitrator`，是 RPC `cluster.*` 与 chaos/benchmark 管线的唯一门面；`ConsensusEngine` 实现以 scheduler 为传输层；优化器独立于 ClusterRuntime，仅消费 `LoadInstance`，供对比管线四策略调用。

---

## 4. 程序调用流程（时序图）

### 4.1 调度器推进一个逻辑步

```mermaid
sequenceDiagram
    participant C as ClusterRuntime
    participant S as DeterministicScheduler
    participant F as FaultPlan(seed派生)
    participant N as ClusterNode(收件箱)
    C->>S: step(1)
    S->>S: 取出 step=t 的全部消息(按 from,seq 全序)
    loop 每条消息
        S->>F: 查故障计划(msg, t)
        F-->>S: 直投/延迟/丢弃/复制/乱序/分区隔离
        alt 投递
            S->>N: inbox.push(msg)
            N->>N: handle(msg) → apply(StateOp) → vv 递增
            N-->>S: send(回执/同步消息, step=t+delay)
        else 丢弃
            S->>S: 记录 dropped 事件
        end
    end
    S->>S: 追加 SchedulerEvent(step, delivered, dropped)
    S-->>C: StepResult[]（eventLog.digest() 可复现）
```

### 4.2 跨 Agent 多步事务（提交 + 中断回滚）

```mermaid
sequenceDiagram
    participant C as TxCoordinator
    participant A as 节点A(参与)
    participant B as 节点B(参与)
    participant L as TxLog
    C->>L: append(begin, txId, steps)
    C->>A: PREPARE(step1)
    C->>B: PREPARE(step2)
    alt 全部 yes（提交路径）
        A-->>C: PREPARE-OK(本地试执行, 可回滚)
        B-->>C: PREPARE-OK
        C->>L: append(committing)
        C->>A: COMMIT
        C->>B: COMMIT
        A-->>C: ACK(状态落定, vv 递增)
        B-->>C: ACK
        C->>L: append(committed, endStep)
    else 任一 no / 超步（回滚路径）
        A-->>C: PREPARE-FAIL
        C->>L: append(abort)
        C->>A: ABORT(撤销试执行)
        C->>B: ABORT(未执行, 直接丢弃)
        Note over A,B: 各节点状态与事务前一致（无残留）
    end
    Note over C,L: 中断恢复：recover() 重放 TxLog → 未 committed 一律 abort → 悬挂数=0、无双提交
```

### 4.3 共识一轮（gossip 与 PBFT）

```mermaid
sequenceDiagram
    participant Eng as ConsensusEngine
    participant S as DeterministicScheduler
    participant N1 as 诚实节点
    participant NB as 拜占庭节点
    rect rgb(235,240,255)
    Note over Eng,NB: gossip 聚合：每轮 push 交换
    Eng->>S: 广播 CONSENSUS:PUSH(value, round)
    S->>N1: 投递
    S->>NB: 投递（可注入丢包10%）
    N1-->>S: PUSH(多数值合并)
    NB-->>S: (gossip 下无拜占庭场景)
    Eng->>Eng: round++ → 取值收敛判定
    Eng-->>Eng: decided(): rounds≤8, agreementRate=1.0
    end
    rect rgb(255,245,230)
    Note over Eng,NB: 类 PBFT：pre-prepare → prepare → commit
    Eng->>S: PRE-PREPARE(proposal, view)
    S->>N1: 投递
    N1-->>S: PREPARE(digest)（2F+1 收集）
    NB-->>S: 伪造值 / 沉默 / 双重投票（seed 决定行为）
    S->>N1: COMMIT（quorum=2F+1）
    N1-->>Eng: COMMITTED
    Eng-->>Eng: decided(): ≤4 轮,决议=某诚实节点提案(validity)
    end
```

---

## 5. 有序任务列表

> 每批完成后均执行 `cd runtime && npm run build && npm run test` 验证增量；Golden 文件随批次显式更新（`GOLDEN_UPDATE=1 npm run golden`）。

### 批次一：确定性基座（零行为变更，先立测试底座）

| 编号 | 任务 | 涉及文件 | 依赖 | PRD | 完成判定 |
|---|---|---|---|---|---|
| T01 | vitest 分层与覆盖率门禁配置 + npm scripts（test/coverage/chaos/golden） | `runtime/vitest.config.ts`、`runtime/package.json` | — | R32/R35/Q5 | `npm run coverage` 非 0 退出码逻辑生效；既有 130 用例全绿 |
| T02 | 确定性原语封装（PRNG 派生 / canonicalJson / FNV-1a 摘要 / 冻结检查工具） | `runtime/src/distributed/determinism.ts`、`types.ts` | T01 | R03 | 既有测试全绿 + build 0 错误 |
| T03 | DeterministicScheduler + 单测（冻结 Date.now/Math.random 不变性、事件摘要） | `runtime/src/distributed/scheduler.ts`、`tests/unit/deterministic-scheduler.test.ts` | T02 | R03 | 单测通过：同 seed 摘要相同、注入参数确定事件总数 |
| T04 | ClusterNode + VersionVector + 单测 | `distributed/node.ts`、`distributed/version-vector.ts`、`tests/unit/version-vector.test.ts` | T03 | R02 | 单测通过（隔离性、合并/比较） |

### 批次二：状态共享 + 事务 + 恢复（u-j10 核心）

| 编号 | 任务 | 涉及文件 | 依赖 | PRD | 完成判定 |
|---|---|---|---|---|---|
| T05 | StateShareLayer（gossip 同步 + 一致性检查器）与 N=16 延迟指标 | `distributed/state-share.ts`、`tests/unit/state-share.test.ts` | T04 | R02/R04 | 单测通过；N=16 收敛一致率 100% |
| T06 | TxLog + TxCoordinator（2PC 提交/回滚/悬挂检测）+ 单测 | `distributed/txlog.ts`、`distributed/transaction.ts`、`tests/unit/txlog.test.ts`、`tests/unit/transaction.test.ts` | T05 | R05 | 单测通过（无双提交、回滚无残留） |
| T07 | 确定性重放 + 恢复协议 | `distributed/transaction.ts`（replay）、`distributed/recovery.ts`、`tests/unit/recovery.test.ts` | T06 | R06/R07 | 单测通过（5 种顺序终态一致；恢复三段流程） |

### 批次三：共识与冲突消解（u-e9 共识侧）

| 编号 | 任务 | 涉及文件 | 依赖 | PRD | 完成判定 |
|---|---|---|---|---|---|
| T08 | ConsensusEngine 接口 + 契约测试工厂 + federated 占位 | `distributed/consensus/engine.ts`、`consensus/federated.ts` | T04 | R08/R11(接口) | 契约工厂可复用、build 通过 |
| T09 | gossip 聚合实现 + 单测 | `consensus/gossip.ts`、`tests/unit/consensus-gossip.test.ts` | T08 | R09 | N=16、10% 丢包 ≤8 轮收敛 |
| T10 | 类 PBFT 实现（三类拜占庭行为）+ 单测 | `consensus/pbft.ts`、`tests/unit/consensus-pbft.test.ts` | T08 | R10 | N=7 F=2 与 N=4 F=1 全绿、≤4 轮 |
| T11 | Arbitrator 仲裁者 + 单测 | `consensus/arbitrator.ts`、`tests/unit/arbitrator.test.ts` | T05 | R12 | 100 场景 ×3 seed 互斥违规=0、≤3 轮、无死锁 |

### 批次四：声明式构建 + 调度优化器 + 基准（u-e9 优化侧）

| 编号 | 任务 | 涉及文件 | 依赖 | PRD | 完成判定 |
|---|---|---|---|---|---|
| T12 | 多 Agent 声明式 profiles（≥4 份）+ buildTeam | `distributed/profiles.ts`、`tests/unit/profiles.test.ts` | T04 | R01 | 逐 agent 断言工具集/策略分支一致；同组合同 seed outcome 哈希相同 |
| T13 | 演化调度优化器 + AsyncAggregator + 单测 | `distributed/optimizer/evolutionary.ts`、`optimizer/async-agg.ts`、`tests/unit/optimizer.test.ts`、`tests/unit/async-agg.test.ts` | T04 | R14/R15/R16 | 同 seed 两次结果哈希相同；≥30 实例不劣于轮询 |
| T14 | 推理流水线场景 + 四策略对比管线 + bench 扩展 | `runtime/scenarios/pipeline.json`、`distributed/scenarios/pipeline.ts`、`distributed/benchmark-compare.ts`、`src/server.ts`（bench 分支） | T09/T10/T13 | R17/R18/R19 | `npm run bench` 产出 benchmark-comparison.{json,md}，四指标含 CI |

### 批次五：混沌矩阵 + RPC 门面 + 测试体系收口

| 编号 | 任务 | 涉及文件 | 依赖 | PRD | 完成判定 |
|---|---|---|---|---|---|
| T15 | 故障注入矩阵执行器 + chaos CLI + audit 检查项 | `distributed/chaos.ts`、`src/server.ts`（chaos 分支）、`src/swarm/audit.ts`、`runtime/package.json` | T07/T10 | R07/R34/M3 | `npm run chaos` 产出 chaos-report.json（24/24） |
| T16 | ClusterRuntime 门面 + 12 个 cluster.* RPC 方法 | `distributed/cluster.ts`、`src/server.ts`（route 扩展） | T05–T14 | R24 及全部前端数据源 | `npm run test` 中 server 路由冒烟用例通过；12 既有方法签名不变 |
| T17 | 属性测试四组（共识三性质 / 事务原子性 / 状态收敛 / 调度可行性）+ 自研生成器 | `tests/helpers/deterministic-gen.ts`、`tests/property/*.test.ts` ×4 | T09–T13 | R13/R33/M8 | 每组 ≥500 例全绿，失败打印 seed |
| T18 | 集成测试（黄金哈希回归 / M1 延迟 / M5–M7 基线）+ e2e replay | `tests/integration/*.test.ts` ×3、`tests/e2e/replay.test.ts`、`tests/golden/event-digest.json` | T15/T16 | R36/M1/M5–M7/M10 | `npm run test` 全绿；黄金 diff 机制生效 |
| T19 | CI 更新（chaos/coverage job + 产物归档） | `.github/workflows/ci.yml` | T15/T01 | R37/Q5 | CI 配置含两 job 与归档路径 |

### 批次六：前端「集群协同」

| 编号 | 任务 | 涉及文件 | 依赖 | PRD | 完成判定 |
|---|---|---|---|---|---|
| T20 | cluster store + 类型 + 空态 | `web/src/stores/cluster.ts`、`web/src/lib/cluster-types.ts`、`web/src/test-fixtures.ts` | T16 | R24 | RPC 不可达时保持空态；store 轮询/推进可用 |
| T21 | 五个子视图 + 工作区外壳 + 顶栏接入 | `web/src/components/cluster/*.vue` ×6、`web/src/App.vue`、`TopTabs.vue`、`labels.ts` | T20 | R24–R29/R31 | `cd web && npm run build`（vue-tsc）0 错误；数据绑定与后端字段一致 |

### 批次七：赛题文档

| 编号 | 任务 | 涉及文件 | 依赖 | PRD | 完成判定 |
|---|---|---|---|---|---|
| T22 | 机制完整性文档（理论正确性 + 复杂度表 + 验证项标注） | `docs/MECHANISM-COMPLETENESS.md` | T18 | R20/R23/M9 | 每条指标可回链测试名/报告字段/命令 |

**共 22 个任务、7 个批次。**

---

## 6. 依赖包列表

- **运行时依赖：零新增。** 确定性原语复用 `swarm/synthetic-experiment.ts` 的 `mulberry32 / hashString`；前端复用 `@vue-flow/*`。
- **devDependencies：零新增（P0 范围内）。** 覆盖率用 vitest 内置 v8 provider；前端组件测试（R40, P2）需要的 `@vue/test-utils` + `happy-dom` 因涉及新增依赖，待明确事项 1 拍板前不引入。

---

## 7. 共享知识（跨文件约定）

1. **命名规范**：分布式模块文件用 kebab-case；类 PascalCase；导出函数 camelCase；类型/接口 PascalCase。seed 相关一律字段名 `seed: number`（32 位无符号）。
2. **目录约定**：新增后端代码只进 `runtime/src/distributed/`（子目录 `consensus/`、`optimizer/`、`scenarios/`）；不修改 `runtime/src/swarm/` 既有文件语义（仅 server.ts / audit.ts 两处扩展点）。测试按五层目录放置；`tests/helpers/`、`tests/golden/` 为共享辅助。
3. **确定性纪律**：分布式/共识/调度/事务代码**禁止** `Date.now` / `Math.random` / `crypto.randomBytes`（`swarm/types.ts` 的 shortId 不允许进入 distributed 模块）；时间一律用 `scheduler.now()` 逻辑步；随机一律从 seed 派生 PRNG。e2e/集成测试统一用 vitest 的 `vi.useFakeTimers()` + 冻结断言兜底。
4. **seed 传递约定**：顶层 seed（如 20260901）→ `hashString(contextKey)` 派生子系统 seed：`scheduler` / `share` / `tx` / `consensus:<engine>` / `optimizer` / `chaos:<caseId>` / `gen:<property>`。任何随机消费都记录在事件日志中，保证 `digest()` 全程可复现。
5. **错误处理**：新增代码抛 `Error` 且消息为中文、含参数期望形态（与 server.ts 现有风格一致）；引擎/协议内部失败不抛异常，落为结果字段（如 `ConsensusStats.decided=null`、`ChaosCase.pass=false`），由调用方判定。
6. **RPC 方法命名**：新增方法统一 `cluster.<动作>`（snake_case 动作，与既有 `swarm.create_team` 风格一致）：`cluster.create / cluster.run / cluster.status / cluster.topology / cluster.node_state / cluster.consensus_run / cluster.schedule_run / cluster.bench_run / cluster.bench_report / cluster.chaos_inject / cluster.chaos_report / cluster.events`。响应统一 `{ok:true, result}` 外壳由 server 现有机制保证。
7. **报告 JSON 字段命名**：全 snake_case，与 PRD 第 5 节验收表对齐：`share_latency_p95 / share_latency_p100 / msg_per_round / txn_pass_rate / task_completion_rate / comm_rounds / makespan / utilization / throughput / consistency_rate / hung_txs / double_commit / inject_step / detect_step / recover_step`。报告落盘 `runtime/reports/`：`chaos-report.json`、`benchmark-comparison.json`、`benchmark-comparison.md`。
8. **前端约定**：新组件放 `web/src/components/cluster/`；颜色只用既有 CSS 变量（`--color-accent` / `--color-accent-2` / `--color-cool-2`）与 `.glass-soft`，禁止硬编码色值；store 单一文件 `cluster.ts`，状态经 `store.read/write`（key: `cluster-ui`）持久化；轮询节奏沿用 rpc.ts 现有封装，不引入 WS/SSE。
9. **测试数据驱动**：chaos 24 用例与属性测试组数均为**数据表驱动**（矩阵定义在代码内常量表），新增用例只加表行，不改测试逻辑。

---

## 8. 待明确事项（5 条）

1. **前端组件测试（R40, P2）的依赖豁免**：需要 `@vue/test-utils` + `happy-dom` 两个 devDependency，与"零新增依赖"冲突——P2 是否降级为"不实现"，还是允许引入纯开发依赖？
2. **既有测试文件位置**：25 个既有测试文件保留在 `tests/` 根目录计入 unit 层（本设计默认方案，零迁移风险），还是物理迁移到 `tests/unit/`？迁移只动 git mv 不改内容。
3. **覆盖率 per-glob 阈值的实现口径**：vitest 2.1 的 `coverage.thresholds` 是否支持按 `src/distributed/**` 单独设 90%——若不支持，T01 将在 coverage 命令内附一个基于 `coverage-final.json` 的二次校验步骤（仍零依赖），是否接受？
4. **cluster.* 在线运行态是否持久化**：本设计默认内存态（进程内多节点本就不可跨进程复现）+ 报告落盘；若需要把节点快照写入 `storeDir` 供前端刷新后恢复，需追加一个 `cluster.persist` 约定，请确认。
5. **对比报告的 seed 集合默认值**：R18 要求 ≥10 seed，本设计默认固定 `seeds = [20260901 … 20260910]` 写入场景文件（保证 CI 与本地字节一致）；是否需要支持环境变量覆盖？
