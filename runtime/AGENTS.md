# Runtime Module Rules

本目录负责 Node.js / TypeScript 运行时、RPC、蜂群协调、分布式执行、LLM 供应商和运行存档。根目录 `AGENTS.md` 优先级更高，本文件只补充 Runtime 特有规则。

## 数据面

- `runtime/store/` 是运行时状态目录，不属于代码提交范围。
- 测试、冒烟和浏览器验收使用临时 `SWARM_STORE_DIR`；生产 store 只接收用户明确发起的真实运行。
- `swarm.archive` 缺少数据时返回空存档；不得填充 demo team、mock outcome 或固定指标。
- 清理示例会话前停止 Runtime，将 store 移到时间戳备份目录，再创建空 store；恢复时只恢复明确指定的配置。

## LLM 与服务

- 供应商、协议、模型和思考强度统一经过 `src/providers/` 与 RPC 管理。
- 模型加载、训练和推理可直接使用本机或服务器上已有资源，预算无上限，按实际硬件容量调度；Runtime 通过 `LLM_BASE_URL` 或 `local-llm` 供应商连接 OpenAI 兼容服务。
- Runtime 默认端口为 `8123`，静态前端来自 `web/dist`；更新 UI 后只重启 Runtime，保持 vLLM 进程运行。
- 流式接口必须保留 SSE 事件、思考增量和真实错误，不得在失败分支生成伪造答案。

## 验证与发布

- 代码变更后运行 `npm run build`；行为变更按范围运行 `npm test`。
- 远程发布使用 `git fetch origin main`、`git merge --ff-only origin/main`，保留远程报告和实验产物。
- 发布验收检查 `/health`、首页资源 hash、RPC `llm.status`、`/v1/models` 和真实流式请求。
