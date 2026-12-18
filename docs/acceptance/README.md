# CordiSwarm 2.0 验收示例

[返回项目](../../README.md) · [实验对比](./lookup.md) · [下载 CSV](./lookup.csv) · [运行证据](./evidence/)

以下结果来自 Windows、Node.js 24.16.0 和 Playwright Chromium 下的一轮本地验收。每组测试使用独立存储。公开示例将数据集和 Node 路径改为可移植写法，保留原始测量值。

## 工作台实测

- Runtime 构建通过，1,243 项测试通过，4 项跳过。Web 构建通过，239 项测试通过，14 项跳过。跳过的用例依赖外部插件、模型服务、数据集或权重。
- [浏览器综合验收](../../web/scripts/verify-v2.mjs)覆盖长会话、置顶和收藏、独立草稿、离线编辑后重连、主题切换、侧栏宽度恢复、协作网络节点和证据下载。
- [并行任务验收](../../web/scripts/verify-parallel.mjs)在准备阶段保持任务开放。三个获批任务中两个运行、一个等待。暂停甲后，独立监控栏在 939 毫秒后显示丙已运行。这是一次端到端观测。
- [跨进程恢复](../../scripts/verify-restart.mjs)在首个实验完成后退出进程，再从磁盘恢复。两个实验各启动一次，首个作业编号和指标编号均保持不变。
- [响应性测试](../../runtime/tests/integration/research-responsiveness.test.ts)执行 100 次消息、控制及查询请求。消息受理 P95 为 65.4 ms，预算控制 P95 为 10.0 ms。100 个事件全部按编号和序号匹配，写入至 RPC 可读 P95 为 14.9 ms。该指标不包括浏览器绘制或模型推理。

## 实验对比

[检索脚本](./evidence/lookup.mjs)对[同一份源码](../../runtime/src/swarm/agent-session.ts)运行三组实验。每组各查询 2,000 次，计时范围为查询循环，未计入索引构建时间。下表用于验证实验结果与原始证据是否一致。

| 实验 | 命中次数 | 查询时间 | 与基线之差 | 证据 |
| --- | ---: | ---: | ---: | --- |
| 顺序扫描 | 1,600 | 6.1456 ms | — | [指标](./evidence/metrics-scan.json) · [日志](./evidence/job1jyycrog.log) |
| 集合索引 | 1,600 | 0.1220 ms | −6.0236 ms | [指标](./evidence/metrics-index.json) · [日志](./evidence/jobaw6n3mqm.log) |
| 仅去重并保留线性查找 | 1,600 | 1.1359 ms | −5.0097 ms | [指标](./evidence/metrics-unique.json) · [日志](./evidence/job3ma4aems.log) |

本例使用本地测试计划和检索脚本，实际运行三个 Node 作业，并在进入图稿阶段后暂停。未验证完整的模型自主科研流程或远程主机中断恢复。

## 界面

![主会话和独立监控栏](./10-parallel.png)

![协作网络](./09-network.png)

[深色首页](./01-home.png) · [窄屏对话](./07-mobile.png) · [监控抽屉](./08-drawer.png)
