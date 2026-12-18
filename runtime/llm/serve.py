"""本地 LLM 统一推理服务（OpenAI 兼容 API，纯标准库）
适配 CordiSwarm：模型目录默认取环境变量 LOCAL_LLM_DIR（未设则用户目录下的 models/local-llm）。
权重不在仓库,首次使用先运行 download_models.py + apply_patches.py。

用法:
  python serve.py --model <模型目录> --port 11435
  python serve.py --port 11435 --default-model Qwen3.5-4B   # 自动发现 LOCAL_LLM_DIR 下全部模型

兼容端点:
  GET  /v1/models
  POST /v1/chat/completions   (OpenAI 格式)
对接 LLMBrain: DEEPSEEK_BASE_URL=http://127.0.0.1:11435/v1 DEEPSEEK_API_KEY=local
"""
import argparse, json, os, sys, threading, time, glob
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig

DEFAULT_MODEL_DIR = os.path.join(os.path.expanduser("~"), "models", "local-llm")
MODEL_DIRS = {}
DEFAULT_MODEL = ""  # 未知模型名回退目标(如 deepseek-chat → 默认模型)
LOCK = threading.Lock()
LOADED = {}  # name -> (model, tokenizer)

def load_model(name):
    if name in LOADED:
        return LOADED[name]
    path = MODEL_DIRS[name]
    with LOCK:
        if name in LOADED:
            return LOADED[name]
        # 8GB 显存单驻留：加载新模型前卸载旧模型（bnb 量化层释放不干净,需 synchronize+gc+双 empty_cache）
        for k in list(LOADED):
            print(f"[{time.strftime('%H:%M:%S')}] unloading {k}", flush=True)
            m, t = LOADED.pop(k)
            del m, t
        if torch.cuda.is_available():
            import gc
            gc.collect()
            torch.cuda.synchronize()
            torch.cuda.empty_cache()
            gc.collect()
            torch.cuda.empty_cache()
        print(f"[{time.strftime('%H:%M:%S')}] loading {name} from {path}", flush=True)
        t0 = time.time()
        bnb = BitsAndBytesConfig(
            load_in_4bit=True,
            bnb_4bit_compute_dtype=torch.bfloat16,
            bnb_4bit_use_double_quant=True,
            bnb_4bit_quant_type="nf4",
        )
        # Qwen3.5-9B 需强制全 GPU(显存接近上限);其他模型 auto
        device_map = {"": 0} if "Qwen3.5-9B" in name else "auto"
        tok = AutoTokenizer.from_pretrained(path, trust_remote_code=True)
        try:
            model = AutoModelForCausalLM.from_pretrained(
                path,
                quantization_config=bnb,
                device_map=device_map,
                dtype=torch.bfloat16,
                trust_remote_code=True,
                low_cpu_mem_usage=True,
            )
        except Exception as e:
            raise RuntimeError(f"load {name} failed: {e}") from e
        print(f"[{time.strftime('%H:%M:%S')}] {name} loaded in {time.time()-t0:.1f}s", flush=True)
        LOADED[name] = (model, tok)
        return LOADED[name]

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if urlparse(self.path).path == "/v1/models":
            self._json(200, {"object": "list", "data": [{"id": k, "object": "model", "owned_by": "local"} for k in MODEL_DIRS]})
        else:
            self._json(404, {"error": {"message": "not found", "type": "invalid_request_error"}})

    def do_POST(self):
        if urlparse(self.path).path != "/v1/chat/completions":
            return self._json(404, {"error": {"message": "not found", "type": "invalid_request_error"}})
        try:
            n = int(self.headers.get("Content-Length", 0))
            req = json.loads(self.rfile.read(n))
        except Exception as e:
            return self._json(400, {"error": {"message": f"bad request: {e}", "type": "invalid_request_error"}})

        name = req.get("model", list(MODEL_DIRS)[0])
        is_fallback = name not in MODEL_DIRS  # 未知模型名(LLMBrain 默认 deepseek-chat)回退路径
        if is_fallback:
            # 回退场景(自动化/JSON 严格输出):强制贪心,避免采样输出非纯 JSON 导致解析失败
            req["temperature"] = 0
            name = DEFAULT_MODEL
            _uc = json.dumps(req.get("messages", []), ensure_ascii=False)
            print(f"[{time.strftime('%H:%M:%S')}] fallback req: user len={len(_uc)}", flush=True)
        try:
            model, tok = load_model(name)
        except Exception as e:
            return self._json(500, {"error": {"message": f"load failed: {e}", "type": "server_error"}})

        messages = req.get("messages", [])
        max_tokens = int(req.get("max_tokens", 512))
        if "Qwen3.5-9B" in name:
            max_tokens = min(max_tokens, 128)  # 9B 显存满载,KV cache 空间小
        temperature = float(req.get("temperature", 0.7))
        chat_template_kwargs = req.get("chat_template_kwargs") if isinstance(req.get("chat_template_kwargs"), dict) else {}
        enable_thinking = bool(req.get("thinking", chat_template_kwargs.get("enable_thinking", False)))
        try:
            text = tok.apply_chat_template(messages, tokenize=False, add_generation_prompt=True, enable_thinking=enable_thinking)
        except TypeError:
            text = tok.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
        except Exception:
            text = messages[-1]["content"]
        inputs = tok(text, return_tensors="pt").to(model.device)
        gen_kwargs = dict(max_new_tokens=max_tokens, do_sample=temperature > 0)
        if temperature > 0:
            gen_kwargs["temperature"] = temperature
        gen_kwargs["use_cache"] = "Nanbeige" not in name  # Nanbeige 与 5.x cache 兼容 bug
        try:
            with torch.inference_mode():
                out = model.generate(**inputs, **gen_kwargs)
        except Exception as e:
            import traceback as _tb
            print(f"[{time.strftime('%H:%M:%S')}] generate failed ({name}):", flush=True)
            _tb.print_exc()
            return self._json(500, {"error": {"message": f"generate failed: {e}", "type": "server_error"}})
        resp = tok.decode(out[0][inputs["input_ids"].shape[1]:], skip_special_tokens=True)
        if is_fallback:
            # 提取 JSON 对象：模型可能输出 markdown 代码块或前缀文本,normalizeDecision 要求 content 以 { 开头
            _s = resp.strip()
            _i, _j = _s.find("{"), _s.rfind("}")
            if _i != -1 and _j > _i:
                resp = _s[_i:_j + 1]
            print(f"[{time.strftime('%H:%M:%S')}] fallback resp head: {resp[:120]!r}", flush=True)

        if req.get("stream") is True:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache, no-transform")
            self.send_header("Connection", "keep-alive")
            self.end_headers()
            for offset in range(0, len(resp), 64):
                chunk = resp[offset:offset + 64]
                event = {
                    "id": "chatcmpl-local",
                    "object": "chat.completion.chunk",
                    "model": name,
                    "choices": [{
                        "index": 0,
                        "delta": {"role": "assistant"} if offset == 0 else {"content": chunk},
                        "finish_reason": None,
                    }],
                }
                if offset == 0:
                    event["choices"][0]["delta"]["content"] = chunk
                self.wfile.write(f"data: {json.dumps(event, ensure_ascii=False)}\n\n".encode("utf-8"))
                self.wfile.flush()
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
            return

        self._json(200, {
            "id": "chatcmpl-local", "object": "chat.completion", "model": name,
            "choices": [{"index": 0, "message": {"role": "assistant", "content": resp},
                          "finish_reason": "stop"}],
            "usage": {"prompt_tokens": inputs["input_ids"].shape[1],
                      "completion_tokens": max_tokens, "total_tokens": inputs["input_ids"].shape[1] + max_tokens},
        })

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", help="单个模型目录")
    ap.add_argument("--model-dir", default=os.environ.get("LOCAL_LLM_DIR", DEFAULT_MODEL_DIR), help="模型根目录(按子目录自动发现,默认 $LOCAL_LLM_DIR 或用户目录下的 models/local-llm)")
    ap.add_argument("--default-model", default="", help="未知模型名回退的模型(如 deepseek-chat→该模型)")
    ap.add_argument("--port", type=int, default=11435)
    args = ap.parse_args()

    if args.model:
        MODEL_DIRS[os.path.basename(args.model.rstrip("/\\"))] = args.model
    else:
        for d in glob.glob(os.path.join(args.model_dir, "*")):
            if os.path.isdir(d) and os.path.exists(os.path.join(d, "config.json")):
                MODEL_DIRS[os.path.basename(d)] = d
    if not MODEL_DIRS:
        print("no model dirs found", file=sys.stderr); sys.exit(1)
    global DEFAULT_MODEL
    DEFAULT_MODEL = args.default_model or list(MODEL_DIRS)[0]
    print("models:", MODEL_DIRS, flush=True)
    print(f"default model (unknown-name fallback): {DEFAULT_MODEL}", flush=True)
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"listening on http://127.0.0.1:{args.port}/v1 (OpenAI compatible)", flush=True)
    srv.serve_forever()

if __name__ == "__main__":
    main()
