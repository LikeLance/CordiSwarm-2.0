# Cordis 文档知识库

来源：DeepSeek Harness 官方文档站点（gh-pages，简体中文）。本目录收录与 **Cordis 插件框架** 相关的全部参考与教程文档，供科研蜂群工作台与知识引擎检索使用。

- 站点根：https://deepseek-harness.github.io/deepseek-harness/
- 抓取时间：2026-08-29
- 组织方式：概念参考 / 核心 API / 教程 / Harness 相关（含生成的 cordis-surface）

## A. 概念参考

| 文件 | 内容 |
|---|---|
| [00-architecture.md](00-architecture.md) | Harness 架构总览：Cordis 定位、Profile 与组合包、核心包 ctx 键、事件域、轮次流程、会话日志、能力 seam、新行为归属位置表 |
| [01-primer.md](01-primer.md) | Cordis 入门：五个核心概念、分发模式表、waterfall 语义、Loader 配置、实践规则 |

## B. 核心 API（生成目录）

| 文件 | 内容 |
|---|---|
| [api-context.md](api-context.md) | 上下文 ctx：extend / isolate / intercept、root / scope / fiber / registry / logger 等环境句柄 |
| [api-events.md](api-events.md) | 事件分发：emit / parallel / serial / bail / waterfall、on / once、DispatchMode |
| [api-fiber.md](api-fiber.md) | Fiber：ctx.effect 可逆副作用、fiber 生命周期与配置 |
| [api-registry.md](api-registry.md) | 注册表：ctx.plugin / ctx.inject、三种插件形态（函数/对象/类）、Inject 声明 |
| [api-service.md](api-service.md) | 服务基类 Service：注册为 ctx.&lt;name&gt;、静态符号成员（init/check/invoke/extend…） |
| [api-inherited.md](api-inherited.md) | 继承接口面：全部 ctx 成员与事件（cordis core + loader / hmr / timer，含 internal/*、loader/*、hmr/*） |

## C. 教程（8 篇）

| 文件 | 内容 |
|---|---|
| [tutorial-index.md](tutorial-index.md) | 教程总览、环境准备、TypeScript 说明 |
| [tutorial-01.md](tutorial-01.md) | 第一个插件：函数/对象/类三种形态、cordis.yml 组合、运行 |
| [tutorial-02.md](tutorial-02.md) | 生命周期与 effect：注册随插件卸载撤销 |
| [tutorial-03.md](tutorial-03.md) | 服务：在 ctx 上公开能力，inject 依赖 |
| [tutorial-04.md](tutorial-04.md) | 事件：类型化事件、广播分发、waterfall 短路 |
| [tutorial-05.md](tutorial-05.md) | 配置：cordis.yml 校验、错误报错 |
| [tutorial-06.md](tutorial-06.md) | 组合与 HMR：配置即插件树、热重载、诊断 |
| [tutorial-07.md](tutorial-07.md) | 进入 harness：注册工具、观察 tools/result、组合运行 |

## D. Harness 相关（含生成的 cordis-surface）

| 文件 | 内容 |
|---|---|
| [reference-capability-seams.md](reference-capability-seams.md) | 能力 Seams 与核心服务全景表（ctx 键 → 角色/实现/消费方/配套插件） |
| [reference-agent-lifecycle.md](reference-agent-lifecycle.md) | Agent 轮次与步骤生命周期时序 |
| [reference-tool-execution-pipeline.md](reference-tool-execution-pipeline.md) | 工具执行流水线：pre/execute/post waterfall、守卫、结果规范化 |
| [reference-subsystems-core.md](reference-subsystems-core.md) | 核心子系统 + 生成的 `cordis-surface` 目录（全部可注入服务与可监听事件） |

> 备注：`reference-subsystems-core.md` 与 `01-primer.md` 因 gh-pages 转译压平/截断，改用 GitHub 仓库原始 Markdown 落盘以保证结构完整；front-matter 中 `source` 仍指向官方站点 URL。

## 检索提示

- 搜「服务/事件/插件/effect」→ A、B 组
- 搜「如何写插件/工具/配置」→ C 组教程
- 搜「ctx.agents / ctx.tools / ctx.llm / 事件名 / cordis-surface」→ D 组
