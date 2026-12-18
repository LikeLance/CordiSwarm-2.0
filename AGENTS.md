# Repository Guidelines (CordiSwarm)

## 用户要求总账（最高优先级，先于本文件全部内容）

本仓库根目录存在 [USER-REQUIREMENTS.md](USER-REQUIREMENTS.md)，它是用户要求的唯一总账：

1. 任何 Agent 开始任何工作前，必须先完整读取该文件，并严格遵守其中全部要求。
2. 用户每提出一项新要求、确认或纠正，必须当轮把要求要点追加进该文件（注明日期），再继续执行；该维护动作属于用户预授权，无需再次询问。
3. 该文件与本文件、宪章或其他文档冲突时，以该文件较新条目为准。

## 人类意图拟合开发契约

CordiSwarm 的开发目标是让 Agent 在连续执行轮次中逐步贴近人类目标。每个重要功能都应把人类意图转成可验收标准，把运行产物转成证据，把证据差距转成下一轮反馈，并把最终拟合状态写入运行摘要与审计链。

统一契约见 [docs/AGENT-INTENT-FIT.md](docs/AGENT-INTENT-FIT.md)。开发 CordiSwarm 时先读取该契约，再读取对应模块文档和代码。

CordiSwarm 是 Cordis 插件内核驱动的科研蜂群智能体系统，同时兼容日常闲聊。本文件定义仓库级工作纪律。

## 执行纪律（最高优先级）：只交付被要求的

以下守则约束所有 Agent 在本仓库的每一次改动，优先级高于本文件其余功能性约定：

1. **最小交付**：只实现用户明确要求的内容。功能所必需的自动化测试属于已授权交付，可随实现新增或更新，优先复用现有测试设施。其他附属物（CLI、CI 步骤、报告、文档联动、接口等）按用户明确要求交付，新增前先确认。

2. **不做「无 X」叙事**：排除是一次性动作，不是交付物的属性。不准出现「剔除了…」「为什么不需要…」「与…的差异」「边界说明」「不能做什么」等解释性字段、章节、注释；交付物只描述「是什么」。

3. **修正贴原文**：用户说「信息被精简 / 不完整」时，把原文要点补回**内容本身**（目标正文、文档正文），而不是给内容外面再加一层结构（schema、子字段、分节、元信息表）。

4. **提交前自查清单（逐项过，全过才能完成）**：
   - 新增物是否属于用户明确要求或功能所必需的自动化测试？
   - 是否有「为什么没有 X / 去掉了 X / 边界是什么」类注释或数据？
   - 是否最小 diff：能否只改一处就满足需求？
   - 是否把「我做了什么、为什么、验证了什么」当成了交付物主题？

## 数据与测试纪律（生产 store 禁污染）

1. **禁止向生产 `runtime/store/` 写入测试会话**。点测、冒烟、Playwright、验收脚本一律使用：
   - 独立临时 `SWARM_STORE_DIR` / `storeDir`（mkdtemp），或
   - 用户明确指定的隔离环境。
   - **绝不**为了“验证功能”往远程/本地生产 store 塞 team、attempt、outcome。

2. **禁止生产路径回填示例数据**。`web/src/test-fixtures.ts` 仅允许单测与离线契约测试引用；运行时 store 在 RPC 失败时必须空态或错误，不得注入 mock。

3. **会话相互独立**：每个 `teamId` 一套对话上下文与实验 seed；禁止把全局 attempts 混进单个会话；禁止按 goal 去重隐藏不同 team。

4. **闲聊与科研分流**：日常对话走 LLM 对话路径，不创建蜂群；含实验/验证/评测等科研语义的目标才 `create_team + dispatch`。不合格科研目标 fail-fast，不跑合成实验。

5. **真实证据**：UI 改动用真实 RPC 回包验收；禁止用截图里的假文案或手写 JSON 冒充接口结果。

6. **功能完成门禁**：每个功能必须通过类型检查、构建、相关自动化测试和真实链路验收，才能标记完成。必要测试可随功能实现新增或更新；验收使用隔离存储。未执行或未通过的门禁保持待验收状态，并如实记录原因。

7. **长任务恢复**：长时间科研任务必须持久化实验进度、日志、产物与恢复检查点。服务重启后核对任务状态及本机或远程作业，从可恢复阶段继续执行，复用有效产物并沿用已确认的研究方向与资源使用规则。相关功能验收必须覆盖中断、重启、持久化数据保留和真实恢复执行。

## UI 与 DSH 对齐

任务运行期间必须持续展示当前阶段、正在执行的操作、真实进度和异常；科研画布节点必须提供对应日志和产物的查看入口。运行信息来自真实后端，并在 UI、CLI 与画布间保持一致。断连或数据过期时明确显示连接状态与最近更新时间，重连后恢复真实状态；验收覆盖这些交互及日志、产物的任务归属。

运行中用户必须能够继续发送消息和补充细节，并可暂停、终止或修改目标。消息归属当前会话、持久化并反馈接收状态；补充信息在后续相关执行前生效。控制指令优先处理，保存可保存的进度与产物，展示实际作业状态。修改目标触发影响评估及重新规划，研究方向和实验计划变更提交用户确认。

1. 设计风格对齐 DeepSeek Harness（DSH）Web UI：侧栏结构、composer、访问模式菜单、模型选择、设置页供应商管理。
2. Composer 控件统一高度与对齐；历史轨迹不伪装成可点赞的聊天流。
3. 会话列表显示 `teamId`；搜索覆盖目标 + 轨迹 + 结论。
4. 兼容 DSH/Cordis 插件生态：新增能力必须优先通过 Cordis 插件接入；UI、CLI 与科研画布共享同一套后端状态和执行入口，业务执行逻辑由共享后端提供，UI 数据只经真实 RPC 获取。规划明确插件接入位置、共享执行入口与状态来源，验收核对同一任务在各入口的执行行为、状态和产物一致性。
5. 前端构建产物部署到 runtime 托管的 `web/dist` 后再验收；本地经 SSH 隧道打开 `http://127.0.0.1:8123` 测试。

## 历史会话固化规则

### 真实数据优先

1. 生产 UI 的会话列表、消息、工具调用、运行产物、模型列表和运行状态只允许来自真实 RPC、真实运行存档或真实模型服务。
2. `web/src/test-fixtures.ts` 只服务测试与离线契约；不得通过生产 store、RPC 失败分支、启动初始化或 UI 默认值把 fixture / mock 写入可见页面。
3. RPC 不可用时显示空态、错误态或未连接状态；不得显示虚构团队、虚构 AUC、虚构模型、伪造成功总结或自动生成的示例会话。
4. 用户要求清空示例会话时，先停止远程 Runtime，再将 `runtime/store/` 移至带时间戳的备份目录，创建空 store；只恢复用户明确指定的配置文件。

### 真实本地 LLM

1. 本机或服务器上已有资源可直接使用，资源预算无上限。模型加载、训练、推理、吞吐测试和压力测试可在本机或服务器执行，按实际可用算力、显存、内存和存储容量调度，并记录资源使用情况。
2. 远程本地模型使用 OpenAI 兼容服务：Runtime 默认 `127.0.0.1:8123`，vLLM / 本地推理服务默认 `127.0.0.1:30000/v1`，供应商为 `local-llm`。
3. 远程模型服务必须通过 `/v1/models` 验证真实模型，通过 `chat/completions` 验证真实响应；模型未连接时 UI 保持未连接状态，不切换到 mock 或伪造摘要。
4. 流式输出中的 `<think>...</think>` 必须进入可收缩的思考区域；正文只展示思考标签之外的内容。

### GitHub 到远程发布

1. 本地完成最小改动后使用 Conventional Commit 提交并推送 GitHub；不把远程 `runtime/store/`、运行报告、实验目录和密钥带入提交。
2. 远程发布顺序固定为：`git fetch origin main` → `git merge --ff-only origin/main` → 安装缺失依赖 → `web/npm run build` → `runtime/npm run build` → 仅重启 CordiSwarm Runtime。
3. 远程已有未提交的运行报告或实验文件时，保留并报告它们；不得用 `reset --hard`、强制覆盖或删除命令处理同步冲突。
4. vLLM / 本地模型服务与 Runtime 分开管理。更新 UI 或 RPC 后保持模型服务运行，只重启读取新 `web/dist` 的 Runtime。
5. 发布验收必须核对：远程 Git HEAD、Runtime `/health`、首页资源 hash、`/v1/models`、RPC `llm.status`，再通过 SSH 隧道打开本地检查地址。

### 会话界面验收

1. 左侧会话列表只展示真实 archive 中的 team；空 store 首屏必须为空，不得出现历史验证目标或示例目标。
2. 思考区域默认收缩，点击后展开；长回答在固定会话区域内部滚动，消息列表、输入框和底部状态栏不能被正文顶出视口。
3. 工具调用、状态、产物、思考和正文保持独立消息类型；历史轨迹不渲染成可点赞的普通回答。
4. 修改会话 UI 后至少点测：新会话、真实目标发送、工具调用、真实模型流式输出、思考折叠、长文本滚动、空存档状态。

## 工作区与代码组织

- 长任务后台执行，对话输入、暂停和状态查看保持可响应，具体性能指标由规划确定并验收。
- 密钥仅由后端管理，UI、日志及产物脱敏；删除原始数据、覆盖重要成果、修改系统配置等高风险操作先展示具体影响并取得用户确认。
- 失败后自动诊断、修复和重试；连续失败时更换策略，确实无法继续时保存现场并说明阻塞原因。
- 修改已批准的强制工程原则须再次取得用户确认，并同步核对规格、计划和任务。

- 写代码前若主 worktree 并发占用，先进入隔离 worktree（`.worktrees/<slug>`，当前已有 benchmark-evidence、spec-kit-init），再改代码。
- 改动集中在既有分层：`runtime/src/swarm|distributed|providers|capabilities|plugins|dsh-compat|benchmark|cli|workspace|shared`，`web/src/stores|components|lib`；不平行造第二套状态。
- 共享入口优先：`runtime/src/shared/json-store.ts`、`runtime/src/shared/ids.ts`、`runtime/src/capabilities/builtins.ts`、`runtime/src/providers/registry.ts`、`runtime/src/swarm/intent-fit.ts`、`runtime/src/swarm/store.ts`、`runtime/src/swarm/agent-session.ts`、`runtime/src/swarm/research-run.ts`、`runtime/src/dsh-compat/`、`runtime/src/benchmark/`、`web/src/stores/workspace.ts`。

## 目录结构

- `runtime/` Node/TS 运行时、RPC、蜂群、分布式、DSH 兼容层（`src/dsh-compat/`）、benchmark（`src/benchmark/`）、CLI（`src/cli/`）、workspace RPC
- `web/` Vue 3 工作台（Vite + Pinia），含 DSH 插件宿主（`src/lib/dsh-host/`）
- `knowledge/` 蜂群群体记忆：graph/、drafts/、doc/、operations/、recipes/
- `scripts/` 确定性 CLI：`np_knowledge.py`、`np_run.py`
- `native/`、`gateway/` 性能与网关实现
- `docs/` 架构、PRD、机制完整性、开发契约与项目结构（`PROJECT-STRUCTURE.md` 为目录权威参照）
- `references/` 按需加载规范
- `specs/` Spec Kit 规格（当前：`001-research-agent-workflow`）
- `benchmarks/` 真实跑分证据与报告
- `output/` 分析、Playwright 与验收产物
- `agent-workbench.design/` 工作台设计稿与设计验证产物
- `.specify/` Spec Kit 宪章、模板与工作流配置

## 命令与校验

```powershell
cd runtime; npm run build; npm test
cd web; npm run build; npm test
git diff --check
# UI 验收（示例，不写生产 store）
# Playwright：独立 storeDir 或仅读 archive；禁止 create_team 刷生产会话
```

远程服务默认：`http://127.0.0.1:8123`（经隧道）。DSH 参考：本机 `dsh web` 带 token 的 URL。

## 编码风格

- Python 助手 snake_case；TS/Vue 与相邻文件风格一致；优先标准库/既有依赖。
- UTF-8 Markdown；目录/文档名小写连字符。
- 不在新仓库提交数据集、密钥、受保护手稿；保留溯源与证据链。
- API Key 不落盘到前端；供应商配置由 runtime `llm-config.json` 持久化。

## 提交约定

Conventional Commits 风格，窄 scope（如 `feat(swarm): ...`、`fix(web): ...`、`docs: ...`）。
知识变更单独提交；框架 PR 与知识 PR 分离。

## 演进纪律

- 本仓库从 Neural_Paper_Skill 迁移核心资产而来；源项目保持不动。
- Cordis 内核/蜂群协调按 docs/SWARM-ARCHITECTURE-v1.md M1-M5 落地，每步可独立验证。
- 论文投稿前必须过 W4 独立审计（P0/P1 清零）与反欺骗审计规则。
- UI 迁移以 DSH 实机按钮点测 + 截图为验收物；设计 token 与交互对齐后再宣称“风格统一”。

## Spec Kit 工作流

Spec Kit skills 统一读取 `.specify/memory/constitution.md`，通过 `.specify/feature.json` 定位当前规格。
`speckit-specify` 与 `speckit-clarify` 将完整目标及确认内容落实到规格正文；具体科研课题作为每次运行输入。
`speckit-plan` 先核对现有代码，再规划最小改动；`speckit-tasks` 按真实文件与依赖拆分任务。
`speckit-checklist` 核对需求质量；`speckit-analyze` 检查规格、计划与任务的一致性。
`speckit-implement` 按确认任务实施，使用隔离存储与真实证据验证。
`speckit-taskstoissues` 在用户要求创建 GitHub issues 时使用；`speckit-agent-context-update` 按需同步当前计划上下文。
各阶段遵循本文件的最小交付纪律；执行某个阶段前确认该阶段属于当前请求。
需要澄清时集中提出剩余问题，优先复用已确认答案。宪章与任务计划经过用户确认后执行对应阶段。
Spec Kit CLI 与项目基础资产当前使用 1.0.6；升级后核对宪章门禁、项目模板、任务 skill 的强制测试规则及准备工作流。`speckit-converge` 用于实施后的剩余工作评估，按用户要求调用。
准备阶段依次完成宪章核对、规格、集中澄清、规划、需求 checklist、任务拆分与只读语义分析。任务与分析结果获明确批准后才进入实现；准备阶段的批准仅覆盖准备工作。已有规格通过 `.specify/feature.json` 定位并原地修订。

<!-- SPECKIT START -->
For additional context about technologies to be used, project structure,
shell commands, and other important information, read the current plan
at specs/001-research-agent-workflow/plan.md
<!-- SPECKIT END -->
