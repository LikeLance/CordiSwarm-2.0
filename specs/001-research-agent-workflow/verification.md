# 验收记录：CordiSwarm 科研 Agent

按 quickstart.md 记录四项门禁与实际链路结果。隔离根目录：`%TEMP%/cordiswarm-acceptance-001`
（store、knowledge、experiments、workspace 子目录，RPC 端口 18123）。

## T001 工程基线

```text
$env:SWARM_STORE_DIR=<isolation>/store
cd runtime; npm run build        -> exit 0
cd runtime; npm test             -> 88 files / 671 tests passed (exit 0)
cd web;     npm run build        -> exit 0 (web/dist 产物生成)
cd web;     npm test             -> 14 files / 47 tests passed (exit 0)
```

- `runtime/package.json`：build = `tsc -p tsconfig.json`；test = `vitest run`；bin = `bin/cordiswarm.js`。
- `web/package.json`：build = `vue-tsc -b && vite build`；test = `vitest run`。
- 现有 88 个 runtime 测试文件中 24 个显式注入 storeDir/knowledgeDir，其余不触达 store；
  全套执行使用临时 `SWARM_STORE_DIR`，生产 `runtime/store` 未被写入。
- 主工作区待保留的前端改动：`web/src/components/WegentWorkspace.vue`、
  `web/src/components/ui/DshConversationView.vue`、`web/src/components/ui/LlmControls.vue`、
  `web/src/lib/icons.ts`、`web/src/style.css`。
- 端口 18123 空闲；隔离 knowledge 由仓库 `knowledge/` 复制。

## 门禁汇总

| 任务 | 类型检查/构建 | 自动化测试 | 真实链路 | 状态 |
|---|---|---|---|---|
| T001 | exit 0（两端） | 671 + 47 全绿 | 隔离环境就绪 | 通过 |
## Phase 2 共享契约（T002–T010）

```text
runtime/tests/store.test.ts           14 passed（会话隔离/消息顺序/幂等/版本冲突/产物路径）
runtime/tests/archive.test.ts          8 passed（旧归档兼容）
runtime/tests/approval.test.ts         9 passed（计划版本批准/陈旧批准/重复确认/脱敏）
runtime/tests/process-job.test.ts      7 passed（真实子进程：启动/日志/退出/身份/防重/暂停终止）
runtime/tests/research-rpc.test.ts    10 passed（校验/幂等/归属/版本冲突/事件分页/事件流）
cd runtime; npm run build -> exit 0；全量 npm test -> 93 files / 731 tests passed
```

## US1 通用 Agent 与科研澄清（T011–T017）

```text
runtime/tests/providers.test.ts       22 passed（四协议工具轮次与错误传播）
runtime/tests/agent-tools.test.ts      8 passed（路径边界/审批摘要/真实命令/知识检索）
runtime/tests/agent-session.test.ts    8 passed（通道路由/澄清/计划审批/运行中补充/幂等/隔离/方向版本）
runtime/tests/server-swarm.test.ts     8 passed（隔离 store 的会话与澄清链路）
runtime/tests/e2e/agent-session-live.test.ts  1 passed | 1 skipped
cd runtime; npm run build -> exit 0
cd web; vue-tsc -b -> exit 0；npm run build -> exit 0
web/src/stores/__tests__/workspace-session.test.ts  4 passed
```

T016 已接入共享会话发送与计划审阅（`PlanReviewCard.vue` 在会话视图与工作台两处复用，显示待确认版本、创新候选、实验与反馈）。

**待验收门禁（US1 实时链路）**：本机 `127.0.0.1:30000/v1`、`11434`、`8000` 均无模型服务，
`DEEPSEEK_API_KEY` 未配置，`LOCAL_LLM_DIR` 为空且本机无模型权重（`runtime/llm/AGENTS.md`：
加载与推理在远程服务器执行）。实时用例 `agent-session-live.test.ts` 的「真实模型完成通用任务、
工具调用与计划确认」保持 skip，待模型服务可达后执行；不可达分支已验证「如实报告错误、不伪造回答」。
## US2 真实实验与知识积累（T018–T028）

```text
runtime/tests/research-resources.test.ts      9 passed（来源记录/下载完整性/断点恢复/授权失败/工具缺失）
runtime/tests/research-experiment.test.ts     6 passed（测试模式兼容/真实作业/自定义指标/文件完整性/错误传播）
runtime/tests/research-stages.test.ts         3 passed（prepare→experiment→evaluate→learn→figures→write→validate→deliver 全链路）
runtime/tests/feedback.test.ts                9 passed（错误指纹/连续 3 次切换策略/策略用尽 blocked）
runtime/tests/intent-fit.test.ts              7 passed（数据准备/指标/日志/评估/图稿/投稿证据映射）
runtime/tests/e2e/research-recovery.test.ts   4 passed（存活挂接/身份未知/停止后保持/消息游标恢复）
runtime/tests/e2e/research-experiment-live.test.ts  1 passed | 1 skipped
```

阶段链路使用真实子进程与真实 pdflatex：实验产出 metrics.json 后登记 MetricEvidence，
每轮与最终意图拟合写入 alignments.jsonl，经验带 artifactRefs/意图版本/计划版本回写，
资源缺失或稿件校验缺项时如实 blocked。

**待验收门禁（US2 实时链路）**：与 US1 同一原因，真实数据/权重与模型服务不在本机；
`research-experiment-live.test.ts` 的实时用例保持 skip，不可达分支已验证「资源缺失如实阻塞、不产假指标」。

## US3 科研图与投稿稿件（T029–T033）

```text
runtime/tests/paper-artifacts.test.ts         7 passed（结构映射/同结构导出/正文与引用/校验缺项/编译器缺失/归属）
runtime/tests/e2e/paper-artifacts-live.test.ts 2 passed（源文件编辑保存重开 + 真实 LaTeX 编译与校验）
```

真实工具链：TeX Live 2026 `pdflatex` + `xelatex`（CJK 用 xeCJK + msyh.ttc 路径加载），
draw.io 桌面/CLI 未安装（`drawio -> MISSING`）；可编辑源文件在 XML 层面完成
「编辑节点文字、新增节点、新增连线 → 保存 → 重开」检查，draw.io 图形界面内的人工确认保持待验收。

## US4 工作台、画布与 CLI（T034–T040）

```text
runtime/tests/agent-cli.test.ts               5 passed（agent/research 命令与 RPC 一致、非零退出、follow 中止）
runtime/tests/integration/research-responsiveness.test.ts 1 passed
  实测：control/query P95=66.5ms，事件呈现 P95=19.6ms，本地反馈 max=0.04ms（门禁 1000/2000/100ms）
web/src/stores/__tests__/workspace-session.test.ts 9 passed（投影/审阅/控制/事件去重补读/产物错误）
web/src/components/workbench/__tests__/SessionCanvas.test.ts 3 passed（真实阶段/进度/异常/产物入口）
web 全量：15 files / 51 tests passed；vue-tsc -b 与 npm run build 通过
```

UI 接入：`RunControlBar.vue`（阶段、进度、操作、异常、暂停/继续/终止、连接与最近更新时间、最近事件）、
`PlanReviewCard.vue`（待确认版本、创新候选、实验与反馈）、`SidePanel.vue` 与 `SessionCanvas.vue`
的运行与产物入口；数据只来自 `agent.session.get`、`swarm.run.get`、`swarm.run.events`、`swarm.artifact.read`。

## T041 浏览器验收（已执行）

`web/scripts/ui-acceptance.mjs`（Playwright + Chromium，真实 Runtime + 隔离 store）：

```text
PASS  空存档首屏显示空会话列表
PASS  发送后进入会话视图
PASS  模型不可用时展示真实错误
PASS  会话已持久化到隔离 store
PASS  待确认计划卡片展示版本与创新候选
PASS  计划卡片包含验收标准与审批摘要
PASS  运行状态条展示真实阶段与状态
PASS  运行状态条显示等待批准的运行
PASS  通过真实 RPC 批准计划
PASS  真实课题运行完成到交付阶段（completed / deliver）
PASS  投稿准备状态由真实校验写入（submissionReady=true）
PASS  界面运行状态与后端一致
PASS  CLI 与 RPC 对同一运行状态一致（completed = completed）
PASS  运行登记图稿、论文与日志产物（artifactRefs 非空）
PASS  画布数据源与运行快照同源
PASS  思考内容进入可收缩区域 / 正文不包含思考标签
PASS  长文本在会话内滚动且输入区可见
PASS  窄屏 390x844 无横向溢出且控件可见
PASS  断连时显示真实失败与离线状态
RESULT 20/20
```

截图：`<验收目录>/01-empty-store.png` … `07-disconnected.png`；结果 JSON：`ui-acceptance.json`。
Playwright 以 devDependency 方式加入 `web/package.json`，Chromium 已安装。

## T042 全链路门禁（已执行）

```text
cd runtime; npm run build                     -> exit 0
cd runtime; npm test                          -> 103 files / 777 passed + 2 skipped（exit 0）
cd web;     vue-tsc -b && npm run build       -> exit 0
cd web;     npm test                          -> 15 files / 57 passed（exit 0）
git diff --check                              -> exit 0
```

兼容与安全核对：旧归档读取（archive.test.ts）保持通过；显式测试模式（experiment.runner.run）
与真实作业模式并存；模型错误经 `redactText` 脱敏后返回；产物读取按会话归属校验并返回有界内容。
生产 `runtime/store` 未写入任何测试数据（最近 3 小时修改文件数 0）。

## 待验收项汇总

| 任务 | 门禁 | 原因 |
|---|---|---|
| T017 | US1 实时 LLM 链路 | 本机无模型服务（30000/11434/8000 拒绝连接）、无 API Key、无本地权重（连续两轮同因） |
| T028 | US2 真实数据/模型训练链路 | 同上，且需用户确认的数据集与权重路径 |
| T033 | draw.io 图形界面内的人工确认 | 未安装 draw.io 桌面/CLI（属系统级安装，未擅自执行）；图稿生成、XML 层面编辑保存重开与真实 LaTeX 编译均已验证 |
| T041 | ~~Playwright 桌面/窄屏浏览器验收~~ | 已执行：20/20 通过 |
| T043 | 真实课题端到端验收 | 已执行（自包含可复现课题）；用户确认的生产课题随最终交付 |
| T044 | 远程发布 | 需用户批准发布并对远程主机执行更新 |

以上项在条件具备后按 quickstart.md 执行并回填结果。
## T043 真实课题端到端验收（已执行）

`runtime/tests/e2e/research-topic-acceptance.test.ts`：
课题「批量大小对逻辑回归损失收敛的影响」，数据由公式生成、训练真实执行、指标来自真实评估文件：

```text
prepare（资源探测 + 环境/代码版本） → experiment（baseline / comparison / ablation 三个真实作业）
→ 运行中 pause → resume → evaluate（每轮拟合快照） → learn（经验回写）
→ figures（整体/局部 draw.io + 同结构 PDF） → write（LaTeX 工程 + PDF + 编译日志）
→ validate（实验覆盖/图稿一致/引用可追溯/结论证据/编译完整） → deliver（completed, submission_ready）
```

验收断言：三个实验均有真实指标且消融损失高于对比；每轮与最终拟合快照落库；
经验带产物引用与版本；产物种类覆盖 log/metrics/code/drawio/figure/latex/bibliography/pdf；
PDF 头为 `%PDF`、drawio 含模型结构、main.tex 含课题正文、compile.log 存在；
全部证据位于隔离 store（`store.dir` 在临时目录内）。

## 入口一致性（T041 + T043）

同一次真实运行的 `status/stage/submissionReady` 在工作台界面、`cordiswarm research status`（CLI）
与 `swarm.run.get`（画布数据源）三处一致；运行产物清单经 `artifactRefs` 在三处共享。
## Phase 8: Convergence（T045–T048）

按 `speckit-converge` 对照 spec/plan/tasks/宪章评估后确认 4 项 partial 差距并全部关闭：

| 任务 | 差距（source-ref） | 实现 | 验证 |
|---|---|---|---|
| T045 | FR-012 / US4-AC2：科研阶段只在状态条呈现，画布节点无法直接打开日志/产物 | `SessionCanvas.vue` 新增运行阶段节点泳道，节点状态来自 `run.stage`/`run.error` 事件，节点内按钮按产物种类挂接该阶段日志与产物 | SessionCanvas 测试 4 passed（阶段序列、状态、产物按钮与打开动作） |
| T046 | FR-013 / 宪章意图拟合：`swarm.run.get` 无拟合状态 | 运行摘要新增 `alignment`（最终优先）+ 未覆盖差距；`RunControlBar.vue` 展示轮次/状态/score/差距 | research-rpc 测试 11 passed（含 alignment 字段与 agent.session.get 投影） |
| T047 | FR-006 / US2-AC6：URL 资源不自动下载 | prepare 对 http(s) 资源执行真实下载（断点/完整性继承 research-resources），重新探测后继续，失败保持可诊断 | research-stages 测试 4 passed（下载字节一致、来源 available 且带 hash、清单登记） |
| T048 | FR-016：配图降级标准未进入计划确认 | 计划新增 `figureStandard`，计划审批摘要与会话计划消息展示该标准；校验阶段新增 `figures.standard` 检查（可编辑源文件与论文用图同时存在） | paper-artifacts 测试 7 passed（检查项与详情） |

收敛后门禁（本轮）：

```text
runtime build=0；npm test -> 104 files / 780 passed（+2 skipped）
web vue-tsc=0 / build=0；npm test -> 15 files / 58 passed
git diff --check -> 0
UI+CLI+画布验收 -> RESULT 20/20
```
## 实时链路验收（T017 / T028 / T033，经 SSH 隧道到真实服务）

远程主机提供真实 vLLM（OpenAI 兼容，模型 `spark25`，监听 30000）与 CordiSwarm Runtime（8123），
并安装了 draw.io CLI 与 xvfb。本机通过 SSH 隧道把远端 30000 映射到 127.0.0.1:30000 后执行实时链路：

```text
CORDISWARM_LIVE_LLM_URL=http://127.0.0.1:30000/v1  CORDISWARM_LIVE_LLM_MODEL=spark25
runtime/tests/e2e/agent-session-live.test.ts          2 passed（真实对话 + 真实 write 工具调用 + 计划批准）
runtime/tests/e2e/research-experiment-live.test.ts    2 passed（真实数据训练、评估指标、经验、恢复断言）
runtime/tests/e2e/paper-artifacts-live.test.ts        2 passed（真实 LaTeX 编译、图稿与投稿校验）
```

实时套件默认不参与常规 `npm test`（仅当显式提供 `CORDISWARM_LIVE_LLM_URL` 时执行），
保证默认套件可离线复现：`104 files / 782 passed + 2 skipped`。

**工具协议适配**：远端 vLLM 未开启 `--enable-auto-tool-choice`，对带 tools 的请求返回 400；
`providers/client.ts` 识别该能力信号后回退到文本 JSON 工具协议（并在结果中标注 `toolProtocol: "text-json"`），
真实链路因此可以完成写文件工具调用。`.mjs` 生成代码强制 ESM，并在发现 `require` 时按真实错误重写一次。

**draw.io 验证（T033）**：把运行时生成的 `architecture.drawio`/`module.drawio` 上传到该主机，
用 `xvfb-run drawio --export` 导出：

```text
architecture.drawio        -> architecture.pdf (%PDF, 21039 B)
architecture-edited.drawio -> architecture-edited.pdf (%PDF, 27845 B)
module.drawio              -> module.png (PNG, 18018 B)
architecture.svg     42814 B  含"已编辑"0 处（原始）
architecture-edited.svg 55907 B 含"已编辑"1 处、含"特征融合"1 处（编辑后）
```

即 draw.io 能打开交付的可编辑源文件，用户在节点文字/新增节点/新增连线上的修改在保存后重新导出仍然生效。
证据文件保存在 `<验收目录>/drawio/`（含编辑前后 svg/pdf 与 png）。

## T044 远程发布（已执行并核对）

远端仓库 `/home/black/BlackSheep/CordiSwarm`（branch main，HEAD `b43f296`，origin GitHub），
node v22.22.1 / npm 9.2.0，Runtime `/health` 正常，vLLM 提供 `spark25`；
**远端工作区有 39 个未提交改动**（AGENTS.md 要求保留并报告，不得 reset --hard 或删除）。
用户已批准发布，按 AGENTS.md 顺序执行并核对：

```text
本地提交并推送：5264ffc（实现）→ 5fe8a70（并入远程未提交功能）
远端：备份工作区 → git checkout 被覆盖的跟踪文件 → git fetch origin main → git merge --ff-only（b43f296 → 5fe8a70）
      → runtime/web npm install → web npm run build（index-EDCvHiL2.js）→ runtime npm run build
      → 仅重启 Runtime（新 pid 2051691，vLLM pid 225566 保持运行）
核对：HEAD=5fe8a70、/health={"status":"ok"}、首页 bundle=/assets/index-EDCvHiL2.js、
      /v1/models=[spark25]、llm.status（local-llm/spark25）、runtime.status 已注册 agent-tools、
      workspace.list 正常返回（保留的远程功能）
只读界面冒烟（SSH 隧道 18125 → 远端 8123）：标题/侧栏/composer 正常、连接在线、无控制台错误
```

**远程未提交改动的处理**：远端工作区原有 6 个源文件的真实改动（brain 目标体检、coordinator 分流、
TeamRunSummary.score、server 的 workspace.* RPC、web 提示与评分展示）与 1 个未跟踪模块
`runtime/src/workspace/manager.ts`。处理方式：先把这些文件与完整 diff 备份到
`~/cordiswarm-publish-backup-20260911-081208/`，再把功能**合并进本机实现并提交**（5fe8a70），
然后才恢复被覆盖文件并快进合并；未跟踪模块经 md5 比对与新提交逐字节一致后移入备份目录。
远端 `runtime/reports/last-run.json` 的删除与全部未跟踪运行产物（store 备份、报告目录、日志）保持原样。

## 2026-09-14 项目配置与协作修复（本轮）

基线提交：`cf53ebd`；隔离存储：全部用例使用 mkdtemp 临时 store 与临时 jobWorkspaceRoot。

```text
cd runtime;  npm exec -- tsc --noEmit -p tsconfig.json   -> exit 0
cd runtime;  npm run build                                -> exit 0（tsc 产出 dist）
cd web;      npm exec -- vue-tsc -b                       -> exit 0
cd web;      npm test                                     -> 19 files / 100 passed + 14 skipped（exit 0）
cd web;      npm run build                                -> exit 0（web/dist 产物生成）
cd runtime;  关键回归集合（13 个文件）                    -> 102 passed（exit 0）
```

本轮新增与修复的自动化覆盖：

- `runtime/tests/config-file.test.ts`：`.cordiswarm/settings.yaml` 供应商目录解析、协议别名归一化、密钥只保留环境变量名。
- `runtime/tests/model-catalog.test.ts`：模型 id 归一化（供应商前缀、`:free` 后缀、日期修订）与已知模型公开参数匹配。
- `runtime/tests/research-stages.test.ts`、`runtime/tests/paper-artifacts.test.ts`、`runtime/tests/e2e/research-topic-acceptance.test.ts`：接入 `tests/helpers/latex-stub.ts`，在缺少 TeX 的主机上以结构合法的最小 PDF 复现图稿与论文链路。
- `runtime/tests/permission.test.ts`：系统目录越界拒绝的目标按平台选取。
- `runtime/tests/session-ops.test.ts`：内容命中优先返回命中片段。
- `runtime/tests/e2e/research-recovery.test.ts`：运行停靠在未接入处理器的阶段，用户停止落到真实作业，重启后保持停止。
- `web/src/stores/__tests__/workbench-archive.test.ts`、`web/src/components/workbench/__tests__/WorkbenchOverview.test.ts`：任务 id 不再冒充会话 id。

真实配置核对（只读）：`.cordiswarm/settings.yaml` 解析出 6 个供应商（baiyzj / dlzz / openrouter / nvidia / jiyuan178 / tokenfree），端点地址与模型清单来自 DSH 用户配置；默认模型 `jiyuan178 / qwen3.8-flash / max`。

待验收（环境依赖）：vLLM 本地模型服务当前未运行，涉及真实模型响应、真实训练链路与远程发布的检查保持待验收；本轮未对远端主机执行任何操作。

### 2026-09-14 补充：实时论文套件探测挂死修复

`runtime/tests/e2e/paper-artifacts-live.test.ts` 原在导入期用 `execFileSync("drawio", ["--version"])` 探测工具链；本机 `drawio` 是 Electron 程序，无显示环境下该调用不退出（实测 `timeout 12 drawio --version` 被外部终止且无输出），使该文件与整套 `npm test` 无法收尾。

修复后：探测改为 `spawnSync` + `timeout: 10_000` + `killSignal: "SIGKILL"`，真实 LaTeX 用例按仓库既有 `it.runIf` 约定加工具链门槛。

```text
cd runtime; npx vitest run tests/e2e/paper-artifacts-live.test.ts -> 1 passed | 1 skipped（10.30s；修复前无限挂起）
```

真实 LaTeX 编译用例在本机（无 pdflatex）记录为跳过，具备 TeX 的主机上仍执行真实编译与 PDF 校验。

### 2026-09-14 补充：配置优先级回归修复

迁移项目配置后，`loadConfig` 一度丢失环境变量优先级：`RUNTIME_PORT=0` 等环境覆盖不再生效，回落为项目配置里的 8123，使 `tests/e2e/real-user-process.test.ts` 拉起的真实 runtime 子进程与在跑的生产 Runtime 端口冲突（EADDRINUSE）。

修复后优先级为：显式 overrides > 环境变量 > `.cordiswarm/settings.yaml` > 代码默认值；并新增环境优先级用例（`runtime/tests/config-file.test.ts`）。

```text
cd runtime; npx vitest run tests/config-file.test.ts      -> 3 passed
cd runtime; npx vitest run tests/e2e/real-user-process.test.ts -> 3 passed（修复前 EADDRINUSE 失败）
cd runtime; npm run build                                 -> exit 0
cd runtime; npm exec -- tsc --noEmit -p tsconfig.json     -> exit 0
cd runtime; npm test                                      -> 132 files / 1032 passed + 5 skipped（exit 0）
```

整套 `npm test` 现可正常收尾（修复前因 drawio 探测挂起而无法结束）。

### 2026-09-15 补充：复用 DSH 的 opencode go 供应商

从 `/home/black/.dsh/settings.yaml` 复制 `opencode-go-dsh`（openai-completions，`https://opencode.ai/zen/go/v1`）、`opencode-go-dsh-anthropic`（anthropic-messages）、`opencode-go-dsh-responses`（openai-responses）到项目配置；密钥只保留 `OPENCODE_GO_API_KEY` 引用。默认模型按 DSH 设为 `opencode-go-dsh / deepseek-v4.1-flash / max`。

opencode 中转自 2026-09-05 起要求请求携带 `x-opencode-session`（缺失即 400 MissingSessionID）。实现：供应商配置可声明 `sessionHeader`（opencode 端点按地址自动推导），ProviderManager 在每次请求注入会话标识，进程内稳定以保持上游缓存亲和；Agent 循环传入会话 id，可按会话覆盖。

```text
cd runtime; npx vitest run tests/opencode-session.test.ts -> 2 passed（配置推导 + 请求注入/跨轮稳定/不污染其他供应商）
cd runtime; npx vitest run tests/config-file.test.ts tests/providers.test.ts tests/agent-session.test.ts -> 38 passed
cd runtime; npm exec -- tsc --noEmit -p tsconfig.json -> exit 0；npm run build -> exit 0
真实调用（经 CordiSwarm provider 层，opencode-go-dsh / deepseek-v4.1-flash）：ok=true model=deepseek-v4.1-flash latencyMs=1627 content=收到
在线模型列表核对（GET https://opencode.ai/zen/go/v1/models）：37 个模型，已并入 opencode-go-dsh 条目（保留 DSH 已声明的 8 个模型参数，其余按已知模型公开参数与供应商默认值补齐）
cd runtime; npm test -> 133 files / 1034 passed + 5 skipped（exit 0，含新增 opencode 会话头用例）

### 2026-09-15 补充：下拉浮层视口避让与三栏模型选择器

模型与思考强度浮层此前在贴近视口底部时向下溢出、长模型列表把面板撑出屏幕。现在浮层按触发按钮的视口矩形计算位置：下方空间不足时向上展开，水平方向与宽度按视口夹取，面板超出可用高度时内部滚动；模型选择改为三栏（供应商 | 模型 | 思考强度），三栏各自独立滚动，展开时自动把当前供应商、模型与档位滚入视野；视口不足以横向容纳三栏时改为纵向堆叠。

```text
cd web; npx vue-tsc -b                                    -> exit 0
cd web; npm test                                          -> 21 files / 108 passed + 14 skipped（exit 0）
cd web; npm run build                                     -> exit 0（dist/assets/index-IHN58laB.js）

真实链路点测（http://127.0.0.1:8123，Runtime 真实 RPC 回包，未写入生产 store）：
1440×900  三栏宽度 210/340/140，面板 681→1401（视口 1440）高 371；供应商 11 / 模型 6 / 思考强度 7
          供应商栏 scrollHeight 527 > clientHeight 340（独立滚动）；当前供应商 local-llm 自动滚入视野（scrollTop=187）
          点击左栏其他供应商：面板保持展开，中栏由 6 个模型切换为 2 个（deepseek-chat / deepseek-reasoner）
          点击当前模型与当前档位：面板关闭、chip 保持 spark25 高（幂等，无配置漂移）
1024×768  三栏宽度 210/340/140，面板 296→1016（视口 1024），当前供应商/模型/档位均可见
390×844   纵向堆叠为单列（每段 360 宽、各自滚动），面板 8→382（视口 390），当前项高亮可见
          三种视口均无 pageerror 与 console error
```
点测截图：`output/playwright/model-picker-3col.png`、`model-picker-3col-switch.png`、`model-picker-3col-narrow.png`。
```
