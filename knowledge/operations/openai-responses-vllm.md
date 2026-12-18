# OpenAI Responses API 在本地 vLLM 上的接入与收益（2026-09-13）

来源：CordiSwarm 十小时冲刺，远程 vLLM 0.28.0 + Spark-X2.5-4B-FP8。

## 可验证结论

1. **vLLM 0.28.0 原生支持 `/v1/responses`**，无需改服务源码或换启动参数。GET 405 只表示仅允许 POST。
2. **CordiSwarm `--api responses`（cf53ebd）** 直连该端点；`chat_template_kwargs.enable_thinking` 仍控制 thinking。
3. **同 20 题 A/B（thinking=0，max_tokens=2048）**：chat completions strict 70%，Responses **85%**。
4. **Responses 全量 541（thinking=0）**：strict **81.15%**，高于原 chat 全量 79.11%，也高于 b1 RPC 80.78。
5. **Responses + thinking 20 题（max_tokens=8000）**：strict **95%**，0 截断——与官方 Thinking 93.0 同量级并略高。
6. Responses 的 `output[]` 为结构化 item，`previous_response_id` 可串多轮；对 Agent 工具轨迹回放有架构价值，但不单独保证 4B 使用 native tool_calls。

## 数字锚点

| 变体 | strict |
|---|---|
| b0 chat full 541 thinking=0 | 79.11% |
| b1 RPC full 541 thinking=0 | 80.78% |
| b0 responses full 541 thinking=0 | **81.15%** |
| b0 responses 20 thinking=1 | **95%** |

## 操作

```bash
node dist/server.js benchmark ifeval \
  --variant b0 --api responses \
  --base-url http://127.0.0.1:30000/v1 \
  --enable-thinking 1 --max-tokens 8000 \
  --limit 541 --temperature 1.0
```
