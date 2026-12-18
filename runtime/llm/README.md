# runtime/llm —— 本地 LLM 部署工具链（CordiSwarm 适配版）

> 本目录提供 4 个本地大模型的**下载、补丁、推理服务、CordiSwarm 接入**全套工具。
> **模型权重不随仓库分发**（BF16 权重合计 ~46GB，GitHub 单文件上限 100MB 也不允许）——
> 本地不存在权重时请按下方「快速开始」自行下载。

## 支持模型

| 模型 | ModelScope id | 4bit 显存 | 定位 |
|---|---|---|---|
| Qwen3.5-9B | `Qwen/Qwen3.5-9B` | ~7.65GB（满载） | 主力：推理/评测/中文，需限制 max_tokens≤128 |
| Qwen3.5-4B | `Qwen/Qwen3.5-4B` | ~4GB | 调度脑/快问答（默认模型） |
| Nanbeige4.2-3B | `Nanbeige/Nanbeige4.2-3B` | ~3.7GB | agent 特化（SWE-bench 63.6），需补丁 + use_cache=False |
| Spark-X2.5-4B | `XHToken/Spark-X2.5-4B` | ~3GB | 端侧 100 万 token 上下文，需补丁 |

## 快速开始（首次部署）

```powershell
# 0) 依赖（复用已有 torch+CUDA 环境;若没有则新建 conda 环境装 torch cu128）
pip install -i https://mirrors.aliyun.com/pypi/simple/ transformers accelerate modelscope safetensors huggingface_hub
# bitsandbytes Windows wheel 从腾讯源下载更稳:
#   https://mirrors.cloud.tencent.com/pypi/simple/bitsandbytes/  (0.50.x py3-none-win_amd64)
pip install --no-deps .\bitsandbytes-0.50.2-py3-none-win_amd64.whl

# 1) 下载权重（~46GB,ModelScope 国内可达;若已下载可跳过）
python download_models.py                # 默认存用户目录下的 models/local-llm,可用 $env:LOCAL_LLM_DIR 覆盖

# 2) 打 transformers 5.x 兼容补丁（Spark 4 处 + Nanbeige 3 处,幂等）
python apply_patches.py                  # 参数: 模型根目录,默认同上

# 3) 启动统一服务（OpenAI 兼容，默认端口 30000）
$env:LOCAL_LLM_DIR="$HOME\models\local-llm"  # 远程服务器按实际权重目录设置
.\start-serve.bat
curl http://127.0.0.1:30000/v1/models    # 应列出已发现的真实模型
```

## 接入 CordiSwarm（LLMBrain 走本地模型）

```powershell
# Web/runtime 当前供应商配置
$env:LLM_PROVIDER="local-llm"
$env:LLM_BASE_URL="http://127.0.0.1:30000/v1"
$env:LLM_MODEL="Spark-X2.5-4B"

# 设置环境变量后,runtime 的 createDefaultBrain 自动走本地服务(未设置则回落 DeterministicBrain)
set DEEPSEEK_BASE_URL=http://127.0.0.1:30000/v1
set DEEPSEEK_API_KEY=local
cd ..\..\runtime
node src/server.ts run u-e30              # CLI 蜂群走本地 LLM(已在 runCLI 启用 createDefaultBrain)
```

- LLMBrain 默认请求 `model=deepseek-chat` → serve 自动回退 `--default-model`（默认 Qwen3.5-4B）。
- 回退路径内置 3 项保障：temperature=0（贪心防采样漂移）、thinking 默认关闭（enable_thinking=False）、输出 JSON 提取（剥 markdown 代码块）。
- `runE2E` 保持 DeterministicBrain（注释明确为保证离线确定性,勿改）。

## 单模型验证 / 冒烟

```powershell
python test_infer.py <模型目录> "你好" [use_cache: 0|1]   # Nanbeige 需 use_cache=0
python smoke_test.py                                       # 四模型轮询冒烟(服务需在运行)
```

## 环境与坑位

- 推理环境建议：torch 2.11+cu128（支持 Blackwell sm_120）、transformers 5.16.x、bitsandbytes 0.50.x。
- Windows 启动脚本默认使用 PATH 中的 `python`，可通过 `PYTHON_BIN` 指定解释器路径；模型目录可通过 `LOCAL_LLM_DIR` 指定。
- **8GB 卡实际可用 ~4.5GB**（GameViewer 虚拟显示器/浏览器 GPU 加速常驻占 ~4GB）——跑模型前关掉这些进程,否则模型被挤到 CPU offload 速度暴跌（Nanbeige 实测 8.9 → 0.4 tok/s）。
- **单模型驻留**：8GB 显存同一时刻只能驻留 1 个大模型,serve 自动卸载切换。
- Nanbeige 与 transformers 5.x 的 KV cache 不兼容 → `use_cache=False` 兜底（serve 已自动处理,实测 8.9 tok/s 可用）。
- Spark/Nanbeige 为 0 天生态,补丁基于 transformers 5.16.1,**升级 transformers 后需复查 apply_patches.py 是否仍适用**。
- 网络：ModelScope 国内可达;GitHub/HuggingFace 直连可能被墙,下载请走 ModelScope;pip 大 wheel 用腾讯源。
