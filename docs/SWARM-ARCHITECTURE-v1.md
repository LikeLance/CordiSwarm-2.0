# 全自动科研蜂群智能体系统：分层架构落地技术方案（v1）

> 定位：以 Cordis 插件内核为运行时底座，构建端到端科研蜂群系统。
> 关联：`docs/CORDIS-KB-MAPPING.md`（三原语 ↔ 知识图谱映射）、`docs/ARCHITECTURE.md`（现有系统架构与运行基线）。
> 论文卖点：把「自主实验设计断层」定义为「动态能力组合」问题，用时空可组合性原则 + 可回滚/可演进的能力组件实现端到端闭环 + 新基准（卖点 A+B）。

## 0.2 人类意图拟合主线

本方案把人类目标作为蜂群运行的参照契约。HumanIntent 描述目标、标准、约束和证据要求；每轮运行计算 IntentAlignment；标准差距转成 intent 反馈并进入下一轮角色输入；终态同时由实验门禁和人类意图拟合结果解释。该主线承接 W0-W5、反馈限流、Goal Mode、Experience Memory 和分布式恢复，形成可复现的目标校准闭环。

开发与验收字段见 [AGENT-INTENT-FIT.md](./AGENT-INTENT-FIT.md)。

---

## 0.1 前端执行入口

前端为 `web/` 下的 Vue 3 单页应用（Vite + TypeScript + Pinia + Tailwind），作为科研工作台与群协调层的人机入口。构建产物 `web/dist` 由 `runtime` 的 `serveStatic` 同源托管，SPA fallback 到 `index.html`。

- **视图**：Agent 工作台（侧边导航 + L3 三角色面板 + 知识库 + 系统设置）与会话画布（会话节点线性展开，可复制 / 粘贴 / 新建分支 / 新建下一级，SVG 连线按上游来源聚合上下文）。
- **数据接入**：`lib/rpc.ts` 封装 `POST /rpc` 契约，接入 `runtime.*` / `swarm.*` / `capability.*` / `store.*`；RPC 不可达时保持空态。
- **状态管理**：Pinia `stores/workbench.ts` 承载面板切换、后端数据刷新与会话画布派生逻辑。

---

## 0. 系统总览

```
┌─────────────────────────────────────────────────────────────┐
│  L4 科研闭环层    W0-W5 门禁 · result 协议 · HANDOFF · 预算止损 │
│                  目标：从人类意图到可验证科研闭环                │
├─────────────────────────────────────────────────────────────┤
│  L3 群协调层     角色蜂群(Explorer/Worker/Validator) · 任务分配 │
│                  黑板记忆(知识图谱) · 动态能力组合调度          │
├─────────────────────────────────────────────────────────────┤
│  L2 能力组件层   知识组件 · 配方组件 · 工具组件 · 阶段 runbook   │
│                  每个能力 = Cordis 插件（Service/Provider/…）   │
├─────────────────────────────────────────────────────────────┤
│  L1 内核适配层   Cordis 内核(时空可组合性) · dsh 适配 · CLI 桥  │
└─────────────────────────────────────────────────────────────┘
```

核心思想：**把现有 `np_run.py` + `np_knowledge.py` + W0-W5 门禁，从"脚本流水线"升级为"Cordis 插件化科研运行时"。** 保留全部确定性脚本和当前测试资产，不重造轮子。

---

## 1. L1 内核适配层（Cordis 内核 + dsh 适配 + CLI 桥）

### 1.1 职责
- 承载 Cordis 内核（`@cordisjs/core`），提供插件挂载/卸载/热替换/依赖管理。
- 适配 dsh 的运行时模式，但不依赖 dsh 的 UI/应用壳——只取内核能力。
- 为 Python 侧的 `np_run.py`/`np_knowledge.py` 提供桥接（Node 内核 ↔ Python CLI）。

### 1.2 关键决策
| 决策 | 方案 | 理由 |
|---|---|---|
| 内核版本 | 锁定 `@cordisjs/core` v3（当前运行时依赖 `^3.18.1`），不追开发版 | 避免 developer preview 破坏性变更 |
| Python 桥 | 内核通过子进程/JSON-RPC 调用 `np_run.py`，结果作为插件上下文回传 | 复用确定性脚本与现有测试 |
| 会话 | 复用 dsh 的 append-only 会话日志 + fork/resume | 时间组合性的基础设施已具备 |
| 沙箱 | 复用 dsh 沙箱策略（文件隔离/审批分级） | 防科研 agent 越权执行 |

### 1.3 最小验证
- 用 Cordis 写一个 `experiment-runner` 插件：挂载 → 调用 `np_run.py` → 卸载后验证无残留副作用（临时文件/进程全清理）。这是时间组合性的 POC。

---

## 2. L2 能力组件层（科研能力 = 插件）

### 2.1 能力清单（从现有资产映射）

| 插件 | 承载现有资产 | 对应 Cordis 角色 |
|---|---|---|
| `knowledge-engine` | `np_knowledge.py engine`（五阶段匹配 + 自动草稿） | 服务 Provider |
| `kb-principles` | `principles.json`（10 条原则，Phase D 过滤） | 服务 Provider + 依赖注入 |
| `kb-prescan` | `pre-scan-rules.json` + `prescan_pattern` 派生 | 服务 Provider（coeffect 订阅知识变更） |
| `kb-recipes` | `recipes/R###.json` + `recipe-search` | 服务 Provider（服务发现） |
| `stage-runners` | `references/runbook-*.md` × 14 阶段 | 可热替换的阶段能力 |
| `checkers` | `check_gates.py` / `check_discipline.py` 等 35 脚本 | 工具 Provider |
| `gate-orchestrator` | W0-W5 门禁 → `finish`/`review`/`submit` | 编排器插件 |

### 2.2 组件契约（对齐 Cordis capability seam）
每个插件 = 三角色：
- **Service Definition**（接口声明）：如 `kb-prescan` 声明 `scan(src_dir) -> hits[]`
- **Service Provider**（实现）：绑定到现有 Python CLI
- **Consumer**（消费方）：群协调层或科研闭环层按接口调用

### 2.3 动态能力组合（本方案的核心创新点）
- **工具/技能按需挂载**：科研 agent 在运行中按子任务挂载所需插件（如进入 validation 阶段才挂 `kb-prescan`），卸载即回滚。
- **可回滚实验组件**：每次实验 = 一个可回滚组件，`verification_cmd` 校验失败即卸载回滚到上一状态（时间组合性）。
- **配方 = 组合骨架**：`recipe-search` 命中的 R### 作为实验/写作骨架组件，热挂载使用（对应 AutoTool/SciToolAgent-Evo 的动态能力方向，但以 Cordis 时空可组合性为内核）。

---

## 3. L3 群协调层（角色蜂群 + 黑板记忆）

### 3.1 角色定义（对齐 SwarmSys 三角色 + 现有 W0-W5）

| 角色 | 职责 | 对应现有机制 | 输入 → 输出 |
|---|---|---|---|
| **Explorer**（探索者） | 假设/研究问题生成、方向发散 | `conception` 阶段 + C.1 打分 | 文献/知识图谱 → 候选研究方向 |
| **Worker**（执行者） | 实验设计、代码实现、数据跑通 | `training`/`inference`/`validation` runbook | 假设 → 实验结果 + 证据 |
| **Validator**（验证者） | 门禁审计、统计校验、反欺骗 | W4 独立审计 + `check_gates` + Phase D | 结果 → 通过/拒绝 + 证据 |

### 3.2 协调机制
- **黑板 = 知识图谱 + `.neural-paper/` 状态契约**：所有 agent 共享的持久化记忆（L1/L2/L3 分层天然是"群体记忆"）。
- **任务分配 = 依赖响应**：Worker 产出的实验状态变化 → 通过 Cordis coeffect 通知 Validator 触发校验（空间组合性驱动调度，非中心化轮询）。
- **优先级 = severity 加权**：critical 错误模式优先分配 Validator 复核（对齐 Phase A 的 critical×3 加权）。
- **失败回滚 = 蜂群自愈**：Worker 实验失败 → 卸载该实验组件 → 回滚到 `.np-state.json` → 按 `budget-discipline.md` 止损（同类失败 N 次）或重新分配。

### 3.3 与现有 `dispatch` 的关系
架构 v2 的 R4 本要落地 `np_run.py dispatch plan/status/objective/script` 多 Agent 调度。本方案的 L3 是它的升级：把 dispatch 从"命令调度"升级为"Cordis 事件驱动蜂群调度"。

---

## 4. L4 科研闭环层（端到端可验证闭环）

### 4.1 闭环流水线（从研究问题到论文）
```
研究问题
 → L3 蜂群并行探索（Explorer 发散方向）
 → Worker 设计+执行实验（动态组合可回滚实验组件）
 → Validator 门禁审计（W0-W5 + 反欺骗）
 → 知识沉淀（失败 → DRAFT → promote 转正式条目，蜂群越用越强）
 → 写作 + 投稿包（复用 R007/R010/R016 配方）
 → result 协议判定（submission_ready 需外部确认）
```

### 4.2 闭环控制（复用架构 v2 全部纪律）
| 控制机制 | 来源 | 蜂群化后 |
|---|---|---|
| W0-W5 门禁 | `workflow-regulations.md` | 变成 Validator 角色的自动化门禁组件 |
| result 八值协议 | `result-protocol.md` | 蜂群终止/止损的聚合判定 |
| HANDOFF 块 | `handoff-protocol.md` | 成为 agent 间交接的上下文单元（unified context） |
| 预算止损 | `budget-discipline.md` | Explorer 发散的预算上限，防蜂群失控 |

### 4.3 可验证性（论文卖点 B 的关键）
- **新基准**：构建"科研闭环评测基准"——给定研究问题，测量全自动完成率、门禁通过率、知识命中/未命中率（对照 ResearchGym/ASI-Bench 的能力-可靠性缺口）。
- **对比基线**：单 agent（无蜂群）vs 多 agent（固定角色）vs 本方案（Cordis 动态能力组合蜂群），在相同研究问题上对比完成率 + 门禁通过率 + 知识沉淀量。
- **假设**：时空可组合性内核（可回滚/可热替换/响应式依赖）应显著降低长链科研任务的失败累积率。

---

## 5. 落地路线图

| 里程碑 | 内容 | 验收 | 论文贡献 |
|---|---|---|---|
| M1 内核适配 | L1 + `experiment-runner` 插件 POC，promote 事务化 + `knowledge recheck` | 插件挂载/卸载无副作用，`git diff --check` + pytest 全绿 | 时空可组合性落地科研运行时 |
| M2 知识组件化 | L2 全部插件化（kb-engine/principles/prescan/recipes/checkers） | `np_run.py knowledge validate` + 配方检索全通 | 动态能力组合 |
| M3 蜂群协调 | L3 三角色 + 黑板记忆 + coeffect 驱动调度 | 多 agent 端到端跑通一个研究问题 | 蜂群协作机制 |
| M4 科研闭环 | L4 端到端 + 新基准 + 消融 | 完成率/门禁通过率/知识沉淀量的量化对比 | 系统 + 基准（卖点 A+B） |
| M5 论文 | 组织消融 + 案例 + 伦理说明 | 投稿（AAMAS/NeurIPS 或 Digital Discovery） | 发表 |

---

## 6. 风险与依赖

| 风险 | 缓解 |
|---|---|
| dsh/Cordis 是 developer preview、API 易变 | 锁定版本 + 内核适配层隔离，Python 侧不直接依赖内核 API |
| 从零搭内核层工程量大 | 每里程碑可独立验证（有测试/校验器），复用当前测试资产 |
| 纯组合叙事被审稿人拒 | 主打机制贡献（可逆副作用/反应式依赖在科研长链的价值）+ 量化消融 |
| 伦理/透明性（AI 写+审） | 论文明确 human-in-the-loop 检查点 + 与 AI Scientist 一致的披露纪律 |
