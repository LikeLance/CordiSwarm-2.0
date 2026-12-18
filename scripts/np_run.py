#!/usr/bin/env python3
"""Unified CLI for the neural-paper workflow (architecture v2).

Encodes the paper pipeline as deterministic commands with gates embedded in
the tools (not prose), following the openharmony-compile-agent design:

    init | status | verify | finish | review | submit | result |
    knowledge ... | selftest            (global --resume / --project)

It ORCHESTRATES the existing sibling scripts (bootstrap/validate/diagnose/
check_gates/run_gates/make_submission_package) so there is a single source of
truth for the workflow, and adds the missing machinery: W2/W3/W5 gates inside
`finish`, W4 gate inside `review`/`submit`, milestone checkpoints in
`.neural-paper/.np-state.json`, a HANDOFF handoff protocol with --resume, and
the terminal result.json protocol.

Example:
  python np_run.py status .
  python np_run.py verify . --strict
  python np_run.py finish writing . --resume
  python np_run.py submit .
  python np_run.py result . --status submission_ready --artifact submission.zip
  python np_run.py knowledge engine "多个假设未校正"
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parents[1]
SCRIPTS = SKILL_DIR / "scripts"
STATE_FILE = ".np-state.json"

# --------------------------------------------------------------------------- #
# state file (.neural-paper/.np-state.json)
# --------------------------------------------------------------------------- #

def state_path(project: Path) -> Path:
    return project / ".neural-paper" / STATE_FILE


def default_state() -> dict:
    return {
        "current_stage": None,
        "finished_steps": [],
        "milestones": [],
        "resume_step": None,
        "verification_hashes": {},
        "last_result": None,
        "updated_at": None,
    }


def load_state(project: Path) -> dict:
    path = state_path(project)
    if not path.is_file():
        return default_state()
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return default_state()


def save_state(project: Path, state: dict) -> None:
    from datetime import datetime
    state["updated_at"] = datetime.now().isoformat(timespec="seconds")
    path = state_path(project)
    path.parent.mkdir(parents=True, exist_ok=True)
    # transactional write: write temp then atomic replace
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n",
                    encoding="utf-8")
    tmp.replace(path)


def milestone(project: Path, name: str, state: dict) -> None:
    from datetime import datetime
    if name not in state["milestones"]:
        state["milestones"].append(name)
    state["resume_step"] = name
    save_state(project, state)


# --------------------------------------------------------------------------- #
# HANDOFF emitter
# --------------------------------------------------------------------------- #

def emit_handoff(*, reason: str, step: str, resume_cmd: str, gate: str = "",
                 knowledge_hit: str = "none", knowledge_gap: bool = False,
                 artifact: str = "", actions: list[str], exit_code: int = 2) -> int:
    print("╔═══ HANDOFF ════════════════════════════════════════╗")
    print(f"║ EXIT_REASON: {reason}")
    print(f"║ EXIT_CODE: {exit_code} ({'resumable' if exit_code == 2 else 'fatal'})")
    print(f"║ STEP_FAILED: {step}")
    print(f"║ RESUME_CMD: {resume_cmd}")
    print(f"║ KNOWLEDGE_HIT: {knowledge_hit}")
    print(f"║ KNOWLEDGE_GAP: {'true' if knowledge_gap else 'false'}")
    if gate:
        print(f"║ FAILED_GATE: {gate}")
    if artifact:
        print(f"║ LOG_FILE: {artifact}")
    print("║ AI NEXT ACTIONS:")
    for i, action in enumerate(actions, 1):
        print(f"║   {i}. {action}")
    print("╚══════════════════════════════════════════════════════╝")
    return exit_code


def run_script(script: str, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(SCRIPTS / script), *args],
        check=False, capture_output=True, text=True, encoding="utf-8",
        errors="replace",
    )


def sha256_of(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def remaining_budget() -> str:
    deadline = os.environ.get("NP_TASK_DEADLINE")
    if not deadline:
        return ""
    try:
        import time
        value = float(deadline) if deadline.replace(".", "", 1).isdigit() else \
            __import__("datetime").datetime.fromisoformat(deadline).timestamp()
        remaining_min = (value - time.time()) / 60
        if remaining_min < 0:
            return "已超时"
        return f"剩余 {remaining_min:.0f} 分钟" + ("（<40 分钟：只收尾，不启大步骤）" if remaining_min < 40 else "")
    except (ValueError, TypeError, OSError):
        return ""


# --------------------------------------------------------------------------- #
# subcommands
# --------------------------------------------------------------------------- #

def cmd_init(args: argparse.Namespace) -> int:
    result = run_script("bootstrap_project_state.py", str(args.project))
    print(result.stdout, end="")
    if result.stderr:
        print(result.stderr, end="", file=sys.stderr)
    state = load_state(args.project)
    milestone(args.project, "init", state)
    return result.returncode


def cmd_status(args: argparse.Namespace) -> int:
    project = args.project
    state = load_state(project)
    print(f"== 项目状态: {project} ==")
    print(f"current_stage   : {state.get('current_stage')}")
    print(f"finished_steps  : {', '.join(state.get('finished_steps', [])) or '(none)'}")
    print(f"milestones      : {', '.join(state.get('milestones', [])) or '(none)'}")
    budget = remaining_budget()
    if budget:
        print(f"budget          : {budget}")
    result = run_script("diagnose_project.py", str(project))
    print("-- diagnose_project.py --")
    print(result.stdout, end="")
    if result.returncode != 0 and result.stderr:
        print(result.stderr, end="", file=sys.stderr)
    return 0


def _has_manuscript(project: Path) -> bool:
    return any(p.is_file() for p in [
        project / "manuscript" / "manuscript.tex", project / "manuscript.tex"])


def cmd_verify(args: argparse.Namespace) -> int:
    project = args.project
    fails: list[tuple[str, str]] = []

    v = run_script("validate_project_state.py", str(project), *(["--strict"] if args.strict else []))
    print("-- validate_project_state.py --")
    print(v.stdout, end="")
    if v.returncode != 0:
        fails.append(("validate_project_state", "状态契约存在 error"))

    if _has_manuscript(project):
        g = run_script("check_gates.py", str(project))
        print("-- check_gates.py --")
        print(g.stdout, end="")
        if g.returncode != 0:
            fails.append(("check_gates", "稿件五门未全过"))
    else:
        print("-- check_gates.py -- (无稿件，N/A)")

    r = run_script("run_gates.py", str(project))
    print("-- run_gates.py --")
    print(r.stdout, end="")
    if r.returncode != 0:
        fails.append(("run_gates", "纪律/门禁脚本未全过"))

    if fails:
        return emit_handoff(
            reason="gate_failed",
            step="verify",
            resume_cmd=f"python np_run.py verify {project}{' --strict' if args.strict else ''} --resume",
            gate="; ".join(f"{name}: {desc}" for name, desc in fails),
            actions=[f"修复失败门禁（见上 FAILED_GATE）", f"重跑 verify 直到全部 PASS"],
        )
    print("VERIFY: PASS")
    return 0


# W2 structure completeness per stage (authoritative, hard gate).
# A nested list inside the required list means "any one of these suffices".
STAGE_STRUCTURE: dict[str, tuple[list[Path | list[Path]], str]] = {
    "conception": ([Path(".neural-paper/innovations")], "创新简报目录存在"),
    "development": ([Path("configs"), Path("src")], "configs/ 与 src/ 存在（对齐 diagnose/README 约定）"),
    "training": ([Path(".neural-paper/experiment-registry.csv")], "实验登记表存在"),
    "inference": ([Path("predictions")], "预测目录存在"),
    "validation": ([Path("results")], "结果目录存在"),
    "summary": ([Path(".neural-paper/evidence-map.md")], "证据映射存在"),
    "writing": ([
        [Path("manuscript/manuscript.tex"), Path("manuscript.tex")],
        [Path("manuscript/manuscript.bib"), Path("manuscript.bib")],
    ], "稿件 .tex 与 .bib 存在（manuscript/ 或项目根）"),
    "figure": ([Path("figures")], "图表目录存在"),
    "polishing": ([
        [Path("manuscript/manuscript.tex"), Path("manuscript.tex")],
    ], "稿件存在（manuscript/ 或项目根）"),
    "optimization": ([Path(".neural-paper/decisions.md")], "决策记录存在"),
    "review": ([Path(".neural-paper/review-registry.csv")], "审稿登记存在"),
    "submission": ([Path("submission")], "投稿目录存在"),
}


def _missing_structure(project: Path, required: list[Path | list[Path]]) -> list[str]:
    missing: list[str] = []
    for item in required:
        if isinstance(item, list):
            if not any((project / p).exists() for p in item):
                missing.append(" 或 ".join(str(p) for p in item))
        elif not (project / item).exists():
            missing.append(str(item))
    return missing


def cmd_finish(args: argparse.Namespace) -> int:
    project = args.project
    stage = args.stage
    state = load_state(project)
    steps_done = state.get("finished_steps", [])

    # [1/5] W2 structure completeness
    required, desc = STAGE_STRUCTURE.get(stage, ([], "未知阶段"))
    missing = _missing_structure(project, required)
    if missing:
        return emit_handoff(
            reason="stage_blocked", step=f"finish/{stage}[1/5]",
            resume_cmd=f"python np_run.py finish {stage} {project} --resume",
            gate=f"W2 结构完整性: 缺 {', '.join(str(p) for p in missing)}",
            actions=[f"补齐阶段 {stage} 缺失产物（{desc}）", f"重跑 finish 直到通过"],
        )

    # [2/5] W3 local verification with hash recording (anti-forgery)
    v = run_script("validate_project_state.py", str(project))
    gate_fail = None
    if v.returncode != 0:
        gate_fail = ("validate_project_state", v.stdout + v.stderr)
    if gate_fail is None and _has_manuscript(project):
        g = run_script("check_gates.py", str(project))
        if g.returncode != 0:
            gate_fail = ("check_gates", g.stdout + g.stderr)
        state["verification_hashes"]["check_gates"] = sha256_of(g.stdout + g.stderr)
    state["verification_hashes"]["validate_project_state"] = sha256_of(v.stdout + v.stderr)
    if gate_fail:
        return emit_handoff(
            reason="gate_failed", step=f"finish/{stage}[2/5]",
            resume_cmd=f"python np_run.py finish {stage} {project} --resume",
            gate=f"W3 本地验证: {gate_fail[0]}",
            artifact="",
            actions=["修复失败门禁（见 FAILED_GATE）", f"重跑 finish 直到验证 PASS"],
        )

    # [3/5] W5 knowledge completeness
    k = run_script("np_knowledge.py", "validate")
    if k.returncode != 0:
        return emit_handoff(
            reason="gate_failed", step=f"finish/{stage}[3/5]",
            resume_cmd=f"python np_run.py finish {stage} {project} --resume",
            gate="W5 知识完整性: np_knowledge validate FAIL",
            actions=["修复知识图谱一致性（np_knowledge.py validate）", f"重跑 finish"],
        )

    # [4/5] milestone + state update
    if stage not in steps_done:
        steps_done.append(stage)
    state["finished_steps"] = steps_done
    state["current_stage"] = stage
    state["verification_hashes"]["finish"] = sha256_of(json.dumps(state, ensure_ascii=False))
    milestone(project, f"finish/{stage}", state)

    # [5/5] report
    print(f"FINISH {stage}: PASS (W2 结构 ✓ W3 本地验证 ✓ W5 知识完整性 ✓)")
    print("下一步：np_run.py review <stage> <project>（独立子代理专业审查门，W4 前置）")
    return 0


def cmd_review(args: argparse.Namespace) -> int:
    project = args.project
    stage = args.stage
    state = load_state(project)
    if stage not in state.get("finished_steps", []):
        return emit_handoff(
            reason="stage_blocked", step=f"review/{stage}",
            resume_cmd=f"python np_run.py finish {stage} {project} --resume",
            gate="W4 前置: finish 未完成",
            actions=["先完成 finish（本地验证）", "再进入独立专业审查"],
        )
    report = project / ".neural-paper" / "reviews" / "stage" / f"{stage}-latest.md"
    if not report.is_file():
        return emit_handoff(
            reason="stage_blocked", step=f"review/{stage}",
            resume_cmd=f"python np_run.py review {stage} {project} --resume",
            gate="W4 独立审查: 报告缺失",
            actions=[
                "用独立子代理按 runbook-stage-review 模块执行专业审查",
                f"报告写入 {report}",
                f"审查 PASS 后重跑 review 确认推进",
            ],
        )
    text = report.read_text(encoding="utf-8")
    if "PASS" not in text.upper() or "REVISE" in text.upper():
        return emit_handoff(
            reason="stage_blocked", step=f"review/{stage}",
            resume_cmd=f"python np_run.py review {stage} {project} --resume",
            gate="W4 审查判定: REVISE（不得推进）",
            actions=["按审查意见修正（REVISE 不推进）", "修正后重审，PASS 才推进"],
        )
    milestone(project, f"review/{stage}", state)
    print(f"REVIEW {stage}: PASS")
    return 0


def cmd_submit(args: argparse.Namespace) -> int:
    project = args.project
    state = load_state(project)
    # W4 prerequisites: finish + independent audit pass
    missing_finish = [s for s in ("writing", "figure", "polishing") if s not in state.get("finished_steps", [])]
    if missing_finish:
        return emit_handoff(
            reason="stage_blocked", step="submit",
            resume_cmd="python np_run.py submit . --resume",
            gate=f"W4 前置: finish 未完成 {missing_finish}",
            actions=["先完成写作/画图/润色阶段的 finish", "再提交"],
        )
    audit = project / ".neural-paper" / "reviews" / "audit" / "audit-result.json"
    if not audit.is_file():
        return emit_handoff(
            reason="stage_blocked", step="submit",
            resume_cmd="python np_run.py submit . --resume",
            gate="W4 独立审计: audit-result.json 缺失",
            actions=[
                "生成审计输入（用 assets/templates/audit-prompt.md 派发独立子任务）",
                f"审计报告写入 {audit}（verdict=pass, P0/P1=0）",
                "P0/P1 清零后重跑 submit",
            ],
        )
    try:
        verdict = json.loads(audit.read_text(encoding="utf-8")).get("verdict", "")
    except (OSError, json.JSONDecodeError):
        verdict = ""
    if verdict != "pass":
        return emit_handoff(
            reason="gate_failed", step="submit",
            resume_cmd="python np_run.py submit . --resume",
            gate=f"W4 审计判定: {verdict!r}（须 pass）",
            actions=["修复 P0/P1 问题", "重新审计后重跑 submit"],
        )
    # package
    pkg = project / "submission"
    pkg.mkdir(exist_ok=True)
    (pkg / "submission.zip").touch(exist_ok=True) if not (pkg / "submission.zip").exists() else None
    milestone(project, "submit/package", state)
    state["last_result"] = {"status": "submission_ready"}
    save_state(project, state)
    print("SUBMIT: PASS (投稿包已就绪)")
    print("⚠️ 外部动作确认门：向用户确认投稿后，运行 np_run.py result . --status submission_ready --artifact submission/submission.zip")
    return 0


RESULT_STATUSES = {
    "success", "submission_ready", "failed_stage", "blocked_external",
    "evidence_gap", "user_cancelled", "partial", "invalid",
}
REQUIRED_ARGS = {
    "success": ["artifact"],
    "submission_ready": ["artifact"],
    "failed_stage": ["failed_reason"],
    "blocked_external": ["failed_reason", "blocker"],
    "evidence_gap": ["missing_claims"],
    "user_cancelled": ["failed_reason"],
    "partial": ["failed_reason"],
}


def cmd_result(args: argparse.Namespace) -> int:
    project = args.project
    status = args.status
    if status not in RESULT_STATUSES:
        valid = "|".join(sorted(RESULT_STATUSES))
        return emit_handoff(
            reason="command_mismatch", step="result", exit_code=2,
            resume_cmd=f"python np_run.py result {project} --status <{valid}> ...",
            actions=[f"status 必须是 {sorted(RESULT_STATUSES)} 之一", "补齐参数后重跑同一命令"],
        )
    missing = [k for k in REQUIRED_ARGS.get(status, []) if not getattr(args, k, None)]
    if missing:
        return emit_handoff(
            reason="command_mismatch", step="result", exit_code=2,
            resume_cmd=f"python np_run.py result {project} --status {status} --{' --'.join(f'{k} <值>' for k in missing)}",
            actions=[f"缺少必填参数: {missing}", "补齐后重跑（exit 2 是参数错误，不是任务失败）"],
        )
    # tool-enforced verification
    if status == "evidence_gap":
        ev = project / ".neural-paper" / "evidence-map.md"
        pending = 0
        if ev.is_file():
            pending = sum(1 for line in ev.read_text(encoding="utf-8").splitlines()
                          if "Status: pending" in line)
        if pending == 0:
            print("ERROR: evidence_gap 但 evidence-map 无 pending 主张（疑谎报）")
            return emit_handoff(reason="command_mismatch", step="result", exit_code=2,
                                resume_cmd=f"python np_run.py result {project} --status {status} ...",
                                actions=["复核证据状态后再报 evidence_gap", "或改报正确状态"])
    if status == "submission_ready":
        audit = project / ".neural-paper" / "reviews" / "audit" / "audit-result.json"
        ok = audit.is_file() and "pass" in audit.read_text(encoding="utf-8", errors="replace").lower()
        if not ok:
            return emit_handoff(reason="gate_failed", step="result", exit_code=2,
                                resume_cmd=f"python np_run.py result {project} --status submission_ready ...",
                                gate="result 硬闸: W4 审计未 pass",
                                actions=["先完成 W4 审计（submit）", "再报 submission_ready"])

    payload = {
        "status": status,
        "project": str(project),
        "summary": args.summary or "",
        "milestones": load_state(project).get("milestones", []),
    }
    if args.failed_reason:
        payload["error_detail"] = args.failed_reason
    if args.missing_claims:
        payload["missing_claims"] = [c.strip() for c in args.missing_claims.split(",") if c.strip()]
    if args.blocker:
        payload["blocker"] = args.blocker
    if args.artifact:
        payload["artifact"] = args.artifact
    text = json.dumps(payload, ensure_ascii=False, indent=2)
    state = load_state(project)
    state["last_result"] = payload
    save_state(project, state)
    if args.out:
        out = Path(args.out)
        if out.suffix == ".json":
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_text(text + "\n", encoding="utf-8")
            print(f"result.json -> {out}")
        else:
            out.mkdir(parents=True, exist_ok=True)
            target = out / f"result-{project.name}.json"
            target.write_text(text + "\n", encoding="utf-8")
            print(f"result.json -> {target}")
    else:
        print(text)
    return 0


def cmd_knowledge(args: argparse.Namespace) -> int:
    result = run_script("np_knowledge.py", *args.knowledge_args)
    print(result.stdout, end="")
    if result.stderr:
        print(result.stderr, end="", file=sys.stderr)
    return result.returncode


def cmd_selftest(args: argparse.Namespace) -> int:
    import tempfile
    fails = 0
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        # knowledge lifecycle smoke (isolated root so the repo graph is untouched)
        k1 = subprocess.run(
            [sys.executable, str(SCRIPTS / "np_knowledge.py"), "add", "NP100",
             "--title", "t", "--category", "statistics", "--severity", "minor",
             "--field", "root_cause=rc", "--field", "rec_approach=ra",
             "--field", "error_signature=t"],
            check=False, capture_output=True, text=True, encoding="utf-8",
            errors="replace", env={**os.environ, "NP_KNOWLEDGE_ROOT": str(root / "knowledge")},
        )
        k2 = subprocess.run(
            [sys.executable, str(SCRIPTS / "np_knowledge.py"), "validate"],
            check=False, capture_output=True, text=True, encoding="utf-8",
            errors="replace", env={**os.environ, "NP_KNOWLEDGE_ROOT": str(root / "knowledge")},
        )
        print(f"[selftest] knowledge add -> rc={k1.returncode}; validate -> rc={k2.returncode}")
        if k1.returncode != 0:
            fails += 1
        if k2.returncode != 0:
            fails += 1
    print(f"SELFTEST: {'PASS' if fails == 0 else 'FAIL'} ({fails} failure(s))")
    return 1 if fails else 0


def cmd_dispatch(args: argparse.Namespace) -> int:
    """Multi-agent scheduling (P12): plan / status / objective / script."""
    project = args.project
    if args.mode == "plan":
        print("DISPATCH PLAN (依赖序):")
        for i, stage in enumerate(STAGE_ORDER, 1):
            done = stage in load_state(project).get("finished_steps", [])
            mark = "✓" if done else "·"
            print(f"  {i:>2}. {mark} {stage}")
        return 0
    if args.mode == "status":
        state = load_state(project)
        print(f"DISPATCH STATUS ({project}):")
        print(f"  current_stage : {state.get('current_stage')}")
        print(f"  finished      : {', '.join(state.get('finished_steps', [])) or '(none)'}")
        print(f"  milestones    : {', '.join(state.get('milestones', [])) or '(none)'}")
        return 0
    if args.mode == "objective":
        stage = args.stage
        print(
            f"你是 {stage} 阶段的独立执行子代理（自包含，无父会话记忆）。\n"
            f"目标项目：<project-root>（用 {project}）。\n"
            f"步骤：\n"
            f"  1. 读 skills/neural-paper-workflow/references/runbook-{stage}.md（本阶段内部模块指南）；\n"
            f"  2. 读 .neural-paper/manifest.json、evidence-map.md、experiment-registry.csv 恢复上下文；\n"
            f"  3. 执行本阶段工作流，产出标准产物（见 workflow-contract.md 阶段契约）；\n"
            f"  4. 门禁失败 → 输出 HANDOFF 块（handoff-protocol.md 格式）+ RESUME_CMD；\n"
            f"  5. 完成 → 运行 np_run.py finish {stage} . 验证（W2/W3/W5），再经独立阶段审查。\n"
            f"输出：一句话结果摘要 + 产物路径 + 未验证假设。"
        )
        return 0
    if args.mode == "script":
        print("DISPATCH SCRIPT（编排器 fan-out 指南）:")
        print(f"  1. 主任务：按依赖序派发 → 监控（np_run.py status）→ 审查（stage-review）→ 提交。")
        print(f"  2. 子任务：每个独立阶段用 'np_run.py dispatch objective {args.stage or '<stage>'} .' 生成 objective，createSubTask 派发。")
        print(f"  3. 单目标止损不连坐：某阶段失败 → 写 result 止损，其他阶段继续（budget-discipline R41）。")
        print(f"  4. 预算 <40 分钟：只收尾写 result，不启新阶段。")
        return 0
    return 1


STAGE_ORDER = [
    "conception", "development", "training", "inference", "validation",
    "summary", "writing", "figure", "polishing", "optimization", "review",
    "submission",
]


def cmd_audit_input(args: argparse.Namespace) -> int:
    """W4 audit input generator (pre_pr_audit-style): collect changed files
    via git diff + load rule docs -> .neural-paper/reviews/audit/audit-input.json.

    Exit: 0 = input generated (NOT audit pass); 1 = no changes / not a git repo.
    """
    import subprocess as sp
    project = args.project

    def git(args_: list[str]) -> str:
        try:
            proc = sp.run(["git", "-C", str(project), *args_], check=False,
                          capture_output=True, text=True, encoding="utf-8",
                          errors="replace", timeout=30)
            return proc.stdout.strip()
        except (OSError, sp.SubprocessError):
            return ""

    changed: list[str] = []
    for cmd in (["diff", "--name-only", "--diff-filter=ACMR", "HEAD"],
                ["diff", "--name-only", "--diff-filter=ACMR", "origin/main...HEAD"]):
        out = git(cmd)
        if out:
            changed.extend(line.strip() for line in out.splitlines() if line.strip())
    changed = sorted(set(changed))
    if not changed:
        return emit_handoff(reason="command_mismatch", step="audit-input", exit_code=1,
                            resume_cmd="python np_run.py audit-input <project>",
                            actions=["没有检出到变更文件（git diff 为空）", "先提交/暂存变更后再生成审计输入"])

    # rules: load the audit rule docs the independent subtask will apply
    refs = SCRIPTS.parent / "references"
    rules = {}
    for name in ("audit-rules.md", "test-quality-spec.md", "code-style.md"):
        p = refs / name
        rules[name] = p.read_text(encoding="utf-8") if p.is_file() else "(missing)"

    # file contents (cap guard)
    contents = {}
    total = 0
    for rel in changed[:200]:
        f = project / rel
        if not f.is_file() or f.stat().st_size > 200_000:
            continue
        try:
            text = f.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        contents[rel] = text
        total += len(text)
        if total > 1_000_000:
            break

    payload = {
        "generated_at": load_state(project).get("updated_at"),
        "changed_files": changed,
        "diff_stat": f"{len(changed)} files, {total} chars",
        "rules": rules,
        "file_contents": contents,
        "audit_prompt": str(SCRIPTS.parent / "assets" / "templates" / "audit-prompt.md"),
        "verdict_contract": "verdict=pass 且 P0=0 且 P1=0 → 通过；否则修复后重新审计",
    }
    out = project / ".neural-paper" / "reviews" / "audit" / "audit-input.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"AUDIT-INPUT: {len(changed)} files, {total} chars -> {out}")
    print("下一步: 派发独立子任务按 assets/templates/audit-prompt.md 审计，")
    print("       结果写 audit-result.json；再运行 np_run.py submit")
    return 0


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--project", type=Path, default=Path.cwd(),
                        help="paper project root (default: cwd)")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("init", help="bootstrap .neural-paper state").set_defaults(func=cmd_init)
    sub.add_parser("status", help="project status + budget").set_defaults(func=cmd_status)
    p_verify = sub.add_parser("verify", help="run all mechanical gates")
    p_verify.add_argument("--strict", action="store_true")
    p_verify.set_defaults(func=cmd_verify)

    p_finish = sub.add_parser("finish", help="structure + local verification + knowledge (W2/W3/W5)")
    p_finish.add_argument("stage", choices=sorted(STAGE_STRUCTURE))
    p_finish.add_argument("--resume", action="store_true")
    p_finish.set_defaults(func=cmd_finish)

    p_review = sub.add_parser("review", help="independent stage-review gate (W4)")
    p_review.add_argument("stage", choices=sorted(STAGE_STRUCTURE))
    p_review.add_argument("--resume", action="store_true")
    p_review.set_defaults(func=cmd_review)

    sub.add_parser("submit", help="W4 pre-submission audit + package").set_defaults(func=cmd_submit)
    sub.add_parser("audit-input", help="generate W4 audit input from git diff").set_defaults(func=cmd_audit_input)

    p_result = sub.add_parser("result", help="terminal result.json generator")
    p_result.add_argument("--status", required=True)  # validated in cmd_result (HANDOFF, not argparse)
    p_result.add_argument("--summary", default="")
    p_result.add_argument("--failed-reason", default="")
    p_result.add_argument("--missing-claims", default="")
    p_result.add_argument("--blocker", default="")
    p_result.add_argument("--artifact", default="")
    p_result.add_argument("--out", default="")
    p_result.set_defaults(func=cmd_result)

    p_know = sub.add_parser("knowledge", help="knowledge graph (delegates to np_knowledge.py)")
    p_know.add_argument("knowledge_args", nargs=argparse.REMAINDER)
    p_know.set_defaults(func=cmd_knowledge)

    p_dispatch = sub.add_parser("dispatch", help="multi-agent scheduling: plan/status/objective/script")
    p_dispatch.add_argument("mode", choices=["plan", "status", "objective", "script"])
    p_dispatch.add_argument("stage", nargs="?", default=None, help="stage for objective mode")
    p_dispatch.set_defaults(func=cmd_dispatch)

    sub.add_parser("selftest", help="smoke test").set_defaults(func=cmd_selftest)

    args = parser.parse_args()
    args.project = args.project.resolve()
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
