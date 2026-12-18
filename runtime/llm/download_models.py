#!/usr/bin/env python3
"""从 ModelScope 下载 4 个本地 LLM 权重（模型权重不随仓库分发,首次使用需运行本脚本）。

依赖: pip install modelscope (国内镜像: -i https://mirrors.aliyun.com/pypi/simple/)
用法:
  python download_models.py [目标目录,默认用户目录下的 models/local-llm]
下载完成后运行 apply_patches.py 打 transformers 5.x 兼容补丁。
"""
import os
import sys
import time

DEFAULT_MODEL_DIR = os.path.join(os.path.expanduser("~"), "models", "local-llm")
BASE = os.environ.get("LOCAL_LLM_DIR", DEFAULT_MODEL_DIR)

# ModelScope 模型 id（注意: 不带 -Instruct 后缀,与 HF 命名不同）
JOBS = [
    ("Qwen/Qwen3.5-9B", "Qwen3.5-9B"),      # 主力: 推理/评测/中文, 4bit ~7.65GB 显存(满载)
    ("Qwen/Qwen3.5-4B", "Qwen3.5-4B"),      # 调度脑/快问答, 4bit ~4GB
    ("Nanbeige/Nanbeige4.2-3B", "Nanbeige4.2-3B"),  # agent 特化(SWE-bench 63.6), 需补丁+use_cache=False
    ("XHToken/Spark-X2.5-4B", "Spark-X2.5-4B"),      # 端侧 100 万上下文, 需补丁
]


def main():
    root = sys.argv[1] if len(sys.argv) > 1 else BASE
    os.makedirs(root, exist_ok=True)
    try:
        from modelscope import snapshot_download
    except ImportError:
        print("缺少 modelscope: pip install -i https://mirrors.aliyun.com/pypi/simple/ modelscope")
        sys.exit(1)
    for mid, name in JOBS:
        t0 = time.time()
        print(f"[{time.strftime('%H:%M:%S')}] START {mid}")
        snapshot_download(mid, local_dir=os.path.join(root, name))
        print(f"[{time.strftime('%H:%M:%S')}] DONE  {mid} ({time.time()-t0:.0f}s)")
    print("权重下载完成。下一步: python apply_patches.py <目录> 打兼容补丁")


if __name__ == "__main__":
    main()
