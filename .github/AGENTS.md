# CI Rules

本目录负责 GitHub Actions 和仓库自动化。

- CI 必须复用仓库实际的 `runtime` / `web` 构建和测试命令，不创建与本地契约不同的旁路流程。
- 测试任务使用临时 store；不得在 CI 写入生产路径、提交运行报告或保存模型权重。
- 密钥只来自 GitHub Secrets；日志中不得输出 API Key、SSH 密码、私钥和完整连接 token。
- 工作流失败时保留真实错误，禁止用 `continue-on-error` 掩盖构建、测试或安全检查失败。
