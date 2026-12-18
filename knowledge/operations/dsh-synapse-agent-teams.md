# dsh-synapse 与 CordiSwarm Agent Teams 实现对照（2026-09-18）

来源：github.com/liangmianya/dsh-synapse（v0.4.1，MIT，DSH Web 插件）；CordiSwarm `runtime/src/swarm/team-cluster.ts`。

## dsh-synapse 是什么

DeepSeek Harness 的 **会话地图插件**，不是多 Agent 运行时。它把 DSH 已提交的 session / turn / fork 投影成画布卡片，再把用户操作经 DSH 原生桥发回。插件不启第二个 HTTP 服务、不改 prompt / 工具 schema / provider 路由。

边界（docs/architecture.md）：

- **事实源**：DSH session log；Synapse 只投影已提交事件。
- **画布元数据**：`$DSH_HOME/synapse/workspaces.json`（workspace 映射、卡片坐标、fork 锚点）；删掉它不删会话。
- **KV-cache**：不改 system prompt / 工具 / 路由，不破坏可复用前缀。

## 会话树数据模型（synapse）

`WorkspaceStore`（index.js）层级：

| 层 | 字段要点 | 说明 |
|---|---|---|
| Workspace | `kind:'dsh'`, `cwd`, `threads[]` | 按 **工作目录** 自动归组会话 |
| Thread | `dshSessionId`, `parentId`, `sourceParentSessionId`, `sourceSeedLength`, `messages[]` | 一个 DSH 会话；`parentId` 为画布线关系 |
| Message | `kind` user/assistant/error, `sourceSeq`, `turn/step`, `process[]` | 投影；工具按 `callId` 折进 assistant |

Fork 对齐：

- DSH `header.parentSession` → `sourceParentSessionId`
- DSH `header.seedLength` 作为 **持久 fork 切点**（`sourceSeedLength`），子会话挂到父会话对应 user turn，而不是任意画布坐标
- 画布坐标仅是视觉元数据，**不决定血缘**（architecture.md 明确）

工具折叠：`tool/call` + `tool/result` 按 `callId` 并进同一 assistant turn 的 `process[]`，不单独成卡。

## CordiSwarm Agent Teams 是什么

**真实多 Agent 执行面**。`TeamClusterService`：

| 能力 | 实现 |
|---|---|
| 建团 | `open({teamId, sessionId})` → 主代理 `kind:main` |
| 派生 | `spawn({teamId, parentId, sessionId, name})` → `kind:subagent`，`resumable` 控制是否可续 |
| 状态 | `setStatus`：working / idle / blocked / done；写 `vv` 版本向量分量 +1 |
| 通信 | `post({from,to,kind})`：task / result / status / note；`to=null` 广播黑板；task 置接收方 working，result 置 idle |
| 快照 | `snapshot({teamId})` 成员树 + 消息 |
| 任务图 | `TeamTask`：dependencies / assignee / attempt / pending→ready→running |
| teamId | `teamIdOf(sessionId)`：会话与团队绑定 |
| 分布式 | 状态带 `VersionVector`，可 gossip 收敛 |

工具面：`team_spawn` / `team_message` / `team_status` / `team_wait` / `team_task_*`；RPC：`cluster.*`（插件持有）。

## 结构对照

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 420">
  <style>
    text { font-family: -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif; }
    .t { font-size: 14px; font-weight: 500; fill: #1a1a1a; }
    .c { font-size: 12px; fill: #333; }
    .n { font-size: 13px; fill: #111; }
  </style>
  <text class="t" x="170" y="28" text-anchor="middle">dsh-synapse（投影层）</text>
  <text class="t" x="510" y="28" text-anchor="middle">CordiSwarm（执行层）</text>

  <rect x="40" y="50" width="260" height="44" rx="8" fill="#e8f0fe" stroke="#90caf9"/>
  <text class="n" x="170" y="77" text-anchor="middle">DSH session log（唯一事实）</text>

  <rect x="40" y="120" width="260" height="44" rx="8" fill="#fff8e1" stroke="#ffe082"/>
  <text class="n" x="170" y="147" text-anchor="middle">projectSession / projectEvents</text>

  <rect x="40" y="190" width="260" height="80" rx="8" fill="#f5f5f5" stroke="#bdbdbd"/>
  <text class="c" x="170" y="220" text-anchor="middle">Workspace(cwd) → Thread(session)</text>
  <text class="c" x="170" y="242" text-anchor="middle">parentSession + seedLength</text>
  <text class="c" x="170" y="260" text-anchor="middle">工具 callId 折叠进 assistant</text>

  <rect x="40" y="295" width="260" height="44" rx="8" fill="#e8f5e9" stroke="#a5d6a7"/>
  <text class="n" x="170" y="322" text-anchor="middle">画布元数据 workspaces.json</text>

  <rect x="380" y="50" width="260" height="44" rx="8" fill="#e3f2fd" stroke="#64b5f6"/>
  <text class="n" x="510" y="77" text-anchor="middle">SwarmStore + TeamClusterService</text>

  <rect x="380" y="120" width="260" height="44" rx="8" fill="#fff3e0" stroke="#ffb74d"/>
  <text class="n" x="510" y="147" text-anchor="middle">open → spawn → post / setStatus</text>

  <rect x="380" y="190" width="260" height="80" rx="8" fill="#fce4ec" stroke="#f48fb1"/>
  <text class="c" x="510" y="220" text-anchor="middle">Team → Member(main/subagent)</text>
  <text class="c" x="510" y="242" text-anchor="middle">sessionId 绑定真实会话</text>
  <text class="c" x="510" y="260" text-anchor="middle">消息 + TeamTask 依赖图</text>

  <rect x="380" y="295" width="260" height="44" rx="8" fill="#ede7f6" stroke="#b39ddb"/>
  <text class="n" x="510" y="322" text-anchor="middle">vv 版本向量 + 分布式收敛</text>

  <line x1="300" y1="230" x2="380" y2="230" stroke="#9e9e9e" stroke-width="1"/>
  <text class="c" x="340" y="220" text-anchor="middle">对照</text>
</svg>
```

## 可借鉴的点（对 CordiSwarm）

1. **血缘锚定用持久切点，不用画布坐标**  
   synapse 用 `seedLength` 锚定 fork；CordiSwarm 画布 / 集群 UI 应把「谁 spawn 了谁、任务依赖边」存在后端，坐标只作视觉层。

2. **投影与执行分离**  
   synapse 不碰模型与工具；CordiSwarm 的 UI/CLI/画布必须继续只读 archive/cluster 快照，不另造假状态树（与 AGENTS.md 一致）。

3. **工具过程折叠**  
   synapse 按 `callId` 折进 assistant 卡片；CordiSwarm 会话 UI 对 tool/status/product 已有独立类型，画布上更应展示「步骤 + 产物入口」，而不是把工具 JSON 当正文。

4. **单实例写锁告警**  
   synapse 对 `workspaces.json` 多进程覆盖只打 stderr 警告；CordiSwarm store 已有 json-store/原子写，集群侧需继续保持事件追加 + vv 合并，避免 last-writer-wins 抹掉成员状态。

5. **工作区 = cwd**  
   synapse 按 cwd 自动建 workspace；CordiSwarm 会话已挂 workspaceId，科研画布可按「工作区 / teamId」双维度切换，而不是只按 team 列表。

## 不宜照搬的点

- synapse **没有** Agent 运行时：不能 spawn、不能跨成员通信、没有任务依赖与状态机。
- 把 synapse 的 thread 树当成「团队」会混淆：fork 是人类探索路径，team 成员是可调度执行单元。
- 画布元数据 last-writer-wins；科研集群状态必须继续走 store + 版本向量。

## 结论

dsh-synapse 是 **DSH 会话拓扑的可视化投影**；CordiSwarm Agent teams 是 **带状态、通信与任务图的执行集群**。对 CordiSwarm 的增量是：把 synapse 式「投影边界 + 持久血缘锚点 + 工具折叠」用于科研画布与集群 UI，而不是用它替代 team-cluster 运行时。
