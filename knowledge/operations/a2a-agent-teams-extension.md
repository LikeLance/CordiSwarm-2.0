# CordiSwarm A2A Agent Teams 扩展（2026-09-18）

协议基线：a2a-protocol.org v1.0（AgentCard / Message / Task / Part）。

## 绑定位置

- 模块：`runtime/src/swarm/a2a.ts`
- RPC：`a2a.agent_card` / `a2a.topology` / `a2a.export` / `a2a.message`
- UI：`web/src/components/cluster/AgentTeamCanvas.vue`（右栏任务管理 →「画布」）

## 扩展 id

`https://cordiswarm.local/extensions/agent-teams.v1`

挂在 `AgentCard.extensions` 与 `Message.metadata`，不改 A2A 规范字段名。

## 扩展字段

AgentCard extensions：

| 字段 | 说明 |
|---|---|
| teamId | 团队 id（与 swarm store 一致） |
| memberId / parentId | 成员与上级（血缘锚点） |
| kind | main / subagent |
| sessionId | 真实 agent 会话 |
| resumable / status / taskTitle | 执行状态 |
| vv | 版本向量 |

Message metadata：teamId、sequence、from、to、kind（task/result/status/note）。

Task metadata：assignee、dependencies、attempt、subject。

## 画布拓扑（a2a.topology）

- 节点：成员卡片，坐标为视觉元数据，可拖拽保存
- 边：spawn（实线）、task（虚线）、message（细线）
- 血缘：parentId；坐标不决定关系（与 synapse 调研结论一致）

## 事实源

投影自 `TeamClusterService.snapshot`，不新建第二套成员状态。删除画布坐标不影响团队与会话。
