"""从 models.dev 与 OpenRouter 公开模型列表生成紧凑参数注册表。

刷新步骤（在能访问外网的主机执行，只 GET 列表接口，不向模型发请求）：
  1. curl -o /tmp/models-dev-api.json https://models.dev/api.json
  2. curl -o /tmp/openrouter-models.json https://openrouter.ai/api/v1/models
  3. python3 scripts/build_model_registry.py            # 产出 /tmp/model-registry.rows.txt
  4. python3 -c "..."                                    # 由 rows 生成 runtime/src/providers/model-registry.ts
  5. cd runtime && npm run build && node ../scripts/check_model_match.mjs   # 回归


数据来源（仅 GET 列表接口，不向任何模型发请求）：
- https://models.dev/api.json            （opencode 生态的模型目录）
- https://openrouter.ai/api/v1/models    （OpenRouter 公开列表）

输出：/tmp/model-registry.rows.txt，每行 <id>\t<ctx>\t<max>\t<input>\t<reasoning>\t<label>
input 编码：t=text i=image a=audio v=video p=pdf o=output-text
"""
import json
import re
from datetime import datetime, timezone

MD_PATH = "/tmp/models-dev-api.json"
OR_PATH = "/tmp/openrouter-models.json"
OUT_PATH = "/tmp/model-registry.rows.txt"

MODALITY_CODE = {"text": "t", "image": "i", "audio": "a", "video": "v", "pdf": "p"}
OFFICIAL_PROVIDERS = {
    "openai", "anthropic", "google", "deepseek", "moonshotai", "alibaba", "qwen", "xai",
    "meta", "meta-llama", "mistral", "mistralai", "cohere", "zhipuai", "z-ai", "minimax",
    "bytedance", "bytedance-seed", "amazon", "microsoft", "nvidia", "perplexity", "ai21",
    "baidu", "tencent", "moonshot", "stepfun", "01-ai", "internlm", "upstage", "ibm",
}


def normalize(model_id: str) -> str:
    value = model_id.strip().lower()
    value = value.split("/")[-1]
    value = re.sub(r":(free|nitro|beta|extended|thinking|online|floor)$", "", value)
    value = re.sub(r"@\d{8}$", "", value)
    value = re.sub(r"-(20\d{2}-\d{2}-\d{2}|20\d{6}|0\d{3})$", "", value)
    return value.replace(".", "-")


rows: dict[str, dict] = {}


def merge(model_id: str, ctx, max_tokens, input_modalities, reasoning, label, official: bool) -> None:
    key = normalize(model_id)
    if not key:
        return
    current = rows.get(key)
    if current is None:
        rows[key] = {
            "ctx": ctx or 0,
            "max": max_tokens or 0,
            "input": [code for code in (input_modalities or [])],
            "reasoning": bool(reasoning),
            "label": label or key,
            "official": official,
        }
        return
    # 官方供应商给出的规格优先；同权威度时取更大的上下文与输出上限
    if official and not current["official"]:
        current.update({
            "ctx": ctx or current["ctx"],
            "max": max_tokens or current["max"],
            "input": [code for code in (input_modalities or [])] or current["input"],
            "reasoning": bool(reasoning) or current["reasoning"],
            "label": label or current["label"],
            "official": True,
        })
        return
    if official == current["official"]:
        current["ctx"] = max(current["ctx"], ctx or 0)
        current["max"] = max(current["max"], max_tokens or 0)
        current["input"] = current["input"] or [code for code in (input_modalities or [])]
        current["reasoning"] = current["reasoning"] or bool(reasoning)


with open(MD_PATH, encoding="utf-8") as handle:
    models_dev = json.load(handle)
for provider_id, provider in models_dev.items():
    official = provider_id.lower() in OFFICIAL_PROVIDERS
    for model_id, model in (provider.get("models") or {}).items():
        limit = model.get("limit") or {}
        modalities = model.get("modalities") or {}
        inputs = [MODALITY_CODE[item] for item in (modalities.get("input") or []) if item in MODALITY_CODE]
        merge(model_id, limit.get("context"), limit.get("output"), inputs, model.get("reasoning"), model.get("name"), official)

with open(OR_PATH, encoding="utf-8") as handle:
    openrouter = json.load(handle)
for model in openrouter.get("data") or []:
    architecture = model.get("architecture") or {}
    inputs = [MODALITY_CODE[item] for item in (architecture.get("input_modalities") or []) if item in MODALITY_CODE]
    supported = set(model.get("supported_parameters") or [])
    reasoning = bool({"reasoning", "reasoning_effort", "include_reasoning"} & supported) or bool(model.get("reasoning"))
    top = model.get("top_provider") or {}
    merge(model.get("id", ""), model.get("context_length"), top.get("max_completion_tokens"), inputs, reasoning, model.get("name"), True)

lines = []
with_reasoning = 0
skipped = 0
for key, row in sorted(rows.items()):
    ctx = int(row["ctx"] or 0)
    max_tokens = int(row["max"] or 0)
    modalities = row["input"] or ["t"]
    # 清洗：上下文缺失或过小视为不完整；输出上限不超过上下文
    if ctx < 4000 and max_tokens < 4000:
        skipped += 1
        continue
    if ctx > 0 and max_tokens > ctx:
        max_tokens = ctx
    if row["reasoning"]:
        with_reasoning += 1
    lines.append("\t".join([
        key,
        str(ctx),
        str(max_tokens),
        "".join(sorted(set(modalities))),
        "1" if row["reasoning"] else "0",
        row["label"].replace("\t", " "),
    ]))

with open(OUT_PATH, "w", encoding="utf-8") as handle:
    handle.write("\n".join(lines) + "\n")

print("注册表条目:", len(lines))
print("丢弃（规格不完整）:", skipped)
print("支持推理:", with_reasoning)
print("生成时间:", datetime.now(timezone.utc).isoformat())
import os
print("文件大小:", os.path.getsize(OUT_PATH), "bytes")
