# Implementation Plan: CordiSwarm 科研 Agent

**Branch**: `codex/spec-kit-init` | **Date**: 2026-09-10 | **Spec**: [spec.md](spec.md)

**Status**: Proposed implementation plan；宪章 1.0.0 已批准，实施任务待用户审阅。

## Summary

在既有 Cordis、蜂群、知识、供应商、Web 与 CLI 上实现完整科研工作流。先建立后台会话/运行控制与真实证据契约，再打通创新点审阅、计划确认、真实资源与实验、经验回写、可编辑图稿及投稿稿件，最后统一工作台、CLI 和科研画布的运行交互。

代码基线与逐项证据见 [research.md](research.md)，数据与状态见 [data-model.md](data-model.md)，目标 RPC、CLI 和插件接口见 [contracts/runtime.md](contracts/runtime.md)。代码读取覆盖主工作区五个正在修改的前端文件，实施前重新读取并保留其用户改动。

## Technical Context

**Language/Version**: Node.js 22+、TypeScript（runtime ^5.9.3，web ~6.0.2），Python 3.11+ 知识工具；具体训练环境由运行计划确定。

**Primary Dependencies**: 已有 @cordisjs/core ^4.0.0-beta.5、Vue ^3.5.41、Pinia ^4.0.3、Vue Flow ^1.48.2、Vite ^8.2.2、Vitest ^2.1.9；安装依据锁文件。

**Storage**: 扩展 SwarmStore 的原子 JSON 与 JSONL，记录会话、消息、运行、版本化审批、作业、检查点和产物清单；日志流与大产物存文件，快照返回元数据及分页引用。

**Testing**: 两端类型检查和构建、相关 Vitest、真实服务链路与 Playwright UI 验收；全部点测使用临时 store 和隔离实验/知识路径。

**Target Platform**: 现有 Windows 开发机与用户已有服务器，模型加载/训练/推理均可使用已有资源；主机/依赖通过运行前能力探测确认。

**Project Type**: Cordis 插件 Runtime + Web 工作台 + 同源 RPC + CLI。

**Performance Goals**: 1 个真实长作业、2 个会话、100 个控制/查询请求下，消息/控制持久化确认 P95 ≤ 1 秒，后端事件到界面 P95 ≤ 2 秒，本地输入/暂停反馈 ≤ 100 毫秒；记录测量机配置和网络条件。实际进程停止时间单独展示。

**Constraints**: 真实证据、会话隔离、方向/计划确认、已有资源预算无限、危险操作确认、密钥脱敏、重启恢复、用户随时追加消息、必要测试已授权、保留现有改动。

**Scale/Scope**: 单用户工作台可管理多个独立会话，单 Runtime 拥有调度写权限，本机与已配置服务器执行作业。科研问题、数据集、模型、模板与指标作为每次任务输入。

## Constitution Check

| 原则 | 设计与验收落点 |
|---|---|
| I 意图拟合 | HumanIntent 版本、标准证据映射、每轮与最终快照；US1/US2/US3 的契约与端到端验收。 |
| II 插件及统一后端 | 三个新增插件及真实 runner 扩展统一登记 builtins；UI/CLI 只委托 agent-session/research-run。 |
| III 审阅与自动执行 | 创新点呈现、计划版本审批；已有资源预算 unlimited；同方向模型/消融迭代自动执行。 |
| IV 证据与隔离 | team/session/run 归属、source/artifact 摘要与路径校验、隔离 store/知识目录、真实服务错误。 |
| V 稿件与图稿 | 验证完整实验、证据引用、可编辑整体/局部图、LaTeX 编译及 PDF。 |
| VI 中断恢复 | 作业身份探测、持久化检查点、重复启动防护；真实长作业中断/重启验收。 |
| VII 用户控制 | 持久化消息队列、控制优先、意图版本与重规划；运行中消息和暂停/终止验收。 |
| VIII 可见性 | 事件游标、进度/异常、节点日志产物、断连/重连与跨入口一致性。 |
| IX 响应 | 后台作业与有界读取；按 Technical Context 数值门禁测量。 |
| X 凭据与危险操作 | 后端密钥引用、统一脱敏、高风险命令及路径摘要审批、日志产物访问校验。 |
| XI 失败处理 | 相同步骤错误指纹连续 3 次触发策略切换；不可执行时保存现场并反馈 blocked。 |
| 完成门禁 | 每个用户故事的最终任务明确类型检查、构建、相关测试和真实链路；证据齐全后勾选完成。 |
| 治理 | 强制原则变更再次提交用户确认；每轮检查规格、计划、任务一致性。 |

规划前后静态核对结果：本方案覆盖宪章各项强制要求。上述功能门禁由实现阶段执行并记录实际结果。

## Project Structure

### Documentation

`specs/001-research-agent-workflow/` 保存 spec.md、plan.md、research.md、data-model.md、contracts/runtime.md、quickstart.md、tasks.md 和 checklists/requirements.md。

### Source Code

| 所属层 | 复用路径 | 计划新增路径与责任 |
|---|---|---|
| 会话/编排 | runtime/src/swarm/types.ts、store.ts、coordinator.ts、brain.ts、intent-fit.ts、feedback.ts、experience.ts | runtime/src/swarm/agent-session.ts（多轮对话与消息应用）；research-run.ts（后台状态/版本/控制/恢复）；approval.ts（计划/高风险审批）。 |
| 能力 | runtime/src/capabilities/builtins.ts、types.ts、registry.ts；runtime/src/plugins/experiment-runner.ts、kb-engine.ts | runtime/src/plugins/agent-tools.ts（工作区与命令）；research-resources.ts（来源检索/资源准备）；paper-artifacts.ts（图稿与论文）。 |
| 作业 | runtime/src/bridge.ts、config.ts、shared/json-store.ts、shared/ids.ts | runtime/src/distributed/process-job.ts（本地/服务器作业身份、日志、状态与恢复）。 |
| 接口 | runtime/src/server.ts、runtime/bin/cordiswarm.js、providers/types.ts、providers/client.ts、providers/registry.ts | runtime/src/shared/rpc-client.ts（CLI 到 Runtime 的参数化调用与事件订阅）。 |
| Web | web/src/stores/workspace.ts、workbench.ts、llm.ts；web/src/lib/rpc.ts、archive-types.ts；components/WegentWorkspace.vue、ui/DshConversationView.vue、BlueprintCanvas.vue、nodes/NodeRenderer.vue、SidePanel.vue、workbench/SessionCanvas.vue | 复用现有组件及 store，运行图从统一后端投影，草稿图仍是用户编辑数据。 |
| 校验 | runtime/tests/、web/src/stores/__tests__/、web/src/components/workbench/__tests__/ | 任务清单中明确新增契约、真实进程及产物测试；复用已有测试工具。 |

## Execution Design

### 会话与后台运行

agent-session 持有通用会话和工具轮次，科研目标经澄清形成 HumanIntent 与研究计划。计划审批后 research-run 启动后台阶段执行。现有 coordinator 提供角色、经验与意图证据协作，真实执行模式按 ResearchPlan 工作。所有消息先持久化并返回确认，用户可在运行中继续发送；普通补充依序应用，控制动作优先。

对当前运行的目标更新增加 intentVersion。已提交的计划审批绑定 planVersion；模型细节/消融迭代沿用已有批准范围，方向或方案变化产生新的待确认版本。运行结果携带意图与计划版本，当前完成判断只使用适用证据。

ResearchRun.version 是控制并发版本，独立于意图与计划版本。批准计划时原子保存审批与 queued 运行，随后自动调度；手动 start 复用同一 planVersion 的运行。暂停、停止、恢复和重复请求遵循 contracts/runtime.md 的迁移规则；stopped 仅由用户显式 resume 恢复。会话查询返回计划内容、审批及有界消息页，通用工具产物以 sessionId 归属，科研产物再关联 team/run。

### 真实实验与恢复

process-job 管理参数化可执行命令、工作目录、主机身份、进程句柄、持久化日志与训练检查点。真实实验 runner 通过该适配器执行。先登记启动意图与幂等键，再提交作业；重启时先探测同一作业，重连日志并校验产物摘要，然后决定挂接或从检查点恢复。

暂停有 checkpointing/pausing 过渡，终止有 stopping 过渡，均以实际作业回执确定终态；暂停不支持框架内检查点时保存阶段状态，在最近有效步骤边界恢复。用户停止后保持停止；Runtime 重启继续恢复未被用户停止的活动任务。

资源准备保存数据/权重来源、版本、完整性、工作区路径。调度按实际可用硬件容量排队，预算表示 unlimited。重复错误触发不同修复策略；方向变化走计划确认，缺权限/缺依赖等无法自动处理的状态向用户报告。

### 科研成果

Explorer 调用实际知识与文献检索，候选创新点绑定来源。实验计划规定基线、对比、消融和评价；具体训练代码由 Agent 在工作区生成或修改并执行，实际指标通过结果适配器采集。每轮经验记录保留配置、结果和错误证据。

paper-artifacts 根据实际模型结构描述生成可编辑 draw.io 文件及导出图，从证据生成 LaTeX 章节、结果表和参考文献，调用已有编译器。Validator 校验引用来源、实验覆盖、图与模型一致性、可编辑性、LaTeX 编译与 PDF 完整性，通过后标记 submission_ready 并交用户最终审阅。

### UI、CLI 与安全

所有发送入口委托 agent-session。composer 的消息发送状态与运行状态拆分；画布显示当前阶段、操作、进度、异常，并打开任务归属的日志和产物。事件按游标去重和补读；断连显示最后更新时间，分页加载长日志及事件。界面沿用现有 DSH token、控件及布局。

事件序号在 session 内单调递增，run 订阅按同一水位过滤。订阅缓冲上限 500 条，溢出后的补读起点是客户端最后已应用游标，最新水位只作提示。消息默认 100 条/页、最大 500；产物文本默认 64 KiB/页、最大 1 MiB。产物读取核对 session、主机和工作区 realpath，包含符号链接校验。

CLI 新命令通过共享 rpc-client 与 Runtime 交互，状态、审批、控制、事件跟随及产物结构与 Web 相同。高风险操作必须有绑定具体命令/路径/版本的 Approval；工具与子进程参数通过服务校验，密钥仅从后端解析，所有持久化与外发内容脱敏。监听沿用回环地址/SSH 隧道，实际目标主机与工作区由运行配置给定。

## Delivery Sequence

1. 共享数据、审批与后台运行基础。
2. US1：通用 Agent、真实工具、科研澄清及创新点/计划审阅。
3. US2：资源准备、真实训练、证据评估、自主迭代、知识回写与恢复。
4. US3：可编辑图稿与投稿准备完成的论文工程。
5. US4：完整工作台、运行画布与 CLI 跨入口控制；UI/CLI 基础消费可在共享契约稳定后提前并行。
6. 全链路验收及部署检查。

## Validation

逐故事执行 [quickstart.md](quickstart.md) 的四项门禁。类型检查、构建和自动化测试的结果分别记录，真实链路使用届时可用服务及用户确认的任务。资源缺失时保持待验收。规格中的科研完成标准与软件功能完成门禁分别核对。
