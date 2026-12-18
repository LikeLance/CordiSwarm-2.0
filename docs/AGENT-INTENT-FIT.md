# CordiSwarm 人类意图拟合开发契约

- 更新日期：2026-09-09
- 适用范围：`runtime/`、`web/`、`knowledge/`、`docs/` 的设计、实现、测试和复盘

## 核心目标

CordiSwarm 以人类目标为参照，驱动 Agent 在连续执行轮次中逐步贴近用户的想法。系统保留探索、推理和方案生成空间，同时把人的目标、验收标准、约束和证据要求转化为可观察的运行契约。

目标拟合链路：

```text
人类意图
  → IntentContract（目标、标准、约束、证据要求）
  → Explorer / Worker / Validator 共同读取
  → 执行产物与门禁证据
  → IntentFit（逐标准对齐、差距、下一步）
  → intent feedback 注入下一轮
  → 结论、经验和审计报告
```

## 意图合同

运行时合同由 `HumanIntent` 表示：

| 字段 | 含义 |
|---|---|
| `objective` | 人类希望系统完成的目标 |
| `criteria` | 可验收标准；每项绑定一个 `evidenceKey` |
| `constraints` | 执行过程需要持续遵守的约束 |
| `evidenceRequirements` | 交付时必须出现的证据入口 |

当前运行证据键：

| `evidenceKey` | 运行来源 |
|---|---|
| `gates.pass` | 实验门禁结果 |
| `experiment.valid` | 实验产物完整性 |
| `tasks.converged` | 三角色任务终态 |
| `experience.recorded` | 跨任务经验落库 |

示例：

```json
{
  "objective": "验证医学影像二分类统计报告",
  "criteria": [
    {
      "id": "quality-gate",
      "description": "实验结果满足质量门",
      "evidenceKey": "gates.pass",
      "required": true,
      "weight": 1
    }
  ],
  "constraints": ["结论可复核"],
  "evidenceRequirements": ["experiment.metrics", "experiment.gates"]
}
```

## 运行时落点

- `runtime/src/swarm/intent-fit.ts`：合同规范化、逐标准拟合、差距反馈。
- `runtime/src/swarm/types.ts`：`HumanIntent`、`IntentAlignment` 进入 Team、BrainInput、Outcome 和 TeamRunSummary 契约。
- `runtime/src/swarm/team.ts`：建队时保存人类意图合同。
- `runtime/src/swarm/coordinator.ts`：每轮把意图与拟合状态交给角色大脑，使用差距反馈推动下一轮，最终保存拟合快照。
- `runtime/src/server.ts`：`swarm.create_team` 接受 `intent` 参数。

## Codex 开发步骤

1. 先读取目标合同，确认 `objective`、`criteria`、`constraints` 和 `evidenceRequirements`。
2. 将设计判断绑定到可观察证据，优先复用已有事件、产物、门禁、报告字段和状态机。
3. 把每个新能力接入 `IntentAlignment`，让 Agent 在下一轮收到结构化差距和下一步动作。
4. 为对齐、差距、证据缺失、轮次收敛和回滚分别添加测试。
5. 交付时报告 `alignment.status`、`alignment.score`、开放差距、下一步动作和验证命令。

## 验收口径

一次运行完成时，至少应具备：

- 人类意图合同已落盘或可从 Team 恢复。
- 每个 required criterion 有明确 `evidenceKey`。
- 每轮可查询当前 `IntentAlignment`。
- 差距会形成 `intent` 来源反馈并进入后续角色输入。
- 最终摘要、Outcome 或报告包含拟合状态和证据说明。
- `npm run build`、相关 Vitest 测试和 `git diff --check` 通过。
