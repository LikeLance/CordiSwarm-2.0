# Runtime Contracts: 科研 Agent

以下为规划的目标接口，待对应任务实现。共享服务位于 `runtime/src/swarm/agent-session.ts` 和 `research-run.ts`，由现有 `server.ts` 暴露，CLI 调用同一 Runtime。

## RPC

沿用 `POST /rpc`：请求 `{method, params}`，成功 `{ok:true,result}`，失败 `{ok:false,error}`。新调用失败时增加可选 code: `INVALID_INPUT / VERSION_CONFLICT / APPROVAL_REQUIRED / RESOURCE_UNAVAILABLE / NOT_FOUND / ACCESS_DENIED`，保持 error 字符串兼容。

| 方法 | 输入 | 返回与行为 |
|---|---|---|
| agent.session.create | title?, workspaceId?, presetId?, clientRequestId | session；会话归属运行时注册的工作区（workspace.list），按 agent 预设组装提示词与工具，首次追加消息时按工作区发布会话日志。 |
| agent.preset.list | 无 | presets（id、name、description、tools、capabilities、accessMode、research、isDefault）与 default；预设为 minimal / standard / ptc / cordis。 |
| agent.message.send | sessionId, text, clientRequestId | messageId, sequence, acceptedAt；消息先落盘，再由后台处理。目标为科研且条件明确后关联 team。 |
| agent.session.get | sessionId, afterMessageSequence?, limit? | 当前计划内容及版本、messages、teamId、最新 run、审批、产物引用、lastSequence、nextMessageSequence、hasMore；消息按游标升序分页，limit 默认 100、最大 500；lastSequence 是会话事件高水位。 |
| agent.session.list | workspacePath?, query?, limit?, offset? | sessions、total、workspaces；会话按工作区分组，摘要来自会话日志（标题、工作区、更新时间、字节数、最后一条消息），updatedAt 倒序，limit 默认 50、最大 200。 |
| swarm.plan.review | teamId, planId, version, decision: approve/revise, feedback?, clientRequestId | approval、runId、runVersion；approve 在同一持久化事务中批准版本并登记 queued 运行，由后台自动开始资源准备。revise 保存反馈并返回 awaiting_approval。 |
| swarm.run.start | teamId, planId, planVersion, clientRequestId | 返回该已批准 planVersion 对应的唯一 runId、status、version。与批准时使用同一个幂等调度入口；重复调用返回现有运行，stopped/failed/completed 保持原状态。继续停止的任务通过显式 resume。 |
| swarm.run.get | runId | status、stage、activeOperation、progress、error、jobRefs、artifactRefs、version、updatedAt。 |
| swarm.run.control | runId, action: pause/resume/stop, expectedVersion, clientRequestId | acceptedAt、version、请求状态；实际 job 状态通过事件返回。 |
| agent.approval.resolve | sessionId, approvalId, actionDigest, decision: approve/reject, clientRequestId | 高风险操作的准确确认结果；digest 不匹配返回 VERSION_CONFLICT，reject 保存拒绝结果并使待执行动作进入 blocked。 |
| swarm.run.events | runId 或 sessionId（二者恰好一个）, afterSequence?, limit? | events、nextSequence、hasMore；limit 默认 100，最大 500。sequence 在所属 session 内单调递增，run 查询筛选该 run 事件；nextSequence 是本次已扫描的会话事件水位。 |
| swarm.artifact.read | sessionId, artifactId, offset?, limit? | 元数据及有界内容/服务下载引用；核对归属和解析后路径。 |
| swarm.canvas.snapshot | teamId? | 画布快照由 canvas 插件从运行存档读出：团队、角色任务节点（标题、状态、结果、验证轮次、产物引用）、运行、产物与行动记录；未指定 teamId 时取最近更新的团队。 |
| cluster.* | 各操作参数不变 | 由 cluster 插件持有集群运行时，RPC 与 CLI 经服务 cluster.runtime.<op> 调用同一实例；capability.list 中可见 canvas 与 cluster。 |
| capability.panels | 无 | 插件面板清单：每个已注册插件给出 title、description、kind（graph/summary）、service、source（读取摘要的服务方法）、methods 与 mounted；右侧插件侧栏据此渲染并对未挂载面板按需 capability.mount。 |

目标补充、调整和重规划通过 agent.message.send 进入同一消息队列。需澄清的新消息产生 assistant 消息或待确认计划；当前方案内迭代继续自动执行。

变更请求的 clientRequestId 在所属会话和 method 下唯一；相同 ID/相同规范化参数返回原结果，相同 ID/不同参数返回 VERSION_CONFLICT。运行控制的 expectedVersion 对应 ResearchRun.version。pause 接受 queued/running，resume 接受 paused/blocked/stopped（保留检查点、满足审批及资源条件），stop 接受活动态及 paused/blocked。paused 重复 pause、stopped 重复 stop 返回当前状态；其他非法迁移返回 INVALID_INPUT。控制指令受理与实际作业终态分别呈现，resume 从 stopped 必须是用户显式调用。

swarm.artifact.read 同时服务通用会话和科研运行的已登记产物。校验 sessionId 与产物所属会话，并以主机工作区 realpath 和符号链接解析结果约束路径；跨会话访问返回 ACCESS_DENIED。文本分页默认 64 KiB、最大 1 MiB；二进制返回后端受相同归属校验的下载引用及 hash。

`POST /rpc/stream` 增加 method=`swarm.run.stream`，params 带 runId 或 sessionId（二者恰好一个）和 afterSequence。每条事件包含持久化 sequence；重连从最后已应用的游标补读，客户端按 sessionId/sequence 去重。单订阅待发缓冲上限 500 条；超过时发出 reconnect_required，afterSequence 保留最后成功交付水位，latestSequence 仅提示当前高水位。客户端以已应用水位分页补读，完成后继续订阅，避免跳过未消费事件。现有 llm.chat.stream 继续服务对话文本。

## CLI

通过 `runtime/bin/cordiswarm.js` 进入现有 CLI，新增命令经共享 RPC 客户端调用同一个 Runtime；端点使用 `--url` 或 `CORDISWARM_URL`，默认 `http://127.0.0.1:8123`。

| 命令 | 对应动作 |
|---|---|
| cordiswarm agent new [--title ...] | agent.session.create |
| cordiswarm agent send <sessionId> <text> | agent.message.send |
| cordiswarm agent list [--workspace ...] [--query ...] [--limit N] | agent.session.list |
| cordiswarm agent show <sessionId> | agent.session.get |
| cordiswarm research plan <teamId> <planId> --version N --approve/--revise | swarm.plan.review |
| cordiswarm research start <teamId> <planId> --version N | swarm.run.start |
| cordiswarm research status <runId> | swarm.run.get |
| cordiswarm research pause/resume/stop <runId> --version N | swarm.run.control |
| cordiswarm research events <runId> [--follow] | swarm.run.events / stream |
| cordiswarm agent approve/reject <sessionId> <approvalId> --digest ... | agent.approval.resolve |
| cordiswarm research artifact <sessionId> <artifactId> | swarm.artifact.read |

所有新命令支持 `--json`；失败 exit code 非零；follow 的 Ctrl+C 结束订阅，停止科研作业由显式 stop 命令处理。旧命令的行为按兼容测试保留。

## 插件与证据

- `agent-tools`：工作区 read/write、参数化命令执行；所有危险动作绑定 Approval，工具输出脱敏并保存来源。
- `research-resources`：文献检索适配器、数据/权重获取与来源记录；资源获取失败返回可诊断状态。
- `experiment-runner`：真实任务 run/status/checkpoint/stop/resume，通过 process-job 管理实际执行，产出任务定义的指标和日志。
- `paper-artifacts`：从实际模型结构与证据生成可编辑 draw.io、论文用图、LaTeX、引用库、PDF 和编译日志；能力不可用时报告具体缺失项。
- `canvas` / `cluster`：插件各自声明面板（kind=graph）并由 capability.panels 暴露；面板摘要来自插件自己的服务方法（swarm.canvas.snapshot / cluster.runtime.status）。

资源和论文输出均登记 ResearchArtifact，由任务作用域访问。创新点引用 SourceReference，实验结论绑定 MetricEvidence，论文 claim/table/figure 绑定实际 artifact/source。整体与局部图保存节点/边/文字可编辑结构及内容摘要。
