# 架构设计：多智能体长程任务确定性断点恢复与故障隔离（u-e36）

- 文档类型：增量架构设计（对应赛题 u-e36；在 `docs/DESIGN-DISTRIBUTED-SWARM.md` u-j10/u-e9 之上增量推进）
- 作者：软件团队架构师（高见远）
- 范围：仅描述本轮增量；既有契约（24 混沌用例 / 12 个 `cluster.*` RPC / 319 用例测试 / 黄金哈希 / audit 检查项）不变
- 决策基线：主理人已拍板设计边界（进程内模拟、语义级检查点、RPC 扩展沿用 snake_case、前端仅混沌视图增强、零新增依赖）

---

## 1. 增量方案说明（对照复用映射表逐项说明）

### 1.1 语义级状态快照 → 新增 `checkpoint.ts`（Checkpoint 抽象）

**复用**：`ClusterNode.state/keyMeta/vv`（`node.ts:29-35`）+ `TxLog.all()` 有序重放（`txlog.ts:56-61`）+ `scheduler.eventLog()` 偏移 + `canonicalJson/fnv1aHex`（`determinism.ts`）已构成语义级状态的读写基座。

**新增缺口**：显式 `Checkpoint` 抽象。设计为**纯本地捕获**（读节点状态 + vv + keyMeta + TxLog 水位 + 事件日志偏移 + 步骤边界清单 → 计算 `hash = FNV-1a(canonicalJson(内容))`），捕获期间不产生任何消息、不改变任何既有状态，故**原子性**天然成立（进程内单线程 + 一次调用冻结快照）；`validateCheckpoint` 对清单逐项校验（每节点必有快照、水位合法、hash 匹配），防损坏检查点。

**为什么不做全量内存转储**：`NodeSnapshot` 只存**状态副本的规范化序列化**（`state` 键值 + `keyMeta` + `vv`），不存收件箱/暂存区/调度器队列等易失内容——收件箱与暂存区在恢复时一律清空重建（与 `recovery.ts:60-61` 的 `inbox.length=0` 语义一致），事件日志通过 `eventOffset` 定位而非复制。

### 1.2 确定性断点续传 → 新增 `resume.ts`（挂起/恢复/状态校验 + 三类边界）

**复用**：`recovery.ts` 的日志收口语义（`pending`→ABORT、`committing/hanging`→幂等重放完成，`recovery.ts:64-84`）+ `TxRecord.status` 五态 + `TxCoordinator.replay` 确定性重放。

**新增缺口**：任务级 `suspend/resume/verify` API 与「已执行/未执行/执行中」三类边界识别。核心机制：
- `StepBoundary.state ∈ {"done","pending","running"}`，每步骤关联 `txId`（事务内步骤）或直接落状态（无事务步骤）；
- **恢复识别规则**（`resume.ts` 内单一函数 `classifyStep`）：
  - `done` → 不重放（副作用已落地）；
  - `running` → 有 `txId` 者查 `TxRecord.status`：`committed` → 提升 `done`；`hanging/committing` → 幂等重放完成提交 → `done`；`pending/aborted` → 重标 `pending`（试执行未落状态，无残留，可安全重做）；无 `txId` 者按目标键是否已含该步骤写入值且 vv 覆盖判定（命中 → `done`，未命中 → `pending`）；
  - `pending` → 保持 `pending` 正常执行。
- **非幂等无副作用**由上述规则保证：`done` 永不重放；`running` 只有「提交决策已做出」才幂等完成（同键同值重复 apply 结果不变，`node.ts:60-72`），否则一律按未执行处理，杜绝重复写入/副作用累积。

### 1.3 故障隔离 → 新增 `circuit-breaker.ts` + `isolation.ts`

**复用**：`ClusterNode.alive/crash/restart`（节点级隔离语义）+ `FaultPlan` 注入（`scheduler.ts:118-193`）+ 星型邻居表（`cluster.ts:122-128`）。

**新增缺口**：
- **熔断器**（`circuit-breaker.ts`）：按**目标 Agent 聚合**的失败率滑窗（`windowSteps=5` 步内失败率 ≥ `failureThreshold=0.5` → `closed→open`；`open` 停留 `openCooldownSteps=3` 步后 → `half-open` 放行 `halfOpenProbes=2` 个探针；探针成功 → `closed`，失败 → 回 `open`）。`shouldSend()=false` 时调用方不投递消息（**消息队列隔离**）。
- **异常摘除 + 组件降级**（`isolation.ts`）：`FaultIsolator.isolate(nodeId, reason)` = `crash()` + `stateShare.exclude(nodeId)`（**扩展方法**，从 gossip 邻居表剔除，`syncRound` 跳过）+ 记录 `IsolateEvent`；`ComponentRegistry` 管理 `tool/skill/memory` 三类组件的 `primary/fallbacks` 备用实例（**L1 组件热切换**）。
- **进程级资源隔离的模拟口径**（主理人边界 1）：进程内以「节点级隔离 + 熔断摘除 + 邻居表剔除 + 消息不投递」等价模拟；隔离时延用逻辑步等价，上限 `isolateLatencySteps ≤ 8`（K=8 由本设计定，见 §7 共享知识 3）。

### 1.4 分级恢复 → 新增 `tiered-recovery.ts`

**复用**：`recover()` 三段恢复（`recovery.ts:42-130`）作为 L2/L3 的状态补齐与日志收口基座；`RecoveryReport` 结构。

**新增缺口**：分级恢复**编排器** `tieredRecover()`，自动感知故障并逐级升级：
- **L1 组件热切换**：影响面仅组件（`ComponentRegistry` 内 primary 失效且有 fallback）→ `degrade()` 切备用实例，1 步完成；
- **L2 Agent 重启与状态重建**：节点故障 → 基于**最近检查点**重建节点状态（`restoreNodeFrom`，而非全量供体补丁）+ 边界清单重放 + `TaskResumeRegistry.resume`；
- **L3 任务级回滚与重新调度**：L2 失败（非幂等副作用已污染 / 级联失效）→ 回滚到最近检查点（`rollback`）+ 将 pending 步骤**重分配到存活节点**；
- 恢复动作全部记录为 `RecoveryAction[]`（进入调度器事件日志），保证**原子性**（编排串行、单步提交，无部分恢复）与**可观测性**。
- 报告：`TieredRecoveryReport extends RecoveryReport`（既有字段兼容，新增 `tier/isolatedAgents/fallbackSwitches/rollbackTasks/resumedTasks/isolateLatencySteps/resumeSuccessRate/perfImpactPct/sideEffectFree/actions`）。

### 1.5 四项量化指标 → 指标门禁测试 + audit 检查项

- **断点恢复成功率 >99%**：`resume_success_rate`，property 测试 ≥300 次故障注入→恢复→续传→校验，统计断言 ≥0.99；
- **故障隔离时延 <1 秒（逻辑步等价）**：`isolate_latency_steps ≤ 8`，unit/chaos 断言；
- **性能影响 <2%**：`perf_impact_pct = captureCostSteps × cpCount / baseSteps × 100`，integration 用同 seed 有/无检查点对比逻辑步（`captureCostSteps=1`、`cpIntervalSteps=64`，长任务 ≥500 步 → 影响 ≈1.6%）；
- **非幂等步骤恢复后无副作用**：`side_effect_free`（恢复后 `TxLog.doubleCommit=0` 且状态哈希与「检查点 + 水位后已提交重放」预期一致），unit/property/e2e 断言。
- audit 新增 `recovery-metrics` 检查项（读 `recovery-report.json` 校验四指标，与 `chaos-consistency` 同风格）。

### 1.6 混沌联动与前端

- `chaos.ts` 既有 24 用例**一行不改**（走 `recover()`，契约不变）；新增数据驱动 `RECOVERY_MATRIX`（组件故障 / Agent 故障 / 级联故障 / 熔断摘除 4 类）走 `tieredRecover()`，产出独立 `recovery-report.json`（不动 `chaos-report.json`）。
- 前端仅**混沌视图增强**：`ChaosView.vue`（熔断三态徽标 + 分级恢复链路时间线）+ `stores/cluster.ts` + `lib/cluster-types.ts`，组件文件数 = 1 ≤ 3（主理人边界 4），P0；其余视图不动。

### 1.7 P1 降级

| 项目 | 处置 |
|---|---|
| 前端分级恢复链路**完整交互**（手工触发恢复按钮等） | P1：本轮只做只读展示（徽标 + 链路），store 预留 `recoveryReport` 字段，交互下轮 |
| 跨 Agent 通信熔断的**逐方向**（from→to）细粒度配置 | P1：默认按目标 Agent 聚合（见待明确事项 1） |

---

## 2. 文件清单

### 2.1 新增（13 个）

| 相对路径 | 职责 |
|---|---|
| `runtime/src/distributed/checkpoint.ts` | Checkpoint / NodeSnapshot / StepBoundary 类型 + captureCheckpoint（原子捕获）+ validateCheckpoint（清单校验）+ restoreNodeFrom（检查点重建节点） |
| `runtime/src/distributed/resume.ts` | TaskResumeRegistry：任务挂起/恢复/状态校验/回滚 + 三类步骤边界识别（classifyStep） |
| `runtime/src/distributed/circuit-breaker.ts` | CircuitBreaker 三态机（closed/open/half-open）+ CircuitBreakerRegistry（按目标节点聚合） |
| `runtime/src/distributed/isolation.ts` | ComponentRegistry（L1 组件热切换）+ FaultIsolator（异常 Agent 摘除 / 隔离时延统计） |
| `runtime/src/distributed/tiered-recovery.ts` | 分级恢复编排器 tieredRecover + TieredRecoveryReport + RecoveryAction |
| `runtime/tests/unit/checkpoint.test.ts` | 检查点原子性 / 清单校验 / 恢复重建单测 |
| `runtime/tests/unit/resume.test.ts` | 三类边界识别 / 挂起恢复 / 状态校验单测 |
| `runtime/tests/unit/circuit-breaker.test.ts` | 熔断三态迁移 / 滑窗 / 摘除联动单测 |
| `runtime/tests/unit/tiered-recovery.test.ts` | L1/L2/L3 分级恢复 + 恢复动作序列单测 |
| `runtime/tests/property/recovery-success.test.ts` | 断点恢复成功率 ≥99% / 非幂等无副作用 / 隔离时延 ≤8（≥300 组合） |
| `runtime/tests/chaos/fault-matrix-recovery.test.ts` | 恢复矩阵用例组（组件/Agent/级联/熔断，数据驱动） |
| `runtime/tests/e2e/resume-recovery.test.ts` | 挂起→故障→分级恢复→续传→校验全链路 |
| `runtime/tests/golden/recovery-digest.json` | 检查点序列确定性黄金哈希（GOLDEN_UPDATE=1 显式更新） |

### 2.2 修改（10 个，全部为扩展式修改）

| 相对路径 | 修改内容 |
|---|---|
| `runtime/src/distributed/state-share.ts` | **新增方法** `exclude(nodeId)`：从邻居表剔除 + syncRound 跳过（既有方法签名不变） |
| `runtime/src/distributed/chaos.ts` | **新增** `RECOVERY_MATRIX` 数据表 + `runRecoveryMatrix()` → `RecoveryMatrixReport`（既有 24 用例与 `ChaosReport` 不动） |
| `runtime/src/distributed/cluster.ts` | ClusterRuntime 新增 6 个方法：checkpoint / suspend / resume / isolate / circuitStatus / recovery（内部组装新模块，不改既有 12 个方法签名） |
| `runtime/src/server.ts` | route() 新增 `cluster.checkpoint / cluster.suspend / cluster.resume / cluster.isolate / cluster.circuit_status / cluster.recovery / cluster.recovery_report`；CLI 新增 `recovery` 分支；`chaos` 分支追加恢复矩阵输出 |
| `runtime/src/swarm/audit.ts` | runAudit 新增「断点恢复指标」检查项 `recovery-metrics`（读 recovery-report.json 校验四指标） |
| `runtime/package.json` | scripts 新增 `recovery`；`chaos` 脚本追加 recovery-report 输出 |
| `.github/workflows/ci.yml` | chaos job 追加 `npm run recovery`（产物已被 `runtime/reports/*.json` 归档覆盖） |
| `web/src/components/cluster/ChaosView.vue` | 熔断状态徽标（closed/open/half-open）+ 分级恢复链路时间线（只读展示） |
| `web/src/stores/cluster.ts` | 新增 circuitStatus / recoveryReport 轮询数据（既有字段不动） |
| `web/src/lib/cluster-types.ts` | CircuitSnapshot / TieredRecoveryReport 前端类型（与后端 JSON 字段一一对应） |

> 另：`docs/MECHANISM-COMPLETENESS.md` 增补 u-e36 章节（§7 断点恢复与故障隔离），作为独立 commit（见 U18）。

---

## 3. 数据结构与接口（关键 TS 定义）

```ts
// ── distributed/checkpoint.ts ───────────────────────────────────
export type StepState = "done" | "pending" | "running";

/** 步骤边界：三类状态标记（已执行 / 未执行 / 执行中） */
export interface StepBoundary {
  stepId: string;          // `${taskId}:${seq}`，确定性生成
  taskId: string;
  state: StepState;
  nodeId: string;          // 负责节点
  beginStep?: number;      // 开始逻辑步
  endStep?: number;        // 完成逻辑步
  txId?: string;           // 关联事务（无事务步骤为空）
}

/** 单节点语义级状态快照（非全量内存转储） */
export interface NodeSnapshot {
  nodeId: string;
  role: NodeRole;
  state: Record<string, unknown>;      // 状态副本
  keyMeta: Record<string, KeyMeta>;    // 合并规则元数据（不出现在根哈希）
  vv: VersionVector;                   // 版本向量
}

/** 检查点：语义级捕获的不可变快照 */
export interface Checkpoint {
  cpId: string;            // `cp-<taskId>-<captureStep>`
  taskId: string;
  seed: number;            // 顶层种子
  captureStep: number;     // scheduler.now()
  nodes: NodeSnapshot[];   // 全部节点语义快照
  txLogPointer: number;    // 已收口事务水位：TxLog.all()[0..pointer) 均 committed/aborted
  boundaries: StepBoundary[];   // 任务/步骤边界清单
  eventOffset: number;     // 调度器 eventLog() 长度（事件日志偏移）
  hash: string;            // FNV-1a(canonicalJson(前 8 项)) —— 清单校验
}

export function captureCheckpoint(opts: {
  nodes: ClusterNode[]; scheduler: DeterministicScheduler; log: TxLog;
  taskId: string; boundaries: StepBoundary[]; captureCostSteps?: number;  // 缺省 1
}): Checkpoint;                                  // 原子捕获：纯本地读+哈希，单次调用冻结
export function validateCheckpoint(cp: Checkpoint): { ok: boolean; detail: string };
export function restoreNodeFrom(cp: Checkpoint, nodeId: string, node: ClusterNode): void;  // L2 重建

// ── distributed/resume.ts ────────────────────────────────────────
export type TaskStatus = "running" | "suspended" | "resumed" | "rolled-back";

export interface TaskSuspendRecord { taskId: string; status: TaskStatus; checkpoint: Checkpoint; resumeStep?: number; }
export interface ResumeResult {
  taskId: string; resumeStep: number;
  boundaryDelta: { done: number; pending: number; running: number };  // 三类边界识别结果
  sideEffectFree: boolean;   // 检查点后未重复应用 effect（指标 4）
  resumed: boolean;
}
export interface VerifyResult { taskId: string; consistent: boolean; detail: string; }

export class TaskResumeRegistry {
  registerTask(taskId: string, steps: Array<{ stepId: string; nodeId: string; txId?: string }>): void;
  markBoundary(taskId: string, stepId: string, state: StepState): void;
  suspend(taskId: string, opts: CaptureOpts): TaskSuspendRecord;     // 捕获检查点 + 标记挂起
  resume(taskId: string, ctx: ResumeContext): ResumeResult;          // 基于检查点续传
  verify(taskId: string, ctx: ResumeContext): VerifyResult;          // 状态校验
  rollback(taskId: string): Checkpoint;                              // L3 回滚到最近检查点
}
/** 三类边界识别：done 不重放；running 按事务状态裁决（committed→done / hanging→幂等完成 / pending→重标 pending）；pending 保持 */
export function classifyStep(b: StepBoundary, tx: TxRecord | undefined, node: ClusterNode): StepState;

// ── distributed/circuit-breaker.ts ───────────────────────────────
export type CircuitState = "closed" | "open" | "half-open";
export interface CircuitBreakerConfig {
  windowSteps?: number;        // 滑窗步数，缺省 5
  failureThreshold?: number;   // 失败率阈值 0-1，缺省 0.5
  openCooldownSteps?: number;  // open 停留步数，缺省 3
  halfOpenProbes?: number;     // half-open 探针数，缺省 2
}
export interface CircuitSnapshot { target: string; state: CircuitState; failureRate: number; failures: number; successes: number; lastFailureStep: number; }
export class CircuitBreaker {
  constructor(target: string, config?: CircuitBreakerConfig);
  record(ok: boolean, step: number): CircuitState;   // 记录一次 send 结果
  tick(step: number): CircuitState;                  // 滑窗推进 + 状态迁移
  shouldSend(): boolean;                             // open → false（消息队列隔离）
  snapshot(): CircuitSnapshot;
}
export class CircuitBreakerRegistry {
  breaker(target: string): CircuitBreaker;
  record(target: string, ok: boolean, step: number): void;
  tick(step: number): CircuitState[];
  states(): Record<string, CircuitState>;            // 前端徽标数据源
}

// ── distributed/isolation.ts ─────────────────────────────────────
export type ComponentKind = "tool" | "skill" | "memory";
export interface ComponentSpec { id: string; kind: ComponentKind; primary: string; fallbacks: string[]; active: string; }
export interface DegradeEvent { componentId: string; kind: ComponentKind; from: string; to: string; step: number; }
export interface IsolateEvent { nodeId: string; step: number; reason: string; }

export class ComponentRegistry {                      // L1 组件热切换
  register(spec: ComponentSpec): void;
  degrade(componentId: string, step: number): DegradeEvent | null;  // primary 失效 → 按序切 fallback
  activeOf(componentId: string): string;
  degraded(componentId: string): boolean;
}
export class FaultIsolator {                          // 异常 Agent 自动摘除
  constructor(opts: { nodes: ClusterNode[]; stateShare: StateShareLayer; scheduler: DeterministicScheduler });
  isolate(nodeId: string, reason: string): IsolateEvent;   // crash + 邻居表剔除 + 记录事件
  latencySteps(faultStep: number): number;           // isolateStep - faultStep（指标 2）
  isolated(): string[];
  events(): IsolateEvent[];
}

// ── distributed/tiered-recovery.ts ───────────────────────────────
export type RecoveryTier = 1 | 2 | 3;
export type RecoveryAction =
  | { kind: "detect"; step: number; faults: string[] }
  | { kind: "isolate"; step: number; nodeId: string; reason: string }
  | { kind: "degrade"; step: number; componentId: string; from: string; to: string }
  | { kind: "restart-agent"; step: number; nodeId: string; checkpointId: string }
  | { kind: "rollback"; step: number; taskId: string; checkpointId: string }
  | { kind: "reschedule"; step: number; taskId: string; toNode: string }
  | { kind: "resume"; step: number; taskId: string; sideEffectFree: boolean };

/** 分级恢复报告：兼容既有 RecoveryReport 字段 + 新指标 */
export interface TieredRecoveryReport extends RecoveryReport {
  tier: RecoveryTier;
  checkpointId?: string;
  isolatedAgents: string[];
  fallbackSwitches: DegradeEvent[];
  rollbackTasks: string[];
  resumedTasks: string[];
  isolateLatencySteps: number;   // 指标 2：故障注入步 → 隔离生效步
  resumeSuccessRate: number;     // 指标 1：成功恢复 / 尝试恢复
  perfImpactPct: number;         // 指标 3：captureCostSteps×cpCount / baseSteps ×100
  sideEffectFree: boolean;       // 指标 4：非幂等无副作用
  actions: RecoveryAction[];     // 可观测性：恢复动作序列
}

export function tieredRecover(opts: {
  nodes: ClusterNode[]; scheduler: DeterministicScheduler; log: TxLog;
  txCoordinator: TxCoordinator; stateShare: StateShareLayer;
  circuitBreakers: CircuitBreakerRegistry; components: ComponentRegistry;
  isolator: FaultIsolator; resume: TaskResumeRegistry;
  faults: { kind: string; targets: string[]; step: number };
  baseline: { baseSteps: number; cpCount: number; captureCostSteps: number };  // 性能影响口径
}): TieredRecoveryReport;

// ── distributed/chaos.ts 新增 ────────────────────────────────────
export interface RecoveryMatrixCase {
  id: string; kind: "comp-fail" | "agent-fail" | "agent-cascade" | "breaker-open";
  params: Record<string, number | string[]>;
  tier: RecoveryTier;            // 期望分级
  pass: boolean;                 // 恢复成功 + 四指标达标
}
export interface RecoveryMatrixReport { generatedAt: string; total: number; passed: number; cases: RecoveryMatrixCase[]; }
export function runRecoveryMatrix(opts?: { seeds?: number[] }): RecoveryMatrixReport;  // 数据驱动，走 tieredRecover()
```

**与既有类型的关系**：`Checkpoint` 消费 `ClusterNode`/`VersionVector`/`KeyMeta`/`TxLog`（只读）；`StepBoundary` 为新增独立类型，与 `TxStep`（`txlog.ts:13-17`）通过 `txId` 关联；`TieredRecoveryReport extends RecoveryReport`（`recovery.ts:22-28`），既有 `recover()` 与 `ChaosReport` 完全不动；`TaskStatus` 独立于既有 swarm 状态机（分布式侧任务语义）。

**调用关系**：`ClusterRuntime` 新增持有 `CircuitBreakerRegistry + ComponentRegistry + FaultIsolator + TaskResumeRegistry`，是 6 个新 RPC 与恢复矩阵的唯一门面；`tieredRecover` 内部复用 `recover()` 的状态补齐/日志收口逻辑（L2/L3 基座），`TaskResumeRegistry.resume` 复用 `classifyStep` 与 `TxCoordinator`。

---

## 4. 程序调用流程（时序图）

### 4.1 检查点捕获（原子写 + 三类边界标记）

```mermaid
sequenceDiagram
    participant R as TaskResumeRegistry
    participant C as captureCheckpoint(checkpoint.ts)
    participant N as ClusterNode[]
    participant L as TxLog
    participant S as DeterministicScheduler
    R->>R: markBoundary(done/pending/running) 逐步骤维护边界清单
    R->>C: suspend(taskId) → captureCheckpoint(taskId, boundaries)
    C->>N: 读全部节点 state + keyMeta + vv（只读冻结）
    C->>L: 取已收口事务水位 txLogPointer
    C->>S: 取 eventOffset（事件日志长度）并推进 captureCostSteps=1 步（记账）
    C->>C: hash = FNV-1a(canonicalJson(cpId..eventOffset))
    C-->>R: Checkpoint{ nodes, txLogPointer, boundaries, eventOffset, hash }
    R->>R: 落 TaskSuspendRecord(status=suspended)
    Note over C: 原子性：单次调用一次性冻结快照，期间不产生消息、不改既有状态<br/>validateCheckpoint：逐节点快照/水位/hash 清单校验
```

### 4.2 熔断器状态迁移与异常摘除

```mermaid
sequenceDiagram
    participant C as CircuitBreaker(目标 Agent)
    participant R as CircuitBreakerRegistry
    participant I as FaultIsolator
    participant SS as StateShareLayer
    participant N as 异常 Agent 节点
    C->>C: record(ok=false, step) 滑窗失败率上升
    C->>C: tick(step)：失败率 ≥0.5 → closed → open
    C-->>R: state=open, shouldSend()=false（消息队列隔离）
    R->>I: isolate(nodeId, reason="breaker-open")
    I->>N: crash()（alive=false，状态冻结不丢）
    I->>SS: exclude(nodeId)（邻居表剔除，syncRound 跳过）
    I->>I: 记录 IsolateEvent{nodeId, step, reason}
    Note over C,I: open 停留 openCooldownSteps=3 步 → half-open 放行 halfOpenProbes=2 探针<br/>探针成功 → closed；失败 → 回 open<br/>隔离时延 = isolateStep − faultStep ≤ 8（指标 2）
```

### 4.3 分级恢复编排（L1 → L2 → L3 与回滚重调度）

```mermaid
sequenceDiagram
    participant E as tieredRecover(tiered-recovery.ts)
    participant CB as CircuitBreakerRegistry
    participant CR as ComponentRegistry
    participant I as FaultIsolator
    participant R as TaskResumeRegistry
    participant N as 节点集群
    E->>E: detect：分析故障注入点 + 熔断状态 + 影响面
    alt L1：仅组件故障且有 fallback
        E->>CR: degrade(componentId) → primary→fallback 热切换
        CR-->>E: DegradeEvent{from,to,step}
    else L2：Agent 故障
        E->>I: isolate(targets, "agent-fault")
        E->>R: checkpoint = 最近检查点
        E->>N: restoreNodeFrom(checkpoint, nodeId) 重建节点状态
        E->>R: resume(taskId) → classifyStep 识别三类边界 → 续传
    else L3：L2 失败 / 级联失效
        E->>R: rollback(taskId) → 回滚到最近检查点
        E->>N: 重分配 pending 步骤到存活节点（reschedule）
        E->>R: resume(taskId) 续传
    end
    E->>E: 全部动作记为 RecoveryAction[]（进入调度器事件日志，可观测）
    E-->>E: TieredRecoveryReport{tier, resumeSuccessRate, isolateLatencySteps, perfImpactPct, sideEffectFree}
```

---

## 5. 有序任务列表

> 每批完成后执行 `cd runtime && npm run build && npm run test` 验证增量；黄金文件用 `GOLDEN_UPDATE=1 npm run golden` 显式更新。

### 批次一：检查点基座

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| U01 | Checkpoint 类型 + captureCheckpoint（原子捕获/清单校验/restoreNodeFrom）+ 单测 | `distributed/checkpoint.ts`、`tests/unit/checkpoint.test.ts` | — | 语义级状态快照 / 数据一致性 / 原子性 / 避免全量转储 | 单测通过：捕获不产生消息、hash 匹配；validate 检出损坏快照；同 seed 两次捕获 hash 相同 |
| U02 | 检查点序列确定性黄金哈希 | `tests/golden/recovery-digest.json`、`tests/golden/golden-digest.ts` | U01 | 确定性复现 | `npm run golden` 通过；`GOLDEN_UPDATE=1` 可显式更新 |

### 批次二：断点续传

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| U03 | TaskResumeRegistry（挂起/恢复/回滚）+ classifyStep 三类边界识别 + 单测 | `distributed/resume.ts`、`tests/unit/resume.test.ts` | U01 | 确定性断点续传 / 三类步骤边界 / 任务级挂起恢复 | 单测通过：done 不重放、hanging 幂等完成、pending 重标重做；`boundaryDelta` 计数正确 |
| U04 | verify 状态校验（当前状态 == 检查点 + 水位后已提交重放预期）+ 非幂等无副作用断言 | `distributed/resume.ts`（verify）、`tests/unit/resume.test.ts` | U03 | 状态校验 / 非幂等无副作用 | 单测通过：verify.consistent=true；恢复后 doubleCommit=0、状态哈希与预期一致 |

### 批次三：故障隔离

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| U05 | CircuitBreaker 三态机 + CircuitBreakerRegistry（滑窗/迁移/探针）+ 单测 | `distributed/circuit-breaker.ts`、`tests/unit/circuit-breaker.test.ts` | — | 跨 Agent 通信熔断 / closed-open-half-open / 消息队列隔离 | 单测通过：失败率过阈值 → open；open→half-open→closed 迁移；shouldSend()=false 时消息不投递 |
| U06 | ComponentRegistry（L1 组件热切换）+ FaultIsolator（摘除）+ `state-share.ts` 新增 exclude 扩展 + 单测 | `distributed/isolation.ts`、`distributed/state-share.ts`（扩展）、`tests/unit/circuit-breaker.test.ts`（摘除联动） | U05 | 组件降级 / 异常 Agent 自动摘除 / 跨 Agent 链路隔离 | 单测通过：degrade 切 fallback 记录事件；isolate 后节点 crash + 邻居表剔除 + 不再收 gossip |
| U07 | 隔离时延指标验证（isolateLatencySteps ≤ 8） | `tests/unit/circuit-breaker.test.ts`、`tests/unit/tiered-recovery.test.ts` | U06 | 故障隔离时延 <1 秒（逻辑步等价） | 单测通过：故障注入步 → 摘除生效步差 ≤ 8 |

### 批次四：分级恢复编排 + 混沌联动

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| U08 | tieredRecover 分级编排器 + TieredRecoveryReport + RecoveryAction 序列 + 单测 | `distributed/tiered-recovery.ts`、`tests/unit/tiered-recovery.test.ts` | U02–U07 | 分级恢复策略 / 恢复编排 / 原子性与可观测性 | 单测通过：L1 组件切换、L2 检查点重启续传、L3 回滚重调度各覆盖一例；actions 全记录 |
| U09 | chaos.ts 新增 RECOVERY_MATRIX（comp-fail/agent-fail/agent-cascade/breaker-open）+ runRecoveryMatrix | `distributed/chaos.ts` | U08 | 组件级与 Agent 级故障隔离 / 分级恢复 | `npm run chaos` 同时产出 `recovery-report.json`；既有 `chaos-report.json` 24 用例结果不变 |
| U10 | 混沌集成测试（恢复矩阵用例组数据驱动） | `tests/chaos/fault-matrix-recovery.test.ts` | U09 | 故障注入矩阵 + 分级恢复联动 | 全部恢复用例 pass=true；每用例 tier 与期望一致；四指标全达标 |

### 批次五：RPC + audit + CLI

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| U11 | ClusterRuntime 新增 6 方法 + server.ts 新增 7 个 `cluster.*` RPC | `distributed/cluster.ts`、`src/server.ts` | U08/U09 | 断点恢复与隔离的对外能力 | `npm run test` 中 server 路由冒烟通过；既有 12 个 RPC 签名不变 |
| U12 | audit 新增「断点恢复指标」检查项 `recovery-metrics` | `src/swarm/audit.ts` | U09 | 量化指标机器可验证 | `npm run audit` 检查项通过（读 recovery-report.json 校验四指标） |
| U13 | CLI `recovery` 分支 + package.json script | `src/server.ts`、`runtime/package.json` | U11 | 分级恢复演练可复现 | `npm run recovery` 落盘 `recovery-report.json` 且退出码合规 |

### 批次六：指标门禁 + 黄金 + e2e

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| U14 | property 测试：断点恢复成功率 ≥99% / 非幂等无副作用 / 隔离时延 ≤8 | `tests/property/recovery-success.test.ts` | U08–U10 | 断点恢复成功率 >99%（统计断言） | ≥300 组合全绿；成功率统计 ≥0.99；失败打印 seed |
| U15 | integration：性能影响 <2%（同 seed 有/无检查点对比逻辑步）+ 黄金回归 | `tests/integration/performance-impact.test.ts`、`tests/golden/recovery-digest.json` | U02/U08 | 性能影响 <2% | 长任务（≥500 步）`perfImpactPct < 2`；检查点序列 digest 黄金一致 |
| U16 | e2e：挂起→故障→分级恢复→续传→状态校验全链路 | `tests/e2e/resume-recovery.test.ts` | U14/U15 | 长程任务断点续传闭环 | 全链路断言：resumeSuccess、sideEffectFree、verify.consistent、digest 可复现 |

### 批次七：前端混沌视图增强

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| U17 | 混沌视图增强：熔断三态徽标 + 分级恢复链路时间线（只读）+ store/types | `web/src/components/cluster/ChaosView.vue`、`web/src/stores/cluster.ts`、`web/src/lib/cluster-types.ts` | U11 | 故障隔离与分级恢复的可观测展示 | `cd web && npm run build` 0 类型错误；徽标/链路数据绑定与后端字段一致 |

### 批次八：赛题文档

| 编号 | 任务 | 涉及文件 | 依赖 | 赛题要点 | 完成判定 |
|---|---|---|---|---|---|
| U18 | MECHANISM-COMPLETENESS.md 增补 u-e36 章节（复杂度表 + 每条结论标注验证项），独立 commit | `docs/MECHANISM-COMPLETENESS.md` | U14–U16 | 机制完整性文档 | `npm run audit` 中 `doc-references` 检查项通过 |

**共 18 个任务、8 个批次。**

---

## 6. 验收映射表（四项量化指标 → 机器可验证项）

| u-e36 指标 | 设计口径 | 机器可验证项（测试名 / 报告字段 / audit 检查项） |
|---|---|---|
| 断点恢复成功率 >99% | `resume_success_rate` = 成功恢复（续传完成 + 状态校验 + sideEffectFree）次数 / 尝试恢复次数 | `tests/property/recovery-success.test.ts`「断点恢复成功率 ≥0.99（≥300 组合）」；报告字段 `resume_success_rate`；audit `recovery-metrics` 校验 `resume_success_rate ≥ 0.99` |
| 故障隔离时延 <1 秒（逻辑步等价） | `isolate_latency_steps = isolateStep − faultStep ≤ 8`（K=8 见 §7.3） | `tests/unit/circuit-breaker.test.ts`「故障注入步 → 摘除生效步差 ≤8」；报告字段 `isolate_latency_steps`；audit `recovery-metrics` 校验全部用例 `≤ 8` |
| 性能影响 <2%（执行时长） | `perf_impact_pct = captureCostSteps × cpCount / baseSteps × 100`（captureCostSteps=1、cpIntervalSteps=64） | `tests/integration/performance-impact.test.ts`「同 seed 有/无检查点对比：长任务 perfImpactPct < 2」；报告字段 `perf_impact_pct`；audit `recovery-metrics` 校验 `< 2` |
| 非幂等步骤恢复后无副作用 | `side_effect_free`：恢复后 `TxLog.doubleCommit=0` 且状态哈希 ==「检查点 + 水位后已提交重放」预期 | `tests/unit/resume.test.ts`（verify 一致 + 无重复应用）；`tests/property/recovery-success.test.ts`「全部组合 sideEffectFree=true」；`tests/e2e/resume-recovery.test.ts`；报告字段 `side_effect_free`；audit `recovery-metrics` |

**反欺骗约束（约束 2）**：所有指标断言均针对机制本身——恢复成功率统计自真实「故障注入→分级恢复→续传→校验」流程（非合成数据）；`perf_impact_pct` 来自同 seed 有/无检查点两次真实运行对比；`side_effect_free` 来自状态哈希与事务日志的机器比对，无人工门禁冒充。

---

## 7. 共享知识（跨文件约定，本轮新增）

1. **检查点命名**：`cpId = cp-<taskId>-<captureStep>`（captureStep 为 `scheduler.now()`）；步骤标识 `stepId = <taskId>:<seq>`（seq 从 0 递增）。
2. **边界标记格式**：`StepBoundary {stepId, taskId, state, nodeId, beginStep?, endStep?, txId?}`，`state ∈ {"done","pending","running"}`；`running` 步骤必须记录 `beginStep`，完成时置 `done` 并写 `endStep`；事务内步骤必须填 `txId`（与 `TxRecord` 关联）。
3. **熔断参数默认值**：`windowSteps=5`、`failureThreshold=0.5`、`openCooldownSteps=3`、`halfOpenProbes=2`；**隔离时延上限 K=8**（`isolateLatencySteps ≤ 8`，与既有恢复收敛上限 `maxConvergeSteps=8` 同口径，`recovery.ts:112`）。
4. **检查点频率与开销**：`cpIntervalSteps=64`（每 64 步捕获一次）、`captureCostSteps=1`（每次捕获推进 1 个记账逻辑步）；性能影响 = `captureCostSteps × cpCount / baseSteps`，长任务 ≥500 步时 ≈1.6% < 2%。
5. **seed 派生 contextKey 约定**（沿用 `deriveSeed(top, ctx)`）：新增 `"cp:<taskId>"`（检查点哈希辅助）、`"breaker:<target>"`（熔断 RNG，若需随机探针）、`"recovery"`（恢复编排）、`"recovchaos:<caseId>"`（恢复矩阵用例）。
6. **RPC 命名**：新增 7 个 `cluster.*` 方法——`cluster.checkpoint / cluster.suspend / cluster.resume / cluster.isolate / cluster.circuit_status / cluster.recovery / cluster.recovery_report`（snake_case，既有 12 个签名不变）。
7. **报告字段**（snake_case，落盘 `runtime/reports/recovery-report.json`）：`tier / checkpoint_id / isolated_agents / fallback_switches / rollback_tasks / resumed_tasks / isolate_latency_steps / resume_success_rate / perf_impact_pct / side_effect_free / inject_step / detect_step / recover_step / consistency_rate / hung_txs`；恢复矩阵用例含 `id / kind / params / tier / pass`。
8. **audit 检查项 id**：新增 `recovery-metrics`（读 `recovery-report.json` 校验四指标），与既有 `chaos-consistency` 同风格（pass + detail 字符串）。
9. **既有契约红线**：`chaos-report.json`（24 用例）、既有 `RecoveryReport`、既有 12 个 RPC、既有黄金文件 `event-digest.json` 一律不动；新增一律独立文件/字段。

---

## 8. 待明确事项（5 条）

1. **熔断粒度**：按目标 Agent 聚合（设计默认，`breaker:<target>`）还是按 (from→to) 逐方向定向熔断？后者更细但报告与前端展示复杂度上升。
2. **检查点捕获是否推进逻辑步**：设计默认每次捕获推进 `captureCostSteps=1` 个记账步（让性能影响有真实度量、进入事件日志）。是否接受「纯读零推进 + 性能影响纯记账计算」的更激进方案（perfImpactPct 恒为 0，指标恒满足但度量失真）？
3. **L3 重调度范围**：默认「仅故障 Agent 的任务重分配到存活节点」（最小重排）；是否需要全局重新分配全部 pending 步骤（重排更彻底但恢复消息更多）？
4. **恢复矩阵报告独立性**：`recovery-report.json` 独立于 `chaos-report.json`（保证既有混沌契约不变）。是否接受 audit 同时读两个报告文件？
5. **性能影响基准的 CI 成本**：`perf_impact_pct` 需同 seed 跑两遍长任务（有/无检查点），CI 耗时增加。是否接受固定 seed 黄金基准值代替每次重跑（golden 值回归）？
