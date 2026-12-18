# Research: CordiSwarm 科研 Agent 实现依据

日期：2026-09-10。代码基线：`b43f296`；同时读取主工作区正在修改的会话组件以核对入口，实施时继续保留并适配这些改动。本轮证据为静态代码读取，真实运行验证在实现任务中执行。

## 已有实现与规划决定

| 主题 | 已读代码证据 | 决定与理由 |
|---|---|---|
| 插件装配 | `runtime/src/capabilities/builtins.ts` 登记六个能力；`registry.ts` 负责生命周期 | 在此唯一登记表加入所需工具、资源与论文能力，沿用 Provider 和 Rails 契约。 |
| 科研实验 | `runtime/src/plugins/experiment-runner.ts` 调用 `swarm/synthetic-experiment.ts`；`coordinator.ts` 使用固定实验指标与验证轮数 | 为真实研究增加明确的执行模式、作业句柄与通用指标证据；已有合成模式保持显式测试入口。生产科研目标选择真实 runner，资源不足返回真实阻塞。 |
| 通用对话 | `providers/types.ts` 的 ChatMessage 仅有 system/user/assistant；`workspace.ts:331` 之后的 sendMessage 直接 create_team + dispatch | 由共享后端会话服务判断通用任务与科研任务，扩展工具调用轮次；所有前端发送入口调用此服务。 |
| 后台控制 | `server.ts:180` 等待 coordinator.dispatch；`TeamStatus` 只有 created/running/converged/failed | 引入持久化运行记录和异步启动返回，控制命令写入同一运行服务；实现暂停、终止、恢复和消息应用版本。 |
| 进程执行 | `bridge.ts` 使用 spawn(shell:false)，在内存聚合输出并以超时处理子进程 | 短知识命令继续复用桥；长作业由 `distributed/process-job.ts` 管理，日志流写文件、状态可探测，Runtime 重启后重新挂接。 |
| 持久化 | `swarm/store.ts` 有 JSON 原子写、JSONL 事件及状态锁；`shared/json-store.ts` 是共享写入口 | 在同一 store 内扩展会话、运行状态、审批和作业记录，按会话/团队定位；通过版本和幂等键处理重复请求。 |
| 恢复 | `distributed/checkpoint.ts` 保存进程内确定性集群节点快照 | 复用已有检查点校验思想，为真实进程单独记录主机、作业身份和训练检查点；恢复先探测存活作业与产物。 |
| 人类意图 | `intent-fit.ts` 已提供 HumanIntent、IntentAlignment；协调器目前拼接固定证据键 | 扩充资源、实验、知识、论文的证据适配器，计划版本变化驱动重新计算，旧结论保留原意图版本。 |
| 知识 | `plugins/kb-engine.ts`、`bridge.ts` 和 `scripts/np_knowledge.py` 已提供检索桥；`experience.ts` 已保存经验 | Explorer 实际调用检索并保存命中内容/来源；外部文献经可配置检索工具获取；经验附带实验与证据来源。 |
| UI/画布 | `workspace.ts` 有 editable nodes/edges；`workbench.ts` 读取 archive；两个 composer 用 typing 禁止发送 | 保留工作流编辑草稿，运行图由后端阶段和事件投影；运行中消息队列独立于模型流式标志。 |
| CLI | `runtime/bin/cordiswarm.js` 转发 dist/server.js；server 含 run/e2e/bench 等入口 | 新会话及科研控制子命令调用同一 Runtime RPC，输出同一对象，新增 JSON 和 follow 选项；长作业由 Runtime 持有。 |
| 论文 | 六个已登记能力包含知识/检查器/合成实验 | 新增 `paper-artifacts` 插件处理模型结构描述、draw.io 源文件、图形导出、LaTeX 工程和编译，Validator 验证证据与最终产物。 |
| 凭据 | `providers/registry.ts` 将密钥保留在后端内存/环境，持久化 provider/model 配置 | 沿用该模式，工具、作业和事件层统一脱敏；高风险动作由确认记录授权到具体命令/路径/版本。 |

## 技术选择

- 继续使用现有 Node/TypeScript、Cordis v4.0.0-beta.5、Vue 3、Pinia、Vue Flow、Vitest；依赖版本以两端 package-lock.json 为准。
- 真实训练使用任务指定的 Python 环境和实际模型工程；数据集、权重、训练代码入口和评价指标在研究计划中解析并确认。论文模板由用户提供或从授权来源获取，记录模板版本。
- 本地及服务器执行使用已有可执行程序和 SSH 通道。主机身份、工作目录、进程组/任务句柄及能力探测结果记录在后端，实际资源不足时等待资源或报告阻塞。
- 配图首个实现选择 draw.io XML 的可编辑节点/连线；通过已安装 draw.io 导出工具生成 LaTeX 可使用的 PDF/PNG，具体工具通过能力探测解析。可编辑源图与导出图绑定同一内容摘要。其他编辑格式通过同一能力扩展。
- LaTeX 编译调用已安装 latexmk 或模板所要求的编译器，使用参数化进程和受控工作目录；输出编译日志、PDF、源文件及参考文献包。
- RPC 沿用 `/rpc` 的 `{method,params}` 和 `{ok,result|error}`；研究事件扩展 `/rpc/stream`，采用持久化事件游标进行重连补读。旧 llm.chat.stream 保持协议兼容。
- 初始可靠性策略：同一步骤相同错误指纹连续 3 次触发诊断与策略切换；没有可执行修复方案、资源访问缺失或用户确认待处理时进入 blocked/awaiting_approval，保留现场。该阈值控制重复失败，研究总迭代以证据收敛和用户控制为准。

## 性能测量基准

实现阶段在记录过 CPU、内存、存储及网络环境的测试机上，以 1 个真实长作业、2 个会话、累计 100 个控制/查询请求测量：控制与消息持久化确认 P95 ≤ 1 秒；后端已记录事件到前端呈现 P95 ≤ 2 秒；输入/暂停操作本地反馈 ≤ 100 毫秒。GPU kernel 停止时间和外部模型首 token 延迟独立记录，界面以实际作业状态显示处理过程。目标由实现验收验证。

## 实施输入

具体研究问题、数据集、权重、硬件主机及期刊模板由真实任务运行时提供。任务可先用用户已有资源完成阶段级验收；端到端科研交付必须绑定届时确认的真实课题。已有前端未提交改动在实施前重新核对，本轮规划不改变这些文件。
