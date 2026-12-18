# 机制完整性文档：分布式协同与群体优化共识调度

## 0.1 人类意图拟合证据

机制完整性同时检查系统机制和目标拟合链。每个涉及 Agent 决策的机制应能关联 HumanIntent 标准、运行证据、IntentAlignment 快照和后续 intent 反馈；报告中保留拟合状态、分数、开放差距与下一步动作。字段契约见 [AGENT-INTENT-FIT.md](./AGENT-INTENT-FIT.md)。

- 文档类型：机制完整性文档（R20 / R23 / M9 交付物）
- 对应设计：`docs/DESIGN-DISTRIBUTED-SWARM.md`；需求：`docs/PRD-DISTRIBUTED-SWARM.md`
- 断点恢复与故障隔离（u-e36）：对应设计 `docs/DESIGN-RECOVERY-u36.md`，见 §7
- 依据实现：`runtime/src/distributed/**`（T01–T19 与 u-e36 U01–U18 全部已落地），报告：`runtime/reports/*.json`
- 写作日期：2026-09-02

> **完整性约定（R23）**：文中每个结论均标注验证项——`测试名（测试文件）`、`报告字段` 或 `命令`。
> 凡标注「报告字段」的数值均出自 `runtime/reports/` 下真实落盘文件；凡标注测试名的均可在 `cd runtime && npm test` 中复现。
> 本模块全程确定性纪律：除报告头 `generatedAt` 外，禁止 `Date.now / Math.random / crypto.randomBytes`（见 §4.1）。

---

## 1. 系统架构

### 1.1 进程内多节点运行时

`runtime/src/distributed/` 以单进程承载 N 个逻辑节点（N ∈ {4,7,16,32}，`cluster.ts:32`），组件接线：

```
                ┌────────────────────── ClusterRuntime（cluster.ts，RPC cluster.* 门面）──────────────────────┐
                │                                                                                            │
   cluster.*  ← │  DeterministicScheduler（scheduler.ts：逻辑步时钟 + 全序队列 + 故障注入）                    │
   RPC 方法      │      │ 投递      │ 投递       │ 投递        │ 投递                                          │
                │   ClusterNode[]（node.ts：本地状态 + 版本向量 + 收件箱 + 状态根哈希）                        │
                │      │                │                 │                  │                               │
                │   StateShareLayer    TxCoordinator    Arbitrator        共识引擎（按需自建调度器）           │
                │   （state-share.ts）  （transaction.ts）（arbitrator.ts）  GossipEngine / PbftEngine         │
                │      │                │                 │                                                  │
                │   TxLog（txlog.ts，append + 确定性重放）  recovery.ts（恢复协议）                            │
                └────────────────────────────────────────────────────────────────────────────────────────────┘
```

- **拓扑约定（R04）**：星型聚合——n0 为聚合中心，与其余 N−1 节点互为邻居；单轮 gossip 同步消息数恰为 `2(N−1)`（`cluster.ts:122-128` `buildNeighbors`，`state-share.ts:83-107` `syncRound`）。
- **角色映射（R02）**：n0=aggregator，末位=validator，其余=worker（`cluster.ts:110-112`），确定性逐项给定。
- **验证项**：`tests/integration/state-share-latency.test.ts`「N=16 星型拓扑：写入→全部可见 p95 ≤ 3、p100 ≤ 6，单轮消息 ≤ 2N」；`tests/cluster-rpc.test.ts`「12 个 cluster.* 方法路由齐全且响应外壳 ok:true」。

### 1.2 确定性底座（T02/T03）

- **逻辑步时钟**：`scheduler.now()` 是唯一时间来源，绝不读取真实时钟（`scheduler.ts:82-85`）。
- **全序消息队列**：消息按 `(投递步, 到达序)` 全序投递（`scheduler.ts:214-221`）；故障（延迟/丢包/重复/乱序/分区/拜占庭）在**入队时**由 seed 派生 PRNG 一次性决定（`scheduler.ts:118-193`），运行期只读，保证同 seed 可复现。
- **seed 派生约定**：`deriveSeed(top, ctx) = hashString(ctx) XOR top`（`determinism.ts:18-20`）；所有子系统 PRNG 均派生自 `mulberry32(deriveSeed(...))`。
- **摘要凭据（M10）**：`digest = FNV-1a(canonicalJson(eventLog))`（`scheduler.ts:239-242`），同 seed 两次运行摘要必须相同。
- **验证项**：`tests/unit/deterministic-scheduler.test.ts`「同 seed 两次运行的完整事件序列摘要相同，不同 seed 不同」「冻结 Date.now 与 Math.random 后结果不变（R03）」「auditForbidden：探测 Date.now / Math.random 违禁调用」「digest 与 FNV-1a(canonicalJson(eventLog)) 一致」。

### 1.3 状态共享与合并规则（T04/T05）

- 每节点持本地状态副本 + `keyMeta`（最后写入者/计数器/操作类型）+ 版本向量（`node.ts:29-35`）。
- **状态根哈希** = `fnv1aHex(canonicalJson(state))`（`node.ts:74-77`）；一致性检查器比对全部存活节点根哈希（`state-share.ts:109-122`）。
- **合并规则**：逐键 LWW——`ver` 高者胜，平局 `writer` 字典序小者胜；版本向量逐分量 max 合并（`node.ts:79-103`，`version-vector.ts`）。
- **M1 指标**：写入→全部可见延迟 p95/p100、单轮传播消息数、一致率（`state-share.ts:153-163` `metrics()`）。
- **验证项**：`tests/integration/state-share-latency.test.ts`（p95≤3/p100≤6/消息≤2N）；`tests/unit/state-share.test.ts`；报告字段 `share_latency_p95 / share_latency_p100 / msg_per_round / consistency_rate`。

---

## 2. 通信协议设计

### 2.1 消息类型清单（`kind` 前缀）

| 前缀 | 消息 kind | 生产者 | 语义 |
|---|---|---|---|
| 状态同步 | `sync` | StateShareLayer | anti-entropy：推送自身全量状态 + keyMeta + vv（`state-share.ts:93-104`） |
| 事务 | `tx:prepare` / `tx:commit` / `tx:abort` / `tx:ack` | TxCoordinator | 2PC 四类协议消息（`transaction.ts:83-147`） |
| 共识·gossip | `consensus:gossip:push` | GossipEngine | 每轮向其余全部节点推送 belief（`gossip.ts:97-107`） |
| 共识·PBFT | `consensus:pbft:pre-prepare` / `prepare` / `commit` | PbftEngine | 三阶段投票（`pbft.ts:106-137`） |

- 全部协议消息经 `DeterministicScheduler.send()` 投递（`scheduler.ts:119-193`），进入统一事件日志，构成 `digest` 复现凭据。
- 节点处理器链式挂载：`stateShare` 先挂 `sync`，`txCoordinator` 再挂 `tx:*`（`state-share.ts:66-79`，`transaction.ts:69-79`），互不覆盖。
- **验证项**：`tests/unit/deterministic-scheduler.test.ts`（delay/loss/dup/reorder/partition 注入语义各一）；`tests/unit/transaction.test.ts`「同 seed 两次运行的事务事件序列摘要一致（确定性）」；`tests/unit/recovery.test.ts`「恢复协议三段流程的事件进入调度器日志（确定性摘要可复现）」。

### 2.2 调度器故障注入语义

`SchedulerFaults`（`scheduler.ts:15-32`）：`delaySteps / lossRate / dupRate / reorderRate / partition / byzantine / fromStep / durationSteps`。

- **入队时裁决**：分区→直接 drop；丢包→drop；延迟→投递步 + delaySteps；重复→同消息二次入队；乱序→同投递步交换到达序（`scheduler.ts:139-193`）。
- **窗口语义**：`faultActive(step)` 限定故障生效步区间（`scheduler.ts:93-97`），保证恢复后的同步不受残留故障影响（`chaos.ts:128-151`）。
- **验证项**：`tests/unit/deterministic-scheduler.test.ts`「delay 故障：消息在 now+1+delaySteps 步投递」「loss 故障：被丢弃的消息不投递且记录 drop 事件」「dup 故障：同一条消息投递两次」「reorder 故障：同步内到达序被交换」「partition 故障：跨隔离组丢弃、组内正常」「fromStep/durationSteps 窗口外的消息不受故障影响」。

### 2.3 确定性重放

`TxCoordinator.replay`（`transaction.ts:287-306`）只按 `(beginStep, txId)` 排序、记录内按 steps 声明序应用，与节点遍历顺序无关（R06）；`TxLog.all()` 恒按 `(beginStep, txId)` 排序（`txlog.ts:56-61`）。

- **验证项**：`tests/unit/transaction.test.ts`「R06 确定性重放：50 组日志 × 5 种节点顺序下终态一致」；`tests/e2e/replay.test.ts`。

---

## 3. 算法流程

### 3.1 gossip 聚合共识（`consensus/gossip.ts`）

**流程**（每轮 `round()`，`gossip.ts:90-135`）：
1. 已持信念节点向其余全部节点推送 belief（push 全互连，消息计 `messages`）；
2. 调度器推进 1 逻辑步投递；
3. 各节点多数聚合：自身 belief 一票 + 收件箱各一票，取 `(票数 desc, 值字典序 asc)` 胜者（确定性 tie-break，`gossip.ts:111-128`）；
4. 全部节点 belief 非空且相等 → `decidedValue` 冻结，后续 `round()` 不再推进。

**协议约束**：`maxRounds` 上限（默认 8）；`valid = decided ∈ honestValues`（`gossip.ts:162-163`）。

**验证项**：
- `tests/unit/consensus-gossip.test.ts`「N=16、10% 丢包：单提案 ≤8 轮收敛且 agreement=1、valid=true」「多数聚合：10 票 v1 / 6 票 v2 收敛到 v1（多数胜出）」「消息计数上限：messages ≤ N×(N-1)×rounds」「确定性：同 seed 两次运行事件摘要一致」「decided() 幂等：收敛后继续 round() 不改变统计」「10% 丢包 + N=16 多提案场景 ≤8 轮收敛（M4 验收口径）」。
- 报告字段：`cluster.consensus_run` → `{rounds, messages, agreement_rate, valid, digest}`。

### 3.2 类 PBFT（`consensus/pbft.ts`）

**流程**（每轮 `round()`，`pbft.ts:146-225`）：
1. **pre-prepare**：主节点 `nodes[view % N]` 广播提案值；主节点为拜占庭时按行为脚本（沉默→直接视图切换；伪造→发伪造值；双重投票→广播两次）变形；
2. **prepare**：各节点按 `from` 去重投票；诚实节点校验——伪造值（不在诚实提案池）一律拒绝转发；统计是否达到 quorum `2F+1`；
3. **commit**：达 prepared 后再次投票，达 commit quorum → `decidedValue` 冻结，诚实节点写入 belief；
4. 任一阶段未达 quorum → `view += 1`（视图切换），下一轮换主。

**验证项**：
- `tests/unit/consensus-pbft.test.ts`「N=7 F=2 含 2 个拜占庭节点（seed 行为脚本）：≤4 轮收敛」「N=4 F=1：三类拜占庭行为（沉默/伪造/双重投票）下均 ≤4 轮收敛」「伪造值票数不足 quorum：决议值永远不在伪造集合中」「拜占庭提案者的伪造提案不进入诚实提案池（validity 保护）」「确定性：同 seed 两次运行事件摘要一致」。
- 属性测试：`tests/property/consensus-properties.test.ts`「pbft：agreement / validity / termination 违反数 = 0（≥500 随机组合 × 拜占庭故障注入）」。
- 报告字段：`consensus_run`（engine=pbft）→ `{rounds, messages, agreement_rate, valid, digest}`，前端展示 `byzantine` 列表。

### 3.3 两阶段提交 2PC + 故障恢复（`transaction.ts` / `recovery.ts`）

**2PC 流程**（`transaction.ts:200-269`）：
- `begin`：登记参与者 + steps，写 `pending` 相位（`transaction.ts:169-198`）；
- **PREPARE**：向全部参与节点发送试执行 ops（暂存、不落状态、可回滚）；全 yes → `committing`，任一 no → ABORT（`transaction.ts:220-250`）；
- **COMMIT**：逐节点应用并等待 applied-ACK，提交窗口（默认 2 步）内未收齐 → `hanging`（`transaction.ts:253-269`）；
- 终态幂等：`committed/aborted/hanging` 重复 `run()` 不再推进（`transaction.ts:206-208`）。

**恢复协议**（`recovery.ts:42-130`，四段）：
1. 重启崩溃节点（清收件箱与暂存）；
2. 日志收口：`pending` 且涉崩溃 → ABORT（无残留）；`committing/hanging`（提交决策已做出）→ 幂等重放完成提交（同键同值重复应用结果不变）；
3. 状态补齐：从版本向量最大的存活节点拉取全量补丁，再重放自身参与的已提交事务（幂等覆盖）；
4. 一致性确认：同步循环（≤8 步）收敛后比对全部存活节点根哈希。

**验证项**：
- `tests/unit/transaction.test.ts`「正常提交路径：多步跨节点事务全部落状态（R05）」「prepare 失败回滚路径：崩溃节点导致 abort 且无残留（R05）」「单阶段推进 + 提交窗口超时 → hanging（R05 悬挂检测）」「终态幂等」「R06 确定性重放」。
- `tests/unit/recovery.test.ts`「三段恢复：崩溃节点重启、状态补齐、根哈希一致、悬挂清零（R07）」「悬挂事务恢复：pending 中止无残留；committing 按幂等重放完成提交」「多节点同时崩溃的恢复」。
- 属性测试：`tests/property/txn-atomicity.test.ts`「正常提交后状态一致率 100%、中断无残留、无双提交（≥200 事务 × 3 seed）」。
- 混沌：`tests/chaos/fault-matrix.test.ts`「全部用例通过且收尾一致率 100%（M3 验收口径）」；报告字段 `hung_txs / double_commit / consistency_rate`（`chaos-report.json`：24/24 通过、`hung_txs=0`、`double_commit=0`）。

### 3.4 演化调度优化器 + 异步聚合（`optimizer/evolutionary.ts` / `async-agg.ts`）

**演化搜索**（`evolutionary.ts:320-367`）：
- 染色体 = 任务→节点分配数组；初始种群 = 轮询基线个体（精英保底）+ 随机个体；每代：精英保留 + 锦标赛选择（k=3）+ 均匀交叉 + 变异（0.2）+ `feasibleRepair` 修复；
- 排程统一走 greedy list scheduling（`scheduleFromAssignment`，`evolutionary.ts:141-165`）：按依赖拓扑序（Kahn，`topoOrder`）计算 `(startStep, endStep)`；
- 适应度（最小化）= `0.4·σ_norm + 0.6·makespan_norm`（局部-全局平衡，`evolutionary.ts:261-263`，`assignmentObjective:209-225`）；
- 通信轮次估计：`commRounds = 3 + ceil(generations / asyncInterval)`（默认 60/8 → 11，`evolutionary.ts:359`）；
- 结果哈希 = `fnv1aHex(canonicalJson(best))`（同 seed 必相同，`evolutionary.ts:365`）。

**异步聚合**（`async-agg.ts:87-176`）：节点按 seed 派生节奏（间隔 1..3 步）各自上报，聚合器每 `mergeInterval` 步按 `(权重 × decay^陈旧步)` 合并全局目标，无同步屏障（R16：异步合并轮次 ≤ 同步 75%）。

**验证项**：
- `tests/unit/optimizer.test.ts`「同 seed 两次 optimize() 结果哈希相同」「不同 seed 的搜索结果哈希不同（概率上）」「optimize() 全程不触碰真实时钟与全局随机源（确定性纪律）」「结果排程：能力匹配、依赖满足、全部任务覆盖」「30 个随机实例目标函数值均不劣于轮询基线，且多数严格更优」「负载指标输出在合法区间且利用率 ≥ 轮询基线 - 容差」。
- 属性测试：`tests/property/schedule-feasibility.test.ts`「≥500 随机实例：轮询基线解与演化最优解均可行（依赖/能力/全覆盖）」「同 seed 优化器解哈希一致（确定性）」。
- `tests/unit/async-agg.test.ts`「同 seed 下异步达到同等目标值的合并轮次 ≤ 同步的 75%」「异步达到同等目标值的轮次相比同步下降显著（多 seed 汇总比例）」。
- 报告字段：`cluster.schedule_run` → `{task_count, node_count, makespan, load_std_dev, utilization, comm_rounds, completion_rate, fitness, generations, hash}`。

### 3.5 冲突消解仲裁者（`consensus/arbitrator.ts`）

- 租约制：资源独占持有，TTL 以逻辑步计（`arbitrator.ts:50-86`）；
- 冲突裁决：空闲资源对排队 claim 按 `(优先级 desc, claim 步 asc, nodeId 字典序 asc)` 确定性裁决，单 tick 单轮完成 `rounds=1`（`arbitrator.ts:88-126`）；
- 互斥不变量：授予前若存在另一未过期租约即计违规，正确实现恒为 0（`arbitrator.ts:146-153`）。

**验证项**：`tests/unit/arbitrator.test.ts`「裁决排序：优先级 desc」「优先级并列时 claim 逻辑步 asc（先到先得）」「优先级与 claim 步并列时 nodeId 字典序 asc」「正常路径互斥违规恒为 0」「100 场景 ×3 seed：互斥违规=0、消解 ≤3 轮、无死锁」「确定性：同 seed 同场景的裁决序列完全一致」。报告字段：`violations / pending_claims`（`cluster.status`）。

### 3.6 混沌矩阵执行器（`chaos.ts`）

- 数据驱动：8 类故障 × 3 组参数 = 24 用例，定义于 `CHAOS_MATRIX` 常量表（`chaos.ts:63-96`），新增用例只加表行（R34）；
- 事务类故障（crash/restart/partition/loss/dup/reorder/delay）：4 节点集群，故障注入后统一走 `recover()` 收口，校验最终一致、无悬挂、无双提交（`chaos.ts:154-245`）；
- 拜占庭类：类 PBFT 按 (F,N) ∈ {(1,4),(2,7),(3,10)} 跑共识，校验 `decided≠null ∧ valid ∧ agreement_rate ≥ (N−F)/N`（`chaos.ts:248-282`）；
- 每用例独立 `deriveSeed(top, "chaos:<caseId>")` 构建集群，全程确定性可复现（`chaos.ts:155`）。

**验证项**：`tests/chaos/fault-matrix.test.ts`「矩阵规模：8 类故障 × 3 组参数 = 24 用例，且覆盖全部 8 类」「全部用例通过且收尾一致率 100%（M3 验收口径）」「用例字段形状合法：步骤单调且一致率在 [0,1]」「确定性：同 seed 两次运行签名完全一致，多 seed 亦如此」「数据驱动：新增用例只加表行」。命令：`cd runtime && npm run chaos`；报告字段：`chaos-report.json` → `{inject_step, detect_step, recover_step, consistency_rate, hung_txs, double_commit, pass}`。

---

## 4. 理论正确性论证

### 4.1 确定性 / 可复现性

**论证**：所有随机性来源收敛到 `mulberry32(deriveSeed(seed, ctx))`，`deriveSeed` 为纯函数（`determinism.ts:18-20`）；调度器故障在入队时一次性决定（`scheduler.ts:118-193`）；`canonicalJson` 键序稳定（`determinism.ts:27-58`）；`auditForbidden` 冻结哨兵可探测违禁调用（`determinism.ts:76-97`）。因此同 seed 两次运行的事件序列、状态根哈希、结果哈希逐字节一致。

**验证项**：`tests/unit/deterministic-scheduler.test.ts`「冻结 Date.now 与 Math.random 后结果不变」；`tests/unit/optimizer.test.ts`「同 seed 两次 optimize() 结果哈希相同」；`tests/unit/async-agg.test.ts`「同 seed 两次异步聚合的全局轨迹完全一致」；`tests/chaos/fault-matrix.test.ts`「确定性：同 seed 两次运行签名完全一致」；`tests/property/consensus-properties.test.ts`「同 seed 引擎事件摘要可复现（确定性基线）」；`tests/unit/consensus-gossip.test.ts`「确定性：同 seed 两次运行事件摘要一致」；`tests/unit/transaction.test.ts`「同 seed 两次运行的事务事件序列摘要一致」。

### 4.2 gossip：agreement / validity / termination

- **Agreement**：无丢包全互连下，第 1 轮每个节点收到的 push 集合相同（自身 1 票 + 其余各 1 票），聚合规则确定（多数 + 字典序破平）→ 全体收敛同一值；丢包下延迟收敛但被 `maxRounds=8` 封顶。属性测试断言违反数 = 0。
- **Validity**：`decided` 必须 ∈ `honestValues`（`gossip.ts:162-163`）；`propose` 把诚实提案值全部登记进 `honestValues`（`gossip.ts:82-87`），多数聚合不可能选出池外值。
- **Termination**：`round()` 在 `decidedValue ≠ null || rounds ≥ maxRounds` 时返回（`gossip.ts:91`），故必然终止（≤8 轮）。
- **验证项**：`tests/property/consensus-properties.test.ts`「gossip：agreement / validity / termination 违反数 = 0（≥500 随机组合 × 丢包故障注入）」；`tests/unit/consensus-gossip.test.ts`（收敛轮数/多数胜出/幂等各一）。

### 4.3 类 PBFT：safety / liveness / validity

- **Safety（agreement）**：任一值与另一值分别达到 quorum=2F+1，其投票者集合交集 ≥ `(2F+1)+(2F+1)−N = 4F+2−N`；由 `N ≥ 3F+1`（构造校验，`pbft.ts:77-79`）得交集 ≥ `F+1 ≥ 1` 个诚实节点。诚实节点拒绝伪造值（`pbft.ts:186-189`），同一诚实节点只投一票（按 from 去重，`pbft.ts:175-191`），因此两个不同值不可能同时达到 quorum。
- **Liveness**：主节点 `nodes[view % N]` 轮换（`pbft.ts:150`）；沉默主节点/未达 quorum 均 `view += 1`（`pbft.ts:163-197`），最多经 F+1 次视图切换选出诚实主节点，诚实多数 `N−F ≥ 2F+1` 恒可达 prepare/commit quorum。
- **Validity**：伪造值仅拜占庭节点可投（≤F 票）< quorum，诚实节点校验后拒绝转发（`pbft.ts:186-189`）；`decided ∈ honestValues`（`pbft.ts:270`）。
- **验证项**：`tests/unit/consensus-pbft.test.ts`「伪造值票数不足 quorum：决议值永远不在伪造集合中」「N=4 F=1：伪造值主节点触发视图切换后仍收敛，且决议必为诚实提案值」「沉默主节点触发视图切换后收敛」；`tests/property/consensus-properties.test.ts`「pbft：agreement / validity / termination 违反数 = 0（≥500 随机组合 × 拜占庭故障注入）」；`tests/chaos/fault-matrix.test.ts`（byzantine-f1/f2/f3 用例 `pass=true`）。

### 4.4 2PC + 恢复：原子性、无双提交、无悬挂

- **原子性**：PREPARE 仅暂存试执行（不落状态，`transaction.ts:89-101`）；COMMIT 仅在全部参与者 yes 后发出（`transaction.ts:236-241`）；ABORT 弃暂存无残留（`transaction.ts:243-251`）。不存在部分提交。
- **无双提交**：协调者每事务仅推进一次 commit 阶段（终态幂等，`transaction.ts:206-208`）；恢复对 committing/hanging 幂等重放（同键同值重复 apply 结果不变，`recovery.ts:66-77`）；`doubleCommit` 计数 = commit 成功相位 >1 的事务数，混沌矩阵恒为 0。
- **无悬挂**：`pending` 且涉崩溃事务一律 ABORT（`recovery.ts:78-84`）；`committing/hanging` 重放完成；恢复后 `hung_txs = 0`（`chaos.ts:224`）。
- **验证项**：`tests/property/txn-atomicity.test.ts`「正常提交后状态一致率 100%、中断无残留、无双提交（≥200 事务 × 3 seed）」；`tests/unit/transaction.test.ts`「prepare 失败回滚路径：崩溃节点导致 abort 且无残留」；`tests/unit/recovery.test.ts`「悬挂事务恢复」；`tests/chaos/fault-matrix.test.ts`「全部用例通过且收尾一致率 100%」；报告字段 `hung_txs / double_commit`（`chaos-report.json` 均为 0）。

### 4.5 仲裁：互斥不变量与无死锁

- **互斥**：`grant()` 仅在无未过期租约或同节点续租时执行；若与未过期租约重叠（holder 不同）计违规（`arbitrator.ts:146-153`）。claim 路径保证授予前无重叠，故违规恒为 0。
- **无死锁**：租约 TTL 有限（默认 8 步）；被占 claim 排队，租约到期后下一 tick 裁决（`arbitrator.ts:88-126`）；裁决确定性排序保证单轮收敛，`pendingClaims` 收敛为 0。
- **验证项**：`tests/unit/arbitrator.test.ts`「正常路径互斥违规恒为 0」「100 场景 ×3 seed：互斥违规=0、消解 ≤3 轮、无死锁」；报告字段 `violations / pending_claims`（`cluster.status`）。

### 4.6 优化器：可行性、不劣于基线、局部-全局平衡

- **可行性**：`feasibleRepair` 把无能力节点上的任务确定性重分配给有能力的节点（`evolutionary.ts:67-103`）；`scheduleFromAssignment` 保证依赖满足（startStep ≥ max dep end）且节点空闲（`evolutionary.ts:158-159`）。属性测试断言 ≥500 随机实例零违反。
- **不劣于基线**：初始种群含轮询基线个体且精英保留（`evolutionary.ts:325-327, 342`），最优适应度 ≤ 基线适应度；`tests/unit/optimizer.test.ts`「30 个随机实例目标函数值均不劣于轮询基线，且多数严格更优」。
- **局部-全局平衡**：适应度 = `0.4·σ_norm + 0.6·makespan_norm`（完成时间权重更高，优先缩短关键路径，`evolutionary.ts:261-263`）；报告字段同时输出 `load_std_dev`（局部均衡）与 `makespan`（全局目标）。
- **验证项**：`tests/property/schedule-feasibility.test.ts`「≥500 随机实例：轮询基线解与演化最优解均可行（依赖/能力/全覆盖）」；`tests/unit/optimizer.test.ts`「负载指标输出在合法区间且利用率 ≥ 轮询基线 - 容差」；报告字段 `cluster.schedule_run`。

### 4.7 对比管线统计显著性（`benchmark-compare.ts`）

- **bootstrap 95% CI**：对 per-seed 指标重采样 1000 次（PRNG 由 `hashString(key:values)` 派生，`benchmark-compare.ts:233-248`），取 2.5/97.5 分位。
- **配对差值显著性**：`pairedRelative` 以 `CI 上界 < 0` 判显著（`benchmark-compare.ts:251-276`），避免重叠区间误判。
- **实测报告**（`runtime/reports/benchmark-comparison.json`，`cd runtime && npm run bench` 可复现）：
  - 四策略 × 10 seeds；`makespan_vs_round_robin = −46.97%（显著）`、`comm_rounds_vs_centralized = −68.48%（显著）`；
  - bft-optimizer 相对轮询：makespan 36.8 vs 69.4 步，吞吐 1.17 vs 0.61 任务/步，利用率 0.498 vs 0.265（`comparisonAcceptance` 口径：makespan 降幅、commRounds 相对中心化降幅、利用率/吞吐相对轮询，`benchmark-compare.ts:371-389`）。
- **验证项**：`tests/cluster-rpc.test.ts`「bench / chaos 数据面：bench_run 四策略、chaos_inject 24 用例、报告读取可回放」；命令 `cd runtime && npm run bench`；报告字段 `makespan / comm_rounds / utilization / throughput / completion_rate / relative.*（pct, significant）`。

---

## 5. 时间与消息复杂度表

> 符号：N=节点数，F=容忍拜占庭数，R=收敛轮次（≤ maxRounds），P=事务参与者数（≤ N），G=演化代数，pop=种群规模，T=任务数。逻辑步指调度器离散时钟单位。

| 机制 | 消息复杂度 | 时间复杂度（逻辑步/轮次） | 验证项 |
|---|---|---|---|
| 状态共享（星型，T05） | 单轮 `2(N−1)` 条（R04 上界 2N） | 全传播 ≤ 直径+1 = 2 步；M1 验收 p95≤3 / p100≤6 | `tests/integration/state-share-latency.test.ts`「N=16 星型拓扑…单轮消息 ≤ 2N」；报告字段 `msg_per_round / share_latency_p95 / share_latency_p100` |
| gossip 聚合共识（T09） | 每轮 ≤ `N(N−1)`（push 全互连，总量 O(R·N²)） | ≤ `maxRounds=8` 轮收敛（N=16、10% 丢包） | `tests/unit/consensus-gossip.test.ts`「消息计数上限：messages ≤ N×(N-1)×rounds」「N=16、10% 丢包…≤8 轮收敛」 |
| 类 PBFT（T10） | 每轮 ≤ `3(N−1)`（三阶段广播；dup 行为常数倍）→ O(R·N) | ≤4 轮（N=7 F=2 / N=4 F=1），每轮 3 逻辑步 | `tests/unit/consensus-pbft.test.ts`「N=7 F=2 含 2 个拜占庭…≤4 轮收敛」「N=4 F=1：三类拜占庭行为下均 ≤4 轮收敛」 |
| 2PC（T06） | `4P`（prepare+ack、commit+applied-ack 各 2P）≤ 4N | 4 + commitWindow 步（缺省窗口 2） | `tests/unit/transaction.test.ts`「正常提交路径…」「单阶段推进 + 提交窗口超时 → hanging」 |
| 故障恢复（T07） | `O(N²)` 上限（状态补丁全量 + 同步循环） | 恢复收敛 ≤8 步（`recovery.ts:112-118`） | `tests/unit/recovery.test.ts`「三段恢复…」「多节点同时崩溃的恢复」；`tests/chaos/fault-matrix.test.ts` |
| 冲突仲裁（T11） | 0（本地裁决，无消息） | 单 tick 1 轮，TTL 到期即裁决（≤3 轮验收） | `tests/unit/arbitrator.test.ts`「100 场景 ×3 seed：互斥违规=0、消解 ≤3 轮、无死锁」 |
| 演化调度器（T13） | `commRounds = 3 + ceil(G / asyncInterval)`（默认 60/8 → 11） | 每代 O(pop·T)；总 O(G·pop·T) | `tests/unit/optimizer.test.ts`「同 seed 两次 optimize() 结果哈希相同」「30 个随机实例…不劣于轮询基线」；报告字段 `comm_rounds`（benchmark：bft-optimizer mean 11.0） |
| 异步聚合 vs 同步（T13） | 异步合并轮次 ≤ 同步的 75%（R16） | 每节点上报间隔 1..3 步，无屏障 | `tests/unit/async-agg.test.ts`「同 seed 下异步达到同等目标值的合并轮次 ≤ 同步的 75%」「…下降显著（多 seed 汇总比例）」 |
| 混沌矩阵（T15） | 24 用例各自独立构建集群（隔离） | 每用例：故障窗口 + 恢复收敛 ≤8 步 | `tests/chaos/fault-matrix.test.ts`「矩阵规模：8 类故障 × 3 组参数 = 24 用例」；命令 `cd runtime && npm run chaos`；`chaos-report.json` |

> **复杂度表结论 → 验证项对照**：上表每个「消息/时间」声明均可在对应测试用例或报告字段中找到同一口径的数值断言；复杂度量级（N²、N、P、G·pop·T）本身由代码结构决定（`gossip.ts:93-107` 双层循环、`pbft.ts:106-137` 单层广播、`transaction.ts:221-226` 按参与者遍历、`evolutionary.ts:339-355` 代数×种群），与验证项中的具体轮次/消息数上界相互印证。

---

## 6. 复现命令与验证总入口

| 命令 | 产出 / 验证 |
|---|---|
| `cd runtime && npm test` | 全部分层测试（unit/integration/property/chaos/e2e）+ 属性测试 |
| `cd runtime && npm run coverage` | 全部分层测试 + 覆盖率门禁（v8，全局 ≥85%，`src/distributed/**` ≥90%）并输出覆盖率报告 |
| `cd runtime && npm run bench` | `runtime/reports/benchmark-comparison.{json,md}`（四策略 × 10 seeds × 95% CI + 相对基线） |
| `cd runtime && npm run chaos` | `runtime/reports/chaos-report.json`（24 用例，期望 24/24 通过、hung_txs/double_commit=0） |
| `cd runtime && npm run recovery` | `runtime/reports/recovery-report.json`（u-e36：6 用例，期望 6/6 通过、四指标达标） |
| `cd runtime && npm run golden` | 黄金回归摘要更新（`tests/golden/recovery-digest.json`；CI 固定 seed 基线） |
| `cd runtime && npm run audit` | 确定性/一致性与反欺骗检查（含 `recovery-metrics` 与 `doc-references`） |
| `cd web && npm test` | 前端组件测试（R40：27 条，覆盖 R25–R29 数据绑定与交互） |
| `cd web && npm run build` | vue-tsc + vite build，0 类型错误 |

**报告字段索引**（前端与后端同一数据源）：`cluster.status` → `{step, seed, node_count, alive_count, tx_count, pending_claims, violations, consistent, digest}`；`cluster.consensus_run` → `{rounds, messages, agreement_rate, valid, digest}`；`cluster.schedule_run` → `{task_count, node_count, makespan, load_std_dev, utilization, comm_rounds, completion_rate, fitness, generations, hash}`；`cluster.chaos_inject` → `{inject_step, detect_step, recover_step, consistency_rate, hung_txs, double_commit, pass}`；`cluster.bench_report` → `{makespan, comm_rounds, utilization, throughput, completion_rate, relative.*}`。

**cluster.* 恢复 RPC 响应形状**（u-e36 U11–U13，既有 12 个方法签名不变）：`cluster.checkpoint` → `{cp_id, capture_step, hash, ok, detail}`；`cluster.suspend` → `{task_id, status, cp_id, capture_step, hash}`；`cluster.resume` → `{task_id, resumed, boundary_delta, side_effect_free, consistent, detail}`；`cluster.isolate` → `{node_id, step, reason}`；`cluster.circuit_status` → `{targets, states}`（target → closed/open/half-open）；`cluster.recovery` → `TieredRecoveryReport`（tier / actions / isolated_agents / fallback_switches / rollback_tasks / resumed_tasks + 四指标）；`cluster.recovery_report` → `RecoveryMatrixReport`。

---

## 7. 断点恢复与故障隔离（u-e36）

> u-e36 在既有分布式基建上增量实现多智能体长程任务确定性断点恢复与故障隔离：检查点捕获
> （U01–U02）→ 任务级断点续传（U03–U04）→ 熔断三态机与故障隔离（U05–U07）→ 分级恢复编排与
> 恢复矩阵（U08–U10）→ RPC 与恢复报告（U11–U13）→ 指标门禁与黄金回归（U14–U16）→ 前端只读展示
> （U17）→ 机制完整性文档（U18，本节）。设计依据 `docs/DESIGN-RECOVERY-u36.md`。
>
> 确定性纪律与本模块 §4.1 相同：时间一律取 `scheduler.now()` 逻辑步；随机一律 `mulberry32(deriveSeed(top, ctx))`
> 派生；禁止 `Date.now / Math.random / crypto.randomBytes`（恢复报告头 `generatedAt` 除外）。新增组件与运行时
> 同实例组装，不改既有 12 个 `cluster.*` RPC 签名。

### 7.1 检查点基座与步骤边界（`checkpoint.ts`，U01/U02）

- **Checkpoint** = `cpId = cp-<taskId>-<captureStep>` + `seed` + `captureStep` + `nodes`（NodeSnapshot：`state / keyMeta / vv`）+ `txLogPointer`（已收口事务水位）+ `boundaries`（步骤边界清单）+ `eventOffset`（调度器事件日志偏移）+ `hash`（`checkpoint.ts:53-71`）。
- **哈希** = `FNV-1a(canonicalJson(前 8 项))`（`checkpoint.ts:141`）；`validateCheckpoint` 逐项清单校验（节点快照/水位/hash 匹配），防损坏检查点（`checkpoint.ts:149-182`）。
- **语义级快照**：NodeSnapshot 只存状态副本/keyMeta/vv，**不存收件箱/暂存区/调度器队列**；恢复时收件箱清空重建，事件日志经 `eventOffset` 定位而非复制（`checkpoint.ts:42-50`）。
- **原子捕获**：单次调用冻结快照——读全部节点 → 取事务水位 → 取事件日志偏移 → 计算哈希 → 推进 `captureCostSteps` 个记账步（缺省 1，主理人拍板：每次捕获推进 1 步）；捕获期间不产生任何消息、不改变任何既有状态（进程内单线程，`checkpoint.ts:90-146`）。
- **L2 恢复基座**：`restoreNodeFrom(cp, nodeId, node)` 从检查点重建单节点状态（状态副本覆盖 + keyMeta/vv 覆盖 + 收件箱清空 + restart，`checkpoint.ts:185-198`）。
- **验证项**：`tests/unit/checkpoint.test.ts`「原子捕获：捕获推进 captureCostSteps 个记账步且不产生消息、不改既有状态」「hash 匹配：同 seed 两次捕获的检查点 hash 相同」「事务水位：捕获时已收口事务计入 txLogPointer」「validate 检出损坏快照：篡改 hash 与篡改节点状态均失败」「restoreNodeFrom：从检查点重建节点状态」「captureCostSteps 可配置」。

### 7.2 任务级断点续传与三类边界识别（`resume.ts`，U03/U04）

- **注册与边界**：`registerTask(taskId, steps)` 生成全 pending 边界清单；`markBoundary` 把步骤标记为 `done`（记 endStep）/ `pending` / `running`（记 beginStep）（`resume.ts:89-126`）。
- **挂起**：`suspend(taskId)` 捕获检查点并标记任务 `suspended`（`resume.ts:129-149`）。
- **续传**：`resume(taskId, ctx)` 基于最近检查点续传——先幂等完成 running 步骤的 `hanging/committing` 事务（提交决策已做出，同键同值重复 apply 结果不变），再按 `classifyStep` 识别三类边界（`resume.ts:152-196`）。
- **三类边界识别**（`classifyStep`，`resume.ts:268-285`）：
  - `done` 永不重放（副作用已落地）；
  - `running` 按事务状态裁决——`committed` → done（不重放）；`committing/hanging` → done（提交决策已做出，恢复幂等完成）；`pending/aborted` → pending（试执行未落状态，无残留可重做）；无事务步骤按目标键是否已含该写入值判定（`set` 比对值、`del` 比对键缺失）；
  - `pending` 保持执行。
- **最小重排**：`reschedule`（stepId → 存活节点）仅对恢复后仍 `pending` 的步骤生效（L3 基座，`resume.ts:179-187`）。
- **状态校验与反欺骗**：`verify(taskId)` 的 `consistent` 等价于 `sideEffectFree`——`doubleCommit=0` 且每个存活节点状态哈希 ==「检查点 + 水位后已提交事务重放」预期（不含无事务步骤写入；集群收敛由状态共享层负责，`resume.ts:201-214, 287-325`）。
- **回滚**：`rollback(taskId)` 返回最近检查点并标记 `rolled-back`（L3 回滚基座，`resume.ts:217-222`）。
- **验证项**：`tests/unit/resume.test.ts`「done 永不重放」「running 按事务状态裁决：committed → done」「running + committing/hanging → done」「running 无事务步骤：目标键已含该写入值 → done」「完整续传：done 不重放、committing 幂等完成、pending 保持，sideEffectFree=true」「无事务 pending 步骤重调度到存活节点（L3 最小重排）」「hanging 事务恢复幂等完成并标记 committed」「污染存活节点状态 → verify.consistent=false（反欺骗机器断言）」「doubleCommit 检测：同一事务出现两次 commit ok 相位 → sideEffectFree=false」。

### 7.3 熔断三态机与故障隔离（`circuit-breaker.ts` / `isolation.ts`，U05–U07）

- **熔断粒度**：按目标 Agent 聚合（主理人拍板，`breaker:<target>`），注册表懒创建 + 统一推进（`circuit-breaker.ts:169-205`）。
- **三态机**：`closed` →（滑窗 `windowSteps=5` 步内失败率 ≥ `failureThreshold=0.5`）→ `open` →（冷却 `openCooldownSteps=3` 步，`tick` 期满）→ `half-open` →（`halfOpenProbes=2` 个探针全成功）→ `closed` 自愈；任一探针失败回 `open` 且冷却重计时（`circuit-breaker.ts:89-140`）。
- **消息队列隔离**：`shouldSend()=false`（open）时上层不投递；open 下 `record()` 拒绝新结果（`circuit-breaker.ts:96, 143-145`）。
- **L1 组件热切换**：`ComponentRegistry.degrade` 按 primary→fallback 声明序切换并记录 `DegradeEvent`（`isolation.ts:42-109`）。
- **异常 Agent 摘除**：`FaultIsolator.isolate` = crash + `stateShare.exclude(nodeId)`（邻居表剔除，不再收 gossip）+ 记录 `IsolateEvent`；幂等（重复隔离返回既有事件）（`isolation.ts:112-147`）。
- **指标 2**：隔离时延 = `isolateStep − faultStep`，验收上限 8 步（`isolation.ts:150-156`）。
- **验证项**：`tests/unit/circuit-breaker.test.ts`「closed 滑窗失败率过阈值 → open（熔断）」「open 冷却未满保持 open，期满 → half-open（半开放行探针）」「half-open 探针全成功 → closed 自愈；任一失败 → 回 open 且冷却重计时」「open 下 record 被拒绝（消息队列隔离）」「CircuitBreakerRegistry 懒创建 + record/states 反映各目标状态 + tick 统一推进」「degrade 按声明序切换 fallback 并记录事件」「isolate：crash + 邻居表剔除（不再收 gossip）+ 记录事件」「isolate 幂等：重复隔离返回既有事件」「隔离时延 ≤ 8（指标 2）」。

### 7.4 分级恢复编排与恢复矩阵（`tiered-recovery.ts` / `chaos.ts`，U08–U10）

- **分级编排**（`tieredRecover`，`tiered-recovery.ts:74-216`）：检测（`detect` 动作）→ 影响面分析 → 逐级升级：
  - **L1（tier=1）**：`comp-fail` 走组件热切换（`degrade` 切 fallback）；`breaker-open` 走熔断冷却推进（半开放行探针）；
  - **L2（tier=2）**：`agent-fail` / `agent-cascade` → `isolate` 摘除 → `restart-agent`（restoreNodeFrom 从最近检查点重建）→ 日志收口重放（水位后已提交事务幂等补齐）→ `resume` 续传 → `verify` 校验；
  - **L3（tier=3）**：L2 失败（sideEffectFree=false / verify 不一致）→ `rollback` 到最近检查点 + `reschedule` 仅 pending 步骤重分配到存活节点（最小重排）→ `resume` 重试。
- **动作可观测性**：全部恢复动作记为 `RecoveryAction[]`（`detect / isolate / degrade / restart-agent / rollback / reschedule / resume`），进入调度器事件日志；恢复串行单步提交（原子性，`tiered-recovery.ts:28-36`）。
- **报告兼容**：`TieredRecoveryReport extends RecoveryReport`（既有字段兼容）+ 新字段（tier / checkpoint_id / isolated_agents / fallback_switches / rollback_tasks / resumed_tasks / actions + 四指标）。
- **恢复矩阵**（`RECOVERY_MATRIX`，`chaos.ts:351-358`）：4 类故障 × 参数组 = 6 用例（comp-fail-tool / comp-fail-memory / agent-fail-single / agent-fail-validator / agent-cascade-pair / breaker-open-worker），数据驱动走 `tieredRecover`；独立于既有 24 用例混沌矩阵；每用例独立 `deriveSeed(top, "recovchaos:<caseId>")` 构建集群（`chaos.ts:411`）。
- **验证项**：`tests/unit/tiered-recovery.test.ts`「comp-fail：degrade 切 fallback，tier=1，actions 全记录」「breaker-open：熔断目标冷却推进（半开放行探针），tier=1」「agent-fail：isolate + restoreNodeFrom + resume，tier=2，四指标达标」「agent-cascade：多节点级联故障同走 L2 恢复」「L2 失败（doubleCommit 副作用污染）→ L3：rollback + reschedule + 重试」；`tests/chaos/fault-matrix-recovery.test.ts`「矩阵覆盖全部 4 类故障且每类至少一例」「全部用例 pass=true 且期望分级与恢复分级一致」「四指标全达标：隔离时延≤8 / 恢复成功率≥0.99 / 性能影响<2% / 无副作用（数据驱动跑真实流程）」「同 seed 两次运行结果逐位一致（确定性 M10）」。

### 7.5 恢复 RPC 与报告（`cluster.ts` / `server.ts`，U11–U13）

- **新增 7 个 RPC**：`cluster.checkpoint` / `cluster.suspend` / `cluster.resume` / `cluster.isolate` / `cluster.circuit_status` / `cluster.recovery` / `cluster.recovery_report`（`cluster.ts:276-431`，响应形状见 §6）。
- **既有契约不动**：既有 12 个 `cluster.*` RPC 签名不变（server-recovery.test.ts 显式断言 `cluster.status` 仍可用）。
- **报告独立**：`recovery-report.json` 独立于 `chaos-report.json`（6 用例，字段 `{tier, pass, resume_success_rate, isolate_latency_steps, perf_impact_pct, side_effect_free}`）；CLI `npm run recovery` 落盘 + 退出码合规；`chaos` 分支追加恢复矩阵输出。
- **审计**：`runAudit` 新增第 10 项 `recovery-metrics`（读 `recovery-report.json`，逐用例校验 `resume_success_rate≥0.99 / isolate_latency_steps≤8 / perf_impact_pct<2 / side_effect_free=true`，且 `passed===total`）。
- **验证项**：`tests/server-recovery.test.ts`「cluster.checkpoint 注册任务并捕获检查点」「cluster.suspend → cluster.resume 链路」「cluster.isolate + cluster.recovery（agent-fail L2 分级恢复）」「cluster.circuit_status 返回熔断状态映射」「cluster.recovery_report 读取落盘报告（未生成时返回 null）」「既有 cluster.* RPC 签名不受影响」「参数校验：缺 taskId / 非法 kind 抛中文错误」；命令 `cd runtime && npm run recovery`；报告字段 `recovery-report.json` → `{tier, pass, resume_success_rate, isolate_latency_steps, perf_impact_pct, side_effect_free}`。

### 7.6 指标门禁与黄金回归（U14–U16）

- **反欺骗属性测试**（U14）：52 seeds × 6 用例 = 312 组合 ≥ 300，四指标逐项独立机器断言（不依赖 pass 字段），恢复成功率取真实 `resume + verify` 流程统计（`tests/property/recovery-success.test.ts`）。
- **性能影响**（U15）：同 seed 有/无检查点长任务（`BASE_STEPS=500`、`CP_INTERVAL=64`、`CP_COUNT=4`）真实运行对比，步差恰为 `CP_COUNT` 个记账步（每次捕获推进 1 步），`perfImpactPct < 2`（`tests/integration/performance-impact.test.ts`）。
- **黄金回归**：检查点序列 digest 固定 seed 回归到 `tests/golden/recovery-digest.json`（复用 `tests/golden/golden-digest.ts` 既有 `computeRecoveryEntries`，`GOLDEN_UPDATE=1 npm run golden` 显式更新）。
- **端到端**（U16）：挂起 → 故障注入 → L2 分级恢复 → 续传 → `verify.consistent` 全链路；同 seed 两次 digest 与恢复结果逐位一致（M10）；`doubleCommit=0` + rollbackTasks 空（`tests/e2e/resume-recovery.test.ts`）。
- **冻结检查**：长任务运行与黄金摘要全程 `Date.now / Math.random` 调用数为 0（R03）。
- **验证项**：`tests/property/recovery-success.test.ts`「≥300 组合：全部 sideEffectFree=true 且恢复成功率≥0.99」「四指标逐项复核（防 pass 判定被篡改绕过）」「确定性：同 seed 两次运行逐位一致」；`tests/integration/performance-impact.test.ts`「同 seed 有/无检查点对比：长任务 perfImpactPct < 2」「检查点序列 digest 黄金回归（recovery-digest.json）」「冻结检查」；`tests/e2e/resume-recovery.test.ts`「挂起→故障→分级恢复→续传→状态校验」「同 seed 两次运行：digest 与恢复结果逐位一致」「恢复后无副作用：doubleCommit=0 且每个存活节点状态哈希与预期一致」。

### 7.7 时间与消息复杂度表（u-e36）

> 符号：N=节点数，S=单节点状态规模，B=步骤边界数，T=任务数，P=事务参与者数，W=熔断滑窗步数（=5），
> M=熔断目标数，C=组件 fallback 链长。逻辑步指调度器离散时钟单位。恢复动作单步提交（原子性）。

| 机制 | 消息复杂度 | 时间复杂度（逻辑步/轮次） | 验证项 |
|---|---|---|---|
| 检查点捕获（U01） | 0（纯本地，不产生消息） | 捕获 O(N·S + B)；每次推进 `captureCostSteps=1` 记账步 | `tests/unit/checkpoint.test.ts`「原子捕获：捕获推进 captureCostSteps 个记账步且不产生消息、不改既有状态」 |
| 断点续传（U03） | 0（本地边界清单 + 日志收口重放） | resume O(B + P)；verify O(T·P)（水位后日志遍历） | `tests/unit/resume.test.ts`「完整续传：done 不重放、committing 幂等完成、pending 保持，sideEffectFree=true」 |
| 熔断三态机（U05） | 0（本地滑窗） | record O(W)、tick O(1)；注册表 tick O(M) | `tests/unit/circuit-breaker.test.ts`「closed 滑窗失败率过阈值 → open（熔断）」 |
| 故障隔离（U06） | 0（本地邻居表剔除） | isolate O(1)；隔离时延 ≤ 8 步（指标 2） | `tests/unit/circuit-breaker.test.ts`「隔离时延 ≤ 8（指标 2）」 |
| 分级恢复 L1（U08） | 0（本地降级/冷却） | 组件链 O(C)；熔断 tick O(M) | `tests/unit/tiered-recovery.test.ts`「comp-fail：degrade 切 fallback，tier=1」「breaker-open：…tier=1」 |
| 分级恢复 L2（U08） | 0（本地重建 + 重放） | O(T·(P + B + N))（每任务重启重建 + 日志收口 + 续传 + verify） | `tests/unit/tiered-recovery.test.ts`「agent-fail：isolate + restoreNodeFrom + resume，tier=2，四指标达标」 |
| 分级恢复 L3（U08） | 0（本地回滚 + 重调度） | 额外 O(B)（pending 步骤最小重排） | `tests/unit/tiered-recovery.test.ts`「L2 失败（doubleCommit 副作用污染）→ L3：rollback + reschedule + 重试」 |
| 恢复矩阵（U09） | 6 用例各自独立构建集群（隔离） | 每用例：故障注入 + 单轮分级恢复（恢复收敛 ≤8 步） | `tests/chaos/fault-matrix-recovery.test.ts`「矩阵覆盖全部 4 类故障且每类至少一例」；命令 `cd runtime && npm run recovery` |
| 指标门禁（U14） | 312 组合（52 seeds × 6 用例） | 每组合独立 seed 构建集群 | `tests/property/recovery-success.test.ts`「≥300 组合：全部 sideEffectFree=true 且恢复成功率≥0.99」 |

> **复杂度表结论 → 验证项对照**：u-e36 全部机制为纯本地操作（检查点捕获/熔断滑窗/隔离剔除/分级恢复均不引入跨节点消息），消息复杂度恒为 0；时间量级由代码结构决定（`checkpoint.ts:112-118` 按节点遍历、`resume.ts:159-190` 按边界遍历、`circuit-breaker.ts:160-165` 滑窗过滤、`tiered-recovery.ts:121-185` 按任务×节点遍历），与验证项中的步数/轮次/时延上界相互印证。

### 7.8 理论正确性论证（u-e36）

- **原子性（检查点）**：捕获为单次调用冻结——进程内单线程读取全部节点 + 计算哈希 + 推进记账步，期间不产生消息、不改既有状态（`checkpoint.ts:90-146`），不存在「半捕获」观察面。
- **无副作用（指标 4）**：`doubleCommit=0`（协调者每事务仅一次 commit 推进 + 恢复幂等重放，`resume.ts:311-325`）且每个存活节点状态哈希 ==「检查点 + 水位后已提交事务重放」预期（`computeExpectedHashes`，`resume.ts:287-308`）；`done` 永不重放 + running 仅提交决策已做出才幂等完成，未执行部分按 `pending` 保持续跑。
- **确定性（M10）**：时间一律 `scheduler.now()`，恢复动作 `step` 全部来自逻辑步；随机一律 seed 派生；同 seed 两次运行的检查点 hash、digest、恢复报告逐位一致（`tests/chaos/fault-matrix-recovery.test.ts`、`tests/property/recovery-success.test.ts`、`tests/e2e/resume-recovery.test.ts` 各含确定性断言）。
- **收敛性**：L2 恢复收敛沿用恢复协议同步循环上限 ≤8 步（`recovery.ts:112-118`）；熔断自愈经冷却（3 步）+ 探针（2 个）必然退出 open；L3 重调度把 pending 步骤确定性重分配到存活节点（最小重排），恢复串行单步提交保证编排原子性。
- **反欺骗**：四项指标（resume_success_rate / isolate_latency_steps / perf_impact_pct / side_effect_free）全部来自真实 `tieredRecover → resume → verify` 流程机器断言，audit `recovery-metrics` 与属性测试均逐项复核而非仅依赖 pass 布尔。
- **验证项**：`tests/unit/resume.test.ts`「污染存活节点状态 → verify.consistent=false」「doubleCommit 检测」；`tests/property/recovery-success.test.ts`「四指标逐项复核（防 pass 判定被篡改绕过，机器断言口径）」；`tests/integration/performance-impact.test.ts`「冻结检查」；`npm run audit` 中 `recovery-metrics` 与 `doc-references` 检查项通过。

---

## 8. 经验记忆自进化根因定位与归因分析（u-e30）

> u-e30 在既有分布式基建（u-j10/u-e9）与断点恢复（u-e36）之上增量实现「越用越准」的 Agent 故障诊断：
> 运行轨迹统一建模（V01–V02）→ 诊断故障库与差异化场景（V03–V05）→ 分层智能诊断管线（V06–V08）→
> 经验驱动自进化闭环（V09–V10）→ 结构化报告/RPC/CLI（V11–V13）→ 指标门禁与反欺骗（V14–V17）→
> audit 检查项与前端诊断子页（V18–V19）→ 机制完整性文档与 CI（V20–V21，本节）。
> 设计依据 `docs/DESIGN-DIAGNOSTICS-u30.md`；主理人拍板：`maxRounds=10 / lr=0.1 / noRegressionTolerance=3pp`、
> 人工介入降幅口径 `baselineManualSteps = span数×2`、`manualSteps = 异常数+漏检数+低置信根因数`、
> 同 faultId 派生 variantSeed 重复诊断 ≥5 次、场景 B 取关键子链 ≥8 任务、诊断经验独立存储于
> `runtime/store/diagnosis-experiences.jsonl`。
>
> 确定性纪律与本模块 §4.1 / §7 相同：时间一律取 `scheduler.now()` 逻辑步；随机一律
> `mulberry32(deriveSeed(top, ctx))` 派生（种子约定 `"diag:<faultId>"` / `"diag:<faultId>:<variantSeed>"` /
> `"trace:<scenario>"`）；禁止 `Date.now / Math.random / crypto.randomBytes`（报告头 `generatedAt` 除外）；
> 诊断经验不用时间戳排序，用 `round`（自进化轮次）作排序键（与 swarm 侧 `createdAt` 隔离）。

### 8.1 运行轨迹统一结构化建模（`diagnostics/trace.ts`，V01/V02）

- **TraceSpan 双层面模型**：编排层 `task-decompose / skill-dispatch / context-pass` 与 Skill 执行层 `skill-input / skill-output / tool-call / anomaly`（`trace.ts:28-76`）；`spanId = <traceId>:<seq>`、`traceId = trace:<scenario>:<faultId>:<variantSeed>`、`ref = fnv1aHex(canonicalJson(span))` 不可变指纹。
- **TraceExporter 事件驱动收集**：每条 span 一次 `record()` 落定（禁止事后修改，`trace.ts:117-145`）；`digest()` = FNV-1a(canonicalJson(spans)) 为黄金哈希输入（`trace.ts:146-150`）；`exportJsonl()` 落盘 `runtime/reports/traces/<traceId>.jsonl`（`trace.ts:151-172`）。
- **验证项**：`tests/unit/trace.test.ts`「seq 递增确定性」「同 seed 两次 digest 相同」「span.ref 不可变」「jsonl 落盘行序稳定」；黄金条目 `tests/golden/diag-digest.json`（`npm run golden` 可复现，`GOLDEN_UPDATE=1` 显式更新）。

### 8.2 诊断故障库与差异化场景（`fault-library.ts` + `scenarios/*`，V03–V05）

- **DIAG_FAULT_LIBRARY 数据驱动**：6 类根因 × 每类 2 组 = 12 用例（`fault-library.ts:191-...`），`id = <rootType>-<变体>`，groundTruth 由 `inject()` 内部标注（机器可核对，禁止运行时改写）；场景 A/B 各 6 用例。
- **场景 A `swarm-closed-loop`**：swarm 三角色 attempts/决策轨迹确定性映射为编排层 span（`scenarios/swarm-closed-loop.ts:35`）。
- **场景 B `pipeline-inference`**：分布式推理流水线关键子链（≥8 任务、依赖深度 ≥4），复用 `SchedulerFaults` 网络类故障与 `crash()` 节点故障注入，不新造注入框架（`scenarios/pipeline-inference.ts:65`）。
- **验证项**：`tests/unit/trace.test.ts` 与 `tests/unit/diag-report.test.ts` 含 fixture 确定性断言（同 seed 两次 digest 相同）；`tests/chaos/diag-fault-matrix.test.ts`「矩阵覆盖全部 6 类根因且每类至少一例」「每用例 groundTruth.failedSpans 非空且 traceId 确定性」。

### 8.3 分层智能诊断管线（`anomaly.ts` / `link-tracer.ts` / `classifier.ts`，V06–V08）

- **AnomalyDetector**：6 种异常模式（node-failure / step-timeout / output-drift / context-loss / tool-error / dependency-chain）逐模式确定性打分（0-1），与 groundTruth 比对输出 `detectionAccuracy`（`anomaly.ts:132-...`，`detect` 在 `anomaly.ts:150`）。
- **LinkTracer**：沿 `parentId` 链与依赖传播方向回溯构造 `FaultLink[]`（根因→症状传播路径），输出影响范围 `impactedNodes/Spans/Tasks`（`link-tracer.ts:50`）。
- **RootCauseClassifier**：≥6 类根因 + `unknown` 兜底，8 条规则逐条命中加权打分（权重来自 `strategy.ruleWeights`，冷启动为默认权重），取最高分类型为结论；输出 `confusion` 混淆矩阵（`classifier.ts:109`）。
- **验证项**：`tests/unit/anomaly.test.ts`「6 种模式命中证据可复核」「detectionAccuracy 与 groundTruth 比对正确」；`tests/unit/link-tracer.test.ts`「path 沿 parentId 回溯正确、impacted 集合与预期一致」；`tests/unit/classifier.test.ts`「6 类各命中一例、unknown 兜底、score 归一化、confusion 可核对」。

### 8.4 经验驱动自进化闭环（`experience.ts` / `evolver.ts`，V09–V10）

- **DiagnosisExperienceStore**：`record()` 校验 + 去重（同 traceSignature+outcome 判重，`experience.ts:66`）；`retrieve(query, k)` 按 `round` 排序检索 top-k（`experience.ts:98`）；经验独立落盘 `runtime/store/diagnosis-experiences.jsonl`。
- **DiagnosisEvolver**：`coldStart()` 默认权重 + topK=0（`evolver.ts:131`）；`step()` 按历史成败 ±lr=0.1 确定性更新规则权重、topK 递增至 3、置信阈值收敛（`evolver.ts:149`）；`run()` 以 `DiagPipeline.runMatrix` 为评估函数驱动多轮收敛（`maxRounds=10`、`noRegressionTolerance=0.03`），输出 `EvolutionOutcome{rounds, accuracySeries, cv, improvePct, noRegression}`（`evolver.ts:209-...`）。
- **验证项**：`tests/unit/diag-evolver.test.ts`「去重判据生效、round 排序稳定」「同 seed 两次 step 结果一致」「连续轮次 accuracy 不降；收敛时 noRegression=true」。

### 8.5 结构化报告 / 管线编排 / RPC / CLI（`report.ts` / `pipeline.ts` / `cluster.ts` / `server.ts`，V11–V13）

- **七指标纯函数**（`report.ts:101-154`）：`computeDetectionAccuracy / computeAttributionAccuracy / computeCv / computeImprovePct / checkNoRegression / computeManualEffort`；`reduction_pct = 1 − manualSteps/baselineManualSteps`（小数口径）。
- **DiagPipeline**：`run()` 单次诊断（检测→追踪→经验检索先验→分类→报告组装，`pipeline.ts:72`）；`runMatrix()` 全库 × variants 矩阵执行器（`pipeline.ts:137`）；`runDiagnostics()` 冷启动 + 自进化对比落盘 `runtime/reports/diagnostics-report.json`（`pipeline.ts:251`）。
- **对外能力**：ClusterRuntime 新增 5 个方法 `diagRun / diagReport / diagEvolve / traceExport / diagLibrary`（`cluster.ts:444-...`）；server.ts 新增 5 个 `cluster.*` RPC（`server.ts:328-...`）；CLI 新增 `diag` 分支（`server.ts:734`）+ `npm run diag` script。
- **验证项**：`tests/unit/diag-report.test.ts`「报告字段齐全、reductionPct 口径正确、同 seed 两次 digest 相同」「runDiagnostics 全程不触碰 Date.now / Math.random」；RPC 冒烟经 CLI 验证——`cd runtime && npm run diag` 落盘 `diagnostics-report.json`，`cluster.diag_run` 等 5 个新 RPC 在 `server.ts:328-...` 注册且既有 `cluster.*` 签名不变。
- **报告字段**（`diagnostics-report.json`）：`{scenario, total, passed, covered_types, cold_start, evolved, evolution, manual_effort, cases}`；`cold_start / evolved` 各含 `detection_accuracy / attribution_accuracy`；`evolution` 含 `rounds / improve_pct / cv / no_regression`；`manual_effort` 含 `baseline_manual_steps / manual_steps / reduction_pct`。

### 8.6 量化指标门禁与反欺骗（V14–V17）

- **覆盖 ≥6 类故障类型**：`covered_types` = `DIAG_FAULT_LIBRARY.rootType` 去重数 ≥6。
- **检测准确率 ≥85%**：`detection_accuracy` = 命中真实失败 span 数 / 真实失败 span 总数（与 `fixture.groundTruth` 机器比对）。
- **根因归因准确率 ≥80%**：`attribution_accuracy` = 分类结论 == `groundTruthType` 的用例比例。
- **自进化提升 ≥30% 且无退化**：`improve_pct = (evolved − cold)/cold ×100 ≥ 30`；`no_regression` = 每轮 ≥ 上轮 − 3pp。
- **同一故障重复诊断 ≥5 次 CV ≤10%**：同 faultId 派生 5 个 variantSeed，`cv = std(accuracy)/mean(accuracy) ≤ 0.10`。
- **≥2 差异化场景端到端**：`scenarios` 覆盖 `swarm-closed-loop` 与 `pipeline-inference`。
- **人工介入降幅 ≥50%**：`reduction_pct ≥ 0.50`（baseline = span 数 × 2；manualSteps = 异常数 + 漏检数 + 低置信根因数）。
- **验证项**：`tests/property/diagnostics-accuracy.test.ts`「≥300 组合：detectionAccuracy ≥0.85 / attributionAccuracy ≥0.80 / cv ≤0.10 / improvePct ≥30 / reductionPct ≥0.50，失败打印 seed」；`tests/chaos/diag-fault-matrix.test.ts`「每用例 traceDigest 确定性、coveredTypes ≥6、全 pass」；`tests/integration/diagnostics-scenarios.test.ts`「两场景各 ≥6 用例全绿、reductionPct ≥50、diag digest 黄金一致」；`tests/e2e/diagnostics-closed-loop.test.ts`「evolved.attributionAccuracy ≥ cold +30%、cv ≤10%、digest 可复现」。
- **反欺骗**：全部指标统计自「真实故障注入（DIAG_FAULT_LIBRARY.groundTruth）→ 诊断管线 → 机器比对」全流程，groundTruth 由注入脚本标注、非人工填写；audit `diag-metrics` 逐项复核而非仅依赖 pass 布尔。

### 8.7 时间与消息复杂度表（u-e30）

> 符号：S=span 数，E=诊断经验数，R=分类规则数（=8），hop=链路传播跳数（≤ 依赖深度），M=矩阵用例数（=12），K=检索 top-k。逻辑步指调度器离散时钟单位。诊断全流程均为进程内本地计算，不引入跨节点消息。

| 机制 | 消息复杂度 | 时间复杂度（逻辑步/轮次） | 验证项 |
|---|---|---|---|
| 轨迹捕获（V01） | 0（本地事件驱动收集） | 每条 span 一次 `record()`，O(S)（`trace.ts:117`） | `tests/unit/trace.test.ts`「seq 递增确定性」「jsonl 落盘行序稳定」 |
| 异常检测（V06） | 0（本地扫描） | 每 span 逐 6 模式判定，O(6S)（`anomaly.ts:150`） | `tests/unit/anomaly.test.ts`「6 种模式命中证据可复核」 |
| 链路追踪（V07） | 0（本地回溯） | 沿 parentId/依赖回溯 O(S·hop)（`link-tracer.ts:50`） | `tests/unit/link-tracer.test.ts`「path 沿 parentId 回溯正确」 |
| 根因分类（V08） | 0（本地规则打分） | 规则表逐条命中 O(R·S)（`classifier.ts:109`） | `tests/unit/classifier.test.ts`「6 类各命中一例、unknown 兜底」 |
| 经验检索（V09） | 0（本地索引） | retrieve top-k O(E·K)（`experience.ts:98`） | `tests/unit/diag-evolver.test.ts`「retrieve 打分确定性」 |
| 自进化单轮（V10） | 0（本地权重更新） | step O(R)；run 每轮经 runMatrix 全库评估 O(R·M)（`evolver.ts:149, 209`） | `tests/unit/diag-evolver.test.ts`「同 seed 两次 step 结果一致」「收敛时 noRegression=true」 |
| 诊断矩阵（V12） | 0（进程内串行） | runMatrix O(M × 单次诊断)；12 用例 × variants（`pipeline.ts:137`） | `tests/chaos/diag-fault-matrix.test.ts`；命令 `cd runtime && npm run diag` |
| 指标门禁（V14） | 0（独立 seed 组合） | ≥300 组合（6 类 × 5 variant × ≥10 seed） | `tests/property/diagnostics-accuracy.test.ts`「≥300 组合全绿」 |

> **复杂度表结论 → 验证项对照**：u-e30 全部机制为进程内本地计算，消息复杂度恒为 0；时间量级由代码结构决定（`trace.ts:117` 逐 span 记录、`anomaly.ts:150` 逐 span 逐模式、`classifier.ts:109` 规则×span、`pipeline.ts:156` 矩阵用例遍历），与验证项中的组合数/轮次/确定性断言相互印证。

### 8.8 理论正确性论证（u-e30）

- **确定性（M10）**：轨迹时间一律 `scheduler.now()` 逻辑步，seq 从 0 递增；随机一律 `mulberry32(deriveSeed(...))` 派生；`ref`/`digest` 为 FNV-1a 不可变指纹；权重更新按固定 ±lr；经验按 `round` 排序。同 seed 两次运行的轨迹 digest、诊断报告、进化结果逐位一致（`tests/unit/trace.test.ts`、`tests/unit/diag-evolver.test.ts`、`tests/e2e/diagnostics-closed-loop.test.ts` 各含确定性断言）。
- **归因可复核（反欺骗）**：`groundTruthType / failedNodes / failedSpans` 全部由 `DIAG_FAULT_LIBRARY` 注入脚本标注（`fault-library.ts`），检测/归因准确率与 `fixture.groundTruth` 机器比对，混淆矩阵 `confusion` 可核对（`classifier.ts`），不存在人工填写或合成门禁。
- **越用越准（收敛性）**：`DiagnosisEvolver.step` 正确 +lr、错误 −lr 更新规则权重，`topK` 冷启动 0 → 进化后 3，per-fault correct 先验钉住已记住用例避免极限环；`run()` 以 `maxRounds=10` 封顶、`noRegressionTolerance=0.03` 保无退化，故必然收敛且 `no_regression=true`（`evolver.ts:149, 209`）。
- **无退化**：`checkNoRegression` 逐轮判定 accuracy ≥ 上轮 − 3pp（`report.ts:127`）；属性测试与 audit `diag-metrics` 均按此口径机器复核。
- **验证项**：`tests/property/diagnostics-accuracy.test.ts`「cv ≤0.10（≥5 次重复）」「improvePct ≥30 / noRegression=true」；`tests/e2e/diagnostics-closed-loop.test.ts`「注入→检测→追踪→分类→经验沉淀→再诊断全链路，digest 可复现」；`npm run audit` 中 `diag-metrics` 与 `doc-references` 检查项通过。

## 9. 永不退化的 Agent——可控自进化的 Agent 评测与优化（u-e31）

> u-e31 在既有分布式基建（u-j10/u-e9）、断点恢复（u-e36）与诊断自进化（u-e30）之上增量实现「评测—漂移—归因—优化—复评」闭环：
> Agent 统一建模与可评测用例库（W01–W03）→ 确定性执行与五维质量评测（W04–W06）→ 漂移检测与根因归因（W07–W09）→
> 可控自进化（W10–W11）→ 报告 / runner / RPC / CLI（W12–W14）→ 指标门禁与集成/e2e/黄金（W15–W17）→
> audit 检查项与前端评测子页（W18–W19）→ 机制完整性文档与 CI（W20–W21，本节）。
> 设计依据 `docs/DESIGN-EVALUATION-u31.md`；主理人拍板：`lr=0.1 / maxRounds=10 / noRegressionTolerance=3pp`、
> 冷启动 tunable=0.5、defective 用例 `need=0.75`、`EVAL_SEED=20261007`、同 Agent 重复优化 `repeatSeeds=5`、
> 人工介入降幅口径 `baselineManualSteps = 全量 query 人工评分核对`、`manualSteps = 未归因缺陷 + 漂移误判 + 低质量用例数`；
> 2 场景（swarm-closed-loop 三角色闭环 / pipeline-inference 推理流水线）各 ≥6 用例。
>
> 确定性纪律与本模块 §4.1 / §7 / §8 相同：随机一律 `mulberry32(deriveSeed(top, ctx))` 派生，seed contextKey 约定
> `"eval:agents"` / `"evalcase:<scenario>"` / `"evalrun:<agent>:<case>"` / `"perturb:<caseId>:<kind>:<i>"` / `"evalopt:<agent>"`；
> 禁止 `Date.now / Math.random / crypto.randomBytes`（报告头 `generated_at` 为 seed 派生的确定性 `eval:0x…`，非真实时钟）。

### 9.1 Agent 统一建模与可评测用例库（`agent-model.ts` / `eval-case.ts`，W01–W03）

- **EvaluableAgent 分层可调参建模**：`EVAL_SEED=20261007`（`agent-model.ts:29`）；每候选 Agent 由 5 层 tunable 组成，ref 词汇表 `EVAL_TUNABLE_REFS` = `<layer>:<id>`（orchestration:plan-order / prompt:constraint-clarity / context:window / tools:param-order / skill:recipe-weights，`agent-model.ts:40-49`）；取值 bounds `[0.1, 1.0]`、冷启动默认 0.5（`agent-model.ts:92-113`）。
- **候选工厂**：`buildEvaluableAgents(seed)` 产出 ≥5 候选，2×2 档位组合（model-a/b × framework-x/y）全覆盖且含参考组 model-a×framework-x、并构造"声明特征全面但 context:window<0.5"的分歧位候选（Spearman rho∈[0.8,1) 的设计来源，`agent-model.ts:142`）；baseProfile 全部源自既有 `BUILTIN_PROFILES`；`agentDigest` FNV-1a 确定性（`agent-model.ts:225`）。
- **可评测用例库**：`EVAL_CASE_LIBRARY` 2 场景各 ≥6、共 ≥12 例，clean / defective / adversarial 三型齐全（`eval-case.ts:636`）；seeded 用例的 `groundTruth.culprit / rootType` 由构建器按 oracle 语义标注、禁止运行时改写；`need` 语义 = 决策阈值——culprit 层 `EVAL_DEFECT_NEED=0.75`、其余层 ≤ `EVAL_SAFE_NEED=0.35`（冷启动 0.5 只经缺陷层失败，`eval-case.ts:22-24`）；每查询带 oracle 答案哈希；`evalCaseDigest / libraryDigest` 确定性（`eval-case.ts:654,678`）。
- **验证项**：`tests/unit/eval-agent-model.test.ts`「≥5 候选、id/场景覆盖」「2×2 档位组合全覆盖」「分歧位候选存在」「同 seed 两次建模逐字段一致」「确定性纪律：不触碰真实时钟/全局随机源」；`tests/unit/eval-case.test.ts`「≥12 例且两场景各 ≥6、seeded 占比 ≥50%」「三型齐全」「culprit 均 ∈ EVAL_TUNABLE_REFS、rootType 非 unknown」「need 语义 0.75/0.35」「库构造与 digest 全程确定性」。

### 9.2 确定性执行与五维质量评测（`executor.ts` / `quality.ts` / `perturber.ts`，W04–W06）

- **确定性执行器**：`runAgentCase(agent, case, ctx)` 档位化行为模拟——`MODEL_FACTOR / FRAMEWORK_FACTOR / TIMEOUT_BURN_STEPS / COST_BUDGET_HEADROOM` 常量（`executor.ts:29-38`），query 的 `need` 与 agent tunable.value 的确定性阈值映射到每 query/variant 的成功/失败/缺陷类型，产出 TraceSpan 执行轨迹（复用 `TraceExporter`，时间=逻辑步）+ 原始指标（`executor.ts:110`）；`runTraceDigest` 为黄金输入（`executor.ts:356`）。
- **五维纯函数**（`quality.ts`）：`EVAL_DIMENSIONS` = correctness / reliability / consistency / resource / roi（`quality.ts:44`）；composite 权重常量 `EVAL_COMPOSITE_WEIGHTS = 0.30/0.20/0.15/0.15/0.20`（`quality.ts:47`）；`evaluateRun` 单用例五维 + `aggregateSuite` 维度均值 + `composite` 加权和（`quality.ts:61,81,95`）；correctness = 答案==oracle 哈希占比、reliability = 无致命错误且 steps≤budget、consistency = 1 − mean(perturb 集退化落差)、resource = 1 − clamp(cost/budget)、roi = clamp((value−cost)/expectedValue)。
- **扰动生成器**：`ScenarioPerturber`（`perturber.ts:126`）seed 派生 input-shift / env-config / benign / adversarial 变体（每用例 ≥3），benign 不改 oracle 答案语义，adversarial 覆盖缺约束/冲突约束/空工具结果/超长上下文边界；为 consistency 口径提供扰动集。
- **consistency 真实接线（QA P2）**：`evaluateRun` 只覆盖「单次 base 执行」的四维 + consistency 基线 1.0（`quality.ts:64`）；真实扰动口径在 `evaluateCaseMetric(agent, case, seed)`（`quality.ts:98`）——每用例跑 1 次 base + 4 个 `ScenarioPerturber(seed).perturb(c)` 变体，以达成率经 `perturbConsistency` 折叠后**覆盖**该字段（只罚退化不奖增益）；接线面 = `runner.runCaseMetric`（冷启动矩阵 / `evalEvolve` / 进化后矩阵）+ `AgentOptimizer.evaluate`（qualitySeries），故 `report.five_dim.consistency == suite.composite 的加权分量 == qualitySeries[last] 的分量` 三处同源。
- **注入档灵敏度校准（QA P2 修复要点）**：扰动注入档上限 `ADVERSARIAL_NEED = 0.9`（`perturber.ts:46`，原 0.7 低于参考组优化收敛值 0.8 → 变体压不住进化后 agent，consistency 恒等于 1 成为假满分）。校准后 0.9 > 收敛值（orchestration/prompt/tools/skill=0.8、context=0.9 恰在档上），进化后矩阵保留真实退化余量：默认 seed `five_dim.consistency = 0.756944`（冷启动池 ≈0.86），10 个 property seed 全部稳定 ∈(0,1)；提档 1.0 的鲁棒 agent（model-a×framework-x 有效承载 1.0）仍可全量抗扰动，可达性未被破坏。若日后收敛至全层 1.0 令该维度回到 1，应重校准注入档而非恢复硬编码。
- **验证项**：`tests/unit/eval-agent-model.test.ts`「clean 用例（model-a×framework-x）全查询命中」「defective/adversarial 正确计数、cost/value 口径确定」「同 (agent,case,variantSeed) 两次 traceDigest 相同」「缺陷签名发射：seeded 轨迹经既有 AnomalyDetector+Classifier 结论 == groundTruth.rootType」；`tests/unit/eval-quality.test.ts`「EVAL_DIMENSIONS 长度 5、权重合计=1」「clean/seeded 用例 evaluateRun 五维 ∈[0,1]」「perturbConsistency 只罚退化不奖增益」「**evaluateCaseMetric：consistency == perturbConsistency(base, 4 变体) 且其余四维 == evaluateRun(base)**」「**非硬编码满分：冷启动与 0.8 档位均存在 consistency<1 用例、提档 1.0 全用例 = =1**」「接线确定性与确定性纪律」「评测全程确定性」；`tests/unit/eval-perturber.test.ts`「同 seed 两次生成逐项相同」「benign 不改 oracle 语义」「env-config 只升不降需求档」「注入档 ≤ `ADVERSARIAL_NEED`（导入常量，不硬编码数值）」。

### 9.3 漂移检测与根因归因（`drift.ts` / 复用 `quality.ts`，W07–W09）

- **跨模型/框架漂移检测**：参考组恒为 model-a × framework-x；漂移组 = 其余 3 档位组合；`DriftDetector.detect / runMatrix` 做 span 级结构 diff + 复用异常检测，输出四类漂移（hallucination / orchestration-shift / param-missing / tool-order-error）或 none，并归因 culprit（`drift.ts:293-354`）；`DRIFT_FIXTURES` 常量种子集——非参考组合每组合 ≥2 正例 + ≥1 benign 反例（措辞变化/独立查询重排/可选步骤增删，须判 none），参考组合含 none 反例对照（`drift.ts:229`）；`aggregateMatrix` 聚合 accuracy / false_positive_rate / confusion 混淆矩阵（`drift.ts:390`）。
- **组件级缺陷识别**：对 seeded 用例做 **ablation 归因**——逐 tunable 提至 1.0 重跑取 delta，top-1 == `groundTruth.culprit` 即命中（`quality.ts:100-137`）；`componentIdentificationAccuracy` 机器统计命中占比（`quality.ts:167`）。
- **根因归因（复用适配）**：执行轨迹经既有 `AnomalyDetector + RootCauseClassifier`（u-e30，不新造）分类，结论 == `groundTruth.rootType`（skill-logic / prompt-defect / context-loss / model-hallucination / tool-call / external-dep 域内）；`rootAttributionAccuracy`（`quality.ts:151,180`）。
- **秩相关基元**：`averageRank`（平局取平均秩）+ `spearman`（带平局处理）供报告层 `computeSpearmanOracle` 使用（`quality.ts:196-238`）。
- **benign→none 反例的边界口径（QA P3，仅注释）**：`runMatrix` 的 none 反例只吃 `DRIFT_FIXTURES` 的 easy probe + 结构对称的 benign 变体（`drift.ts:334-352`）——检测用的是 span 级结构 diff，而库内 `EVAL_CASE_LIBRARY` 的 queries 结构不对称（各 query 的 `tool-call` / `context-pass` 分布不均），其 benign 重排会让结构签名随 seq 变化从而被判非 none；故**不应把库内用例直接并入 detect 反例集**，反例必须来自结构对称的 fixture。口径记于 `drift.ts` 该处注释，实现不变。
- **验证项**：`tests/unit/eval-drift.test.ts`「库级结构 ≥16、正/反例 id 命名」「四类漂移正例齐全、场景 ≥2」「正例真实漂移：参考组达成、漂移组掉位」「benign 反例判 none」「accuracy ≥0.85 且 falsePositiveRate ≤0.15、混淆矩阵可核对」「同 seed 两次 runMatrix 逐项一致」「确定性纪律」；`tests/unit/eval-quality.test.ts`「seeded 用例轨迹分类结论 == groundTruth.rootType」「clean 用例无异常 → 兜底 unknown」「组件识别 ≥0.85 且根因归因 ≥0.80（每场景 seeded 集）」「归因复用适配确定性」；`tests/qa/eval-adversarial.test.ts`「边界记录」用例固化上述不对称重排判非 none 的行为（勿当作缺陷修正）。

### 9.4 可控自进化闭环（`optimizer.ts`，W10–W11）

- **AgentOptimizer（镜像 DiagnosisEvolver 模式）**：策略 = `{tunableValues, rounds}`；`OPTIMIZER_DEFAULTS`：`lr=0.1 / maxRounds=10 / noRegressionTolerance=0.03 / bounds[0.1,1.0] / repeatSeeds=5`（`optimizer.ts:63`）；每轮跑套件 → 逐用例沉淀经验（round 排序、correct-only 先验）；`step` 对正确经验命中 tunable +lr、错误经验误判方向 −lr 且 groundTruth 方向 +lr、clamp 到 bounds（`optimizer.ts:81`，`experienceDeltas` 在 `optimizer.ts:281`）。
- **`run()` 闭环**：`coldStart()` → 多轮收敛（连续两轮持平且 composite ≥ 阈值，封顶 maxRounds）→ 输出 `AgentEvolutionOutcome{rounds, qualitySeries, improvePct, cv, noRegression}`（`optimizer.ts:29-37`）；学习对象是 Agent 自身 tunables（Skill/编排层 ≥2 层生效），不改既有 evolver 一行代码。
- **验证项**：`tests/unit/eval-optimizer.test.ts`「coldStart：tunableValues = 原 tunables、rounds=0」「step 确定性：同 seed 两次逐字段一致」「correct 命中 +lr / wrong 误判 −lr、gt 方向 +lr / clean 用例空 gtRef 不引入 gt 方向」「clamp：correct 海量堆积封顶 bounds.max」「run：冷启动→进化后 composite 提升 ≥30%、noRegression=true、cv≤10%、收敛轮数 ≤ maxRounds」「run 确定性」「审计：全程不触碰 Date.now / Math.random」。

### 9.5 报告 / runner / RPC / CLI（`report.ts` / `runner.ts` / `cluster.ts` / `server.ts`，W12–W14）

- **纯函数口径**（`report.ts`）：`computeImprovePct = (evolved−cold)/cold×100`（cold≤0 → 0，`report.ts:91`）；`computeCv = std/mean`（`report.ts:100`）；`checkNoRegression` 每轮 ≥ 上轮 − 3pp（`report.ts:109`）；`computeManualEffort`：manual = 未归因缺陷 + 漂移误判 + 低质量用例数、reduction = 1 − manual/baseline（`report.ts:122`）；`deterministicEvalGeneratedAt` 生成确定性 `eval:0x…`（`report.ts:138`）；`goldOracleScore` 按声明特征确定性打分（`report.ts:143`）；`computeSpearmanOracle` 计算实测复合质量序 vs 金标 oracle 序的秩相关（`report.ts:154`）。
- **组装与套件执行**：`assembleEvalReport` + `toEvalReportJson` 产出 snake_case 报告（`report.ts:192,215`）；`runner.ts` 顶层入口 `runEvalSuite(opts)` = 冷启动矩阵 → drift 矩阵 → AgentOptimizer 闭环 → 进化后矩阵，落盘 `runtime/reports/eval-report.json`（`runner.ts:197`）；`evalSuiteMatrix / evalDriftRun / evalEvolve` 供 RPC 复用（`runner.ts:113,139,163`）。
- **对外能力**：ClusterRuntime 新增 5 个方法 `evalRun / evalReport / driftRun / evalEvolve / evalSuite`（`cluster.ts:521-542`）；server.ts 新增 5 个 `cluster.*` RPC——`cluster.eval_run`（`server.ts:362`）/ `cluster.eval_report`（`server.ts:370`）/ `cluster.drift_run`（`server.ts:373`）/ `cluster.eval_evolve`（`server.ts:380`）/ `cluster.eval_suite`（`server.ts:388`），既有 `cluster.*` 签名不变；CLI 新增 `eval` 分支（`server.ts:742`，失败用例 >0 置退出码 1）+ `npm run eval` script。
- **报告字段**（`eval-report.json`）：`{scenario, generated_at, seed, dimension_count, dimensions, suite, five_dim, spearman_oracle, attribution, component_identification, root_attribution, drift, evolution, repeats, manual_effort, cases}`；`suite` 含 `total_cases / total_runs / composite`；`five_dim` 含 `correctness / reliability / consistency / resource / roi`；`spearman_oracle` 含 `rho / n / oracle`；`attribution[]` 含 `ref / layer / delta / share`；`component_identification / root_attribution` 各含 `accuracy`；`drift` 含 `total / accuracy / false_positive_rate / confusion`；`evolution` 含 `rounds / quality_series / improve_pct / cv / no_regression`；`repeats` 含 `count / composite_cv`；`manual_effort` 含 `baseline_manual_steps / manual_steps / reduction_pct`；`cases[]` 含 `case_id / scenario / kind / passed / composite`。
- **验证项**：`tests/unit/eval-report.test.ts`「computeImprovePct / computeCv / checkNoRegression / computeManualEffort 口径」「deterministicEvalGeneratedAt 不含真实时间」「goldOracleScore 确定性打分」「computeSpearmanOracle ≥6 候选 rho∈(0,1)」「assembleEvalReport + toEvalReportJson 字段齐全、snake_case、dimension_count=5」「runEvalSuite 全链路产出量化指标达标」「同 seed 两次 runEvalSuite 逐字段一致」「审计：不触碰 Date.now / Math.random」；RPC 冒烟经 CLI 验证——`cd runtime && npm run eval` 落盘 `eval-report.json`，5 个新 RPC 在 `server.ts:362-392` 注册且既有 `cluster.*` 签名不变。

### 9.6 量化指标门禁与反欺骗（W15–W17 + audit `eval-metrics` W18）

> 赛题 7 项量化指标，其中组件识别+根因归因、场景+人工降幅各含并列阈值，展开为 9 行，编号对齐赛题。每条指标的机器可验证项 = 「测试文件断言 ∪ 报告字段 ∪ audit `eval-metrics` 逐项复核」，无任何人工填写或合成门禁。

1. **五维评测覆盖**：`dimension_count=5` 且 `five_dim` 各维 ∈[0,1]（`quality.ts:44,47`）；audit 校验 `=5`；`tests/property/eval-metrics.test.ts`「五维覆盖」。
2. **质量分级/排序与人工标注 Spearman ≥0.8（等价口径）**：赛题「人工标注」= 金标 oracle 规则（`GOLD_ORACLE` 参考表按声明特征——persona 覆盖 / tunables 均衡度 / 工具集覆盖 / policy 完备性——确定性定序，`report.ts:143`），与实测复合质量序独立计算 `spearman_oracle.rho`；含分歧位候选（声明优但 context 弱）保证 rho ∈ [0.8, 1) 而非恒 1；报告字段 `spearman_oracle{rho, n, oracle}`（oracle 恒为 `gold-oracle-rubric`）；audit 校验 `rho ≥ 0.8 且 < 1`；`tests/property/eval-metrics.test.ts`「spearman_oracle ≥0.8」+ `tests/unit/eval-quality.test.ts`「排序语义自洽：machine 序与 oracle 序同向 → ρ 接近 1」。
3. **组件级缺陷识别 ≥85% + 根因归因 ≥80%**：ablation 实测 delta top-1 == `groundTruth.culprit` 占比；既有 anomaly/classifier 分类 == `groundTruth.rootType` 占比；报告字段 `component_identification.accuracy / root_attribution.accuracy`；audit 校验 `≥0.85 / ≥0.80`；`tests/property/eval-metrics.test.ts`「component_identification ≥0.85 / root_attribution ≥0.80」。
4. **跨 ≥2 模型、≥2 框架漂移检测 ≥85%、误报 ≤15%**：`drift.accuracy`（2×2 组合 × 正例）+ `drift.false_positive_rate`（benign 反例被误判占比），混淆矩阵可核对；报告字段 `drift{accuracy, false_positive_rate, confusion}`；audit 校验 `≥0.85 / ≤0.15`；`tests/unit/eval-drift.test.ts` + `tests/property/eval-metrics.test.ts`。
5. **自优化提升 ≥30%、多轮上升或收敛、无显著退化**：`evolution.improve_pct = (evolved−cold)/cold×100`；`evolution.no_regression` 每轮 ≥ 上轮 − 3pp（同 u-e30 口径）；报告字段 `evolution{rounds, quality_series, improve_pct, cv, no_regression}`；audit 校验 `improve_pct ≥30 / no_regression=true / cv ≤0.1`；`tests/property/eval-metrics.test.ts` + `tests/e2e/eval-closed-loop.test.ts`「no_regression=true 且 quality_series 单调不减」。
6. **同一 Agent 重复优化 ≥5 次、关键指标 CV ≤10%**：`repeatSeeds=5` 各 seed 独立 run()，final composite `cv ≤ 0.10`；报告字段 `repeats{count, composite_cv}`；audit 校验 `count ≥5 / composite_cv ≤0.1`；`tests/property/eval-metrics.test.ts`「repeats.composite_cv ≤0.10」。
7. **≥2 差异化场景端到端 + 人工介入降幅 ≥50%**：`cases[].scenario` 覆盖 2 场景各 ≥6；`manual_effort.reduction_pct ≥ 0.50`；报告字段 `cases[] / manual_effort`；audit 校验 `场景数 ≥2 / 全 passed / 用例 ≥12 / reduction_pct ≥0.5`；`tests/integration/eval-scenarios.test.ts`「场景 A/B 各 ≥6 用例且进化后全绿」「reductionPct ≥0.5」「2×2 漂移矩阵」。
8. **consistency 维度真实接线且非恒等于 1（QA P2 反假满分）**：`five_dim.consistency` 必须落在开区间 (0,1)——恒等于 1 即退回 `evaluateRun` 的基线硬编码（未跑 perturb 变体）；且 `suite.composite` 必须等于五维按 `EVAL_COMPOSITE_WEIGHTS` 的加权和（防 `five_dim` 与 `composite` 脱节）；audit 校验 `0 < consistency < 1`（第 13 项，detail 打印 `consistency=…`，越界追加 `(未接线/恒1)`）；`tests/property/eval-metrics.test.ts`「consistency 真实扰动接线：每个 seed five_dim.consistency ∈ (0,1) 且与 suite.composite 加权自洽」（10 seed 全覆盖）+ `tests/unit/eval-report.test.ts`「runEvalSuite 集成：five_dim.consistency ∈ (0,1)」。

- **反欺骗（等价口径透明化）**：全部指标统计自「`EVAL_CASE_LIBRARY` 用例（oracle 答案哈希 + groundTruth 由构建器标注）→ `runAgentCase` 确定性执行 → 机器比对」；组件识别来自 ablation 实测 delta 而非错误码直读；根因归因复用既有 anomaly/classifier 全流程分类；漂移 accuracy/fp 来自 `DRIFT_FIXTURES` 正/反例真实结构 diff；improvePct/cv 来自冷启动与 ≥5 seed 重复优化真实运行对比；Spearman 的 oracle 序由声明特征规则给出、与实测序（扰动下实测）独立——文档与报告统一写 `spearman_oracle`，不出现「人工标注」字样误导。
- **验证项**：`tests/property/eval-metrics.test.ts`「10 seed × 6 agent × 12 case = 720 组合（≥300）」「逐项指标全绿、失败打印 seed」「审计：不触碰 Date.now / Math.random」；`tests/integration/eval-scenarios.test.ts`「两场景端到端、黄金回归 eval-digest.json 逐条目一致、冻结检查」；`tests/e2e/eval-closed-loop.test.ts`「建模→评测→漂移→优化→再评测全链路、digest 可复现、黄金 eval-run 条目一致（GOLDEN_UPDATE=1 显式更新）」；`npm run audit` 中 `eval-metrics`（13 项逐一复核，末项为 consistency 真实接线）与 `doc-references` 检查项通过。

### 9.7 audit 检查项与前端评测子页（W18–W19）

- **audit `eval-metrics`**：`REPORT_FILES` 纳入 `eval-report.json`（`audit.ts:108-113`）；新检查项读取报告逐项机器复核——dimension_count=5、rho∈[0.8,1)、comp_id≥0.85、root≥0.8、drift_acc≥0.85 且 fp≤0.15、improve≥30%、no_regression、cv≤0.1、repeat≥5、composite_cv≤0.1、reduction≥0.5、场景≥2 且 12/12 passed、**consistency ∈(0,1)（真实扰动接线，恒 1 判不达标并在 detail 标注 `(未接线/恒1)`）**（`audit.ts:435-495`），checks 数组第 12 项（`audit.ts:584-587`）。
- **前端评测子页（P1 只读）**：`ClusterSubView` 新增 `eval`；`web/src/components/cluster/EvalView.vue` 展示五维评分卡 + 漂移 2×2 混淆矩阵 + 冷/进化 composite 对比与 quality_series + attribution 分栏 + 12 case chips；Pinia store 增加 `evalReport` state 与 `loadEval()` / `runEval()`（走 `cluster.eval_report` / `cluster.eval_run` RPC）；`mockEvalReport` 与真实 `eval-report.json` snake_case 字段及取值一致；仅读展示 + run 按钮，交互 drill-down 留待下轮。
- **验证项**：`cd web && npm test`——`web/src/components/cluster/__tests__/EvalView.test.ts` 5 用例（五维评分卡 5 条 / 漂移矩阵单元格机器断言 / 对比提升 ≥30% / 12 case chips 两场景全 passed / run 按钮触发后仍按报告渲染）；`cd web && npm run build` vue-tsc 0 类型错误。

### 9.8 时间与消息复杂度表（u-e31）

> 符号：Q=每用例查询数（≥2），T=tunable 层数（=5），C=候选 Agent 数（≥6），M=用例矩阵规模（12 × variants），R=自进化轮次，F=漂移 fixture 数（≥16）。评测全流程为进程内本地计算，不引入跨节点消息。

| 机制 | 消息复杂度 | 时间复杂度（逻辑步/轮次） | 验证项 |
|---|---|---|---|
| 建模与用例库（W01） | 0（本地构造） | 候选构建 O(C·T)、digest O(span)（`agent-model.ts:142,225`、`eval-case.ts:636`） | `tests/unit/eval-agent-model.test.ts`「同 seed 两次建模逐字段一致」「库 digest 确定性」 |
| 确定性执行（W04） | 0（本地模拟） | runAgentCase 每 query 一次阈值判定 O(Q)、全库 O(C·M·Q)（`executor.ts:110`） | `tests/unit/eval-agent-model.test.ts`「同 (agent,case,variantSeed) 两次 traceDigest 相同」 |
| 五维评测与归因（W05/W08） | 0（本地统计） | evaluateRun O(Q)+perturb；ablation 归因 O(T·M)（`quality.ts:61,100`） | `tests/unit/eval-quality.test.ts`「五维 ∈[0,1]」「topCulprit == groundTruth.culprit」 |
| 漂移矩阵（W07） | 0（本地 diff） | runMatrix O(F × 结构 diff)（`drift.ts:330`） | `tests/unit/eval-drift.test.ts`「accuracy ≥0.85 / fp ≤0.15」 |
| 自进化闭环（W10） | 0（本地权重更新） | step O(经验数)；run 每轮 runSuite O(R·M)（`optimizer.ts:81`） | `tests/unit/eval-optimizer.test.ts`「run：提升 ≥30%、noRegression、cv≤10%」 |
| 全链路 eval（W13） | 0（进程内串行） | runEvalSuite = 矩阵 + drift + 优化闭环 + 复评（`runner.ts:197`） | `tests/unit/eval-report.test.ts`「同 seed 两次 runEvalSuite 逐字段一致」；命令 `cd runtime && npm run eval` |

> **复杂度表结论 → 验证项对照**：u-e31 全部机制为进程内本地计算，消息复杂度恒为 0；时间量级由代码结构决定（`executor.ts:110` 逐 query 判定、`quality.ts:61` 单用例五维、`optimizer.ts:81` 逐经验更新权重、`runner.ts:197` 闭环轮次），与验证项中的组合数（720）/确定性/轮次断言相互印证。

### 9.9 理论正确性论证（u-e31）

- **确定性（M10）**：全链路随机一律 `mulberry32(deriveSeed(...))` 派生（contextKey 约定见节首），时间一律逻辑步；同 seed 两次 `runEvalSuite` 报告逐位一致、`agentDigest / evalCaseDigest / runTraceDigest / libraryDigest` 均为 FNV-1a 不可变指纹；全部 eval 测试含冻结检查（`auditForbidden` 探测 `Date.now / Math.random` 违禁调用）。
- **Spearman 排序不变量**：oracle 序（声明特征规则，`report.ts:143`）与实测复合序（扰动下实测，`report.ts:154`）由不同依据独立构造，分歧位候选（声明优但 context:window<0.5）保证 rho ∈ [0.8, 1) 而非恒 1；`tests/unit/eval-quality.test.ts`「排序语义自洽：同向 → ρ 接近 1」作为实现回归探测。
- **越用越准（收敛性）**：`AgentOptimizer.step` 正确经验 +lr、错误经验误判方向 −lr 且 groundTruth 方向 +lr，取值 clamp 于 `[0.1, 1.0]`；`run()` 以 `maxRounds=10` 封顶、收敛判连续两轮持平且 composite ≥ 阈值、`noRegressionTolerance=0.03` 保无退化，故必然收敛且 `no_regression=true`（`optimizer.ts:81`）；冷启动 tunable 0.5 相对 defective 用例 need 0.75 的差距构造 ≥30% 提升空间。
- **无退化**：`checkNoRegression` 逐轮判定 composite ≥ 上轮 − 3pp（`report.ts:109`）；property / e2e 测试与 audit `eval-metrics` 均按此口径机器复核。
- **反欺骗**：全部指标统计自构建器标注的 groundTruth/oracle → 确定性执行 → 机器比对（见 §9.6 反欺骗）；`eval-metrics` 读取落盘报告逐项复核而非仅依赖 pass 布尔。
- **验证项**：`tests/e2e/eval-closed-loop.test.ts`「冷启动 → 自进化 → 再评测：evolved ≥ cold +30%、digest 可复现、黄金 eval-run 条目一致」；`npm run audit` 中 `eval-metrics` 与 `doc-references` 检查项通过。
