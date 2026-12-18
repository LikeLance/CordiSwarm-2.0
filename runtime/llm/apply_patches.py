#!/usr/bin/env python3
"""对自行下载的模型权重打 transformers 5.x 兼容补丁（幂等,已打则跳过）。

背景：Spark-X2.5-4B / Nanbeige4.2-3B 官方零天生态,modeling 代码按旧版
transformers(4.5x) 编写,在 transformers 5.16 下存在若干兼容问题。本脚本
把已知修复固化为一键应用,避免手工改文件。

用法:
  python apply_patches.py <模型根目录,默认用户目录下的 models/local-llm>
"""
import json
import os
import sys
from pathlib import Path

DEFAULT_MODEL_DIR = os.path.join(os.path.expanduser("~"), "models", "local-llm")
BASE = os.environ.get("LOCAL_LLM_DIR", DEFAULT_MODEL_DIR)


SPARK_PATCHES = [
    # 1) _tied_weights_keys: list -> dict (transformers>=5 期望 dict 映射)
    (
        '_tied_weights_keys = ["lm_head.weight"]  # noqa: RUF012',
        '_tied_weights_keys = {"lm_head.weight": "model.embedding.weight"}  # transformers>=5 dict 格式',
    ),
    # 2) mask_kwargs: input_embeds -> inputs_embeds, 去掉 cache_position
    (
        '''            mask_kwargs = {
                "config": self.config,
                "input_embeds": inputs_embeds,
                "attention_mask": attention_mask,
                "cache_position": cache_position,
                "past_key_values": past_key_values,
                "position_ids": position_ids,
            }''',
        '''            mask_kwargs = {
                "config": self.config,
                "inputs_embeds": inputs_embeds,
                "attention_mask": attention_mask,
                "past_key_values": past_key_values,
                "position_ids": position_ids,
            }''',
    ),
    # 3) 去除 inputs_embeds.float()(bnb 4bit 要求 fp16/bf16 输入)
    (
        "hidden_states = inputs_embeds.float()",
        "hidden_states = inputs_embeds  # 保持输入 dtype(bf16),兼容 bnb 4bit 内核",
    ),
    # 4) gate_proj.weight.dtype 在 4bit 量化下是 uint8,会污染激活 dtype -> 固定 bf16
    (
        "hidden_states = hidden_states.to(self.mlp.gate_proj.weight.dtype)",
        "hidden_states = hidden_states.to(torch.bfloat16)  # 4bit 量化下权重 dtype 为 uint8,固定用 bf16",
    ),
]

NANBEIGE_PATCHES = [
    # 1) rope_scaling: transformers>=5 把 null 规范化为 {"rope_type":"default"} 无 type 键
    (
        "if self.config.rope_scaling is None:",
        'if self.config.rope_scaling is None or "type" not in self.config.rope_scaling:  # transformers>=5 规范化 rope_scaling 无 type 键',
    ),
    # 2) get_max_length() 空 cache 抛 ValueError
    (
        """            max_cache_length = (
                torch.tensor(past_key_values.get_max_length(), device=input_ids.device)
                if past_key_values.get_max_length() is not None
                else None
            )""",
        """            try:
                _pk_max = past_key_values.get_max_length()
            except ValueError:
                _pk_max = None  # 空 cache
            max_cache_length = (
                torch.tensor(_pk_max, device=input_ids.device)
                if _pk_max is not None
                else None
            )""",
    ),
    # 3) torch.min(tensor, int) 会把 int 当 dim 触发降维 -> torch.minimum
    (
        "cache_length = past_length if max_cache_length is None else torch.min(max_cache_length, past_length)",
        "cache_length = past_length if max_cache_length is None else torch.minimum(max_cache_length, torch.tensor(past_length, device=max_cache_length.device))",
    ),
]

SPARK_GEN_CFG_PATCH = {
    # Spark generation_config: top_k=-1 在 transformers 5.16 非法;max_tokens 100 万过大
    "top_k": -1,
}


def within_base(path):
    """规范化并校验目标必须落在补丁根目录内，越出根目录的绝对路径一律拒绝。"""
    base = os.path.abspath(BASE)
    target = os.path.abspath(path)
    if target != base and not target.startswith(base + os.sep):
        raise SystemExit(f"路径越出补丁根目录，已拒绝：{path}")
    return Path(target)


def apply_file(path: str, patches: list, label: str) -> None:
    safe = within_base(path)
    if not safe.exists():
        print(f"[skip] {label}: 文件不存在 {path}")
        return
    src = safe.read_text(encoding="utf-8")
    changed = 0
    for old, new in patches:
        if old in src:
            src = src.replace(old, new)
            changed += 1
        else:
            print(f"[skip] {label}: 补丁已应用或模式变化: {old[:50]}...")
    safe.write_text(src, encoding="utf-8")
    print(f"[ok] {label}: 应用 {changed}/{len(patches)} 个补丁")


def patch_generation_config(path: str) -> None:
    safe = within_base(path)
    if not safe.exists():
        print(f"[skip] 无 generation_config: {path}")
        return
    cfg = json.loads(safe.read_text(encoding="utf-8"))
    changed = False
    if cfg.get("top_k") == SPARK_GEN_CFG_PATCH["top_k"]:
        cfg.pop("top_k", None)
        changed = True
    if "max_tokens" in cfg:
        cfg.pop("max_tokens", None)
        changed = True
    if changed:
        safe.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
        print("[ok] generation_config: 移除 top_k=-1 / max_tokens")
    else:
        print("[skip] generation_config: 无需修改")


def main():
    root = sys.argv[1] if len(sys.argv) > 1 else BASE
    spark = within_base(os.path.join(root, "Spark-X2.5-4B"))
    nanbeige = within_base(os.path.join(root, "Nanbeige4.2-3B"))
    apply_file(spark / "modeling_spark.py", SPARK_PATCHES, "Spark-X2.5-4B")
    patch_generation_config(spark / "generation_config.json")
    apply_file(nanbeige / "modeling_nanbeige.py", NANBEIGE_PATCHES, "Nanbeige4.2-3B")
    print("全部补丁处理完成。注意: Nanbeige 生成仍需 use_cache=False(见 serve.py 自动处理)。")


if __name__ == "__main__":
    main()
