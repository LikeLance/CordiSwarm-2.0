"""单模型推理验证脚本（复用 LesioNeXt 的 torch+CUDA）
用法: python test_infer.py <model_dir> [prompt] [use_cache: 0|1]
说明: Nanbeige4.2 与 transformers 5.x 的 KV cache 兼容性有 bug，需 use_cache=0（全量重算）。
"""
import sys, time
import torch
from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig

model_dir = sys.argv[1]
prompt = sys.argv[2] if len(sys.argv) > 2 else "你好，请用一句话介绍你自己。"
use_cache = bool(int(sys.argv[3])) if len(sys.argv) > 3 else "Nanbeige" not in model_dir

bnb = BitsAndBytesConfig(
    load_in_4bit=True,
    bnb_4bit_compute_dtype=torch.bfloat16,
    bnb_4bit_use_double_quant=True,
    bnb_4bit_quant_type="nf4",
)

# Qwen3.5-9B: 4bit 权重+embedding+lm_head 接近 8GB 显存上限,需强制全 GPU(device_map auto 会尝试 CPU offload 被 bnb 拒绝)
device_map = {"": 0} if "Qwen3.5-9B" in model_dir else "auto"

print(f"== loading {model_dir}", flush=True)
t0 = time.time()
tok = AutoTokenizer.from_pretrained(model_dir, trust_remote_code=True)
model = AutoModelForCausalLM.from_pretrained(
    model_dir,
    quantization_config=bnb,
    device_map=device_map,
    dtype=torch.bfloat16,
    trust_remote_code=True,
)
print(f"== load {time.time()-t0:.1f}s", flush=True)
if torch.cuda.is_available():
    free, total = torch.cuda.mem_get_info()
    print(f"== GPU VRAM: allocated {torch.cuda.memory_allocated()/1e9:.2f} GB, free {free/1e9:.2f}/{total/1e9:.2f} GB", flush=True)

msgs = [{"role": "user", "content": prompt}]
try:
    text = tok.apply_chat_template(msgs, tokenize=False, add_generation_prompt=True)
except Exception:
    text = prompt
inputs = tok(text, return_tensors="pt").to(model.device)

t0 = time.time()
with torch.inference_mode():
    out = model.generate(**inputs, max_new_tokens=128, do_sample=False, use_cache=use_cache)
dt = time.time() - t0
n = out.shape[1] - inputs["input_ids"].shape[1]
resp = tok.decode(out[0][inputs["input_ids"].shape[1]:], skip_special_tokens=True)
print("== RESP:", resp, flush=True)
print(f"== gen {n} tokens in {dt:.1f}s = {n/dt:.1f} tok/s", flush=True)
