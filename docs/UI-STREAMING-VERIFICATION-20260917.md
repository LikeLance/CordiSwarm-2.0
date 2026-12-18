# 独立验证：流式修复的闭环情况（2026-09-17，只读复核 HEAD `0aa902f`）

> 对 `docs/UI-STREAMING-AUDIT-20260917.md` 的 S1–S8 逐条复核，核对 `9db4b48`、`0aa902f` 两个提交是否
> 真的闭环。**只读**：未修改任何受版本控制的文件。结论摘要：**两个提交修好了新的"会话轮次"通路，但审计所针对的
> "研究运行"通路基本原样未动**，因此多数条目的验收标准并未达成。

## 一、逐条状态

| 条目 | 状态 | 证据 |
|---|---|---|
| S1 长会话事件应用 O(n²) | **OPEN** | `web/src/stores/workspace.ts:714-722`（applyRunEvents）+ `:760`（每事件一次调用）与审计时字节等价（仅因新增 `sequence` 字段多 4 行）；无接收/应用解耦、无常驻 Set、每次仍排序。新的轮次通路还多了一处**未批量**的逐事件写入（`:946-947`） |
| S2 250 ms 轮询代替推送 | **PARTIAL** | 新路由 `agent.turn.stream` 已改为 hub 订阅后逐事件 `res.write`（`runtime/src/server.ts:1661`）；但审计所指的 `swarm.run.stream` 原样保留 `setInterval(pump, 250)` + 每秒 4 次 `readRunEvents`（`server.ts:1714-1747`），而 UI 的运行事件面板仍然订阅这条路由 |
| S3 `reconnect_required` 被静默忽略 | **PARTIAL** | 轮次通路已修（`workspace.ts:1030-1033`：重置游标 + 立即刷新，不再闪断、不再固定 sleep 1 s）；审计所指通路仍是静默 `return`（`:759`）+ 离线闪烁 + 固定 1 s（`:769-772`）。且"流中断，第 N 次重试"这类状态在全仓不存在 |
| S4 无 SSE 心跳 | **PARTIAL** | `server.ts:1663-1665` 每 15 s 发 `: ping`，但只在 `agent.turn.stream`；`swarm.run.stream`（`server.ts:1692-1700`）仍可静默数分钟 |
| S5 重连策略粗糙 | **OPEN** | `workspace.ts:1041` 与 `:771-772` 两处重连循环都是固定 1000 ms，无指数退避、无上限、无失败计数、无可点击重连 |
| S6 畸形事件被静默丢弃 | **OPEN** | `web/src/lib/rpc.ts:81` `catch { /* ignore malformed event */ }` 未变：无计数、无 `console.warn`、无 UI 暴露；类型未知但格式合法的事件也由 if 链静默忽略（`workspace.ts:1011-1033`），无测试覆盖 |
| S7 Markdown 每个 delta 全量重解析 | **OPEN** | `ConversationView.vue:121-130` 的缓存键含**文本相等**判断，流式期间每个 delta 都未命中 → 每次渲染都全量重解析不断增长的 Markdown；全仓无 rAF/throttle |
| S8 事件窗口不一致 | **PARTIAL** | hub 缓冲 200（`session-stream.ts:30`）< 客户端请求窗口 500（`workspace.ts:718`）；`missed` 时服务端把**仍持有**的事件丢弃（`session-stream.ts:59-69`），客户端又把游标重置为 0 且忽略 `latestSequence` → 一旦发生 rollover，此后每次重连都判定为 `missed`，只能退化为整体 `agent.session.get` |

## 二、五个关键问题的答案

1. **两条通路并存且都活着**：`rpc.streamRaw` 在 web 侧恰好两个调用点——`workspace.ts:1004`（`agent.turn.stream`，聊天文本与打字状态）
   与 `workspace.ts:754`（`swarm.run.stream`，`RunControlBar.vue:15` 渲染的运行事件）。**修在新路由上的改动不会流到运行事件面板**，
   S2/S3/S4/S8 的审计代码仍在服务 UI 实际使用的另一条通路。
2. **序号窗口是"一次性"的**：客户端发 `afterSequence: turnCursor`（`:1006`），服务端 `read(cursor)` 判定 `missed` 后**只回一个
   `reconnect_required` 且不回放**，随后订阅（`server.ts:1654-1661`）；`session-stream.ts:59-69` 里 `missed => events: []`。
   客户端收到后把游标置 0 并忽略事件里的 `latestSequence`——缓冲满 200 后 `read(session, 0)` 必然 `missed`，
   因此长会话**每次刷新页面都会走这条退化路径**。
3. **畸形/未知帧既不计也不报**（`rpc.ts:81`）；`: ping` 心跳注释按设计被 data 行过滤器跳过，与畸形帧无法区分。
4. **测试确实断言了行为，但没有覆盖验收标准**：`runtime/tests/session-stream.test.ts` 断言了编号与续传
   （`resumed.events.map(e=>e.sequence)===[5]`、`stale.missed===true`、`stale.events===[]`）、真实 HTTP 上 `agent.turn.stream`
   的增量拼接（`"你好世界"`）、以及非流式回退；`web/.../workspace-session.test.ts` 断言了占位符清理、分页合并与乐观回显去重。
   **心跳、路由级 `afterSequence` 回放、`reconnect_required` 处理、丢帧计数、存储写入批处理（S1）、Markdown 节流（S7）都没有断言。**
5. **回归风险仍在**：每个 delta 都重建整个 messages 数组（`workspace.ts:946-947`），不断增长的占位文本在下次渲染时全量重解析
   （`ConversationView.vue:123-129` 经 `:368`）→ 每轮 O(消息数) + O(文本长度)，整体二次；运行通路在每次 250 ms tick 里
   最多收 500 个事件，每个事件各自 `applyRunEvents`（`:760`），每次都重建 Set、排序、切片。

## 三、审计未列出的新缺陷

- **N1｜服务端驱动的"生成中"状态被中途覆盖**：`workspace.ts:1587` 的 `typing.value = sendInFlight > 0` 在
  `waitForSessionUpdate` 返回后执行，而后者在**第一个 delta/turn_state 到达时**就返回（`:1505-1517`），于是
  `:1020-1022` 刚设好的 `turn_state(running=true)` 立刻被覆盖为 false，此后直到 `:1040` 才再有 `running=false`。
  后果：本轮剩余时间里既没有"生成中"行，也没有停止按钮（消费方 `ConversationView.vue:184`、`:398`、`ComposerControls.vue:35`）。
  复现：发任意一条消息，请求约 1 s 内返回且 `ws.typing===false`，而 `agent.session.get` 仍报 `turn.running===true`。
  （该覆盖行早于 `0aa902f`，但它恰好抵消了 `0aa902f` "typing 由服务端轮次状态驱动"的设计。）
- **N2｜工具流事件发布了但无人消费**：`agent-session.ts:959-974` 发布 `tool` 的 running/ok 事件，而 web 处理器没有
  `tool` 分支（`workspace.ts:1007-1033`）；`ConversationView.vue:58-61` 读的 `message.state` 在 `projectServerMessage`
  （`workspace.ts:687-711`）里从未被赋值，故 `flowState()` 恒为 `'ok'`。复现：触发一个 30 s 的 `command` 工具，
  SSE 上确有 `{"type":"tool","state":"running"}`，但界面直到工具结束（`agent-session.ts:975`）才出现任何行。
- **N3｜工具名累加可能拼接重复**：`runtime/src/providers/client.ts:675`
  `name: delta.name ? (current.name + delta.name).trim() : current.name`——若某 OpenAI 兼容服务在多个分片里重复给出**完整**工具名，
  会得到 `write_filewrite_file` 并导致工具派发失败。置信度低（取决于服务端行为），但累加器没有防重保护。

## 四、测试命令与结果

| 命令 | 结果 |
|---|---|
| `runtime: ./node_modules/.bin/vitest run tests/session-stream.test.ts` | 3 passed |
| `runtime: ./node_modules/.bin/vitest run` | 139 files / 1065 passed, 5 skipped（241.63 s） |
| `web: ./node_modules/.bin/vitest run src/stores/__tests__/workspace-session.test.ts` | 16 passed |
| `web: ./node_modules/.bin/vitest run` | 25 files / 123 passed, 14 skipped（1.62 s） |

未跳过任何测试；未运行 `build`（属编译步骤而非测试）。

## 五、清理说明

验证过程中执行 `pnpm test` 触发了 pnpm 的隐式安装，生成了两个**未被跟踪**的文件
（`runtime/pnpm-lock.yaml`、`runtime/pnpm-workspace.yaml`，后者只是 pnpm 的 `allowBuilds` 存根）。
两者在仓库历史中从未被跟踪、根目录也没有 pnpm workspace 配置，故已删除以恢复原状；`runtime/node_modules` 由该次安装补齐。
`git status` 现已干净，HEAD 仍为 `0aa902f`。

## 六、按优先级的最小闭环建议

1. **S3 → S6 → S8 → S2（正确性）**：把轮次通路上已验证的那套（心跳、`reconnect_required` 处理、`afterSequence` 回放、丢帧计数）
   同样接到 `swarm.run.stream`，并把客户端窗口 500 调到 ≤ 服务端 200（或让服务端缓冲随窗口增大）；
   `missed` 时应回放**仍持有**的事件而不是清空。
2. **S1 → S7（顺滑度）**：接收与应用解耦 + 每帧一次批量提交；流式期间对 Markdown 解析加节流/增量。
3. **S4 → S5（健壮性）**：两条通路都加心跳与指数退避，并把重试状态显示出来。
4. **N1（新发现，最影响手感）**：不要让 `waitForSessionUpdate` 的返回覆盖 `turn_state`；`typing` 只由服务端轮次状态驱动。
