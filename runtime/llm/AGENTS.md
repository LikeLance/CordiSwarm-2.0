# Local LLM Service Rules

本目录负责本地模型权重下载、兼容补丁、OpenAI 兼容推理服务和 CordiSwarm 接入说明。

## 服务契约

- `serve.py` 必须提供 `/v1/models` 和 `/v1/chat/completions`。
- `stream: true` 必须返回可解析的 OpenAI SSE：增量 chunk、`[DONE]` 和正确的 `model` 字段。
- 思考开关从请求的 `thinking` 或 `chat_template_kwargs.enable_thinking` 读取；模型输出中的思考内容由上层渲染到可收缩区域。
- 默认端口为 `30000`，模型目录通过 `LOCAL_LLM_DIR`，默认模型通过 `LOCAL_LLM_DEFAULT_MODEL` 配置。

## 模型与执行环境

- 权重不入 Git；模型目录和缓存只存在部署服务器。
- 本机只做 Python 语法和协议静态校验；模型加载、推理和吞吐测试在远程服务器完成。
- 真实模型名必须来自 `/v1/models`；不得用虚拟模型名、固定回复或 mock provider 掩盖服务不可用。
- 更新模型服务后先验证 `/v1/models`，再验证短消息 `chat/completions`，最后接入 Runtime。
