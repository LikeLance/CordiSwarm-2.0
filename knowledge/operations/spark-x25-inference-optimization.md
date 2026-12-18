# Spark-X2.5-4B 推理优化调研（2026-09-13）

来源：远程 RTX 5080 16G + vLLM 0.28.0 + Spark-X2.5-4B-FP8。

## 社区常用手段对照

| 手段 | 对本机是否可用 | 说明 |
|---|---|---|
| 权重 FP8 | 已是 | 权重已 FP8 block-quant |
| KV Cache FP8 | CLI 支持，**本机启动失败** | `--kv-cache-dtype fp8` 触发 flashinfer JIT，远程无 nvcc |
| KV skip 滑窗层 | CLI 支持，同上失败 | `--kv-cache-dtype-skip-layers sliding_window` 适合 Spark 混合 SWA |
| Prefix caching | 可用 | 已开 `--enable-prefix-caching` |
| Speculative n-gram/suffix | CLI 支持，未启用 | 无 draft 权重时的轻量加速 |
| Dflash2 | **不能直接用** | 需带 `dflash_config` 的 draft 模型；Spark config 无此字段，本地无 draft 权重 |
| EAGLE/MTP | 未提供 | 需官方 draft/MTP 权重 |
| 去掉 enforce-eager | 需 CUDA graph/flashinfer | 无 nvcc，保持 eager |

## Spark-X2.5 架构要点

- `model_type=spark2_5`，36 层，16 Q / 4 KV，`head_dim=256`，`sliding_window=512`
- `layer_types`：滑窗层与全局层混合（约每 4 层 1 个 full attention）
- `max_position_embeddings=1048576`（模型侧支持超长；瓶颈是 GPU KV 显存）
- 权重：`quant_method=fp8`，`activation_scheme=dynamic`

## 实测

1. `max-model-len 16384` + `gpu-mem 0.78`：在无并行训练时可起。
2. 加 `--kv-cache-dtype fp8`（+skip sliding_window）：Engine 起不来——flashinfer 找 nvcc。
3. 强制 `--attention-backend FLASH_ATTN` + FP8 KV：同样失败。
4. 同机 TGRS 训练占约 3.2G 时，`gpu-mem` 需降到 **0.68** 才能与训练共存。

## 结论（2026-09-13 深夜更新）

1. **nvcc 已在 venv 内**：`.../nvidia/cu13/bin/nvcc`（CUDA 13.3），启动脚本设 `CUDA_HOME` 即可，无需 sudo apt。
2. **FP8 KV 仍失败**：flashinfer 0.6.16 JIT 报 `CUDA compiler and CUDA toolkit headers are incompatible`（CCCL 头与 nvcc 13.3 不匹配）；关 deepgemm 无效。
3. **32k 非量化 KV 成功**：`--max-model-len 32768 --gpu-memory-utilization 0.68`，与同机 TGRS 训练共存；`/v1/models` 返回 max_model_len=32768。
4. **Dflash2 不能直接用于 Spark2.5**，缺 `dflash_config` draft 权重。
5. 现阶段：**32k + Responses API + thinking**；thinking 全量续跑中。
