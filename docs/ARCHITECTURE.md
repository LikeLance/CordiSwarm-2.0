# CordiSwarm 系统架构

本文档详细描述 CordiSwarm 的系统架构：分层设计、运行拓扑、核心数据契约与关键执行流程。仓库级概览见 [README](../README.md)。

## 1. 设计总览

CordiSwarm 是一个以 **Cordis 插件内核**为运行时底座的科研蜂群智能体系统。它把「自主实验设计」建模为「**动态能力组合**」问题：每个科研能力都是可挂载 / 卸载 / 回滚的插件组件，由 Explorer / Worker / Validator 三角色蜂群按需装配，从而以「可逆副作用 + 事件驱动调度」保证长链科研任务的确定性、可复现性与可演进性。

### 1.1 人类意图拟合层

系统以人类意图作为连续执行的参照面。HumanIntent 由目标、可验收标准、约束和证据要求组成；IntentAlignment 对每项标准给出 aligned / gap / unknown、分数、证据和下一步动作；intent 来源反馈进入下一轮角色大脑，形成“目标 → 执行 → 证据 → 差距 → 调整”的拟合回路。

该层横跨 L3 与 L4：L3 把合同和当前差距交给 Explorer / Worker / Validator，L4 将最终拟合状态写入 TeamRunSummary、Outcome 和审计报告。开发契约见 [AGENT-INTENT-FIT.md](./AGENT-INTENT-FIT.md)。

```
┌──────────────────────────────────────────────────────────────────────┐
│  L4 科研闭环   研究问题 → 假设 → 实验 → 门禁 → 知识沉淀（端到端可验证） │
├──────────────────────────────────────────────────────────────────────┤
│  L3 群协调     Explorer / Worker / Validator 三角色                   │
│                · 任务状态机（SCORE 门 / 轮次止损）                     │
│                · coeffect 事件驱动调度（非轮询）                       │
│                · 人类意图拟合 · 黑板共享记忆 · 进化记忆                │
├──────────────────────────────────────────────────────────────────────┤
│  L2 能力组件   6 个能力插件（动态挂载 / 卸载 / 回滚）                   │
│                kb-engine · kb-principles · kb-prescan · kb-recipes    │
│                checkers · experiment-runner                           │
├──────────────────────────────────────────────────────────────────────┤
│  L1 内核适配   官方 Cordis 内核（@cordisjs/core）+ 增强                │
│                on/emit/effect/dispose · plugin/inject · scope/registry│
└──────────────────────────────────────────────────────────────────────┘
```

## 2. 分层架构

### L1 内核适配层

以官方 Cordis 内核（`@cordisjs/core`）为宿主，在其上构建统一的内核上下文接口，向上层屏蔽底层细节：

- **事件系统**：`on / once / emit`，事件广播委托真实 Cordis，Cordis 生态插件与本项目插件可互通。
- **可逆副作用**：`effect(disposer)` 注册回收函数；`dispose()` 同步 LIFO 回收、单点异常隔离、幂等。
- **插件生命周期**：`plugin` / `inject`（依赖注入）/ `scope`（作用域）/ `registry`（注册表）/ `reflect`（元数据）透传，可直接加载 Cordis 生态插件。
- **宿主透出**：`ctx.cordis` 暴露真实 Cordis Context，供需要深度定制的插件使用。

实现：`runtime/src/kernel.ts`

### L2 能力组件层

科研能力 = 可动态组合的插件。每个能力插件由「服务定义（Service）+ 提供者（Provider）」组成，注册进能力注册表后可按需 `mount` / `unmount`，卸载即执行回滚钩子、杜绝残留副作用。

| 插件 | 服务 | 能力 |
|---|---|---|
| `kb-engine` | `kb.engine` | 五阶段知识匹配引擎（`match`）+ 知识库一致性校验（`validate`） |
| `kb-principles` | `kb.principles` | 科研原则加载（`list`）+ 原则冲突过滤（`phaseDFilter`） |
| `kb-prescan` | `kb.prescan` | 稿件/源码预扫描风险命中（`scan`，只读） |
| `kb-recipes` | `kb.recipes` | 成功配方检索（`search`） |
| `checkers` | `check.gates` | 门禁与纪律校验（`checkState` / `checkDiscipline`） |
| `experiment-runner` | `experiment.runner` | 确定性合成微型实验（`run`） |

实现：`runtime/src/capabilities/` + `runtime/src/plugins/`

### L3 群协调层

- **三角色**：Explorer（方向/假设）、Worker（实验设计 + 执行）、Validator（门禁审计）。
- **可插拔大脑**：`Brain` 接口；`DeterministicBrain`（缺省模板决策）与 `LLMBrain`（配置 API key 时调用 LLM，失败 / 未配置自动降级，闭环永不阻塞）。
- **任务状态机**：`idle → assigned → running → awaiting_review → approved / needs_revision / invalidated`；SCORE 门评分（score ≥ 阈值 → approve，否则 revise），revise 累计轮次达上限 → invalidated；非法流转抛错拒绝。
- **coeffect 事件驱动调度**：基于内核事件订阅/发布，角色产出状态变化即通知下游（实验完成 → 触发验证），非中心化轮询。
- **黑板共享记忆**：知识侧（条目 / 原则 / 配方计数）+ 状态侧（任务 / 尝试 / 近期事件）的快照，供角色决策上下文。
- **进化记忆**：`record_outcome → outcomes.jsonl → digest（按目标去重 + 时间衰减聚合）→ lessons.md`，失败经验沉淀为教训。
- **团队调度**：`createTeam` 建队（三角色任务）→ `dispatch` 驱动闭环 → 收敛 verdict → 记录 outcome。

实现：`runtime/src/swarm/`

### L4 科研闭环层

端到端可验证科研流水线、分布式协同基准、故障恢复、诊断与评测闭环均已接入运行时。`bench`、`chaos`、`recovery`、`diag`、`eval` CLI 与对应 `cluster.*` RPC 输出机器可读报告，测试与审计对关键指标进行复核。

## 3. 运行拓扑

```
前端执行入口（web/，Vue 3 SPA，经 runtime 同源托管）
   │  POST /rpc（同源，开发期 vite proxy → 127.0.0.1:8123）
   ▼
RPC 控制面（127.0.0.1:8123，POST /rpc）
   │
   ├─ 能力注册表：capability.mount / unmount（动态组合与回滚）
   ├─ 三角色蜂群：swarm.create_team → swarm.dispatch → 收敛 verdict
   ├─ 分布式协同：cluster.*（拓扑 / 共识 / 调度 / 混沌 / 恢复 / 诊断 / 评测）
   ├─ Python CLI 桥 → np_knowledge.py / np_run.py（确定性知识引擎）
   └─ 知识资产（knowledge/：错误模式 / 原则 / 预扫描规则 / 成功配方）
```

- 前端：Vue 3 + Vite + TypeScript + Pinia 的 `web/` 单页应用，作为科研工作台执行入口，页面经 `runtime` 的 `serveStatic` 同源托管（构建产物 `web/dist`，SPA fallback 到 `index.html`）。
- 前端视图：Agent 工作台（侧边导航 + 三角色面板 + 知识库 + 系统设置）、会话画布和集群协同工作区，数据经 `lib/rpc.ts` 接入控制面，RPC 不可达时保持空态。
- RPC 协议：`POST /rpc`，请求 `{ method, params }`，响应 `{ ok, result | error }`。
- 接口域：`runtime.*`（状态）、`capability.*`（能力组合）、`kb.*`（知识）、`check.gates.*`（门禁）、`swarm.*`（蜂群）、`cluster.*`（分布式协同）。
- Python CLI 桥：参数化子进程调用（禁 shell 拼接、超时、结构化返回），复用确定性知识引擎。

## 4. 核心数据契约

**任务状态机**

```
idle ──assign──> assigned ──start──> running ──submit──> awaiting_review
awaiting_review ──approve──> approved（终态）
awaiting_review ──revise──> needs_revision ──reassign──> assigned（validationRounds+1；达上限 → invalidated）
awaiting_review ──reassign──> assigned（评审打回重跑）
```

**角色决策 `Decision`**

```ts
{ role: "explorer" | "worker" | "validator";
  action: "assign" | "advance" | "refine" | "pivot" | "submit" | "score" | "approve" | "revise";
  target?: string; summary: string; score?: number }
```

**黑板快照 `BlackboardSnapshot`**

```ts
{ knowledge: { entryCount: number; principles: number; recipes: number };
  tasks: Task[]; attempts: Attempt[]; recentEvents: string[] }
```

**团队运行摘要 `TeamRunSummary`**

```ts
{ team: Team; verdict: "approved" | "invalidated"; tasks: Task[]; attempts: Attempt[];
  experiment?: { id: string; metrics: ExperimentMetrics; gates: GateResult; predictions: string };
  digest: Digest; lessons: string[];
  goalMode?: GoalModeDecision;   // 语义完成 vs 资源硬限（openJiuwen Goal Mode）
  feedbackCount?: number;         // 本闭环累计注入的被动反馈条数
  alignment?: IntentAlignment }   // 人类意图拟合快照
```

## 5. 关键流程：蜂群最小闭环时序

1. 用户发起研究目标 → `swarm.create_team { goal }` 建队（三角色任务）。
2. `swarm.dispatch { teamId }` 驱动闭环：
   - Explorer：挂载 `kb-engine` → 检索知识图谱 → 收敛候选方向（`advance`）。
   - Worker：挂载 `experiment-runner` → 合成微型实验（生成 predictions.csv + metrics + 门禁）→ `submit` → 事件 `swarm:experiment_done`。
   - Validator：挂载 `checkers` / `kb-principles` → SCORE 评分 + 门禁判定（approve / revise，≤ 轮次上限）→ 事件 `swarm:gate_result`。
   - 卸载按需挂载的能力（回滚语义）。
3. 收敛：verdict = approved / invalidated，团队状态 → converged / failed。
4. 进化记忆：`record_outcome → digest → lessons` → 事件 `swarm:outcome_recorded`。
5. 返回 `TeamRunSummary`（含实验指标、门禁、digest、lessons）。

## 6. 目录结构映射

完整文件结构见 [PROJECT-STRUCTURE.md](./PROJECT-STRUCTURE.md)。Runtime 采用 shared / capabilities / plugins / swarm / distributed / providers 分层，内置能力注册、原子文件写入、ID 生成和人类意图拟合均由共享入口承载。

```
web/                         # 前端执行入口（Vue 3 SPA，构建产物 web/dist 由 runtime 同源托管）
├── src/
│   ├── App.vue              # 双视图壳（工作台总览 / 会话画布）
│   ├── main.ts              # Vue 应用挂载
│   ├── style.css            # 蓝系主题 token + Tailwind
│   ├── lib/                 # rpc（控制面客户端）/ persist / types / 测试夹具
│   ├── stores/              # workbench（面板切换 + RPC 数据接入 + 会话画布派生）
│   └── components/workbench/# Agent 工作台 / 会话画布 / 视图切换组件
└── vite.config.ts           # 构建 + /rpc 开发代理
runtime/
├── src/
│   ├── kernel.ts            # L1 内核适配（Cordis 宿主 + 增强桥接）
│   ├── config.ts            # 运行时配置（store / Python / 端口 / 环境覆盖）
│   ├── bridge.ts            # Python CLI 桥
│   ├── shared/              # 跨模块 ID 与原子 JSON / 文本写入
│   ├── capabilities/        # L2 能力契约、注册表和内置能力装配
│   ├── plugins/             # L2 六个能力插件
│   ├── swarm/               # L3 群协调（三角色/状态机/调度/黑板/进化/团队/合成实验
│   │                        #    + context-manager/feedback/goal-mode/experience 运行时自适应
│   │                        #    + benchmark/audit 工程化证据链）
│   └── server.ts            # RPC 控制面（:8123 + web/dist 静态托管）+ demo/e2e/run/bench/audit/chaos/recovery/diag/eval CLI 入口
├── bin/                     # cordiswarm CLI 启动器（转发至 dist/server.js）
├── reports/                 # 工程化报告（闭环 / benchmark / chaos / recovery / diagnostics / eval / audit）
└── tests/                   # vitest 测试（内核/能力/状态机/调度/进化/闭环/分布式/恢复/诊断/评测/审计）
knowledge/                   # 群体记忆（错误模式 / 原则 / 预扫描 / 配方）
scripts/                     # 确定性 CLI（np_knowledge.py / np_run.py）
```

## 7. 技术选型

| 关注点 | 选择 | 理由 |
|---|---|---|
| 运行时内核 | 官方 Cordis（`@cordisjs/core`） | 插件化生命周期 + 可逆副作用 + 生态兼容 |
| 运行时语言 | TypeScript（Node ≥ 22） | 类型安全、生态成熟 |
| 前端 | Vue 3 + Vite + TypeScript + Pinia + Tailwind | 组件化 + 类型安全 + 状态管理，构建产物 `web/dist` 由 runtime 同源托管 |
| 知识引擎 | Python 3.11（np_knowledge.py） | 复用确定性五阶段引擎，经 CLI 桥接入 |
| 持久化 | 本地 JSONL + JSON（`runtime/store/`） | 轻量、可审计、无外部依赖 |
| 合成实验 | 确定性 PRNG + bootstrap CI | 同 seed 完全可复现，支撑可验证闭环 |

## 8. 借鉴 openJiuwen 的运行时自适应优化

CordiSwarm 借鉴 [openJiuwen](https://github.com/openJiuwen-ai/jiuwenswarm) 的「结构化组合 + 运行时自适应」双支柱，把其中可迁移的机制落在科研蜂群上（openJiuwen 的 LSP/coding 特有部分不适用，未照搬）：

| openJiuwen 机制 | CordiSwarm 落地模块 | 说明 |
|---|---|---|
| Rails：有序能力组合 | `capabilities/types.ts` + `registry.ts` 新增 `rails` / `emitRails` | 能力插件可声明 `onInvoke / onCall / onTask` 钩子 + `priority` + `visibility`，注册表按优先级 + 挂载顺序确定性执行，协调器在角色边界发 `onTask` 事件 |
| Context Management | `swarm/context-manager.ts` | 对黑板快照做预算裁剪：保留最新 K 条任务/行动/事件，把更早的 actions 折叠成 `role:action×N` 结构化摘要，产出 `PreparedContext { view, summary }`，控制大脑输入 token |
| Goal Mode | `swarm/goal-mode.ts` | 用 `evaluateGoalMode` 显式区分**语义完成**（质量门通过）与**资源硬限**（轮次耗尽 / 无效化），`TeamRunSummary.goalMode` 供审计停止原因 |
| LSP-Driven Passive Feedback | `swarm/feedback.ts` | 门禁/校验器证据 → 优先级排序(`Rank`)、组内去重(`Dedup`)、按来源与总量限流(`Limit`)，签名化后注入下一轮 Worker 执行（改变合成实验 seed，确定性自适应） |
| Self-Reflection | `swarm/experience.ts` | 每次闭环从结果提取经验（校验 + 去重），沉淀进 `experiences.jsonl`；下个任务按目标检索 top-k 注入大脑输入（`swarm.experiences` RPC 可读） |

这些模块在 `runtime/src/swarm/` 与 `runtime/src/capabilities/` 下，均有对应 vitest 用例；当前 `runtime` 测试共 87 个文件、665 个用例。工程化产物（CLI / benchmark / audit / CI / 打包）与论文证据建议见 [ENGINEERING.md](./ENGINEERING.md)；国创赛 2026 赛题 → 通用 Agent 目标清单见 [COMPETITIONS.md](./COMPETITIONS.md)。
