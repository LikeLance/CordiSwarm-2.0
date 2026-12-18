# Cordis 时空可组合性 ↔ 论文知识图谱 逐条映射设计

> 目标：论证「以 Cordis 插件内核驱动」如何与现有知识图谱（`knowledge/graph/` + `recipes/` + `np_knowledge.py`）融合。
> 依据：Cordis 论文《A Programming Paradigm for Spatiotemporal Composability》（北大 + DeepSeek，2026）的三原语：
> 时间组合性（可逆副作用）、空间组合性（反应式依赖）、热替换（运行时组件演化）。
> 现状：本项目知识图谱已具备 31 正式条目（NP001-NP031）+ 5 种 ktype + 10 原则 + 13 预扫描规则 + 16 配方 + 五阶段引擎 + 草稿→promote 生命周期 + L1/L2/L3 分层。

## 0.1 人类意图拟合映射

知识组件的运行价值由人类目标合同决定。原则、预扫描规则、配方和经验条目作为 HumanIntent 的约束与证据来源；知识检索结果进入角色上下文；门禁结果回写 IntentAlignment；差距反馈推动下一轮知识选择和实验设计。知识图谱因此成为目标拟合回路中的可解释证据层。

统一开发契约见 [AGENT-INTENT-FIT.md](./AGENT-INTENT-FIT.md)。

---

## 0. 一句话结论

**你的知识图谱已经是"组件化的"，只是用文件 + 命令而非插件内核表达。** Cordis 三原语为它补上的是：副作用可逆性（失败能回滚）、依赖响应性（原则/预扫描变化自动传播）、运行时热替换（promote 不重启）。三张映射表分别对应 `np_knowledge.py` 的三个薄弱点。

---

## 1. 三原语速览（Cordis 侧）

| Cordis 原语 | 形式化含义 | 运行时机制 |
|---|---|---|
| **时间组合性** | 组件被移除时，其副作用可被**完全逆转**（revertible effects） | 运行时追踪每个上下文变换的逆；卸载即回滚 |
| **空间组合性** | 组件间依赖**声明式 + 反应式**（reactive coeffects） | 依赖变化 → 依赖方收到通知 |
| **热替换** | 组件**热模块替换（HMR）**，配置协调后在线换新 | declarative loader + config reconciliation |

---

## 2. 映射总表（三原语 → 知识图谱）

| Cordis 原语 | 知识图谱现有载体 | 映射为 | 对应文件/字段 | 当前缺口 |
|---|---|---|---|---|
| 时间组合性 | 门禁失败自动草稿 + promote 事务 | 组件安装/卸载的可逆生命周期 | `drafts/DRAFT-###.json`、`cmd_promote` | 无"卸载/回滚"动作；promote 不可逆 |
| 时间组合性 | `forbid_*` / `verification_cmd` | 组件副作用清单 + 副作用逆的验证 | `NP###.json: forbid, verification_cmd` | 无系统化副作用追踪 |
| 空间组合性 | `principles` 引用 + Phase D 过滤 | 声明式依赖（inject）+ 响应式通知 | `NP###.json: principles`、`principles.json` | 原则变更不会通知引用条目 |
| 空间组合性 | `prescan_pattern` 动态派生 | coeffect（知识变化 → 扫描能力自动更新） | `NP###.json: prescan_pattern` → `PSCAN-NP{id}` | 已实现，可形式化为 coeffect |
| 空间组合性 | 配方 topics/metrics + recipe-search | 服务接口声明 + 服务发现 | `recipes/R###.json`、`catalog.tsv` | 无运行时服务注册表 |
| 热替换 | 草稿 → promote → 正式 | 组件热替换（HMR） | `cmd_promote`、`index.tsv` | 无"降级/下架"治理 |
| 热替换 | kb-report 活跃度/陈旧 | 组件使用率监控 + 卸载候选 | `cmd_kb_report` | 陈旧条目无自动降级路径 |
| 热替换 | index.tsv ↔ NP###.json 一致性 | 配置协调（config reconciliation） | `cmd_validate` | 已有校验，可升级为热协调 |

---

## 3. 逐条映射详解

### 3.1 时间组合性：知识生命周期 = 可逆组件生命周期

知识图谱的"草稿 → 审核 → 正式"本身就是一个组件生命周期，Cordis 补上的是**可逆性**：

```
门禁失败/审稿拒因/新坑
  → 引擎未命中 → DRAFT-### 生成        = 组件挂载暂挂（pending mount，无副作用）
    → AI 补充 root_cause/rec_approach  = 组件初始化
      → promote → NP### 正式条目        = 原子安装事务（写 graph + doc + index）
        → 后续门禁再次失败？            = 组件副作用冲突 → 需要回滚
```

对应关系：

| Cordis 概念 | 知识图谱落点 | 具体字段/命令 |
|---|---|---|
| 可逆副作用（revertible effect） | 每条 `rec_approach` 的 `forbid_*` 副作用，用 `verification_cmd` 验证 | `NP###.json: forbid, verification_cmd` |
| 副作用逆（runtime tracks inverse） | `--resume` / `.np-state.json` 断点：任何门禁失败的修复可回到上次 formal 快照 | `.neural-paper/.np-state.json` |
| 组件卸载（withdrawal） | **缺失**：需要 `np_run.py knowledge uninstall NP###`，摘除 index + doc + 引用清理 | `cmd_promote` 逆操作 |
| 失败回滚（transition failure） | 门禁失败时 DRAFT 可丢弃 = 未安装无副作用 | `drafts/` 可安全清理 |

**设计决策 M1**：为 `cmd_promote` 增加 `--revert` 语义——promote 写成"事务"：先写 graph，doc 与 index 失败则整体回滚（复用 `_write_index`/`_render_doc` 的可逆性），保证一次 promote 要么全生效要么无副作用。

### 3.2 空间组合性：原则与预扫描 = 声明式依赖 + 反应式 coeffect

- **原则是依赖声明**：每条 NP 声明 `principles: ["P-STAT-001"]`，等价于 Cordis 的 `inject`——组件声明"我需要原则 P 作为约束"。Phase D 就是运行时依赖解析。
- **缺响应性**：今天若把 `P-STAT-001` 从 critical 降为 major，引用它的 NP001/NP014 不会收到任何通知。Cordis 的 reactive coeffect 正好补这个：**原则变更 → 自动重跑受影响条目的 Phase D 过滤**。
- **预扫描已天然是 coeffect**：`prescan_pattern` 字段 → 运行时自动派生 `PSCAN-NP{id}` 规则。这就是"知识条目状态变化自动传播到扫描能力"——正是 Cordis 的 coeffect 语义，本项目已经做对了，可把它明确为第一类公民。

**设计决策 M2**：新增 `np_run.py knowledge recheck`——扫描 `principles.json` 变更，找出所有 `principles` 引用它的条目，重跑 `_principles_reject` 并列出受影响条目与需要人工复核的 forbid。这是空间组合性的最小闭环。

### 3.3 热替换：promote = HMR，kb-report = 组件治理

- **promote 即热替换**：DRAFT → NP### 的整个过程无需重启任何技能进程，符合 HMR 语义。`index.tsv` 是配置源，`NP###.json` 是实现，`cmd_validate` 保证二者一致 = config reconciliation。
- **缺"下架"治理**：kb-report 已能标出"陈旧 TOP"，但没有对应的 uninstall 路径。Cordis 的组件卸载 + 副作用清理正是这个空位的标准解。

**设计决策 M3**：kb-report 陈旧条目输出可执行的 `uninstall` 建议命令；`uninstall` 走 Cordis 式副作用清理（摘 index、删 doc、标记引用的 prerequisite 关系）。

---

## 4. 一次"知识应用"的 Cordis 运行时语义

以门禁失败场景为例，在 Cordis 内核上表达：

```
[event] check_gates:WRITE_GATE 失败
  → 引擎 Phase A-E 匹配（np_knowledge.engine_match）
    → 命中 NP014 → 注入 HANDOFF 块（组件服务提供方案）
    → 未命中 → 自动 DRAFT-###（挂载暂挂，无副作用）
  → 修复应用后重跑门禁
    → 通过 → 副作用验证（verification_cmd）→ 组件"热"确认
    → 再失败 → 回滚到 .np-state.json 上次 formal 快照（副作用逆）
```

这一整条链 = Cordis 的 component lifecycle（mount → run → effect → withdraw）在论文域的实例化。

---

## 5. 差距清单（按优先级）

| # | 差距 | 对应原语 | 落点 | 优先级 |
|---|---|---|---|---|
| G1 | 无卸载/回滚动作 | 时间组合性 | `cmd_promote --revert` + `uninstall` | 高 |
| G2 | 原则变更不通知引用条目 | 空间组合性 | `knowledge recheck` 命令 | 高 |
| G3 | promote 非事务（doc/index 半写失败） | 时间组合性 | promote 事务化 | 中 |
| G4 | 配方无运行时服务注册 | 空间组合性 | recipe 注册为 Cordis 服务 | 中 |
| G5 | 陈旧条目无降级路径 | 热替换 | kb-report → uninstall 联动 | 低 |

> 这五条差距在论文叙事上正好构成"把时空可组合性范式落地到科研知识运行时"的机制贡献（卖点 A）。
