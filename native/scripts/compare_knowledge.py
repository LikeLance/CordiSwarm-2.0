#!/usr/bin/env python3
"""知识引擎对拍：np_knowledge.py（Python）vs np-knowledge（Rust）。

覆盖三个高频命令：engine / prescan / recipe-search。
engine 的未命中自动草稿会写入各自独立的知识根副本，比较时剔除路径相关字段。
"""

from __future__ import annotations

import copy
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
KNOWLEDGE = REPO / "knowledge"
PY = [sys.executable, str(REPO / "scripts" / "np_knowledge.py")]
RUST = REPO / "native" / "target" / "release" / "np-knowledge.exe"


def run(cmd: list[str], env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", env=env
    )


def clone_root() -> Path:
    tmp = Path(tempfile.mkdtemp(prefix="kb-compare-"))
    root = tmp / "knowledge"
    shutil.copytree(KNOWLEDGE, root)
    return root


def env_of(root: Path) -> dict[str, str]:
    env = os.environ.copy()
    env["NP_KNOWLEDGE_ROOT"] = str(root)
    return env


def parse_json_stdout(out: str) -> dict:
    start = out.find("{")
    if start == -1:
        raise AssertionError(f"stdout 无 JSON: {out[:500]}")
    return json.loads(out[start:])


def strip_path_fields(obj: dict) -> dict:
    obj = copy.deepcopy(obj)
    # 未命中自动草稿的路径随临时知识根变化，比较时剔除
    obj.pop("auto_draft", None)
    obj.pop("suggestion", None)
    return obj


ENGINE_CASES = [
    "多个假设未校正，直接解读 p 值",
    "AUC=1.0 好得反常，怀疑标签泄漏",
    "ModuleNotFoundError: No module named 'torch'",
    "CUDA out of memory at epoch 3 training loss nan",
    "latexmk undefined reference Overfull hbox 数字漂移",
    "靐齉齾爩麤龖 灪爨癵籱",
]


def compare_engine(cases: list[str]) -> list[str]:
    fails: list[str] = []
    for case in cases:
        py_root, rs_root = clone_root(), clone_root()
        py = run(PY + ["engine", case], env=env_of(py_root))
        rs = run([str(RUST), "engine", case], env=env_of(rs_root))
        if py.returncode != rs.returncode:
            fails.append(f"engine 退出码不一致({case}): py={py.returncode} rs={rs.returncode}")
            continue
        try:
            py_obj = strip_path_fields(parse_json_stdout(py.stdout))
            rs_obj = strip_path_fields(parse_json_stdout(rs.stdout))
        except Exception as e:
            fails.append(f"engine JSON 解析失败({case}): {e}")
            continue
        d = first_diff(py_obj, rs_obj)
        if d:
            fails.append(f"engine 输出不一致({case}): {d}\n  py={json.dumps(py_obj, ensure_ascii=False)}\n  rs={json.dumps(rs_obj, ensure_ascii=False)}")
        shutil.rmtree(py_root.parent, ignore_errors=True)
        shutil.rmtree(rs_root.parent, ignore_errors=True)
    return fails


def first_diff(a, b, path=""):
    if type(a) is not type(b):
        return f"{path}: type {type(a).__name__} != {type(b).__name__}"
    if isinstance(a, dict):
        if set(a.keys()) != set(b.keys()):
            return f"{path}: keys py={sorted(a.keys())} rs={sorted(b.keys())}"
        for k in a:
            d = first_diff(a[k], b[k], f"{path}.{k}")
            if d:
                return d
        return None
    if isinstance(a, list):
        if len(a) != len(b):
            return f"{path}: len {len(a)} != {len(b)}"
        for i, (x, y) in enumerate(zip(a, b)):
            d = first_diff(x, y, f"{path}[{i}]")
            if d:
                return d
        return None
    if a != b:
        return f"{path}: py={a!r} rs={b!r}"
    return None


def compare_prescan() -> list[str]:
    fails: list[str] = []
    tmp = Path(tempfile.mkdtemp(prefix="prescan-compare-"))
    (tmp / "notes.md").write_text(
        "TODO: 待补全。AUC 为 0.8824，p < 0.05，多假设未校正直接解读。\n", encoding="utf-8"
    )
    (tmp / "paper.tex").write_text(
        "训练耗时 12 小时，AUC = 0.8814，显著提升（未给 CI）。\n", encoding="utf-8"
    )
    root = KNOWLEDGE  # --no-writeback 只读，可共享
    env = env_of(root)
    py = run(PY + ["prescan", str(tmp), "--json", "--no-writeback"], env=env)
    rs = run([str(RUST), "prescan", str(tmp), "--json", "--no-writeback"], env=env)
    try:
        py_obj = json.loads(py.stdout)
        rs_obj = json.loads(rs.stdout)
    except Exception as e:
        fails.append(f"prescan JSON 解析失败: {e}\npy_out={py.stdout[:400]}\nrs_out={rs.stdout[:400]}")
        shutil.rmtree(tmp, ignore_errors=True)
        return fails
    d = first_diff(py_obj, rs_obj)
    if d:
        fails.append(f"prescan 输出不一致: {d}\n  py={json.dumps(py_obj, ensure_ascii=False)[:600]}\n  rs={json.dumps(rs_obj, ensure_ascii=False)[:600]}")
    shutil.rmtree(tmp, ignore_errors=True)
    return fails


RECIPE_CASES = [
    ("bootstrap ci 医学影像分类", ["--stage", "validation", "--top", "3"]),
    ("zzzzqqqq 无意义词", []),
]


def compare_recipes() -> list[str]:
    fails: list[str] = []
    env = env_of(KNOWLEDGE)
    for query, extra in RECIPE_CASES:
        py = run(PY + ["recipe-search", query, "--json", *extra], env=env)
        rs = run([str(RUST), "recipe-search", query, "--json", *extra], env=env)
        py_text = py.stdout.strip()
        rs_text = rs.stdout.strip()
        # 无结果时输出非 JSON 文案（两边一致即可），有结果时解析比较
        if "无相似配方" in py_text or "无相似配方" in rs_text:
            if ("无相似配方" in py_text) != ("无相似配方" in rs_text):
                fails.append(f"recipe-search 无结果文案不一致({query}):\n  py={py_text[:200]}\n  rs={rs_text[:200]}")
            continue
        try:
            py_obj = json.loads(py_text)
            rs_obj = json.loads(rs_text)
        except Exception as e:
            fails.append(f"recipe-search JSON 解析失败({query}): {e}\npy_out={py_text[:300]}\nrs_out={rs_text[:300]}")
            continue
        d = first_diff(py_obj, rs_obj)
        if d:
            fails.append(
                f"recipe-search 输出不一致({query}): {d}\n  py={json.dumps(py_obj, ensure_ascii=False)[:400]}\n  rs={json.dumps(rs_obj, ensure_ascii=False)[:400]}"
            )
    return fails


def main() -> int:
    if not RUST.exists():
        print(f"Rust 二进制不存在：{RUST}（先 cargo build --release）")
        return 2
    fails: list[str] = []
    fails += compare_engine(ENGINE_CASES)
    fails += compare_prescan()
    fails += compare_recipes()
    if fails:
        print(f"FAIL: {len(fails)} 项不一致")
        for f in fails:
            print("-", f)
        return 1
    print(f"PASS: engine {len(ENGINE_CASES)} 例 + prescan 1 例 + recipe-search {len(RECIPE_CASES)} 例 全部一致")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
