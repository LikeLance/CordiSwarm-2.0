# CordiSwarm 2.0 科研蜂群工作台

在主会话中讨论问题、批准计划、控制任务。右栏可以同时观察另一个会话的执行进度、成员分工、任务依赖、通信和实验结果。

## 下载桌面版

| 系统 | 安装包 | 安装方法 |
| --- | --- | --- |
| macOS 14 及以上 · Apple 芯片和 Intel | **[⬇ 下载 Mac 通用版 .dmg](https://github.com/LikeLance/CordiSwarm-2.0/releases/latest/download/CordiSwarm-macOS-universal.dmg)** | 打开磁盘映像，将 CordiSwarm 拖到 Applications（应用程序），再从「应用程序」打开 |
| Windows 10 / 11 · x64 | **[⬇ 下载 Windows 版 .exe](https://github.com/LikeLance/CordiSwarm-2.0/releases/latest/download/CordiSwarm-Setup-x64.exe)** | 运行安装向导，从桌面或开始菜单打开 |

[查看发布说明与其他版本](https://github.com/LikeLance/CordiSwarm-2.0/releases) · [首次配置截图](./docs/acceptance/model-setup.png) · [从源码启动](#从源码启动)

**可选更新**　使用 2.0.2 及更早版本的用户，请先退出应用，手动安装 2.0.3 或更新版本一次。此后桌面版会在启动后和持续打开期间每 12 小时检查一次 GitHub 正式版。可以选择下载、24 小时后再提醒或跳过此版本。应用不会自动下载安装包、安装或重启。

「设置 → 运行时」可查看版本、关闭自动检查或主动检查更新。手动检查也能找回之前跳过的版本。检查时仅请求 GitHub 公开发布信息，不上传对话、文件或模型密钥。连接失败时可继续使用应用。

**2.0.2 会话更新**　点击输入框旁的「新对话」或按 `Ctrl / ⌘ + Shift + O`，可在当前任务继续执行时另开会话。科研提问期间可以直接打字回答。左侧会话菜单提供「归档会话」和「删除会话」。归档可以恢复，删除会永久清除该会话的消息、事件记录和草稿，保留工作区文件和实验产物。升级前请退出正在运行的 CordiSwarm。

Windows 安装包自带 Node.js 和工作台。macOS 通用版使用系统 WebKit，尚未取得 Apple Developer ID 签名及公证。首次打开时若系统提示无法验证开发者，请核对来源并参阅 [Apple 关于安全打开 App 的说明](https://support.apple.com/zh-cn/102445)。Windows 版尚未进行代码签名，可能提示“未知发布者”。若缺少 Microsoft Edge WebView2，安装时需要联网。

### 2.0.7 集群拓扑与更新下载

- 在「集群协同 → 拓扑」中可按 1 步或 10 步回看节点和消息，点击「回到实时」恢复跟踪。
- 拓扑使用固定网格。点击左下角「全屏」铺满显示器，系统限制全屏时自动铺满应用窗口，按 Esc 退出。
- 安装 2.0.7 后，后续更新支持并行下载、自动重试和断点续传，下载时可查看进度与实时速度。

### 2.0.6 工作区、实验和上下文

- 新建工作区时可选择存放目录，路径保存在 CordiSwarm 用户配置中。Windows 安装向导提供安装目录选择页。
- 实验结果关联当前研究运行，可导出 Markdown、CSV、PDF 和 Word，导出文件保存到当前工作区的 `exports` 并登记为会话产物。
- 「上下文」显示真实 token 估算、上下文窗口来源、内容分区、工作区、附件、会话产物和记忆状态。
- 「集群协同」拓扑提供浏览器全屏和应用内最大化。会话画布可新建研究任务、重新读取存档，并从顶栏进入 Code。
- 记忆系统可查看、添加、编辑、删除用户记忆，并控制是否使用记忆和自动学习。
- 语音转写自动尝试 OpenAI 风格接口路径，也可配置自定义转写路径。输入框只在对话界面显示。

### 2.0.5 对话与交付

- 点击「思考与执行过程」查看本轮步骤，审批、重要错误和最终答复会留在对话中。
- 输入框上方可选「计划模式」或默认的「目标模式」。前者只读资料、检索和拟定方案。切回目标模式后，发送“按刚才的方案执行”即可继续。模型需支持工具调用。
- 点击麦克风开始录音，再点一次结束。转写结果进入草稿，编辑后再发送。「设置 → 运行时 → 语音输入」可选择浏览器识别或支持 `/audio/transcriptions` 的供应商。桌面自动模式使用供应商，默认模型为 `whisper-1`，需按服务调整。录音会发送给识别服务，可能产生费用。
- 在可写工作区可直接生成中文 PDF 和 Word。文件卡片支持预览、下载、右键复制地址和本机路径。桌面文件链接仅在当前应用连接中有效，跨应用打开请复制本机路径。Word 预览显示内置文档工具生成的正文，其他不支持预览的格式可下载打开。
- 覆盖已有文件或执行命令时，核对内容后点「允许并继续」。拒绝或停止会取消操作。旧版未登记审批的失败请求需要在升级后重新发送。
- 「设置 → 记忆」默认开启本机记忆和自动学习。可说“请记住我偏好简洁的中文回答”，也可添加、修改、删除或关闭记忆。开启时，保存的记忆会作为上下文发送给对话模型。自动学习按明确表述提取信息，不会训练模型。

### 连接模型

1. 在「连接你的 AI 模型」中选择 **OpenAI** 或 **DeepSeek** 并粘贴自己的 API Key。使用兼容服务时填写 Base URL 和接口协议。使用本机 **Ollama** 时请先启动服务并准备好模型。
2. 点击「读取模型」选择可对话的模型，或直接填写模型 ID。点击「保存并进入工作台」，选择「日常」对话或「科研」创建任务。
3. 以后可在「设置 → 供应商 → 快速配置」中更换模型。远程调用可能产生 API 费用。Python、GPU 或 LaTeX 等实验环境按具体任务准备。

<details>
<summary>查看首次配置界面、升级与卸载说明</summary>

![首次连接 AI 模型](./docs/acceptance/model-setup.png)

关闭窗口会一并关闭本机服务。升级前请保存工作并退出应用，再安装新版。会话与工作区位于各自数据目录的 `store` 子目录。

| 系统 | 数据目录 | 密钥保存方式 |
| --- | --- | --- |
| macOS | `~/Library/Application Support/CordiSwarm` | 当前用户的 Mac 钥匙串 |
| Windows | `%LOCALAPPDATA%\CordiSwarm` | 当前 Windows 账户加密保存 |

卸载前可在「设置 → 供应商」中删除相应密钥配置。Mac 上将应用移到废纸篓，Windows 上在「设置 → 应用」中卸载。两种方式都会保留个人数据目录。

</details>

## 工作台预览

![CordiSwarm 工作台](./docs/acceptance/01-home.png)

[并行任务与排队](./docs/acceptance/10-parallel.png) · [蜂群协作全图](./docs/acceptance/09-network.png) · [窄屏监控](./docs/acceptance/08-drawer.png)

## 从源码启动

1. 推荐 Node.js 24 LTS，已在 Windows、Node.js 24.16 环境验证。双击 [start.bat](./start.bat)。首次使用会检查 Runtime 和 Web 依赖，缺失时用 npm 安装。缺少 Web 构建时会自动构建。下载依赖需要联网。
2. 启动器在服务就绪后打开 [本机工作台](http://127.0.0.1:8123)。保持终端运行，按 Ctrl+C 关闭服务。
3. 打开「设置 → 供应商」。首次使用时请检查当前模型的密钥配置。可选择「DeepSeek 官方」并点击「设为当前供应商」，或添加其他兼容服务。使用自己的 API 密钥，也可在启动前配置对应的环境变量。使用远程模型会将请求发送给相应供应商，费用取决于该服务。启动器不会自动切换模型或安装 Ollama。
4. 选择「日常」开始对话。选择「科研」可描述研究问题、数据、模型或基线、评价方法和期望产物。涉及 Python、GPU、LaTeX 的任务需要按具体计划准备相应环境与资源。
5. 审阅实验命令和资源路径后批准计划。已批准的任务会继续执行。可随时在主会话暂停、继续或终止。

未配置模型时仍可打开界面、查看已有记录和导出可用结果。底部“运行时已连接”表示浏览器可以访问本机 Runtime，模型状态请在供应商设置中确认。

### 常用操作

| 需求 | 操作 |
| --- | --- |
| 查找会话和功能 | 按 Ctrl+K，输入标题、消息内容或功能名，用方向键和回车选择 |
| 置顶、收藏、监控 | 在会话行打开「…」。左栏支持按收藏、最近访问和状态筛选 |
| 跨会话工作 | 右栏选择独立会话或「跟随主会话」。右栏只读，点击「切换到主会话」后可操作 |
| 查看蜂群 | 在「协作网络」选择成员或任务节点查看分工、依赖、进度和通信。点击「展开网络」查看全图 |
| 处理通知 | 顶部铃铛汇集审批、待回答、阻塞、失败和实验完成。点击条目打开所属会话 |
| 继续输入 | 草稿和附件路径按会话保存。模型响应期间可追加消息，已提交内容进入原会话的服务端队列 |
| 调整界面 | 拖动两侧分隔线改变宽度。窄屏改用抽屉。「设置 → 外观」可选深色、浅色和跟随系统 |
| 核对结果 | 打开「实验结果」，点击数值、日志或代码查看原始证据，点击 CSV 或 Markdown 下载 |

## 调度和恢复

- 每个 Runtime 默认最多推进两个获批运行，其他运行按到达顺序等待。计划内按依赖执行。实际进程数还受主机 `maxConcurrentJobs` 限制。等待主机资源不会消耗重试次数。
- 对识别为临时故障的实验，首次失败后最多自动重试两次。缺少资源、命令确定性失败、需要审批或研究方向变化时等待人工处理。
- 重启时检查作业身份，跳过已有成功指标的实验。进行中的实验可能从头重新执行。要恢复训练内部的迭代位置，实验脚本自身需要支持检查点。进程身份无法确认时先核对作业和日志。
- 暂停和终止优先于自动推进。手动停止后重启不会自动继续。改变方向的旧计划不能通过「继续」绕过新审批。

## 实验输出契约

每个实验在独立运行目录执行。脚本应将指标 JSON 写入环境变量 `CORDISWARM_METRICS_FILE` 指定的文件。兼容旧版目录中的 `metrics.json`。推荐同时写入划分和单位。

```json
{
  "latency_ms": 2.5,
  "hits": 1600,
  "$meta": {
    "split": "test",
    "units": { "latency_ms": "ms", "hits": "次" }
  }
}
```

数值为格式示例。数据集来自计划的 `datasetRef`。旧脚本未提供划分时沿用评估器默认值 `test`。无量纲指标请明确写入单位 `1`。仅当实验成功，且名称、数据集、划分、单位一致时，显示当前值减基线值的差。多个基线中选取计划内首个匹配项。缺测、单位未知或不可比时显示“—”。负差值的含义取决于指标方向。

[实际检索脚本](./docs/acceptance/evidence/lookup.mjs) · [原始指标和日志](./docs/acceptance/evidence/) · [CSV 样例](./docs/acceptance/lookup.csv)

## 数据与接口

- [项目配置](./.cordiswarm/settings.yaml) 定义工作目录与模型预设。默认数据在 `runtime/store/`，包括会话、运行、作业、日志及工作区。复制或备份前先停止服务。
- `web-ui` 的增量保存覆盖对应字段，主题、左右栏、会话、草稿与插件面板共用同一入口。离线修改暂存在当前页面，重连后补写。离线时请勿刷新或关闭页面。
- `runtime/store/executions/<运行编号>.json` 按运行记录实验进度、资源映射、作业引用和失败次数。界面读取实际数据。[验收示例](./docs/acceptance/) 与运行时存储分开保存。
- 接口统一使用 `POST /rpc`，请求形如 `{"method":"agent.session.activity","params":{}}`。

| 方法 | 主要参数与结果 |
| --- | --- |
| `agent.session.activity` | 无需参数。返回批量会话状态、待处理类型、实时进度、子代理活动与排队位置 |
| `agent.session.list` | 支持工作区、关键词、偏移和条数。摘要包含运行与交互状态 |
| `swarm.run.results` | 传入 `runId` 和所属 `sessionId`，返回各实验的状态、尝试与失败次数、指标、日志和产物引用 |
| `swarm.artifact.read` | 传入 `sessionId` 和 `artifactId`，核对原始内容 |

## 启动检查和开发

### 发布新版桌面程序

1. 完成改动后，更新 [desktop/release-notes.md](./desktop/release-notes.md)，在开头用 `- ` 写最多三条更新摘要。将 [desktop/version.txt](./desktop/version.txt) 改成更高的三段式版本号，例如 `2.0.4`。请把这两处修改和代码一起推送到 `main`。
2. 在 [Prepare desktop release](https://github.com/LikeLance/CordiSwarm-2.0/actions/workflows/desktop-release.yml) 查看进度。Windows、Apple 芯片 Mac 和 Intel Mac 测试全部通过后，系统生成带两个安装包的草稿。如果修复了打包错误，可在同一页选择 Run workflow 从 main 重试。
3. 在 [Releases](https://github.com/LikeLance/CordiSwarm-2.0/releases) 核对草稿的版本号、说明和两个安装包，设为最新正式版并点击 Publish release。普通代码提交、草稿和预发布版不会触发客户端提醒。已发布的版本请保留原安装包，下一次改动使用更高版本号。

在 macOS 上安装 Xcode 和 Node.js 24，从 Git 仓库根目录运行 `bash desktop/macos/build.sh` 生成 `output/macos/CordiSwarm-macOS-universal.dmg`。运行 `bash desktop/macos/verify.sh` 可挂载安装包，复制到临时目录，使用隔离数据测试启动、模型设置与重启。浏览器测试需要 Playwright 的 Chromium。参见 [macOS 构建与双架构测试](./.github/workflows/macos.yml)。

在 Windows x64 上使用 PowerShell 7、Node.js 24 和 .NET Framework 4.8，从 Git 仓库根目录运行 `./desktop/build.ps1` 生成 [Windows 安装包](https://github.com/LikeLance/CordiSwarm-2.0/releases/latest/download/CordiSwarm-Setup-x64.exe)。本机输出路径为 `output/desktop/CordiSwarm-Setup-x64.exe`。安装后可用 `node desktop/smoke.mjs "$env:LOCALAPPDATA\Programs\CordiSwarm"` 在隔离目录验证首次设置、密钥加密、重启和兼容对话接口。此测试需要 Playwright 的 Chromium。

在本项目根目录用 PowerShell 7 运行。若端口被占用，可先设置 `$env:RUNTIME_PORT = '8124'`。不需要自动打开浏览器时设置 `$env:CORDISWARM_NO_BROWSER = '1'`。

```powershell
.\start.bat --check
node scripts/verify-restart.mjs
```

开发构建和测试使用隔离目录。修改 Web 源码后需要重新构建。运行 Playwright 前，本机需有 Chromium，可在 web 目录通过 `npx playwright install chromium` 安装。

```powershell
$env:SWARM_STORE_DIR = Join-Path $env:TEMP ('cordi-test-' + [guid]::NewGuid())
npm --prefix runtime run build
npm --prefix runtime test -- --maxWorkers=4 --minWorkers=1 --testTimeout=150000
npm --prefix web run build
npm --prefix web test -- --maxWorkers=4 --minWorkers=1
node web/scripts/verify-v2.mjs
node web/scripts/verify-menus.mjs
node web/scripts/verify-conversations.mjs
node web/scripts/verify-parallel.mjs
Remove-Item Env:SWARM_STORE_DIR
```

浏览器验收会在本机 `output/` 目录中生成截图和示例导出。可选执行 [check-model.mjs](./scripts/check-model.mjs) 进行独立模型连通测试。它使用临时配置，检测到有效的官方预设和密钥后会发出一条固定短请求。
