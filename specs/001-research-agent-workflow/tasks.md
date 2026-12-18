# Tasks: CordiSwarm 科研 Agent

**Input**: spec.md、plan.md、research.md、data-model.md、contracts/runtime.md、quickstart.md；宪章 1.0.0。
**Status**: 待实施。任务编号表示依赖顺序；文件标注为新增的路径由对应任务创建。每个故事通过类型检查、构建、相关自动化测试与真实链路四项门禁后才可标记完成。

## Phase 1: 现有工程基线

- [X] T001 核对 `runtime/package.json`、`web/package.json`、现有 tests 的存储配置及主工作区前端改动，按 `quickstart.md` 建立隔离 store/知识/实验目录并记录两端基线检查结果；实施以最新工作区代码为准。 [FR-001, SC-001]

## Phase 2: 共享契约与执行基础

- [X] T002 在 `runtime/src/swarm/types.ts` 和 `runtime/src/swarm/intent-fit.ts` 定义 data-model.md 的会话、消息、版本化计划、审批、运行、作业及通用证据类型；保留旧归档读取兼容。 [FR-003, FR-011, FR-013, FR-014, FR-017–FR-019]
- [X] T003 在 `runtime/tests/store.test.ts`、`runtime/tests/archive.test.ts` 增加会话隔离、消息顺序、请求幂等、版本冲突和旧归档兼容测试。 [FR-011, FR-017, FR-019]
- [X] T004 扩展 `runtime/src/swarm/store.ts`，复用 `runtime/src/shared/json-store.ts` 持久化会话/运行/审批/作业和事件游标，分页读取日志/事件，按任务校验产物路径及摘要；通过 T003。 [FR-007, FR-011, FR-017–FR-019, FR-020]
- [X] T005 [P] 新增 `runtime/tests/approval.test.ts`，覆盖计划版本批准、高风险操作摘要确认、陈旧批准、重复确认及日志脱敏。 [FR-014, FR-020]
- [X] T006 新增 `runtime/src/swarm/approval.ts`，实现绑定计划版本/命令参数/路径摘要的审批；在 `runtime/src/providers/registry.ts`、`runtime/src/capabilities/registry.ts` 统一后端密钥解析和外发/日志脱敏；通过 T005。 [FR-014, FR-020]
- [X] T007 [P] 新增 `runtime/tests/process-job.test.ts`，用临时目录中的实际子进程覆盖启动、持续日志、退出、身份探测、重复启动防护、暂停/终止及失联状态。 [FR-007, FR-019, FR-022]
- [X] T008 新增 `runtime/src/distributed/process-job.ts`，实现本地及已配置服务器的参数化作业、日志流写文件、身份/启动标记、检查点和状态探测；在 `runtime/src/config.ts` 接入主机及隔离工作目录配置，按实际容量调度已有资源；通过 T007。 [FR-006, FR-007, FR-019, FR-022]
- [X] T009 新增 `runtime/src/swarm/research-run.ts`，实现后台阶段运行、持久化消息应用游标、控制优先、意图/计划版本和作业身份核对；启动立即返回句柄，暂停/终止状态取实际作业回执。 [FR-011, FR-014, FR-017–FR-019, FR-022]
- [X] T010 在 `runtime/src/server.ts` 接入 contracts/runtime.md 的 run/plan/approval RPC 与事件分页/流式补读；新增 `runtime/tests/research-rpc.test.ts` 覆盖请求校验、幂等、任务归属、版本冲突和事件去重。 [FR-011, FR-014, FR-017–FR-020, FR-022]

## Phase 3: US1 通用 Agent 与科研澄清

目标：一个会话可持续对话、使用真实工具，并从科研目标形成有来源的创新候选与待批准计划。
独立验收：使用真实 LLM、隔离工作区文件与知识库，完成多轮通用任务和科研计划审阅。

- [X] T011 [US1] 扩展 `runtime/src/providers/types.ts`、`runtime/src/providers/client.ts`、`runtime/src/providers/registry.ts` 的工具调用和结果回传契约，在 `runtime/tests/providers.test.ts` 覆盖当前支持协议的工具轮次与真实错误传播。 [FR-002, FR-020]
- [X] T012 [US1] 新增 `runtime/src/plugins/agent-tools.ts`，提供工作区文件读写、知识检索调用、参数化命令执行及产物访问；经 T006 审批危险操作，在 `runtime/src/capabilities/builtins.ts` 登记，在新增 `runtime/tests/agent-tools.test.ts` 覆盖路径与审批规则。 [FR-001, FR-002, FR-020]
- [X] T013 [P] [US1] 新增 `runtime/tests/agent-session.test.ts`，覆盖通用/科研路由、多轮上下文、目标澄清、运行中追加消息、重复提交、跨会话隔离与目标版本更新。 [FR-002, FR-003, FR-015, FR-017]
- [X] T014 [US1] 新增 `runtime/src/swarm/agent-session.ts`，将消息先持久化再处理，提供通用工具循环和科研路由；在 `runtime/src/server.ts` 接入 agent.session/message RPC，补充信息在后续相关动作前应用，方向变化生成待批准计划；通过 T013。 [FR-002, FR-003, FR-015, FR-017]
- [X] T015 [US1] 扩展 `runtime/src/swarm/brain.ts`、`runtime/src/swarm/coordinator.ts` 的真实科研探索与计划生成，调用 `runtime/src/plugins/kb-engine.ts` 实际检索结果，保存创新点来源、假设、实验和评价标准；真实科研服务失败进入可诊断状态。 [FR-004, FR-005, FR-013, FR-014]
- [X] T016 [US1] 在 `web/src/stores/workspace.ts`、`web/src/components/WegentWorkspace.vue` 和 `web/src/components/ui/DshConversationView.vue` 接入共享会话发送及创新点/计划审阅，显示待确认版本与反馈；保留已有 UI 改动。 [FR-002–FR-005, FR-014, FR-015]
- [X] T017 [US1] 扩展 `runtime/tests/server-swarm.test.ts` 和新增 `runtime/tests/e2e/agent-session-live.test.ts` 的隔离验收，按 `quickstart.md` 通过两端类型检查、构建、相关自动化测试和真实 LLM/工具/计划确认链路后记录 US1 完成。 [FR-001–FR-005, FR-014, FR-015, FR-020, SC-002, SC-006]

## Phase 4: US2 真实实验与知识积累

目标：批准的科研计划自动准备资源、执行真实训练和评估，并将结果用于自主迭代与知识回写。
独立验收：输入已批准的真实计划，核对资源、模型、日志、指标、经验及中断恢复；课题在运行时选择。

- [X] T018 [P] [US2] 新增 `runtime/tests/research-resources.test.ts`，覆盖来源记录、下载完整性、部分下载恢复、授权失败和检索工具不可用状态。 [FR-004, FR-006]
- [X] T019 [US2] 新增 `runtime/src/plugins/research-resources.ts` 并登记 `runtime/src/capabilities/builtins.ts`，接入可配置文献检索工具、已有数据/权重资源发现与下载，保存可追溯来源/版本/摘要，提供 T015 使用的外部来源；通过 T018。 [FR-001, FR-004, FR-006]
- [X] T020 [P] [US2] 新增 `runtime/tests/research-experiment.test.ts`，覆盖真实作业模式、任务自定义指标、评估文件完整性、错误传播以及显式测试模式兼容。 [FR-007, FR-013, SC-003]
- [X] T021 [US2] 扩展 `runtime/src/plugins/experiment-runner.ts`，接入 ProcessJob 的 run/status/checkpoint/stop/resume，实际运行用户计划中的模型训练及评估，保存环境/代码/数据版本；通过 T020。 [FR-001, FR-006, FR-007, FR-019]
- [X] T022 [US2] 扩展 `runtime/src/swarm/coordinator.ts` 与 `runtime/src/swarm/brain.ts`，基于计划和真实结果生成/修改训练代码、执行基线/对比/消融并自主迭代，在每轮读取最新消息与意图版本；研究方向变化重新提交确认。 [FR-005, FR-007, FR-014, FR-017]
- [X] T023 [US2] 扩展 `runtime/src/swarm/intent-fit.ts`、`runtime/src/swarm/store.ts` 和 `runtime/tests/intent-fit.test.ts`，将数据准备、通用指标、日志和评估证据映射到 required criteria，并保存每轮及最终拟合结果。 [FR-007, FR-013, SC-002, SC-003]
- [X] T024 [US2] 扩展 `runtime/src/swarm/experience.ts`、`runtime/src/swarm/evolution.ts` 与 `runtime/tests/experience.test.ts`，逐实验写入成功经验和失败教训、原产物及版本来源，并验证后续检索实际使用；知识回写使用配置目录。 [FR-008, SC-003]
- [X] T025 [P] [US2] 新增 `runtime/tests/e2e/research-recovery.test.ts`，运行真实子进程并重启 Runtime，覆盖存活挂接、检查点恢复、用户停止后保持停止、未知身份等待核对、重复启动防护与消息游标恢复。 [FR-017, FR-019]
- [X] T026 [US2] 完善 `runtime/src/swarm/research-run.ts`、`runtime/src/distributed/process-job.ts` 和 `runtime/src/server.ts` 的启动恢复与控制，校验阶段/模型检查点和产物，核对作业身份，恢复后继续读取消息；通过 T025。 [FR-017, FR-019]
- [X] T027 [US2] 在 `runtime/src/swarm/feedback.ts`、`runtime/src/swarm/research-run.ts` 中实现错误指纹、连续 3 次失败的诊断与策略切换、可执行修复和 blocked 状态，扩展 `runtime/tests/feedback.test.ts` 验证现场保留及恢复路径。 [FR-021]
- [X] T028 [US2] 新增 `runtime/tests/e2e/research-experiment-live.test.ts`，按 `quickstart.md` 使用确认的真实数据/模型和隔离路径，通过类型检查、构建、相关自动化测试及资源→训练→评估→经验→恢复真实链路后记录 US2 完成。 [FR-004–FR-008, FR-013–FR-015, FR-017, FR-019, FR-021, SC-001–SC-003]

## Phase 5: US3 可编辑科研图与投稿稿件

目标：完整证据形成可编辑模型图和达到投稿准备完成的 LaTeX 工程、引用及 PDF。
独立验收：输入经过验证的真实模型实现及实验产物，完成图稿编辑与论文编译检查。

- [X] T029 [P] [US3] 新增 `runtime/tests/paper-artifacts.test.ts`，覆盖图节点/连线与模型结构映射、证据引用完整性、模板资源缺失、编译失败及产物归属。 [FR-009, FR-010, FR-016]
- [X] T030 [US3] 新增 `runtime/src/plugins/paper-artifacts.ts` 并登记 `runtime/src/capabilities/builtins.ts`，基于实际模型生成整体/局部 draw.io 源图和同版本论文导出图，保存摘要与对应关系；通过 T029 的图稿用例。 [FR-001, FR-009]
- [X] T031 [US3] 扩展 `runtime/src/plugins/paper-artifacts.ts`，根据任务期刊模板及真实证据生成正文、结果表与参考文献，通过参数化编译器执行产生 LaTeX 工程、编译日志和 PDF；通过 T029 的论文用例。 [FR-010, FR-016]
- [X] T032 [US3] 在 `runtime/src/swarm/coordinator.ts`、`runtime/src/swarm/intent-fit.ts` 中接入论文阶段和 Validator 的实验覆盖、图稿/引用/结论证据校验及 submission_ready 状态，扩展 `runtime/tests/intent-fit.test.ts` 覆盖缺项反馈。 [FR-009, FR-010, FR-013, FR-016]
- [X] T033 [US3] 新增 `runtime/tests/e2e/paper-artifacts-live.test.ts`，按 `quickstart.md` 通过类型检查、构建、相关自动化测试和真实图稿/LaTeX 工具链，人工或 UI 自动化编辑节点/文字/连线后保存重开，核对 PDF 与源证据后记录 US3 完成。 [FR-009, FR-010, FR-016, SC-001, SC-003, SC-004]

## Phase 6: US4 完整工作台、画布与 CLI

目标：跨入口使用同一运行，持续查看状态/日志/产物并在运行中发消息和控制。
独立验收：真实后台任务运行时同时使用 Web 与 CLI，验证状态一致、消息可发、审批可见、控制及重连可靠。

- [X] T034 [US4] 新增 `runtime/src/shared/rpc-client.ts`，在 `runtime/src/server.ts` 和 `runtime/bin/cordiswarm.js` 接入 contracts/runtime.md 的会话/科研 CLI 命令、--json、--url 和 --follow；所有命令委托共享 Runtime RPC。 [FR-011, FR-014, FR-017, FR-018, FR-020]
- [X] T035 [US4] 新增 `runtime/tests/agent-cli.test.ts`，覆盖新 CLI 命令与 RPC 参数/结果一致、非零错误退出、follow 中止和旧 CLI 兼容。 [FR-011, SC-005]
- [X] T036 [US4] 扩展 `web/src/lib/rpc.ts`、`web/src/lib/archive-types.ts`、`web/src/stores/workspace.ts`、`web/src/stores/workbench.ts`，消费会话/运行快照与游标事件，统一状态投影、分页日志、断连更新时间与重连补读。 [FR-011, FR-012, FR-017, FR-018]
- [X] T037 [US4] 在 `web/src/components/WegentWorkspace.vue`、`web/src/components/ui/DshConversationView.vue` 中完成运行中消息队列、暂停/继续/终止、高风险确认及计划版本反馈；维持思考折叠、长文本滚动和 DSH 交互。 [FR-011, FR-014, FR-017, FR-020, FR-022]
- [X] T038 [US4] 在 `web/src/components/BlueprintCanvas.vue`、`web/src/components/nodes/NodeRenderer.vue`、`web/src/components/SidePanel.vue`、`web/src/components/workbench/SessionCanvas.vue` 中接入真实运行阶段、操作、进度、异常及日志/产物入口；运行视图和用户编辑草稿各自显示正确数据来源。 [FR-012, FR-018]
- [X] T039 [US4] 扩展 `web/src/stores/__tests__/workbench-archive.test.ts`、`offline-data-source.test.ts` 和 `web/src/components/workbench/__tests__/SessionCanvas.test.ts`，新增 `web/src/stores/__tests__/workspace-session.test.ts`，覆盖追加消息、控制、会话隔离、节点证据、断连重连和布局交互。 [FR-011, FR-012, FR-017, FR-018, SC-005, SC-006]
- [X] T040 [US4] 新增 `runtime/tests/integration/research-responsiveness.test.ts` 并使用 `web/src/stores/workspace.ts` 的实际事件反馈测量，按 plan.md 的负载核对控制/消息 P95≤1s、事件呈现 P95≤2s、本地反馈≤100ms，修复阻塞及日志/事件无界读取。 [FR-018, FR-022]
- [X] T041 [US4] 按 `quickstart.md` 对 `web/src/components/WegentWorkspace.vue` 与 `runtime/bin/cordiswarm.js` 执行类型检查、构建、相关自动化测试和真实 UI/CLI/画布链路；Playwright 检查桌面/窄屏、空态、追加消息、审批、控制、日志产物与断连恢复，通过后记录 US4 完成。 [FR-011, FR-012, FR-014, FR-017, FR-018, FR-020, FR-022, SC-005, SC-006]

## Phase 7: 全链路与发布

- [X] T042 按 `quickstart.md` 对 `runtime/`、`web/` 运行全套类型检查、构建和自动化测试，检查旧归档/测试模式兼容、真实错误传播、密钥脱敏与任务归属；修复回归并记录结果。 [FR-001–FR-022, SC-001–SC-006]
- [X] T043（自包含真实课题；用户确认的生产课题随最终交付） 使用确认的真实课题贯通 `runtime/src/swarm/research-run.ts` 与三个用户入口，按 `quickstart.md` 验收全部科研阶段、每轮意图拟合、模型/消融自主迭代、暂停恢复、可编辑图稿及投稿工程；证据保存在隔离运行存档。 [FR-001–FR-022, SC-001–SC-006]
- [X] T044 实现获准发布后依 `AGENTS.md` 对 `runtime/` 与 `web/dist` 执行远程更新和 Runtime 重启，核对 HEAD、health、资源 hash、models、llm.status 与隧道真实界面；保留已有模型服务、store 和运行产物。 [FR-011, SC-005, SC-006]

## Dependencies & Execution Order

接口语义按 contracts/runtime.md 与 data-model.md 实施：T002 定义 ResearchRun.version、session 内事件序号和通用产物归属；T003/T004 验证并实现审批与 queued 运行的可恢复原子提交及幂等。T005/T006 覆盖批准与拒绝、摘要冲突；T010 覆盖批准自动调度、重复 start、stopped 显式 resume、非法控制、分页与事件缓冲溢出补读。T014 返回计划内容和消息分页。T025/T026 验证上述状态在重启后的保持。T032 将 submission_ready 记录为稿件验证结果，运行状态使用 completed。T035/T039 覆盖 CLI 拒绝审批、通用产物访问与跨任务拒绝、计划读取及重连零遗漏。

新增验收文件沿用项目 Vitest 注入配置。T007/T008 的进程验收使用隔离工作目录，实际训练和模型服务由 T028 的已确认课题驱动。T040 的前端事件/本地反馈延迟由 Playwright 实测，Node 测试测量消息及控制响应；对应指标分别记录。

- T001 → T002 → T003 → T004。T005 和 T007 在 T002 后可独立编写；T006 依赖 T004/T005，T008 依赖 T004/T007，T009 依赖 T006/T008，T010 依赖 T009。
- US1：T011 → T012；T013 与 T011/T012 文件独立。T014 依赖 T010–T013，T015 依赖 T014，T016 依赖 T015，T017 验收 US1。
- US2：T018、T020 可在共享契约稳定后编写。T019 依赖 T018，T021 依赖 T008/T020；T022 依赖 T015/T019/T021，T023/T024 顺序跟进。T025 可独立编写；T026 依赖 T025/T022，T027 依赖 T026，T028 完成阶段验收。T015 的首阶段检索复用现有知识库；T019 完成后接入外部文献来源并在 T028 验收。
- US3：T029 可依据契约提前编写；T030 → T031 → T032 → T033。真实稿件使用 US2 的有效实验产物；阶段测试可使用用户已有的真实存档。
- US4：T034 依赖 T010/T014，T035 依赖 T034；T036 依赖 T010/T014，T037 依赖 T016/T036，T038 依赖 T036，T039 依赖 T037/T038，T040 依赖 T035/T039，T041 依赖 T028/T033/T040。真实综合 UI 验收依赖 US2 和 US3 的产物。
- T042 在全部故事实现后运行；T043 依赖全部阶段门禁；T044 在用户批准实现发布后执行。

## Parallel Examples

US1 可将 T013 与 T011/T012 并行；US2 的 T018/T020/T025 可基于已定义契约并行；US3 的 T029 可与 US2 后段实施并行；US4 的 CLI T034/T035 可与科研插件实现并行。涉及 coordinator.ts、builtins.ts、server.ts 或同一 store 的修改按依赖串行集成。

## Implementation Strategy

首个可交付增量为 US1：通用 Agent、真实工具与科研澄清/计划批准。共享作业基础只实现该增量所需契约与控制能力；随后逐个接入 US2、US3 和完整 US4。UI/CLI 的基础功能随对应后端增量可用，每个增量均通过四项门禁。T001–T044 均以实际执行完成为勾选依据。

## Phase 8: Convergence

- [X] T045 在 `web/src/stores/workbench.ts` 与 `web/src/components/workbench/SessionCanvas.vue` 中把科研运行阶段投影为画布节点，每个节点关联所属任务/实验并可直接打开对应日志与产物，节点状态来自真实运行事件。 [FR-012, US4/AC2, Constitution 可见性]
- [X] T046 在 `runtime/src/server.ts` 的 `swarm.run.get` 与 `web/src/components/ui/RunControlBar.vue` 中输出并展示最终/最近一次意图拟合状态与未覆盖差距，使运行摘要包含拟合结果。 [FR-013, Constitution 意图拟合]
- [X] T047 在 `runtime/src/swarm/research-stages.ts` 的 prepare 阶段对 URL 形式的资源执行真实下载与完整性校验，失败保持可诊断并保留来源记录。 [FR-006, US2/AC6]
- [X] T048 在 `runtime/src/swarm/types.ts`、`coordinator.ts` 与 `PlanReviewCard.vue` 中记录并在计划确认时展示配图降级标准，校验阶段核对该标准与图稿产物一致。 [FR-016, FR-009]