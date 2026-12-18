# Requirements Checklist: 科研 Agent

**Purpose**: 在技术规划前核对已确认需求的完整性、一致性及可验收性。
**Created**: 2026-09-10
**Feature**: [spec.md](../spec.md)
**Audience**: 项目负责人和实施者；本表检查需求表述。

## Completeness

- [x] CHK001 是否完整保留通用 Agent、科研插件、实验、知识回写、绘图与论文交付目标？ [Completeness, Spec Input, FR-001–FR-012]
- [x] CHK002 是否明确具体研究问题、数据集和资源由每次运行提供？ [Clarity, FR-015]
- [x] CHK003 是否明确创新点审阅与实验计划批准的时机？ [Clarity, FR-014]
- [x] CHK004 是否明确已有本机/服务器资源可直接使用且预算无限？ [Consistency, FR-014, Assumptions]
- [x] CHK005 是否描述运行中补充信息、暂停、终止及修改目标的行为？ [Coverage, FR-017]
- [x] CHK006 是否定义真实进度、异常、日志与产物的可见性？ [Completeness, FR-018]

## Consistency

- [x] CHK007 是否统一 UI、CLI 与科研画布的状态来源和执行责任？ [Consistency, FR-011, SC-005, Constitution II]
- [x] CHK008 是否区分已批准方案内自主迭代与研究方向/方案变更的确认？ [Clarity, FR-014, Quality Requirements]
- [x] CHK009 是否要求会话与证据归属独立，并约定真实来源？ [Consistency, Edge Cases, FR-007, SC-003]
- [x] CHK010 是否对长任务保存进度和恢复执行给出要求？ [Coverage, FR-019, Edge Cases]
- [x] CHK011 是否明确高风险操作确认与已有资源使用授权的关系？ [Clarity, FR-020, Constitution X]
- [x] CHK012 是否明确失败诊断、重复失败切换策略及阻塞反馈？ [Coverage, FR-021]

## Acceptance Quality

- [x] CHK013 是否明确配图可降级的质量标准与逐元素编辑要求？ [Measurability, FR-009, US3, SC-004]
- [x] CHK014 是否明确完整实验、引用、源工程和 PDF 的投稿准备标准？ [Completeness, FR-010, FR-016, Quality Requirements]
- [x] CHK015 是否定义功能完成所需的类型、构建、自动化与真实链路四项门禁？ [Measurability, Quality Requirements, Constitution Quality Gates]
- [x] CHK016 是否为交互响应与状态更新给出测量环境及数值目标？ [Measurability, FR-022, Plan Technical Context]
- [x] CHK017 是否覆盖断连、重连、实际作业状态未知及中断恢复？ [Coverage, FR-018–FR-019, Data Model 状态与阶段]
- [x] CHK018 是否明确整体/局部图、指标、结论和经验与原始证据的关联？ [Traceability, FR-008–FR-010, SC-003–SC-004]
- [x] CHK019 是否将真实服务、模型、模板与训练环境作为运行前可探测条件？ [Dependencies, Assumptions, Plan Technical Context]
- [x] CHK020 是否明确 DSH 对齐、窄屏布局、思考折叠与长文本交互标准？ [Clarity, US4, Quality Requirements, Quickstart 性能与界面]

## Result

26/26 项需求表述及实现契约已覆盖。具体课题在运行时确定；实现完成与真实实验成功按各自门禁验收。

## Contract Consistency

- [x] CHK021 是否区分运行并发版本、意图版本和计划版本？ [Clarity, Data Model ResearchRun, Contracts RPC]
- [x] CHK022 是否定义批准后的自动调度、重复启动及原子持久化语义？ [Consistency, FR-014, Data Model 一致性与恢复, Tasks T003–T010]
- [x] CHK023 是否明确停止后显式恢复和非法控制的状态迁移？ [Coverage, FR-017, Contracts RPC, Tasks T025–T026]
- [x] CHK024 是否明确事件序号作用域、分页和缓冲溢出后的补读起点？ [Measurability, FR-018, Contracts RPC, Tasks T010/T039]
- [x] CHK025 是否定义计划内容查询、通用会话产物归属及高风险审批拒绝路径？ [Completeness, FR-002/FR-020, Contracts RPC/CLI, Tasks T014/T035]
- [x] CHK026 是否统一稿件 submission_ready 结果与运行 completed 状态，并明确 UI 验收依赖？ [Consistency, Data Model 状态与阶段, Tasks T032/T041]
