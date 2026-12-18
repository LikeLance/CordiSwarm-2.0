#!/usr/bin/env python3
"""调度优化器对拍：TS（runtime/tools/optimizer-golden.ts）vs Rust（swarm-optimizer）。

确定性实例由本脚本生成（固定任务图/节点/seed），
要求：hash 严格一致；best.assignments 逐项一致；fitness 误差 < 1e-9。
"""

from __future__ import annotations

import json
import pathlib
import subprocess
import sys
import tempfile

REPO = pathlib.Path(__file__).resolve().parents[2]
NODE = "node"
GOLDEN = REPO / "native" / "scripts" / "optimizer-golden.mjs"
RUST = REPO / "native" / "target" / "release" / "swarm-optimizer.exe"

RESOURCES = ["cpu", "gpu", "io", "memory"]


def gen_tasks(n: int, seed: int) -> list[dict]:
    """确定性任务图：层间依赖 + 分支 + 资源轮转（mulberry32 用 Python 复刻不可靠，
    故直接用简单线性/菱形依赖，保证 TS 与 Rust 读到同一输入）。"""
    tasks = []
    for i in range(n):
        deps = []
        if i >= 3:
            deps.append(f"t{i - 3}")
        if i >= 6 and i % 2 == 0:
            deps.append(f"t{i - 6}")
        tasks.append({
            "id": f"t{i}",
            "cost": 2 + ((i * 7 + seed) % 11),
            "deps": deps,
            "resource": RESOURCES[(i + seed) % len(RESOURCES)],
        })
    return tasks


def gen_nodes(n: int, seed: int) -> list[dict]:
    nodes = []
    for i in range(n):
        caps = [RESOURCES[(i + k) % len(RESOURCES)] for k in range(2 + (i + seed) % 2)]
        nodes.append({
            "id": f"n{i}",
            "speed": 1 + ((i * 3 + seed) % 3),
            "capabilities": caps,
        })
    return nodes


CASES = [
    {"name": "small-6x3", "n_tasks": 6, "n_nodes": 3, "seed": 42},
    {"name": "mid-30x6", "n_tasks": 30, "n_nodes": 6, "seed": 20260901},
    {"name": "mid-42x8", "n_tasks": 42, "n_nodes": 8, "seed": 20260902},
    {"name": "large-60x8", "n_tasks": 60, "n_nodes": 8, "seed": 20260903},
]


def run_ts(payload: dict) -> dict:
    inp = json.dumps(payload)
    proc = subprocess.run(
        [NODE, str(GOLDEN)], input=inp, capture_output=True, text=True, encoding="utf-8"
    )
    if proc.returncode != 0:
        raise RuntimeError(f"TS golden 失败: {proc.stderr[:500]}")
    return json.loads(proc.stdout)


def run_rs(payload: dict) -> dict:
    inp = json.dumps(payload)
    proc = subprocess.run(
        [str(RUST)], input=inp, capture_output=True, text=True, encoding="utf-8"
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Rust 失败: {proc.stderr[:500]}")
    return json.loads(proc.stdout)


def main() -> int:
    fails: list[str] = []
    for case in CASES:
        instance = {
            "tasks": gen_tasks(case["n_tasks"], case["seed"]),
            "nodes": gen_nodes(case["n_nodes"], case["seed"]),
            "seed": case["seed"],
        }
        payload = {
            "instance": instance,
            "options": {"population": 24, "generations": 60, "localWeight": 0.4, "globalWeight": 0.6, "asyncInterval": 8},
        }
        ts = run_ts(payload)
        rs = run_rs(payload)
        if ts.get("hash") != rs.get("hash"):
            fails.append(f"{case['name']}: hash 不一致 ts={ts.get('hash')} rs={rs.get('hash')}")
        if ts["best"]["assignments"] != rs["best"]["assignments"]:
            fails.append(f"{case['name']}: assignments 不一致（len={len(ts['best']['assignments'])} vs {len(rs['best']['assignments'])}）")
        if abs(ts["fitness"] - rs["fitness"]) > 1e-9:
            fails.append(f"{case['name']}: fitness 不一致 ts={ts['fitness']} rs={rs['fitness']}")
        if ts.get("commRounds") != rs.get("commRounds"):
            fails.append(f"{case['name']}: commRounds 不一致 ts={ts.get('commRounds')} rs={rs.get('commRounds')}")
        if not fails or not any(case["name"] in f for f in fails):
            print(f"OK {case['name']}: hash={ts.get('hash')} fitness={ts['fitness']:.6f}")

    if fails:
        print(f"FAIL: {len(fails)} 项不一致")
        for f in fails:
            print("-", f)
        return 1
    print(f"PASS: {len(CASES)} 组实例 TS vs Rust 全部一致")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
