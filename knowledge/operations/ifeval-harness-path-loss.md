# IFEval harness 路径损失与修复记录（2026-09-13）

来源：CordiSwarm 十小时真实化冲刺，benchmarks/reports/20260913，官方 IFEval verifier。

## 可验证结论

1. **thinking 原文不得进官方 responses**。vLLM `enable_thinking=1` 把推理写进 `content`（常见无 `<think>` 开标签、仅 `</think>`）。官方 verifier 按正文判分，未剥离会把思考当答案。修复：`runIfeval` 写 `responses.jsonl` 时 `stripThink`，`generation.jsonl` 保留原文。
2. **thinking 完成闭合后分数接近官方**。20 题探针中 15 题闭合完成，strict 14/15（93.3%），与公开 Thinking 93.0 同量级；5 题截断且无闭合标签时正文不可用。
3. **截断且无闭合标签应回退非思考**。b0 直连在该条件下回退一次 `enable_thinking=false`，避免把半截推理当答案。
4. **Agent 工具 JSON 常是坏 JSON**。模型 write 调用含未转义控制字符，`JSON.parse` 失败。需要宽松扫描 `content` 字段（`extractToolPayloadText`）。
5. **状态句不是可评分正文**。“has been written / 已为你生成” 应改取会话内最长实质正文（`preferSubstantiveBody`）。
6. **CLI 隔离必须显式 `--url`**。`RUNTIME_PORT` 只影响监听；RPC 端点由 `--url`/`CORDISWARM_URL` 决定。
7. **max_model_len=8192 是 thinking 全量的主要瓶颈**。完成思考子集已达官方量级，但截断率把全量 strict 压到约 70。

## 数字锚点

| 变体 | 口径 | strict 提示级 |
|---|---|---|
| b0 直连，thinking=0，full 541 | 官方 verifier | 79.11% |
| b1 RPC，thinking=0，full 541 | 官方 verifier | 80.78% |
| b2 harness 修复前 full 541 | 官方 verifier | 65.99% |
| b2 + 工具抽出，中途 405 | 官方 verifier | 72.59% |
| b0 thinking+strip，20 题 | 官方 verifier | 70%（完成子集 93.3%） |

## 操作

- 长跑中断后同 outDir 重跑即续跑（`generation.jsonl` 按 key 去重）。
- 官方 verifier 只吃 `responses.jsonl`；后处理抽出正文后重写该文件再 verify 即可，不必重跑模型。
