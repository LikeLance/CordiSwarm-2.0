#!/usr/bin/env python3
"""Self-growing knowledge graph for the neural-paper skill family.

Knowledge units are error patterns (NP###) for the paper domain: statistics
misuse, leakage, writing inconsistency, citation drift, reviewer rejections,
and process-discipline violations. The graph follows the openharmony-compile-
agent design: index.tsv + machine entries + doc/*.md + draft -> promote ->
formal lifecycle + a five-phase matching engine.

Layout (repo-level shared knowledge, stdlib-only JSON machine files):
    <skill>/knowledge/
      graph/index.tsv          main index (authoritative)
      graph/NP001.json ...     error-pattern entries (JSON, machine)
      graph/principles.json    cross-entry constraints (engine Phase D)
      graph/pre-scan-rules.json risk-scan rules
      drafts/DRAFT-###.json    auto-generated drafts
      doc/NP###.md             human-readable companion (NP###.md <-> NP###.json)
      operations/              per-stage operational knowledge (md)

Project-level drafts live at <project>/.neural-paper/knowledge/drafts/ and are
promoted into the repo-level graph (knowledge PR) after human/editor review.

Subcommands:
  np_knowledge.py add NP### [--draft] --title ... [--field k=v ...]
  np_knowledge.py update NP### --field k=v ...
  np_knowledge.py promote DRAFT-### [--project <root>]
  np_knowledge.py validate [--project <root>]
  np_knowledge.py engine "symptom text" [--trace]
  np_knowledge.py prescan <src_dir> [--json] [--no-writeback]

Errors: exit 1 for missing/malformed/invalid entries; exit 0 on success.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import date
from pathlib import Path

SEVERITIES = {"critical", "major", "minor"}
# 知识类型（ktype）：error=错误模式（默认）；idea/experiment/perf/writing=正向指导知识
# （创新怎么做 / 实验怎么做 / CPU/GPU 优化加速 / 写作怎么做）。与鸿蒙 KB 同构：
# 同一 graph/index/drafts/doc/principles/engine 生命周期，仅由 ktype 区分正反。
KTYPES = {"error", "idea", "experiment", "perf", "writing"}
KTYPE_DEFAULT = "error"
CATEGORIES = {
    "statistics", "leakage", "method", "writing", "figure",
    "citation", "process", "compliance", "idea", "experiment", "perf", "other",
}
REQUIRED_BY_KTYPE = {
    "error": ("id", "title", "error_signature", "root_cause", "rec_approach"),
    "idea": ("id", "title", "rec_approach"),
    "experiment": ("id", "title", "rec_approach"),
    "perf": ("id", "title", "rec_approach"),
    "writing": ("id", "title", "rec_approach"),
}
NP_RE = re.compile(r"^NP\d{3}$")
DRAFT_RE = re.compile(r"^DRAFT-\d+$")

# Optional rich fields (deep-mine schema; validated only when present).
OPTIONAL_FIELDS = {
    "verification_cmd", "rec_command", "rec_auto_fix", "forbid_reason",
    "forbid_consequence", "fallback_approach", "fallback_description",
    "fallback_command", "fallback_auto_fix", "affected_scope", "source_event",
    "similar_to", "prerequisite_of", "metrics_last_used", "metrics_confidence",
}

# FixHive-style error normalization: replace variable parts with placeholders so
# the same error type across projects/versions shares one signature (recall boost).
_NORMALIZE_RULES = [
    (re.compile(r"'[a-zA-Z@/_.-]+'"), "'{module}'"),
    (re.compile(r'"[a-zA-Z@/_.-]+"'), '"{module}"'),
    (re.compile(r'\b([a-zA-Z_]\w*)\.so\.\d+'), r'{lib}.so.{version}'),
    (re.compile(r'/[\w./-]+\.\w{1,4}'), '{path}'),
    (re.compile(r'\b\d+\.\d+\.\d+\b'), '{version}'),
    (re.compile(r'\b\d+\.\d+\b'), '{version}'),
    (re.compile(r':\d+:\d+'), ':{line}'),
    (re.compile(r'line \d+'), 'line {line}'),
    (re.compile(r'\b0x[0-9a-fA-F]+\b'), '{addr}'),
]


def normalize_error(text: str) -> str:
    """Normalize variable parts of an error/log line to placeholders.

    E.g. ``"foo.c:42:5: error"`` -> ``"{path}:{line}: error"``. Matching both
    the raw and the normalized text doubles recall across projects/versions.
    """
    result = text
    for pattern, replacement in _NORMALIZE_RULES:
        result = pattern.sub(replacement, result)
    return result


# Stage-aware context markers: which workflow stage an error log likely came from.
_STAGE_MARKERS = {
    "conception": ["创新", "候选", "研究问题", "fold0", "C.1", "innovation"],
    "development": ["Traceback", "ImportError", "ModuleNotFoundError", "SyntaxError", "validate_config"],
    "training": ["CUDA", "out of memory", "RuntimeError", "loss", "epoch", "训练"],
    "inference": ["checkpoint", "predict", "推理", "pin"],
    "validation": ["assert", "p-value", "置信区间", "bootstrap", "leakage", "泄漏"],
    "writing": ["LaTeX", "latexmk", "Overfull", "undefined reference", "citation", "稿件"],
    "figure": ["figure", "dpi", "export", "色板", "palette"],
    "polishing": ["数字漂移", "drift", "润色"],
    "submission": ["投稿", "submission", "checklist"],
}


def skill_dir() -> Path:
    return Path(__file__).resolve().parents[1]


def graph_root() -> Path:
    override = __import__("os").environ.get("NP_KNOWLEDGE_ROOT")
    root = Path(override) if override else skill_dir() / "knowledge"
    for sub in ("graph", "drafts", "doc", "operations", "recipes"):
        (root / sub).mkdir(parents=True, exist_ok=True)
    return root


def index_path() -> Path:
    return graph_root() / "graph" / "index.tsv"


def _read_json(path: Path) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise SystemExit(f"ERROR: cannot read {path}: {exc}")


def _write_json(path: Path, data: dict) -> None:
    path.write_text(
        json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def _today() -> str:
    return date.today().isoformat()


def _load_index() -> list[dict]:
    path = index_path()
    if not path.is_file():
        return []
    rows: list[dict] = []
    with path.open("r", encoding="utf-8") as handle:
        header = None
        for line in handle:
            line = line.rstrip("\n")
            if not line:
                continue
            parts = line.split("\t")
            if header is None:
                header = parts
                continue
            rows.append(dict(zip(header, parts)))
    return rows


def _write_index(rows: list[dict]) -> None:
    header = ["id", "title", "keywords", "category", "severity", "last_updated", "ktype"]
    lines = ["\t".join(header)]
    for row in rows:
        lines.append("\t".join(
            str(row.get(col, "")) for col in header))
    index_path().write_text("\n".join(lines) + "\n", encoding="utf-8")


def _next_np_number(existing: list[dict]) -> str:
    nums = [int(row["id"][2:]) for row in existing if NP_RE.match(row.get("id", ""))]
    return f"NP{max(nums, default=0) + 1:03d}"


def _entry_path(np_id: str) -> Path:
    return graph_root() / "graph" / f"{np_id}.json"


def _doc_path(np_id: str) -> Path:
    return graph_root() / "doc" / f"{np_id}.md"


def _keywords_of(entry: dict) -> str:
    tokens = [entry.get("title", ""), entry.get("category", "")]
    for sig in entry.get("error_signature", []) or []:
        tokens.append(sig)
        tokens.extend(part.strip() for part in sig.split("|") if part.strip())
    return " ".join(t for t in tokens if t)


def _has_cjk(text: str) -> bool:
    return any("\u4e00" <= ch <= "\u9fff" for ch in text)


def cmd_add(args: argparse.Namespace) -> int:
    np_id = args.entry
    if not args.draft and not NP_RE.match(np_id):
        print(f"ERROR: id must match NP### (got {np_id})")
        return 1
    entry_path = _entry_path(np_id)
    if entry_path.exists():
        print(f"ERROR: {np_id} already exists at {entry_path}")
        return 1
    entry = {
        "id": np_id,
        "title": args.title or "",
        "ktype": getattr(args, "ktype", KTYPE_DEFAULT) or KTYPE_DEFAULT,
        "category": args.category,
        "severity": args.severity,
        "error_signature": [],
        "root_cause": "",
        "behavioral_root_cause": "",
        "rec_approach": "",
        "forbid": [],
        "principles": [],
        "prescan_pattern": "",
        "last_updated": _today(),
        "status": "draft" if args.draft else "formal",
    }
    for kv in args.field or []:
        if "=" not in kv:
            print(f"ERROR: --field must be k=v (got {kv})")
            return 1
        key, value = kv.split("=", 1)
        if key in ("error_signature", "forbid", "principles"):
            entry[key] = [part.strip() for part in value.split("|") if part.strip()]
        elif key == "last_updated":
            continue  # auto-managed
        else:
            entry[key] = value
    if entry["ktype"] not in KTYPES:
        print(f"ERROR: ktype must be one of {sorted(KTYPES)} (got {entry['ktype']})")
        return 1
    if entry["category"] not in CATEGORIES:
        print(f"ERROR: category must be one of {sorted(CATEGORIES)} (got {entry['category']})")
        return 1
    if entry["severity"] not in SEVERITIES:
        print(f"ERROR: severity must be one of {sorted(SEVERITIES)} (got {entry['severity']})")
        return 1
    if args.draft:
        existing = [int(p.stem.split("-")[1]) for p in (graph_root() / "drafts").glob("DRAFT-*.json")]
        draft_seq = max(existing, default=0) + 1
        draft_id = f"DRAFT-{draft_seq:03d}"
        entry["id"] = draft_id
        entry["status"] = "draft"
        target = graph_root() / "drafts" / f"{draft_id}.json"
    else:
        target = entry_path
        entry["status"] = "formal"
        rows = _load_index()
        if any(row["id"] == np_id for row in rows):
            print(f"ERROR: {np_id} already in index")
            return 1
    _write_json(target, entry)
    if not args.draft:
        _write_index(rows + [{
            "id": np_id, "title": entry["title"], "keywords": _keywords_of(entry),
            "category": entry["category"], "severity": entry["severity"],
            "last_updated": entry["last_updated"], "ktype": entry["ktype"],
        }])
        _doc_path(np_id).write_text(_render_doc(entry), encoding="utf-8")
    try:
        shown = target.relative_to(skill_dir())
    except ValueError:
        shown = target
    print(f"OK: wrote {shown}")
    return 0


def cmd_update(args: argparse.Namespace) -> int:
    entry_path = _entry_path(args.entry)
    if not entry_path.exists():
        print(f"ERROR: {args.entry} not found at {entry_path}")
        return 1
    entry = _read_json(entry_path)
    for kv in args.field or []:
        if "=" not in kv:
            print(f"ERROR: --field must be k=v (got {kv})")
            return 1
        key, value = kv.split("=", 1)
        if key in ("error_signature", "forbid", "principles"):
            entry[key] = [part.strip() for part in value.split("|") if part.strip()]
        else:
            entry[key] = value
    entry["last_updated"] = _today()
    _write_json(entry_path, entry)
    rows = _load_index()
    for row in rows:
        if row["id"] == args.entry:
            row.update({
                "title": entry.get("title", ""), "keywords": _keywords_of(entry),
                "category": entry.get("category", ""), "severity": entry.get("severity", ""),
                "last_updated": entry["last_updated"], "ktype": entry.get("ktype", KTYPE_DEFAULT),
            })
            break
    _write_index(rows)
    print(f"OK: updated {args.entry}")
    return 0


def cmd_promote(args: argparse.Namespace) -> int:
    draft_name = args.draft.removesuffix(".json") if args.draft.endswith(".json") else args.draft
    if not DRAFT_RE.match(draft_name):
        print(f"ERROR: draft must match DRAFT-### (got {draft_name})")
        return 1
    candidates: list[Path] = []
    if args.project:
        proj_drafts = Path(args.project) / ".neural-paper" / "knowledge" / "drafts"
        if proj_drafts.is_dir():
            candidates.append(proj_drafts / f"{draft_name}.json")
    candidates.append(graph_root() / "drafts" / f"{draft_name}.json")
    draft_path = next((p for p in candidates if p.is_file()), None)
    if draft_path is None:
        print(f"ERROR: draft {draft_name} not found in {[str(c) for c in candidates]}")
        return 1
    draft = _read_json(draft_path)
    rows = _load_index()
    np_id = _next_np_number(rows)
    draft.update({
        "id": np_id,
        "status": "formal",
        "last_updated": _today(),
    })
    entry_path = _entry_path(np_id)
    if entry_path.exists():
        print(f"ERROR: {np_id} already exists (race); rerun promote")
        return 1
    _write_json(entry_path, draft)
    doc = _doc_path(np_id)
    doc.write_text(_render_doc(draft), encoding="utf-8")
    _write_index(rows + [{
        "id": np_id, "title": draft.get("title", ""), "keywords": _keywords_of(draft),
        "category": draft.get("category", ""), "severity": draft.get("severity", ""),
        "last_updated": draft["last_updated"], "ktype": draft.get("ktype", KTYPE_DEFAULT),
    }])
    draft_path.unlink()
    print(f"OK: promoted {draft_name} -> {np_id} (doc={doc.name}, index updated)")
    return 0


def _render_doc(entry: dict) -> str:
    forbid = "\n".join(f"- {item}" for item in entry.get("forbid", []) or [])
    principles = ", ".join(entry.get("principles", []) or [])
    ktype = entry.get("ktype", KTYPE_DEFAULT)
    ktype_label = {
        "error": "错误模式（禁止做法）", "idea": "创新知识（该怎么做）",
        "experiment": "实验知识（该怎么做）", "perf": "CPU/GPU 优化知识（该怎么做）",
        "writing": "写作知识（该怎么做）",
    }.get(ktype, ktype)
    head = (
        f"**知识类型**：{ktype_label} · **类别**：{entry.get('category', '')} · "
        f"**级别**：{entry.get('severity', '')} · **更新**：{entry.get('last_updated', '')}\n\n"
    )
    if ktype == "error":
        body = (
            f"## 根因（技术）\n\n{entry.get('root_cause', '')}\n\n"
            f"## 根因（行为层元根因）\n\n{entry.get('behavioral_root_cause', '') or '（未填写）'}\n\n"
            f"## 修复方案\n\n{entry.get('rec_approach', '')}\n\n"
            + (f"## 禁止\n\n{forbid}\n\n" if forbid else "")
        )
    else:
        body = (
            f"## 做法（rec_approach）\n\n{entry.get('rec_approach', '')}\n\n"
            f"## 验证命令\n\n{entry.get('verification_cmd', '') or '（未填写）'}\n\n"
            + (f"## 禁止（反向边界）\n\n{forbid}\n\n" if forbid else "")
        )
    return (
        f"# {entry.get('id')} — {entry.get('title', '')}\n\n" + head + body
        + (f"## 关联原则\n\n{principles}\n\n" if principles else "")
        + "---\n*自动生成于知识图谱 promote，人工可补充案例与出处。*\n"
    )


def cmd_validate(args: argparse.Namespace) -> int:
    errors: list[str] = []
    graph = graph_root() / "graph"
    entries: list[dict] = []
    for path in sorted(graph.glob("NP*.json")):
        entry = _read_json(path)
        entries.append(entry)
        np_id = entry.get("id", path.stem)
        ktype = entry.get("ktype", KTYPE_DEFAULT)
        if ktype not in KTYPES:
            errors.append(f"{np_id}: invalid ktype {entry.get('ktype')!r}")
        required = REQUIRED_BY_KTYPE.get(ktype, REQUIRED_BY_KTYPE[KTYPE_DEFAULT])
        for field in required:
            value = entry.get(field)
            if field == "error_signature" and ktype == KTYPE_DEFAULT:
                if not value:
                    errors.append(f"{np_id}: missing error_signature")
            elif not str(value or "").strip():
                errors.append(f"{np_id}: empty field {field}")
        if entry.get("severity") not in SEVERITIES:
            errors.append(f"{np_id}: invalid severity {entry.get('severity')!r}")
        if entry.get("category") not in CATEGORIES:
            errors.append(f"{np_id}: invalid category {entry.get('category')!r}")
        if not _doc_path(np_id).is_file():
            errors.append(f"{np_id}: missing doc/{np_id}.md")
    rows = _load_index()
    index_ids = [row["id"] for row in rows]
    file_ids = [e.get("id") for e in entries]
    if len(set(index_ids)) != len(index_ids):
        errors.append("index: duplicate id")
    for np_id in index_ids:
        if np_id not in file_ids:
            errors.append(f"index: {np_id} not present as graph/{np_id}.json")
    for np_id in file_ids:
        if np_id not in index_ids:
            errors.append(f"{np_id}: missing from index.tsv")
    if errors:
        print("KNOWLEDGE_VALIDATE: FAIL")
        for err in errors:
            print(f"  {err}")
        return 1
    print(f"KNOWLEDGE_VALIDATE: PASS ({len(entries)} entries, {len(rows)} index rows)")
    return 0


def engine_match(symptom: str, trace: bool = False) -> dict:
    """Five-phase engine core (Phase A dual / B regex / C output / D principles).

    Returns a JSON-serializable result dict with hit/gap semantics; used by
    cmd_engine and kb_report (procurement list).
    """
    normalized = normalize_error(symptom)
    rows = _load_index()

    # Phase A: dual keyword scoring (raw + normalized) with double-hit bonus and
    # severity boost (critical x3, major x2) — mirrors upstream engine v3.
    # Lowercase keyword blobs are derived once, not per score_keywords call.
    rows_kw = [(row, (row.get("keywords") or "").lower()) for row in rows]

    def score_keywords(text: str) -> dict[str, int]:
        low = text.lower()
        scores: dict[str, int] = {}
        for row, keywords in rows_kw:
            hits = sum(1 for tok in keywords.split() if len(tok) >= 2 and tok in low)
            if hits:
                sev = row.get("severity", "minor")
                if sev == "critical":
                    hits *= 3
                elif sev == "major":
                    hits *= 2
                scores[row["id"]] = hits
        return scores

    def merge_scores(raw: dict[str, int], norm: dict[str, int]) -> dict[str, int]:
        merged = dict(raw)
        for rid, s in norm.items():
            if rid in merged:
                merged[rid] += s          # double-hit bonus
            else:
                merged[rid] = s + 2       # normalized-only recall bonus
        return merged

    phase_a = merge_scores(score_keywords(symptom), score_keywords(normalized))
    candidates = [rid for rid, s in phase_a.items() if s > 0]

    # Stage-aware context (mirrors upstream phase dampening)
    stage_ctx = sorted(stage for stage, markers in _STAGE_MARKERS.items()
                       if any(m.lower() in symptom.lower() for m in markers))

    # Phase B: regex match error_signature against raw AND normalized
    def match_entries(ids: list[str]) -> list[tuple[dict, int]]:
        hits: list[tuple[dict, int]] = []
        for np_id in ids:
            path = _entry_path(np_id)
            if not path.is_file():
                continue
            entry = _read_json(path)
            n = 0
            for sig in entry.get("error_signature", []) or []:
                try:
                    if re.search(sig, symptom, flags=re.IGNORECASE):
                        n += 1
                    elif re.search(sig, normalized, flags=re.IGNORECASE):
                        n += 1
                except re.error:
                    continue
            if n:
                hits.append((entry, n))
        return hits

    hits = match_entries(candidates)
    if not hits and _has_cjk(symptom):
        hits = match_entries([row["id"] for row in rows])

    # 正向指导知识（idea/experiment/perf/writing）无 error_signature：
    # 走关键词软命中（Phase A 计分 + 中文二元组重叠 + 短中文子串出现奖励），保证
    # "该怎么做"类知识能被 engine 检索到 —— 与鸿蒙用法一致（引擎同时覆盖错误模式
    # 与正向配方）。O(条目数×查询长²) 的轻量全库扫描，KB 规模小，无性能压力。
    def _cjk_bigram_overlap(text: str, target: str) -> int:
        def bigrams(s: str) -> set[str]:
            if len(s) < 2:
                return set()
            return {s[i:i + 2] for i in range(len(s) - 1)
                    if not s[i].isspace() and not s[i + 1].isspace()}
        return len(bigrams(text) & bigrams(target or ""))

    def _cjk_subs(text: str, max_len: int = 4) -> set[str]:
        cjk = [c for c in text if "\u4e00" <= c <= "\u9fff"]
        return {"".join(cjk[i:i + n]) for i in range(len(cjk))
                for n in range(2, min(max_len, len(cjk) - i) + 1)}

    fallback: tuple[dict, int] | None = None
    if not hits:
        q_subs = _cjk_subs(symptom)
        best_entry, best_score = None, 0
        for row in rows:
            path = _entry_path(row["id"])
            if not path.is_file():
                continue
            entry = _read_json(path)
            title = entry.get("title", "") or ""
            bonus = min(2, sum(1 for sub in q_subs if sub in title))
            # 正向指导条目 +1 分：无正则命中时，"怎么做"类查询优先返回指导性知识而非并列的错误模式
            ktype_bonus = 1 if entry.get("ktype", KTYPE_DEFAULT) != KTYPE_DEFAULT else 0
            score = (phase_a.get(row["id"], 0)
                     + _cjk_bigram_overlap(symptom, title + entry.get("category", ""))
                     + bonus + ktype_bonus)
            if score > best_score:
                best_entry, best_score = entry, score
        if best_entry is not None and best_score >= 2:
            fallback = (best_entry, best_score)
    if trace:
        print(f"[trace] normalize: {normalized}")
        print(f"[trace] stage_ctx : {stage_ctx}")
        print(f"[trace] Phase A candidates: {candidates}")
        print(f"[trace] Phase B hits: {[h[0].get('id') for h in hits]}")
        print(f"[trace] keyword fallback: {fallback[0].get('id') if fallback else None}")
    if not hits and fallback is None:
        return {
            "hit": False,
            "knowledge_gap": True,
            "stage_context": stage_ctx,
            "suggestion": "未命中知识条目；请生成草稿 np_run.py knowledge add NP--- --draft --title '...' "
                          "--field root_cause=... --field rec_approach=...",
        }
    best = (max(hits, key=lambda h: (h[1], len(h[0].get("error_signature", []) or [])))[0]
        if hits else fallback[0])
    forbid = [f for f in best.get("forbid", []) or []]
    if forbid and _principles_reject(best, forbid):
        forbid.append("(engine Phase D: 命中原则冲突，方案需人工复核)")
    out = {
        "hit": True,
        "id": best.get("id"),
        "ktype": best.get("ktype", KTYPE_DEFAULT),
        "title": best.get("title"),
        "category": best.get("category"),
        "severity": best.get("severity"),
        "root_cause": best.get("root_cause"),
        "behavioral_root_cause": best.get("behavioral_root_cause"),
        "affected_scope": best.get("affected_scope"),
        "verification_cmd": best.get("verification_cmd"),
        "rec_approach": best.get("rec_approach"),
        "rec_command": best.get("rec_command"),
        "rec_auto_fix": best.get("rec_auto_fix"),
        "forbid": forbid,
        "forbid_reason": best.get("forbid_reason"),
        "fallback_approach": best.get("fallback_approach"),
        "fallback_command": best.get("fallback_command"),
        "prerequisite_of": best.get("prerequisite_of"),
        "source_event": best.get("source_event"),
        "doc": str(_doc_path(best.get("id", "")).name),
        "stage_context": stage_ctx,
        "knowledge_gap": False,
    }
    return {k: v for k, v in out.items() if v not in (None, "", [], {})}


_STOPWORDS = {
    "error", "failed", "fail", "cannot", "not", "the", "and", "for", "with",
    "from", "this", "that", "none", "null", "true", "false", "was", "were",
}


def _extract_keywords(text: str, limit: int = 6) -> list[str]:
    """从症状文本提取检索关键词（英文词 + 中文片段），用于自动草稿命名与去重。"""
    low = text.lower()
    words = [w for w in re.findall(r"[a-z][a-z0-9_]{3,}", low) if w not in _STOPWORDS]
    cjk = re.findall(r"[\u4e00-\u9fff]{2,6}", text)
    out: list[str] = []
    seen: set[str] = set()
    for w in words + cjk:
        if w not in seen:
            seen.add(w)
            out.append(w)
        if len(out) >= limit:
            break
    return out


def _auto_draft(symptom: str, stage_ctx: list[str]) -> Path | None:
    """引擎未命中时自动落盘草稿（对齐 references/knowledge-graph.md：
    未命中 → 自动生成草稿 KNOWLEDGE_GAP=true）。自动提取关键词、与现有草稿去重。"""
    draft_root = graph_root() / "drafts"
    kws = _extract_keywords(symptom)
    if not kws:
        return None
    existing = sorted(draft_root.glob("DRAFT-*.json"))
    for p in existing:
        try:
            d = _read_json(p)
        except SystemExit:
            continue
        blob = " ".join([d.get("title", ""), " ".join(d.get("error_signature", []) or [])])
        overlap = sum(1 for k in kws if k in blob)
        if overlap / len(kws) > 0.5:
            return None  # 与现有草稿重合 >50%，跳过
    nums = [int(m.group(1)) for p in existing
            if (m := re.search(r"(\d+)", p.stem))]
    n = max(nums, default=0) + 1
    norm = re.sub(r"\s+", " ", symptom)  # 先归一化，供 f-string 引用（允许 Python < 3.12）
    draft = {
        "id": f"DRAFT-{n:03d}",
        "ktype": KTYPE_DEFAULT,
        "title": f"引擎未命中：{norm[:40]}",
        "category": "other",
        "severity": "minor",
        "error_signature": [re.escape(kws[0])] if kws else [],
        "root_cause": "",
        "behavioral_root_cause": "",
        "rec_approach": "",
        "forbid": [],
        "principles": [],
        "prescan_pattern": "",
        "source_event": f"engine 未命中（{_today()}）: {norm[:200]}",
        "stage_context": stage_ctx,
        "last_updated": _today(),
        "status": "draft",
    }
    path = draft_root / f"{draft['id']}.json"
    _write_json(path, draft)
    return path


def cmd_engine(args: argparse.Namespace) -> int:
    result = engine_match(args.symptom, trace=args.trace)
    if result.get("knowledge_gap"):
        draft = _auto_draft(args.symptom, result.get("stage_context", []))
        if draft is not None:
            try:
                rel = draft.relative_to(skill_dir())
            except ValueError:
                rel = draft  # NP_KNOWLEDGE_ROOT 覆盖时回退为绝对路径
            result["auto_draft"] = str(rel)
            result["suggestion"] = (
                f"已自动生成草稿 {rel}（KNOWLEDGE_GAP=true）；"
                f"人工补充 root_cause/rec_approach 后用 promote 转正式条目。"
            )
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


def _principles_reject(entry: dict, forbid: list[str]) -> bool:
    """Engine Phase D: conservative stub -- flag conflict when a principle ids
    a forbidden pattern; full filtering is applied when principles.json exists."""
    principles_path = graph_root() / "graph" / "principles.json"
    if not principles_path.is_file():
        return False
    principles = _read_json(principles_path).get("principles", [])
    joined = " ".join(forbid)
    for principle in principles:
        for pattern in principle.get("forbidden_patterns", []) or []:
            if re.search(pattern, joined):
                return True
    return False


def cmd_prescan(args: argparse.Namespace) -> int:
    src = Path(args.src_dir)
    if not src.is_dir():
        print(f"ERROR: {src} is not a directory")
        return 1
    rules: list[dict] = []
    rules_path = graph_root() / "graph" / "pre-scan-rules.json"
    if rules_path.is_file():
        rules.extend(_read_json(rules_path).get("rules", []))
    # dynamic derivation: entries carrying prescan_pattern become PSCAN-NP{id}
    for path in sorted((graph_root() / "graph").glob("NP*.json")):
        entry = _read_json(path)
        if entry.get("prescan_pattern"):
            rules.append({
                "id": f"PSCAN-{entry.get('id')}",
                "pattern": entry["prescan_pattern"],
                "kb_ref": entry.get("id"),
                "auto_generated": True,
                "hit_count": 0,
            })
    hits: list[dict] = []
    compiled = [(rule, re.compile(rule["pattern"])) for rule in rules
                if rule.get("pattern") and _safe_compile(rule["pattern"])]
    from fnmatch import fnmatch

    def scope_matches(rule: dict, rel: str) -> bool:
        globs = rule.get("scope_globs") or []
        if not globs:
            return True
        return any(fnmatch(rel, g) or fnmatch(Path(rel).name, g) for g in globs)

    for text_path in sorted(src.rglob("*.tex")) + sorted(src.rglob("*.md")):
        try:
            text = text_path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        rel = str(text_path.relative_to(src))
        for rule, rx in compiled:
            if not scope_matches(rule, rel):
                continue
            matches = rx.findall(text)
            if matches:
                hits.append({
                    "rule": rule.get("id"),
                    "pattern": rule["pattern"],
                    "file": rel,
                    "count": len(matches),
                    "kb_ref": rule.get("kb_ref"),
                    "solution_hint": rule.get("solution_hint"),
                    "auto_generated": bool(rule.get("auto_generated")),
                })
                if not args.no_writeback and rule.get("kb_ref"):
                    rule["hit_count"] = rule.get("hit_count", 0) + len(matches)
    if not args.no_writeback and rules_path.is_file():
        _write_json(rules_path, {"rules": rules})
    if args.json:
        print(json.dumps({"hits": hits, "total": len(hits)}, ensure_ascii=False, indent=2))
    else:
        if not hits:
            print("PRESCAN: PASS (no rule hits)")
        else:
            print(f"PRESCAN: {len(hits)} hit(s)")
            for hit in hits:
                line = f"  [{hit['rule']}] {hit['file']} x{hit['count']}"
                if hit.get("kb_ref"):
                    line += f" (kb_ref={hit['kb_ref']})"
                if hit.get("solution_hint"):
                    line += f" — {hit['solution_hint']}"
                print(line)
    return 0


def _safe_compile(pattern: str) -> re.Pattern | None:
    try:
        return re.compile(pattern)
    except re.error:
        return None


# ═══════════════════════════════════════════════════════════
# recipe-search — 正向配方检索（deep-mine: 从成功案例找最相似骨架）
# ═══════════════════════════════════════════════════════════

_RECIPE_HEADER = "# recipe-catalog.tsv — 配方特征索引（缓存，可 --rebuild 重建；事实源是 recipes/R###.json）"


def _recipe_catalog_path() -> Path:
    return graph_root() / "recipes" / "catalog.tsv"


def _recipe_tokenize(text: str) -> set[str]:
    return {t for t in re.split(r"[\s\-_+():：，,。.、/]+", (text or "").lower()) if len(t) > 1}


def _jaccard(a: set, b: set) -> float:
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def _build_recipe_catalog() -> int:
    rows = []
    for rf in sorted((graph_root() / "recipes").glob("R*.json")):
        try:
            entry = _read_json(rf)
        except SystemExit:
            continue
        topics = ",".join(sorted(_recipe_tokenize(" ".join(entry.get("topics", []) or []))))
        metrics = ",".join(sorted(_recipe_tokenize(" ".join(entry.get("metrics", []) or []))))
        rows.append("\t".join([
            entry.get("id", rf.stem), entry.get("title", ""), entry.get("stage", ""),
            topics, metrics, "1" if entry.get("adapted") else "0",
            str(rf.relative_to(graph_root())),
        ]))
    _recipe_catalog_path().write_text(_RECIPE_HEADER + "\n" + "\n".join(rows) + "\n", encoding="utf-8")
    return len(rows)


def _load_recipe_catalog() -> list[dict]:
    path = _recipe_catalog_path()
    if not path.is_file():
        _build_recipe_catalog()
    rows: list[dict] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.startswith("#") or not line.strip():
            continue
        parts = line.split("\t")
        if len(parts) != 7:
            continue
        rows.append({
            "id": parts[0], "title": parts[1], "stage": parts[2],
            "topics": [t for t in parts[3].split(",") if t],
            "metrics": [m for m in parts[4].split(",") if m],
            "adapted": parts[5] == "1", "path": parts[6],
        })
    return rows


def cmd_recipe_search(args: argparse.Namespace) -> int:
    if args.rebuild:
        n = _build_recipe_catalog()
        print(f"配方目录重建: {n} 条 → {_recipe_catalog_path()}")
        return 0
    if args.add:
        entry = {
            "id": args.add, "title": args.title or "", "stage": args.stage or "",
            "topics": [t.strip() for t in (args.topics or "").split("|") if t.strip()],
            "metrics": [m.strip() for m in (args.metrics or "").split("|") if m.strip()],
            "adapted": args.adapted, "source": args.source or "",
        }
        target = graph_root() / "recipes" / f"{args.add}.json"
        if target.exists():
            print(f"ERROR: {args.add} 已存在")
            return 1
        _write_json(target, entry)
        _build_recipe_catalog()
        print(f"OK: 配方 {args.add} 已写入并重建目录")
        return 0
    if not args.query:
        print("ERROR: 需要检索词（或 --rebuild / --add R###）")
        return 1

    catalog = _load_recipe_catalog()
    q_topics = _recipe_tokenize(args.query)
    q_metrics = {m.strip().lower() for m in (args.metrics or "").split(",") if m.strip()}
    results = []
    for row in catalog:
        score = _jaccard(q_topics, set(row["topics"])) * 0.45
        if args.stage and row["stage"] == args.stage:
            score += 0.30
        if q_metrics:
            score += _jaccard(q_metrics, set(row["metrics"])) * 0.25
        if row["adapted"]:
            score += 0.05
        if score > 0.10:
            results.append((round(score, 3), row))
    results.sort(key=lambda x: -x[0])
    top = results[:args.top]
    if not top:
        print(f"无相似配方（语料 {len(catalog)} 条）——从空白模板起步；成功后用 recipe add 沉淀")
        return 0
    if args.json:
        print(json.dumps([{"score": s, **r} for s, r in top], ensure_ascii=False, indent=2))
        return 0
    print(f"配方检索: {args.query}（stage={args.stage or '自动'}, metrics={args.metrics or '未知'}）")
    for i, (score, r) in enumerate(top, 1):
        adapted = " +已适配" if r["adapted"] else ""
        print(f"  {i}. {r['id']} {r['title']}  [{r['stage']}] score={score}{adapted}")
        if r["metrics"]:
            print(f"     指标: {', '.join(r['metrics'][:8])}")
        print(f"     骨架: {r['path']}")
    print("  💡 用法: 以 top1 骨架为底稿生成首稿，而非从空白模板起步")
    return 0


# ═══════════════════════════════════════════════════════════
# kb-report — 知识库质量月报（活跃度 + 预扫描价值 + 未命中采购清单）
# ═══════════════════════════════════════════════════════════

_ERROR_LINE_RE = re.compile(
    r"(Traceback|AssertionError|ImportError|ModuleNotFoundError|SyntaxError|RuntimeError|"
    r"ValueError|KeyError|FileNotFoundError|ERROR|FAIL|fatal|Overfull|undefined|latexmk|"
    r"check_gates|HANDOFF|pytest|Overfull)", re.I)


def cmd_kb_report(args: argparse.Namespace) -> int:
    gdir = graph_root() / "graph"
    entries = []
    for p in sorted(gdir.glob("NP*.json")):
        entries.append({"id": p.stem, "entry": _read_json(p)})

    # ── 1. 知识活跃度 ──
    from datetime import datetime
    total = len(entries)
    active = stale = never = 0
    stale_ids: list[str] = []
    for item in entries:
        lu = item["entry"].get("metrics_last_used") or ""
        if not lu:
            never += 1
            continue
        try:
            age = (date.today() - datetime.strptime(lu[:10], "%Y-%m-%d").date()).days
        except ValueError:
            never += 1
            continue
        if age > 180:
            stale += 1
            stale_ids.append(f"{item['id']}({age}d)")
        else:
            active += 1
    print("╔══════════════════════════════════════════════════╗")
    print("║  📊 知识库质量月报（本地聚合 · git 同步汇聚）      ║")
    print("╚══════════════════════════════════════════════════╝")
    print(f"  错误模式条目: {total} | 活跃(180d内): {active} | 陈旧: {stale} | 从未命中: {never}")
    if stale_ids:
        print(f"  陈旧 TOP: {', '.join(stale_ids[:8])}{' ...' if len(stale_ids) > 8 else ''}")

    # ── 2. 预扫描价值 ──
    rules_path = gdir / "pre-scan-rules.json"
    hit_rules: list[dict] = []
    if rules_path.is_file():
        hit_rules = sorted(
            [r for r in _read_json(rules_path).get("rules", []) if r.get("hit_count")],
            key=lambda r: -r["hit_count"])[:10]
    if hit_rules:
        print(f"\n  预扫描规则命中 TOP（{len(hit_rules)} 条有命中）:")
        for r in hit_rules:
            print(f"    {r['hit_count']:4d}  {r['id']}: {str(r.get('note') or '')[:50]}")
    else:
        print("\n  预扫描: 规则暂无命中记录（积累中）")

    # ── 3. 未命中采购清单 ──
    if args.scan_logs:
        import glob as _glob
        paths = [Path(x) for pat in args.scan_logs.split() for x in _glob.glob(pat)]
        paths = [p for p in paths if p.is_file()][:200]
        errors, seen = [], set()
        for p in paths:
            try:
                text = p.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            for line in text.splitlines():
                if _ERROR_LINE_RE.search(line):
                    key = re.sub(r"0x[0-9a-f]+|\d+", "N", line.strip())[:140]
                    if key not in seen:
                        seen.add(key)
                        errors.append(line.strip()[:200])
        if not errors:
            print(f"\n  日志扫描: {len(paths)} 个文件，无错误行 ✅")
        else:
            misses = [err for err in errors[:120] if not engine_match(err).get("hit")]
            print(f"\n  日志扫描: {len(paths)} 文件 | 错误行 {len(errors)} | 未命中 {len(misses)}")
            if misses:
                print("  📋 知识采购清单（建议 graph add 草稿化 → 人工审核纳入）:")
                for m in misses[:8]:
                    print(f"    - {m[:110]}")
                if len(misses) > 8:
                    print(f"    ... 还有 {len(misses) - 8} 条")
            else:
                print("  ✅ 全部错误行都有知识命中")
    return 0


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    p_add = sub.add_parser("add", help="add a draft/formal error-pattern or guidance entry")
    p_add.add_argument("entry", help="NP###")
    p_add.add_argument("--title", default="")
    p_add.add_argument("--ktype", default=KTYPE_DEFAULT,
                       help=f"knowledge type: one of {sorted(KTYPES)}")
    p_add.add_argument("--category", default="other")
    p_add.add_argument("--severity", default="minor")
    p_add.add_argument("--draft", action="store_true", help="write to drafts/ instead of graph/")
    p_add.add_argument("--field", action="append", default=[], help="k=v (repeatable; | separates list values)")
    p_add.set_defaults(func=cmd_add)

    p_upd = sub.add_parser("update", help="update a field of a formal entry")
    p_upd.add_argument("entry", help="NP###")
    p_upd.add_argument("--field", action="append", required=True, help="k=v (repeatable)")
    p_upd.set_defaults(func=cmd_update)

    p_prom = sub.add_parser("promote", help="promote a draft to a formal entry")
    p_prom.add_argument("draft", help="DRAFT-###")
    p_prom.add_argument("--project", default=None, help="project root with .neural-paper/knowledge/drafts")
    p_prom.set_defaults(func=cmd_promote)

    p_val = sub.add_parser("validate", help="validate graph consistency")
    p_val.add_argument("--project", default=None, help="(optional) also validate project drafts")
    p_val.set_defaults(func=cmd_validate)

    p_eng = sub.add_parser("engine", help="match symptom text against the graph")
    p_eng.add_argument("symptom", help="error log / symptom text")
    p_eng.add_argument("--trace", action="store_true", help="print retrieval trace to stderr")
    p_eng.set_defaults(func=cmd_engine)

    p_scan = sub.add_parser("prescan", help="risk-scan source files with pre-scan rules")
    p_scan.add_argument("src_dir", help="directory to scan (.tex/.md)")
    p_scan.add_argument("--json", action="store_true")
    p_scan.add_argument("--no-writeback", action="store_true", help="read-only hit reporting")
    p_scan.set_defaults(func=cmd_prescan)

    p_rec = sub.add_parser("recipe-search", help="positive-recipe retrieval (success skeletons)")
    p_rec.add_argument("query", nargs="?", help="topic keywords")
    p_rec.add_argument("--stage", "-s", help="stage filter (writing/figure/validation/...)")
    p_rec.add_argument("--metrics", "-m", help="known metrics, comma separated")
    p_rec.add_argument("--top", type=int, default=3)
    p_rec.add_argument("--rebuild", action="store_true", help="rebuild recipe catalog.tsv")
    p_rec.add_argument("--add", help="register a new recipe id (R###)")
    p_rec.add_argument("--title", default="")
    p_rec.add_argument("--topics", default="", help="| separated topic keywords")
    p_rec.add_argument("--adapted", action="store_true", help="recipe carries adaptation insight")
    p_rec.add_argument("--source", default="")
    p_rec.add_argument("--json", action="store_true")
    p_rec.set_defaults(func=cmd_recipe_search)

    p_kb = sub.add_parser("kb-report", help="knowledge-base quality monthly report")
    p_kb.add_argument("--scan-logs", "-l", help="glob of log files to mine unmatched errors")
    p_kb.add_argument("--json", action="store_true")
    p_kb.set_defaults(func=cmd_kb_report)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
