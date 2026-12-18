# CordiSwarm 项目结构

## 顶层职责

```text
CordiSwarm/
├─ runtime/                 Node + TypeScript 运行时、RPC、蜂群和分布式执行
├─ web/                     Vue 3 工作台与 Cluster 观测界面
├─ knowledge/               科研知识图谱、原则、预扫描规则、配方和操作文档
├─ scripts/                 确定性 Python 知识 CLI
├─ native/                  Rust 知识引擎与优化器实现
├─ gateway/                 Rust 网关程序
├─ docs/                    架构、需求、机制完整性和开发契约
├─ references/              按需加载的知识图谱规范
└─ agent-workbench.design/  工作台设计稿与设计验证产物
```

## Web 分层

```text
web/src/
├─ lib/                     RPC、持久化和共享数据契约
│  ├─ rpc.ts                Runtime RPC 客户端
│  ├─ archive-types.ts      运行存档与拟合快照类型
│  ├─ runtime-types.ts      Runtime 状态与能力类型
│  ├─ cluster-types.ts      Cluster 数据契约
│  └─ persist.ts            项目内 UI 状态持久化
├─ stores/                  Pinia 状态编排
└─ components/              工作台、Workflow 和 Cluster 视图
```

## Runtime 分层

```text
runtime/src/
├─ shared/                  跨模块基础设施
│  ├─ ids.ts                时间戳和短 ID
│  └─ json-store.ts         JSON / 文本原子写入与读取
├─ capabilities/            能力契约、注册表和内置能力装配
│  ├─ types.ts              Service / Provider / Rail 契约
│  ├─ registry.ts           mount / unmount / call / Rails
│  └─ builtins.ts           内置能力唯一注册表
├─ plugins/                 知识、检查器和实验执行能力实现
├─ providers/               LLM 供应商、协议和 Ollama 生命周期
├─ swarm/                   单任务科研闭环
│  ├─ types.ts              蜂群领域数据契约
│  ├─ coordinator.ts        Explorer / Worker / Validator 编排
│  ├─ intent-fit.ts         人类意图合同与拟合反馈
│  ├─ brain.ts              DeterministicBrain / LLMBrain
│  ├─ state-machine.ts      任务状态迁移
│  ├─ feedback.ts           反馈排序、去重和限流
│  ├─ context-manager.ts    上下文预算和压缩
│  ├─ experience.ts         跨任务经验
│  ├─ evolution.ts          outcome / digest / lessons
│  ├─ store.ts              运行存档和完整性校验
│  ├─ benchmark.ts          蜂群基准
│  └─ audit.ts              独立审计
├─ distributed/             进程内确定性分布式运行时
│  ├─ consensus/            gossip / PBFT / federated
│  ├─ diagnostics/          轨迹、异常、根因和自进化
│  ├─ evaluation/           Agent 评测、漂移和优化
│  └─ checkpoint / recovery / transaction / state-share
├─ kernel.ts                Cordis 内核适配
├─ bridge.ts                Python CLI 参数化桥
└─ server.ts                RPC、静态托管和 CLI 组合入口
```

## 共享规则

| 场景 | 统一入口 |
|---|---|
| 生成运行时间和短 ID | `runtime/src/shared/ids.ts` |
| JSON 或文本原子写入 | `runtime/src/shared/json-store.ts` |
| 注册内置能力 | `runtime/src/capabilities/builtins.ts` |
| 能力生命周期与 Rails | `runtime/src/capabilities/registry.ts` |
| 人类目标、证据和拟合 | `runtime/src/swarm/intent-fit.ts` |
| 运行存档 | `runtime/src/swarm/store.ts` |

## 多实现职责

| 目录 | 责任 |
|---|---|
| `scripts/` | Python 知识引擎参考实现与可复现实验脚本 |
| `native/` | Rust 性能实现与优化器实验，保持输入输出契约一致 |
| `runtime/src/plugins/` | Runtime 能力适配层，统一通过 Provider 暴露给蜂群 |
| `gateway/` | 外部进程入口和服务边界 |

同一能力跨语言实现时，协议和验收字段沿用 Runtime 契约；业务编排集中在 `runtime/src/swarm/`，性能实现集中在 `native/`。

## 依赖方向

```text
server / CLI
  → swarm / providers / capabilities / distributed
swarm
  → plugins / capabilities / shared
distributed
  → shared + distributed 内部协议
plugins
  → bridge / config / capabilities / shared
shared
  → Node 标准库
```

新增模块先选择已有层级和共享入口。跨层复用优先通过明确的契约函数完成，运行时状态由所属领域模块持有。
