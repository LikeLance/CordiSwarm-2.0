# M3 蜂群协调 Spec

## Why

按 `docs/SWARM-ARCHITECTURE-v1.md` 的 M3 里程碑（蜂群协调），在 M2（知识组件化，已交付：Cordis 内核 + 5 个能力插件 + RPC）之上实现 **L3 群协调层**：Explorer/Worker/Validator 三角色 + 黑板记忆 + coeffect 事件驱动调度 + 任务状态机 + 团队调度 + 进化记忆，并跑通「多 agent 端到端一个研究问题」的**合成微型实验闭环**（M2 spec D5）。这是「动态能力组合」创新点在协调层的体现：角色在执行期按需挂载/卸载 M2 能力插件。

### 已核实基线（2026-08-28 实测）

| 项 | 实测值 |
|---|---|
| M2 运行时 | `runtime/src/`：config/bridge/kernel/capabilities(registry,types)/plugins(kb-engine,kb-principles,kb-prescan,kb-recipes,checkers)/server |
| M2 能力服务 | `kb.engine.match/validate`、`kb.principles.list/phaseDFilter`、`kb.prescan.scan`、`kb.recipes.search`、`check.gates.checkState/checkDiscipline` |
| kernel 事件 | `ctx.on(event,handler)→Disposer` / `ctx.emit(event,...args)`（为 coeffect 调度提供基础） |
| RPC | `POST /rpc {method,params}` → `{ok,result|error}`；`capability.*`、`runtime.status`、其余 `service.method` 转发 |
| scripts/ | 仅 `np_knowledge.py`、`np_run.py`（无指标聚合/CI 脚本 → 合成微型实验须在运行时内以确定性 TS 实现） |
| 知识资产 | `knowledge/graph/`（31×NP###.json + principles.json + pre-scan-rules.json）、`knowledge/recipes/` |

---

## What Changes

### 目录布局（全部新增；冻结区 `knowledge/`、`scripts/`、`docs/`、`references/` 不改动）

```
runtime/
├── src/
│   ├── config.ts                    # 扩展：storeDir / DEEPSEEK 配置 / validationRoundMax / 实验参数
│   ├── swarm/
│   │   ├── types.ts                 # Role/Task/Attempt/Team/Outcome/Decision/BrainInput/
│   │   │                            #   TeamRunSummary/BlackboardSnapshot 类型
│   │   ├── store.ts                 # JSONL/JSON 持久化（append-only events/outcomes + 状态文件）
│   │   ├── brain.ts                 # Brain 接口 + DeterministicBrain + LLMBrain（可注入客户端）
│   │   ├── state-machine.ts         # 任务状态机（合法/非法流转 + validation round 上限）
│   │   ├── blackboard.ts            # 黑板：知识图谱 + store 状态的共享记忆快照
│   │   ├── scheduler.ts             # coeffect 事件驱动调度（kernel on/emit 订阅/广播）
│   │   ├── evolution.ts             # 进化记忆：record_outcome → outcomes.jsonl → digest → lessons
│   │   ├── synthetic-experiment.ts  # 合成微型实验：确定性 PRNG 生成 predictions + 指标/bootstrap CI/门禁
│   │   └── coordinator.ts           # SwarmCoordinator 门面：createTeam/dispatch/status/blackboard/evolution
│   ├── plugins/experiment-runner.ts # 第 6 个能力插件（Worker 实验执行器，服务 "experiment.runner"）
│   └── server.ts                    # 扩展：swarm.* RPC + e2e 直运行入口
├── store/                           # 运行时持久化（JSONL+JSON，不引入外部数据库）
│   ├── events.jsonl                 # 追加型事件日志（swarm.* 事件）
│   ├── teams.json / tasks.json      # 团队/任务状态（JSON）
│   ├── attempts.json                # attempt 记录（含 parent_hash → 谱系）
│   ├── outcomes.jsonl / digest.json / lessons.md  # 进化记忆三件套
│   └── experiments/<expId>/predictions.csv + metrics.json  # 实验产出
└── tests/
    ├── brain.test.ts / state-machine.test.ts / evolution.test.ts
    ├── synthetic-experiment.test.ts / team.test.ts / scheduler.test.ts
    ├── store.test.ts / server-swarm.test.ts
```

### 运行时配置扩展（`src/config.ts`）

```ts
RuntimeConfig += {
  storeDir: string;            // 默认 <repoRoot>/runtime/store；可用 env SWARM_STORE_DIR 覆盖（测试隔离）
  deepseekApiKey: string;      // env DEEPSEEK_API_KEY，默认 ""
  deepseekBaseUrl: string;     // env DEEPSEEK_BASE_URL，默认 "https://api.deepseek.com"
  validationRoundMax: number;  // env VALIDATION_ROUND_MAX，默认 2
  experimentSamples: number;   // env EXPERIMENT_SAMPLES，默认 120
  bootstrapIterations: number; // env BOOTSTRAP_ITERATIONS，默认 1000
}
```

### 核心数据契约（`src/swarm/types.ts`）

```ts
type Role = "explorer" | "worker" | "validator";

interface Task {
  id: string; teamId: string; role: Role;
  title: string; status: TaskStatus;
  validationRounds: number;      // validation round 计数
  score?: number;                // SCORE 门得分 0-1
  result?: string;               // 角色产出的 JSON 摘要（如实验指标/门禁结论）
  createdAt: string; updatedAt: string;
}
type TaskStatus =
  | "idle" | "assigned" | "running" | "awaiting_review"
  | "approved" | "needs_revision" | "invalidated";

interface Attempt {
  id: string; teamId: string; taskId: string;
  role: Role; parentHash?: string;  // 谱系重建
  action: string; summary: string;
  createdAt: string;
}
interface Team {
  id: string; goal: string; projectId?: string;
  status: "created" | "running" | "converged" | "failed";
  roles: Record<Role, string>;      // 角色 → 任务 id
  createdAt: string; updatedAt: string;
}
interface Outcome {                 // 进化记忆原始记录
  id: string; teamId: string; goal: string;
  verdict: "approved" | "invalidated" | "partial";
  score: number; summary: string; createdAt: string;
}
interface Decision {
  role: Role;
  action: "assign" | "advance" | "refine" | "pivot"
        | "submit" | "score" | "approve" | "revise";
  target?: string; summary: string; score?: number;
}
interface BrainInput {
  role: Role; goal: string;
  stageContext: string;              // 当前阶段/事件上下文
  context: BlackboardSnapshot;       // 黑板快照（知识/任务/历史）
}
interface BlackboardSnapshot {
  knowledge: { entryCount: number; principles: number; recipes: number };
  tasks: Task[]; attempts: Attempt[];
  recentEvents: string[];
}
interface TeamRunSummary {           // dispatch 结果
  team: Team;
  verdict: "approved" | "invalidated";
  tasks: Task[]; attempts: Attempt[];
  experiment?: {
    id: string; metrics: ExperimentMetrics;
    gates: GateResult; predictions: string; // predictions.csv 路径
  };
  digest: Digest; lessons: string[];
}
```

### 任务状态机（`src/swarm/state-machine.ts`）

```
idle ──assign──> assigned ──start──> running ──submit──> awaiting_review
awaiting_review ──approve──> approved（终态）
awaiting_review ──revise──> needs_revision ──reassign──> assigned
                                        （validationRounds+1；≥ validationRoundMax → invalidated 终态）
advance / refine / pivot：在 assigned/running 状态由角色决策产出新任务/新方向
```

- `transition(task, event, ctx?)`：合法转移返回新状态；**非法转移抛错**（如 idle→approve）。
- `applyDecision(task, decision, limits)`：将 Decision 映射到状态机转移：assign/start/submit/approve/revise/advance/refine/pivot/score。
- SCORE 门：`awaiting_review` 状态下 Validator 给出 `score`；score ≥ 通过阈值（默认 0.6）→ approve，否则 revise；revise 时轮次+1，达上限 → invalidated。

### 合成微型实验（`src/swarm/synthetic-experiment.ts`，服务 `experiment.runner`）

确定性、可复现、无 Python 依赖（scripts/ 无对应脚本）：
- `runExperiment(experimentId, opts?) → { metrics, gates, predictionsFile }`：
  - 用确定性 PRNG（mulberry32，种子 = hash(experimentId)）生成 `N=experimentSamples`（默认 120）样本的 `true ∈ {0,1}` 与 `pred ∈ [0,1]`；pred 通过共享噪声偏移使 AUC 稳定落在约 0.75–0.85（seed 决定精确值）。
  - `predictions.csv` 写入 `<storeDir>/experiments/<id>/`，列 `sample_id,pred,true`。
  - `aggregate_metrics`：AUC（Mann-Whitney U 统计量）、Accuracy、F1。
  - `bootstrapCi`：按 `bootstrapIterations`（默认 1000）次重采样计算 AUC 95% CI。
  - `calibrationGates`：AUC ≥ 0.70 且 CI 下界 ≥ 0.60 → `pass:true`；否则 `pass:false`（阈值可注入）。
- 输出契约：
  - `ExperimentMetrics { auc: number; ci95: [number, number]; accuracy: number; f1: number; n: number }`
  - `GateResult { pass: boolean; reasons: string[] }`

### 角色大脑（`src/swarm/brain.ts`）

```ts
interface Brain { readonly kind: "deterministic" | "llm"; decide(input: BrainInput): Promise<Decision>; }
```

- `DeterministicBrain`（缺省）：按角色返回模板决策——
  - Explorer → `advance`（基于 kb-engine 检索结果提炼候选方向）；
  - Worker → `submit`（运行 experiment-runner 后提交指标）；
  - Validator → `score`/`approve`/`revise`（基于门禁结果与 `kb.principles.phaseDFilter`）。
- `LLMBrain`：构造时注入 `client`（fn(role, goal, context, stageContext) → Promise<Decision-ish JSON>）与 `fallbackBrain`；`decide()` 解析 LLM 返回 JSON 为 `Decision`；**未配置 API key / client 抛错 / JSON 非法 → 自动降级调用 fallbackBrain**（闭环不被阻塞）。
- 真实调用：未注入 client 时内部用 Node 原生 `fetch` 调 `<deepseekBaseUrl>/chat/completions`（模型固定 `deepseek-chat`），system prompt 要求返回严格 JSON `Decision`。

### 黑板与进化记忆

- `blackboard.ts`：`snapshot(coordinatorState) → BlackboardSnapshot`——知识侧只读复用 M2 能力（kb-engine/kb-principles/kb-recipes），状态侧读取 store 的 tasks/attempts/events。
- `evolution.ts`：
  - `recordOutcome(outcome)`：追加 `outcomes.jsonl`；
  - `digest()`：读取 outcomes → 按 goal 分组合并（去重 + 时间衰减权重，最近 7 天权重 1.0，更早指数衰减），写 `digest.json`；
  - `lessons()`：失败（invalidated）/部分通过记录沉淀为 `lessons.md` 条目（时间、目标、教训、建议动作）。

### 团队调度（`src/swarm/team.ts` + `coordinator.ts`）

- `createTeam(goal, opts?) → Team`：建队 3 角色 → 每角色生成 idle 任务 → 写 store → 事件 `swarm:team_created`。
- `dispatch(teamId, opts?) → TeamRunSummary`（最小闭环时序，对齐 M2 spec D5）：
  1. 状态机：Explorer 任务 → assigned → running；动态挂载 `kb-engine`，产出候选方向（advance）→ `swarm:task_transition`。
  2. Worker 任务：挂载 `experiment-runner` → 合成微型实验（predictions.csv + metrics）→ submit → `swarm:experiment_done`。
  3. Validator 任务：挂载 `checkers` + `kb-principles` → SCORE 门 + 门禁判定（approve/revise）；revise 重试 ≤ `validationRoundMax`，超出 invalidated → `swarm:gate_result`。
  4. 卸载实验相关能力（回滚语义）。
  5. Team 状态 → converged（approved）/ failed（invalidated）。
  6. `recordOutcome` → `digest()` → `lessons()` → `swarm:outcome_recorded`。
  7. 返回 `TeamRunSummary`（含 experiment 指标/门禁、digest、lessons）。
- `status()`：teams/tasks/attempts/digest/lessons/recentEvents 汇总（供 RPC `swarm.status`）。
- 全程事件经 kernel ctx `on/emit` 由 `scheduler` 驱动下游（coeffect：Worker 产出状态变化 → 触发 Validator），同时追加 `events.jsonl`。

### RPC 扩展（`src/server.ts`）

route() 新增分支（swarm 逻辑由单例 `SwarmCoordinator` 持有，不再经 registry.call）：
- `swarm.create_team {goal, projectId?}` → Team
- `swarm.dispatch {teamId}` → TeamRunSummary
- `swarm.status {}` → 状态汇总
- `swarm.blackboard {}` → BlackboardSnapshot
- `swarm.evolution {}` → {outcomes, digest, lessons}
- `swarm.capabilities {}` → 状态机转移表（可迁移操作清单）

新增直运行入口：`node src/server.ts e2e`（`npm run e2e`）——createTeam → dispatch → 打印每角色任务结果、最终 verdict、experiment 指标/门禁、digest/lessons → 按 verdict 设退出码（approved=0，invalidated=1）。`runDemo`（M2）保留。

---

## Impact

- 受影响规格：M3 里程碑（L3 群协调层）；为 M4（科研闭环 + 基准）提供协调底座。
- 受影响代码：新增 `runtime/src/swarm/`（9 文件）+ `runtime/src/plugins/experiment-runner.ts` + `runtime/store/`；扩展 `runtime/src/config.ts`、`runtime/src/server.ts`；新增 `runtime/tests/` 8 个测试文件；新增 package.json script `e2e`。
- **不改动** `knowledge/`、`scripts/`、`docs/`、`references/`（本轮独立修复的双转义问题不在本 spec 范围，予以保持）。
- 运行环境：Node ≥ 24 + Python 3.11（仅 kb-* 桥接用）；RPC 端口 8123。
- 明确不做：真实 LLM 子agent spawn、多机分布式、GRPO/信息素高级协调、SSE/前端控制台（后续 M4/控制面）。

---

## ADDED Requirements

### Requirement: 蜂群类型与持久化（types.ts + store.ts + config 扩展）

系统 SHALL 提供 L3 类型契约（Role/Task/Attempt/Team/Outcome/Decision/TaskStatus 等）与 JSONL+JSON 持久化：`events.jsonl`（追加）、`teams.json`/`tasks.json`/`attempts.json`（状态）、`outcomes.jsonl`/`digest.json`/`lessons.md`（进化记忆）、`experiments/<id>/`（实验产物）。配置 SHALL 支持 `SWARM_STORE_DIR`/`DEEPSEEK_API_KEY`/`DEEPSEEK_BASE_URL`/`VALIDATION_ROUND_MAX`/`EXPERIMENT_SAMPLES`/`BOOTSTRAP_ITERATIONS` 环境覆盖。

#### Scenario: store 读写与隔离

- **WHEN** 以 `SWARM_STORE_DIR` 指向测试临时目录创建 coordinator & 写入事件/团队/结局
- **THEN** 对应 JSONL 追加、JSON 状态文件原子写（临时文件 replace）；读出与写入一致；不污染默认 store

### Requirement: 合成微型实验（synthetic-experiment.ts + experiment-runner 插件）

系统 SHALL 提供确定性合成微型实验（服务 `experiment.runner`）：同一 `experimentId` 重复运行产出**相同指标**；输出 `predictions.csv`（sample_id,pred,true）、`metrics.json`（auc/ci95/accuracy/f1/n）、门禁结果（AUC≥0.70 且 CI 下界≥0.60 → pass，阈值可注入）。

#### Scenario: 可复现指标与门禁

- **WHEN** 以相同 seed/experimentId 运行两次 `runExperiment`
- **THEN** AUC/Accuracy/F1 与 ci95 完全一致，predictions.csv 内容一致
- **WHEN** 以通过阈值的参数运行且 AUC 稳定 ≥0.75
- **THEN** `gates.pass=true`；断言指标落在约定区间

### Requirement: 角色大脑（brain.ts）

系统 SHALL 提供 `Brain` 接口 + `DeterministicBrain`（缺省，三角色模板决策）与 `LLMBrain`：未配置 `DEEPSEEK_API_KEY` 或 LLM 调用失败/返回非法 JSON 时**自动降级** DeterministicBrain，闭环不被阻塞；LLM 客户端可注入以便测试。

#### Scenario: 大脑降级

- **WHEN** 未配置 API key 或注入的 client 抛错/返回非 JSON
- **THEN** `decide()` 返回 fallbackBrain 的决策（不抛错），`kind` 如实标记实际使用的脑类型
- **WHEN** 注入返回合法 JSON Decision 的 client
- **THEN** 返回解析后的 Decision（action/summary/score 字段透传）

### Requirement: 任务状态机（state-machine.ts）

系统 SHALL 提供任务状态机：状态 `idle/assigned/running/awaiting_review/approved/needs_revision/invalidated`；合法转移（assign/start/submit/approve/revise/advance/refine/pivot/score）；**非法转移抛错**；revise 使 `validationRounds+1`，达 `validationRoundMax` 转为 `invalidated`。

#### Scenario: 合法与非法流转

- **WHEN** 依序 submit → score(0.9) → approve
- **THEN** 状态 async awaiting_review → approved，保持不变中途无抛错
- **WHEN** 对 idle 任务直接 approve 或对 approved 任务 reassign
- **THEN** 抛错且任务状态不变
- **WHEN** 连续 revise 至轮次上限
- **THEN** 终态为 invalidated，不可再转移

### Requirement: coeffect 事件驱动调度（scheduler.ts）

系统 SHALL 基于 kernel `on/emit` 提供事件驱动调度：订阅 `swarm:*` 事件（team_created/task_transition/experiment_done/gate_result/outcome_recorded），事件触发时广播到已订阅的调度回调（非中心化轮询），并追加 `events.jsonl`。

#### Scenario: 事件链

- **WHEN** dispatch 中 Worker 完成后 emit `swarm:experiment_done`
- **THEN** Validator 的调度回调被触发执行校验；`events.jsonl` 出现该事件

### Requirement: 黑板与进化记忆（blackboard.ts + evolution.ts）

系统 SHALL 提供黑板快照（知识侧复用 M2 能力：条目数/原则数/配方数；状态侧 tasks/attempts/recentEvents）与进化记忆：`recordOutcome` 追加 `outcomes.jsonl`；`digest()` 按 goal 去重 + 时间衰减聚合写 `digest.json`；失败/部分记录沉淀 `lessons.md`。

#### Scenario: outcome → digest → lessons

- **WHEN** recordOutcome(approved) 与 recordOutcome(invalidated) 各一次后调用 digest()/lessons()
- **THEN** outcomes.jsonl 2 行；digest.json 含两个 goal 条目（invalidated 目标附衰减权重）；lessons.md 含 invalidated 目标的教训条目；重复 digest() 幂等去重

### Requirement: 团队调度与端到端闭环（team.ts + coordinator.ts）

系统 SHALL 提供 `createTeam`（建队 + 三角色任务）与 `dispatch`（Explorer 方向 → Worker 合成实验 → Validator 门禁 → 状态机流转 → 进化记忆 → 卸载能力），返回 `TeamRunSummary`。整个闭环以「一个科研目标」为输入、`approved|invalidated` 为结局。

#### Scenario: 端到端跑通一个研究问题

- **WHEN** `createTeam("医学影像二分类统计报告验证")` 后 `dispatch(teamId)`
- **THEN** 3 个角色任务均经历合法流转；experiment 生成 predictions.csv + metrics；Validator 给出 score 与 verdict；Team 收敛为 converged/failed；outcomes/digest/lessons 生成；最终 verdict 为 approved（合成实验通过门禁）

### Requirement: RPC 与 e2e 入口（server.ts）

系统 SHALL 在 `POST /rpc` 暴露 `swarm.create_team / swarm.dispatch / swarm.status / swarm.blackboard / swarm.evolution / swarm.capabilities`，并新增直运行入口 `node src/server.ts e2e`（`npm run e2e`）跑完整闭环。

#### Scenario: RPC 冒烟

- **WHEN** POST `{method:"swarm.create_team", params:{goal:"..."}}` 与 `{method:"swarm.dispatch", params:{teamId}}`
- **THEN** ok:true，dispatch 返回含 verdict 的 TeamRunSummary；`swarm.status` 汇总可见该团队

### Requirement: M3 验收

`npm run e2e` 端到端跑通 + `npm test` 全绿 + 冻结区零改动。

#### Scenario: 验收

- **WHEN** 运行 `npm run e2e`（exit 0）、`npm test`（vitest 全绿）、`npx tsc --noEmit`（0 错误）、`git diff --check`（无输出）
- **THEN** e2e 输出 APPROVE（verdict=approved）+ metrics/gates + digest/lessons；`git status` 仅新增 `runtime/` 与 `.trae/specs/`，`knowledge/`、`scripts/`、`docs/`、`references/` 零改动