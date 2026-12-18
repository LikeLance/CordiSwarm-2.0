# UI 与流式传输审计（2026-09-17，只读）

> 方法：只读通读流式链路三端——客户端解析（`web/src/lib/rpc.ts`）、客户端状态机（`web/src/stores/workspace.ts`、
> `web/src/components/ui/ConversationView.vue`）、服务端路由与缓冲（`runtime/src/server.ts` 的 `/rpc/stream`、
> `runtime/src/swarm/session-stream.ts`）。**未修改任何文件**，也未启动服务。
> 说明：`runtime/src/swarm/session-stream.ts` 在本次审计时是未跟踪的新文件（另一会话正在写），
> 因此本文把它当作"在制的目标形态"来对照，而不是当成既有实现来评判。

## 一、发现（按严重度）

### S1 长会话事件应用是 O(n²)，且每个事件触发一次响应式写入 —— 卡顿
证据：`web/src/stores/workspace.ts:710-718`（`applyRunEvents`：每次调用都重建 sequence 集合、
数组展开 + `sort` + `slice`，并写一次 `runEvents.value`）与 `:756`（SSE 回调**逐事件**调用它）。
影响：一次运行几千个事件时，单次写入成本随已存事件线性增长，且每次写入都触发 Vue 更新与 DOM 补丁；
表现为流式过程中界面周期性掉帧、滚动发涩、输入延迟。
最小修复：把"接收"与"应用"解耦——SSE 回调只 push 进一个待处理队列，用 `requestAnimationFrame`（或 30–60 ms 定时器）
批量合并后一次性写 store；sequence 去重改用 `Map/Set` 常驻维护，`sort` 仅在补读（catch-up）路径使用。
验收：单次运行 5,000 个事件时，主线程长任务（>50 ms）数量为 0；现有 `web/src/stores/__tests__/workspace-session.test.ts` 全绿。

### S2 服务端以 250 ms 轮询代替推送 —— 文本成块、延迟固定
证据：`runtime/src/server.ts:1666-1694`（`pump` + `setInterval(pump, 250)`，每 tick 最多 500 条）。
影响：无论上游多快，UI 每 250 ms 才看到一批；token 级流式变成"每 0.25 秒蹦一段"，
且每个客户端每 tick 都要读一次存储。新写的 `session-stream.ts`（`publish`/订阅/序号/环形缓冲 + `read(afterSequence)`）
正是替代它的推送形态，但**该路由尚未接入它**。
最小修复：路由订阅 hub 的 `listener`，事件到达即 `res.write`；保留一个低频心跳（见 S4）与 `read()` 仅用于断线首帧补发。
验收：端到端首个 delta 的可见延迟 < 50 ms（本机测量）；同一运行的 `readRunEvents` 调用次数从 ~4/s 降到 0（补读除外）。

### S3 `reconnect_required` 被客户端静默忽略 —— 中断后必须等 1 秒且状态闪断
证据：客户端 `web/src/stores/workspace.ts:755` 直接 `return`；服务端在缓冲滚过时发该事件并**关闭**流
（`runtime/src/server.ts:1673-1680`）；客户端随后走 `:761-768` 的"标 offline → sleep(1000) → catchUpEvents"。
影响：用户看到"离线"闪一下、文本停 1 秒再补齐；若补读也失败，则进入无退避的循环且**没有任何可见错误**。
最小修复：收到 `reconnect_required` 立即就地补读（不标 offline、不 sleep），并把最终失败暴露为可见的
"流已中断，正在重试（第 N 次）"状态。
验收：注入"缓冲滚过"场景时，UI 不出现 offline 闪烁，且文本补齐发生在 200 ms 内。

### S4 没有 SSE 心跳帧 —— 部署路径可能被中间层掐断
证据：`runtime/src/server.ts:1644-1658` 只设了响应头，没有周期性注释帧；部署链路经过 cloudflared（`swarm.liteblacksheep.asia`）。
影响：模型思考或工具执行期间连接静默数十秒时，中间层/代理可能回收连接，客户端表现为"莫名断流"。
最小修复：每 15 s 发送 `: ping\n\n`（或在无事件时发 `event: heartbeat`），并设 `retry:` 提示浏览器重连间隔。
验收：静默 60 s 的连接仍存活（用 `curl -N` 观察心跳）；经 cloudflared 的会话不再出现无事件断流。

### S5 重连策略过于粗糙
证据：`web/src/stores/workspace.ts:761-768`（固定 1 s，无退避、无上限、无用户可见失败态）。
影响：服务端不可用时以 1 Hz 持续打点；长时间失败对用户表现为"永远在转圈"。
最小修复：指数退避（1/2/4/8 s，上限 15 s）+ 连续失败计数；超过阈值显示可点击的"重新连接"。

### S6 客户端静默丢弃畸形事件 —— 丢字无痕迹
证据：`web/src/lib/rpc.ts:74-82`（`JSON.parse` 失败即忽略，无计数、无日志、无提示）。
影响：一旦出现截断帧，用户只看到"少了一段"，无法自查也无法反馈。
最小修复：解析失败计数 + 保留最近一条原始片段，并在状态区暴露"dropped: N"（或 console.warn 一次）。

### S7 消息 Markdown 每个 delta 全量重解析 —— 长回答越写越慢
证据：`web/src/components/ui/ConversationView.vue:121-128`（缓存以 `message.id` 为键、以 `text` 判等，
而流式期间 text 每帧都变 → 每帧必然 miss 并整篇重解析）。
影响：长回答的解析成本随长度线性增长、总成本二次增长；与 S1 叠加造成明显卡顿。
最小修复：解析按时间节流（如 30–60 ms 或 rAF），或做增量解析（只解析新增片段并拼接已定稿块）；
渲染层保持"最后一个块可变、其余块冻结"。
验收：8,000 字回答流式期间 `parseMarkdown` 调用次数 ≤ 长度/节流窗口，且滚动稳定。

### S8 事件窗口不一致 —— 早期事件在 UI 侧不可恢复
证据：客户端只保留最近 500 条（`workspace.ts:714`），服务端缓冲 200 条（`session-stream.ts` 的 `bufferSize`）。
影响：当 UI 需要回看较早事件（例如重连补读）时，服务端已滚过 → 触发 S3 的 reconnect 循环；且两端窗口语义不同容易误判"补读成功"。
最小修复：统一语义——服务端缓冲 ≥ 客户端窗口（或客户端窗口改为"按运行重置"），并在 `read()` 返回 `missed` 时明确要求重新同步会话（hub 已有该字段，路由需消费）。

## 二、修复顺序（编排）

| 批次 | 目标 | 项目 | 理由 |
|---|---|---|---|
| **第 1 批：不丢内容（正确性）** | 任何情况下用户都能看到完整输出 | S3 → S6 → S8 → S2（接入 hub） | 先把"丢/卡死/静默"消灭；S2 与 S8 属同一处改造（hub 迁移），一起做最省 |
| **第 2 批：流得顺（体感）** | 文本连续、滚动不抖 | S1 → S7 → S2（推送替代轮询） | 依赖第 1 批确定的事件通道；两处客户端批处理可独立完成 |
| **第 3 批：断得住（稳健性）** | 断网/代理回收后自愈且可见 | S4 → S5 | 属传输层加固，改动小、风险低 |
| **第 4 批：看得清（界面）** | 与前端的改版提案合并 | 见 PR #2 复核：≤860 px 断点、`aria`/`role` 规范、屏↔组件映射 | 属设计层改动，需要与改版提案一并落，不阻塞前三批 |

## 三、与在制工作的边界

- 本文是**只读审计**；`runtime/src/swarm/session-stream.ts` 属另一会话在制文件，我未改动。
- S2/S8 需要改 `runtime/src/server.ts` 的流路由（把轮询换成 hub 订阅）——建议由正在写 hub 的会话一并完成，
  避免两人同时改同一处。
- S1/S7 是**客户端侧**、且落在 `web/src/stores/workspace.ts` 与 `web/src/components/ui/ConversationView.vue`，
  与 hub 迁移不冲突，可以独立进行（需补测试：`web/src/stores/__tests__/workspace-session.test.ts` 已有订阅桩可扩展）。

## 四、验收基线（做之前先量一次）

建议在动手前记录：单次 5,000 事件运行的主线程长任务数、8,000 字回答流式期间的 `parseMarkdown` 调用次数、
首 delta 可见延迟、静默 60 s 连接存活与否。四项都能用本机 + `curl -N` + 浏览器 Performance 面板量到，
这样第 1–3 批的收益可对照，而不是"感觉快了"。
