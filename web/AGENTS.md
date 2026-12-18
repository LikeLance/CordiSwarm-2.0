# Web Module Rules

本目录负责 Vue 3 工作台、Pinia 状态、会话画布和 Cluster 观测界面。根目录 `AGENTS.md` 优先级更高，本文件约束前端实现细节。

## 数据与状态

- 生产组件只消费 `lib/rpc.ts`、Runtime archive 和真实 LLM 状态；`test-fixtures.ts` 只允许测试引用。
- RPC 失败显示空态、错误态或未连接状态；不得回填示例会话、示例模型、固定 AUC 或伪造成功总结。
- 状态归属保持单一：共享数据放 Pinia store，组件通过 store 和事件交互，不创建平行假状态树。
- 会话消息必须区分 user、tool、status、product、reasoning 和 assistant text，历史轨迹不能伪装成普通回答。

## 会话 UI

- DSH 参考布局保持侧栏、composer、模型控件、轨迹页和上下文页的层级关系。
- `<think>...</think>` 内容进入默认收缩的思考区域，正文移除思考标签。
- 会话列表只展示真实 archive 团队；空 archive 首屏保持空。
- 消息区使用固定视口高度、`min-height: 0` 和内部 `overflow-y: auto`；长文本必须换行，输入栏和状态栏保持可见。
- 模型选择和思考强度控件只显示 Runtime 返回的真实供应商和模型。

## 验收

- `npm run build` 必须通过；组件测试使用独立 store 或只读真实快照。
- 浏览器验收经 SSH 隧道访问 Runtime，点测空存档、新会话、真实目标、工具调用、思考折叠、真实流式输出和长文本滚动。
