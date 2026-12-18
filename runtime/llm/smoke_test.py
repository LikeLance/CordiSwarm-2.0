"""四模型轮询冒烟：统一服务逐一加载并问答"""
import time, json, urllib.request
from urllib.parse import urlparse

URL = "http://127.0.0.1:11435/v1/chat/completions"
MODELS = ["Spark-X2.5-4B", "Nanbeige4.2-3B", "Qwen3.5-4B", "Qwen3.5-9B"]

def chat(model, prompt, max_tokens=16, timeout=600):
    parsed = urlparse(URL)
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"仅允许 http/https 探测地址：{URL}")
    body = json.dumps({"model": model, "messages": [{"role": "user", "content": prompt}], "max_tokens": max_tokens}).encode()
    req = urllib.request.Request(URL, data=body, headers={"Content-Type": "application/json"})
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=timeout) as r:
        d = json.loads(r.read())
    return d["choices"][0]["message"]["content"], time.time() - t0

if __name__ == "__main__":
    for m in MODELS:
        try:
            reply, dt = chat(m, "用一句话回答：1+1等于几？", max_tokens=16)
            print(f"[{time.strftime('%H:%M:%S')}] {m}: OK ({(dt):.0f}s) reply={reply[:50]!r}", flush=True)
        except Exception as e:
            print(f"[{time.strftime('%H:%M:%S')}] {m}: FAIL {e}", flush=True)
    print("SMOKE ALL DONE", flush=True)
