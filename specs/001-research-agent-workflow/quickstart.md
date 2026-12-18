# Quickstart: 分阶段验收

本指南用于对应实现任务完成后的验收。记录实际执行结果，四项门禁全部通过后标记功能完成。首次全链路验收由用户提供真实研究问题，Agent 形成并取得实验计划确认。

## 环境与隔离

使用 Node.js 22+、仓库锁文件安装依赖、Python 知识工具、可访问的真实模型服务。真实训练主机、数据集、权重、代码环境、draw.io 导出工具和 LaTeX 编译器在计划批准前完成探测。

在仓库根目录的 PowerShell 中建立独立验收目录；知识目录复制供测试回写使用：

```powershell
$repo = (Get-Location).Path
$validationRoot = Join-Path ([IO.Path]::GetTempPath()) ('cordiswarm-acceptance-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $validationRoot | Out-Null
$env:SWARM_STORE_DIR = Join-Path $validationRoot 'store'
$env:NP_KNOWLEDGE_ROOT = Join-Path $validationRoot 'knowledge'
Copy-Item -LiteralPath (Join-Path $repo 'knowledge') -Destination $env:NP_KNOWLEDGE_ROOT -Recurse
$env:RUNTIME_PORT = '18123'
```

运行前确认选定端口空闲；若占用，使用其他端口。研究工作目录、日志、下载和论文产物均置于 validationRoot 下或已指定的隔离服务器目录。测试代码通过 loadConfig({storeDir,knowledgeDir}) 注入对应目录，避免知识回写指向仓库原始资产。模型服务认证由后端环境/配置提供。

## 四项功能门禁

在仓库根目录执行当前已有的类型检查和构建命令：

```powershell
Push-Location runtime
npm exec -- tsc --noEmit -p tsconfig.json
npm run build
Pop-Location
Push-Location web
npm exec -- vue-tsc -b
npm run build
Pop-Location
```

相关自动化测试以 tasks.md 指定文件为准：

```powershell
Push-Location runtime
npm test
Pop-Location
Push-Location web
npm test
Pop-Location
git diff --check
```

测试套件执行前逐项确认现有用例的存储路径。把依赖生产默认 store 的测试修正为临时目录后再运行全套。测试输出与失败信息按实际结果记录。

完成构建后，在保留上述隔离环境变量的终端启动 Runtime：

```powershell
node runtime/dist/server.js
```

通过 /health、真实 /v1/models 和 RPC llm.status 核对连接。Web 使用此 Runtime 托管的 web/dist；服务器环境通过 SSH 隧道映射选定的验收端口。

## 故事验收

| 故事 | 真实链路与通过条件 |
|---|---|
| US1 | 建立通用会话，调用真实 LLM 并读取/编辑隔离工作区文件；科研目标经真实知识检索形成来源与创新候选，提交计划批准；通用会话与科研团队归属正确，高风险动作得到准确确认后执行。 |
| US2 | 使用用户确认的数据与模型启动真实训练，检查日志、指标、checkpoint 和经验来源；模拟可控失败验证自动修复/切换策略；暂停并重启 Runtime，核对已有作业身份与恢复结果；期间追加细节并验证在后续步骤应用。 |
| US3 | 从真实模型及结果生成整体与局部 draw.io，编辑节点、文字、连线并保存重开；核对导出图与当前源图一致；LaTeX 编译成功、PDF 可阅读，正文/引用/表格均可追溯到证据；通过确认计划的投稿准备标准。 |
| US4 | 同一 session/run 在 Web 和 CLI 中发送消息、确认计划、查看状态、暂停/恢复/终止；画布节点打开正确日志与产物；断连显示连接状态和时间，重连补读；长对话、空存档、思考折叠、错误态及所有发送入口可用。 |

运行中停止请求首先显示 stopping，待实际作业确认停止后显示 stopped；用户停止的任务在重启后保持 stopped。方向变更重新展示版本化计划确认，旧批准对应旧版本。

计划批准后应返回唯一 queued 运行并自动推进；相同 planVersion 再次 start 返回同一 runId。用陈旧 ResearchRun.version 发送控制应返回 VERSION_CONFLICT。stopped 由用户显式 resume 进入 queued；单纯重启或重复 start 保持 stopped。拒绝高风险审批后，相应动作显示 blocked 并保留拒绝依据。

使用同一 session 下的多个 run 验证事件序号与过滤；制造超过 500 条的订阅积压，客户端应从最后已应用游标补读，核对有序、去重且零遗漏。检查计划详情和消息分页，验证通用工具产物可访问、跨 session 及符号链接越界访问被拒绝。投稿验证成功后 run.status 为 completed，submission_ready 作为稿件验证结果可查询。

## 性能与界面

采用 plan.md 的记录化测试环境和负载，收集 100 次控制/查询的时延，计算 P95；同时检查 1 个长作业运行时的消息输入、控制反馈与事件更新时间。实际作业停止耗时单独显示。日志与产物分页查看，事件消费使用游标。

Playwright 验收桌面 1440×900 与窄屏 390×844，检查当前阶段/操作/进度/异常、输入框、状态栏、内部滚动和可编辑图稿下载入口。页面数据使用真实 RPC 与实际产物，截图保留于隔离验收目录。

## 部署验收

实现获准发布后遵循根 AGENTS.md：远程 fast-forward 更新代码、构建两端并重启 Runtime。核对远程 HEAD、/health、首页资源 hash、真实 /v1/models 和 llm.status，再经 SSH 隧道验收。保留模型服务、生产 store 和已有报告。
