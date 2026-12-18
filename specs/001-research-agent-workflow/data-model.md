# Data Model: 会话、科研运行与证据

以下为待实现契约。扩展 `runtime/src/swarm/types.ts`、`intent-fit.ts` 与 `store.ts`；已有团队、任务、经验和存档标识继续使用。

## 实体与关系

| 实体 | 关键字段 | 约束与关系 |
|---|---|---|
| Session | id, mode: general/research, teamId?, title, createdAt, updatedAt | 通用会话独立存在；科研启动后关联一个 teamId；跨入口按 sessionId 查询。 |
| SessionMessage | id, sessionId, sequence, kind, content, receivedAt, appliedIntentVersion?, clientRequestId | kind 区分 user/assistant/reasoning/tool/status/product；请求幂等；sequence 在会话内单调递增。 |
| HumanIntent | 既有 objective/criteria/constraints/evidenceRequirements，加 version | 版本按用户目标变化递增；每个 required criterion 对应可解析 evidenceKey。 |
| ResearchPlan | id, teamId, version, intentVersion, hypotheses, experiments, resourceAssignments, templateRef, evidenceCriteria | 每个实验明确数据、模型、代码、评价与对比/消融目的；具体课题在运行时填充。 |
| Approval | id, teamId/sessionId, kind: plan/destructive, subjectVersion, actionDigest, status, decidedAt | 用户审阅创新点；plan 审批绑定方向与计划版本。高风险授权绑定具体命令、参数、路径和目标版本；请求变化须重新确认。 |
| ResearchRun | id, teamId, sessionId, planId, planVersion, intentVersion, version, status, stage, lastAppliedMessageSequence, checkpointRef, updatedAt | version 从 1 开始，每次持久化状态/控制变更递增，expectedVersion 必须匹配；同一 team 的活动执行由唯一服务持有，保存旧版本证据。 |
| ProcessJob | id, runId, experimentId, hostId, workspacePath, executable, args, processIdentity, status, checkpointRef, logRefs, startedAt, heartbeatAt | 身份包含启动标记以应对 PID 复用；恢复核对身份/状态；一个幂等启动键对应一个实际作业。 |
| ResearchArtifact | id, sessionId, hostId, workspacePath, teamId?, runId?, experimentId?, kind, relativePath, hash, sourceRef, intentVersion?, planVersion?, createdAt | 通用工具产物归属 session；科研产物附加 team/run/版本；路径及符号链接在所属主机工作区内解析，产物来源及摘要可验证。 |
| MetricEvidence | artifactId, metricName, value, unit?, split, datasetRef, evaluationCommand, seed?, sampleCount? | 指标名称由课题定义；值来自实际评估文件；实验指标的单位和数据划分一起保存。 |
| SourceReference | id, type: knowledge/literature/dataset/weights/template, title, locator, version?, hash?, retrievedAt, accessStatus | 检索结果保存可用来源；引用与资源来源均可追溯。 |
| RunEvent | id, sessionId, teamId?, runId?, sequence, type, payload, createdAt | sequence 在 session 内单调递增，独立于消息序号；持久化后发布，run 查询按此序号过滤；payload 脱敏。 |
| Experience | 既有字段，加 artifactRefs?, intentVersion?, planVersion? | 成功与失败均关联真实实验/结果；旧经验读入保持兼容。 |

## 状态与阶段

ResearchRun.status：`draft → awaiting_approval → queued → running → completed`。运行中可进入 `pausing → paused`、`stopping → stopped`、`recovering`、`blocked` 或 `failed`。继续执行由控制命令使 paused/blocked 进入 queued，重启时的活动运行先进入 recovering；终止的运行保持停止直到用户明确要求继续。

用户显式 resume 可使 stopped 进入 queued，并保留 checkpoint；plan approval 的版本记录与 queued 运行登记原子完成，一个已批准 planVersion 对应唯一 run。重复 start 返回此 run；completed/failed 需新的计划版本才能形成新运行。submission_ready 是论文产物的交付验证结果，ResearchRun.status 使用 completed、stage 使用 deliver，并在完成前校验全部 required criteria。

ResearchRun.stage：`clarify / explore / plan / prepare / experiment / evaluate / learn / figures / write / validate / deliver`。evaluate 可回到 experiment；失败诊断可调整当前步骤。方向或方案变更回到 awaiting_approval；已批准方案内的模型修正和补充消融正常推进。

ProcessJob.status：`queued / running / checkpointing / paused / stopping / stopped / succeeded / failed / unknown`。控制请求确认和进程实际停止分别记录；探测结果不明确时保留 unknown 并等待核对。

## 一致性与恢复

- 消息在返回 accepted 前持久化；单个运行按消息 sequence 应用，补充细节在后续相关步骤执行前生效。控制命令优先于普通消息。
- clientRequestId 去重记录、审批、运行版本和待调度标记以一个可恢复的提交记录发布；按 method/sessionId 约束请求键，冲突参数拒绝。恢复时先重放完整提交，再投递后台调度，防止审批已成功但运行丢失或重复启动。
- 目标版本变化后标记当前作业与产物的适用版本，验证器只用适用于当前计划的证据判断完成。仍适用的已完成产物可复用。
- 启动作业前写入启动意图与幂等键；重启后查询主机作业身份及实际产物，确定恢复、挂接或重新启动的动作。
- 检查点包含阶段、计划/意图版本、已应用消息游标、作业引用与产物摘要；训练框架支持时保存模型/优化器/训练步。否则在步骤边界恢复，并明确保存的恢复粒度。
- 旧 TeamStatus、TaskStatus、固定 AUC 产物按原版本读取；新 schemaVersion 下科研运行和通用指标供新 UI/CLI 使用。迁移测试覆盖旧归档，写入扩展记录采用既有原子写与状态锁。
- 资源预算表示为 unlimited，实际硬件占用决定排队和调度；密钥通过后端引用解析，状态记录中仅出现 keyRef/已配置状态。
