//! 五阶段匹配引擎（对齐 np_knowledge.py engine_match / cmd_engine）。

use fancy_regex::Regex as FancyRegex;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

use crate::graph::{
    doc_path, entry_path, graph_root, has_cjk, load_index, python_re_escape, repo_root, str_array,
    str_field, today, write_json,
};

const KTYPE_DEFAULT: &str = "error";

// ── 归一化规则（顺序敏感，与 _NORMALIZE_RULES 逐一对应）──
const NORMALIZE_RULES: &[(&str, &str)] = &[
    (r"'[a-zA-Z@/_.-]+'", "'{module}'"),
    (r#""[a-zA-Z@/_.-]+""#, "\"{module}\""),
    (r"\b([a-zA-Z_]\w*)\.so\.\d+", "{lib}.so.{version}"),
    (r"/[\w./-]+\.\w{1,4}", "{path}"),
    (r"\b\d+\.\d+\.\d+\b", "{version}"),
    (r"\b\d+\.\d+\b", "{version}"),
    (r":\d+:\d+", ":{line}"),
    (r"line \d+", "line {line}"),
    (r"\b0x[0-9a-fA-F]+\b", "{addr}"),
];

pub fn normalize_error(text: &str) -> String {
    let mut result = text.to_string();
    for (pattern, replacement) in NORMALIZE_RULES {
        if let Ok(re) = Regex::new(pattern) {
            result = re.replace_all(&result, *replacement).into_owned();
        }
    }
    result
}

// ── Stage 上下文标记（与 _STAGE_MARKERS 一致）──
const STAGE_MARKERS: &[(&str, &[&str])] = &[
    ("conception", &["创新", "候选", "研究问题", "fold0", "C.1", "innovation"]),
    ("development", &["Traceback", "ImportError", "ModuleNotFoundError", "SyntaxError", "validate_config"]),
    ("training", &["CUDA", "out of memory", "RuntimeError", "loss", "epoch", "训练"]),
    ("inference", &["checkpoint", "predict", "推理", "pin"]),
    ("validation", &["assert", "p-value", "置信区间", "bootstrap", "leakage", "泄漏"]),
    ("writing", &["LaTeX", "latexmk", "Overfull", "undefined reference", "citation", "稿件"]),
    ("figure", &["figure", "dpi", "export", "色板", "palette"]),
    ("polishing", &["数字漂移", "drift", "润色"]),
    ("submission", &["投稿", "submission", "checklist"]),
];

fn stage_context(symptom: &str) -> Vec<String> {
    let low = symptom.to_lowercase();
    let mut out = Vec::new();
    for (stage, markers) in STAGE_MARKERS {
        if markers.iter().any(|m| low.contains(&m.to_lowercase())) {
            out.push(stage.to_string());
        }
    }
    out.sort();
    out
}

/// Phase A 关键词打分的行容器（keywords 小写一次计算）
fn score_keywords(rows: &[Value], text: &str) -> HashMap<String, usize> {
    let low = text.to_lowercase();
    let mut scores = HashMap::new();
    for row in rows {
        let kw = str_field(row, "keywords").to_lowercase();
        let mut hits = 0usize;
        for tok in kw.split_whitespace() {
            if tok.chars().count() >= 2 && low.contains(tok) {
                hits += 1;
            }
        }
        if hits == 0 {
            continue;
        }
        let severity = str_field(row, "severity");
        if severity == "critical" {
            hits *= 3;
        } else if severity == "major" {
            hits *= 2;
        }
        scores.insert(str_field(row, "id"), hits);
    }
    scores
}

fn merge_scores(raw: &HashMap<String, usize>, norm: &HashMap<String, usize>) -> HashMap<String, usize> {
    let mut merged = raw.clone();
    for (rid, s) in norm {
        if let Some(m) = merged.get_mut(rid) {
            *m += s; // double-hit bonus
        } else {
            merged.insert(rid.clone(), s + 2); // normalized-only recall bonus
        }
    }
    merged
}

/// 编译用户正则（fancy_regex 支持 Python 常用 lookaround；编译失败 → None）
fn compile_search(pattern: &str) -> Option<FancyRegex> {
    FancyRegex::new(pattern).ok()
}

/// Phase B：error_signature 对 raw 与 normalized 做 IGNORECASE search
fn match_entries(ids: &[String], symptom: &str, normalized: &str) -> Vec<(Value, usize)> {
    let mut hits = Vec::new();
    for np_id in ids {
        let path = entry_path(np_id);
        if !path.exists() {
            continue;
        }
        let Ok(entry) = crate::graph::read_json(&path) else {
            continue;
        };
        let sigs = str_array(&entry, "error_signature");
        let mut n = 0usize;
        for sig in &sigs {
            let Ok(re) = FancyRegex::new(&format!("(?i){sig}")) else {
                continue;
            };
            if re.is_match(symptom).unwrap_or(false) {
                n += 1;
            } else if re.is_match(normalized).unwrap_or(false) {
                n += 1;
            }
        }
        if n > 0 {
            hits.push((entry, n));
        }
    }
    hits
}

/// CJK 二元组重叠（与 _cjk_bigram_overlap 一致）
fn cjk_bigram_overlap(text: &str, target: &str) -> usize {
    let bigrams = |s: &str| -> std::collections::HashSet<String> {
        let chars: Vec<char> = s.chars().collect();
        let mut set = std::collections::HashSet::new();
        for w in chars.windows(2) {
            if !w[0].is_whitespace() && !w[1].is_whitespace() {
                set.insert(w.iter().collect::<String>());
            }
        }
        set
    };
    bigrams(text).intersection(&bigrams(target)).count()
}

/// 中文子串集 {i..i+n}，n∈[2,min(max_len,len-i)]
fn cjk_subs(text: &str, max_len: usize) -> std::collections::HashSet<String> {
    let cjk: Vec<char> = text
        .chars()
        .filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c))
        .collect();
    let mut set = std::collections::HashSet::new();
    for i in 0..cjk.len() {
        let top = max_len.min(cjk.len() - i);
        for n in 2..=top {
            set.insert(cjk[i..i + n].iter().collect::<String>());
        }
    }
    set
}

/// Phase D 原则冲突（对齐 _principles_reject；未忽略大小写）
fn principles_reject(_entry: &Value, forbid: &[String]) -> bool {
    let path = graph_root().join("graph").join("principles.json");
    if !path.exists() {
        return false;
    }
    let Ok(principles) = crate::graph::read_json(&path) else {
        return false;
    };
    let joined = forbid.join(" ");
    let Some(list) = principles.get("principles").and_then(|v| v.as_array()) else {
        return false;
    };
    for principle in list {
        for pattern in str_array(principle, "forbidden_patterns") {
            if let Ok(re) = FancyRegex::new(&pattern) {
                if re.is_match(&joined).unwrap_or(false) {
                    return true;
                }
            }
        }
    }
    false
}

const STOPWORDS: &[&str] = &[
    "error", "failed", "fail", "cannot", "not", "the", "and", "for", "with", "from", "this",
    "that", "none", "null", "true", "false", "was", "were",
];

fn extract_keywords(text: &str, limit: usize) -> Vec<String> {
    let low = text.to_lowercase();
    let mut out: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let word_re = Regex::new(r"[a-z][a-z0-9_]{3,}").unwrap();
    let cjk_re = Regex::new(r"[\u{4e00}-\u{9fff}]{2,6}").unwrap();
    for w in word_re
        .find_iter(&low)
        .map(|m| m.as_str().to_string())
        .chain(cjk_re.find_iter(text).map(|m| m.as_str().to_string()))
    {
        if STOPWORDS.contains(&w.as_str()) {
            continue;
        }
        if !seen.insert(w.clone()) {
            continue;
        }
        out.push(w);
        if out.len() >= limit {
            break;
        }
    }
    out
}

/// 引擎未命中 → 自动草稿（对齐 _auto_draft；返回相对仓库根的路径）
fn auto_draft(symptom: &str, stage_ctx: &[String]) -> Option<PathBuf> {
    let draft_root = graph_root().join("drafts");
    let kws = extract_keywords(symptom, 6);
    if kws.is_empty() {
        return None;
    }
    let mut existing: Vec<(u32, Value)> = Vec::new();
    let Ok(entries) = fs::read_dir(&draft_root) else {
        return None;
    };
    for e in entries.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("json") {
            continue;
        }
        let Some(stem) = p.file_stem().and_then(|x| x.to_str()) else {
            continue;
        };
        let Some(num) = stem.strip_prefix("DRAFT-").and_then(|s| s.parse::<u32>().ok()) else {
            continue;
        };
        if let Ok(d) = crate::graph::read_json(&p) {
            existing.push((num, d));
        }
    }
    let mut blob = String::new();
    for (_, d) in &existing {
        blob.push_str(&str_field(d, "title"));
        for s in str_array(d, "error_signature") {
            blob.push(' ');
            blob.push_str(&s);
        }
        blob.push(' ');
    }
    if !kws.is_empty() {
        let overlap = kws.iter().filter(|k| blob.contains(k.as_str())).count();
        if overlap as f64 / kws.len() as f64 > 0.5 {
            return None; // 与现有草稿重合 >50%，跳过
        }
    }
    let n = existing.iter().map(|(num, _)| *num).max().unwrap_or(0) + 1;
    let norm: String = symptom.split_whitespace().collect::<Vec<_>>().join(" ");
    let title: String = if norm.chars().count() > 40 {
        norm.chars().take(40).collect()
    } else {
        norm.clone()
    };
    let mut draft = Map::new();
    draft.insert("id".into(), json!(format!("DRAFT-{n:03}")));
    draft.insert("ktype".into(), json!(KTYPE_DEFAULT));
    draft.insert("title".into(), json!(format!("引擎未命中：{title}")));
    draft.insert("category".into(), json!("other"));
    draft.insert("severity".into(), json!("minor"));
    draft.insert(
        "error_signature".into(),
        json!(if let Some(f) = kws.first() {
            vec![python_re_escape(f)]
        } else {
            Vec::<String>::new()
        }),
    );
    draft.insert("root_cause".into(), json!(""));
    draft.insert("behavioral_root_cause".into(), json!(""));
    draft.insert("rec_approach".into(), json!(""));
    draft.insert("forbid".into(), json!([]));
    draft.insert("principles".into(), json!([]));
    draft.insert("prescan_pattern".into(), json!(""));
    draft.insert("source_event".into(), json!(format!("engine 未命中（{}）: {}", today(), truncate_chars(&norm, 200))));
    draft.insert("stage_context".into(), json!(stage_ctx));
    draft.insert("last_updated".into(), json!(today()));
    draft.insert("status".into(), json!("draft"));

    let id = str_field(&Value::Object(draft.clone()), "id");
    let path = draft_root.join(format!("{id}.json"));
    write_json(&path, &Value::Object(draft)).ok()?;
    let rel = path.strip_prefix(repo_root()).unwrap_or(&path).to_path_buf();
    Some(rel)
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        s.chars().take(max).collect()
    }
}

/// 五阶段引擎（对齐 engine_match）。
pub fn engine_match(symptom: &str, trace: bool) -> Value {
    let normalized = normalize_error(symptom);
    let rows = load_index();
    let stage_ctx = stage_context(symptom);

    // Phase A
    let phase_a = merge_scores(&score_keywords(&rows, symptom), &score_keywords(&rows, &normalized));
    let mut candidates: Vec<String> = phase_a
        .iter()
        .filter(|(_, s)| **s > 0)
        .map(|(k, _)| k.clone())
        .collect();
    // Python dict 保序：按候选在 phase_a 中插入顺序；这里按 id 排序等价（index 顺序）？
    // Python 中 phase_a 是 dict（插入序 = rows 遍历序），candidates = [rid for rid in phase_a if s>0]。
    // 为与 Python 完全一致，按 rows 顺序重排候选：
    let row_ids: Vec<String> = rows.iter().map(|r| str_field(r, "id")).collect();
    candidates.sort_by_key(|c| row_ids.iter().position(|x| x == c).unwrap_or(usize::MAX));

    // Phase B
    let mut hits = match_entries(&candidates, symptom, &normalized);
    if hits.is_empty() && has_cjk(symptom) {
        let all_ids = row_ids.clone();
        hits = match_entries(&all_ids, symptom, &normalized);
    }

    // 中文软命中兜底
    let mut fallback: Option<(Value, usize)> = None;
    if hits.is_empty() {
        let q_subs = cjk_subs(symptom, 4);
        let mut best_entry: Option<(Value, usize)> = None;
        for row in &rows {
            let rid = str_field(row, "id");
            let path = entry_path(&rid);
            if !path.exists() {
                continue;
            }
            let Ok(entry) = crate::graph::read_json(&path) else {
                continue;
            };
            let title = str_field(&entry, "title");
            let hit_count = q_subs.iter().filter(|s| title.contains(s.as_str())).count();
            let bonus = hit_count.min(2);
            let ktype_bonus = if str_field(&entry, "ktype").is_empty()
                || str_field(&entry, "ktype") == KTYPE_DEFAULT
            {
                0
            } else {
                1
            };
            let phase_score = phase_a.get(&rid).copied().unwrap_or(0);
            let overlap = cjk_bigram_overlap(symptom, &format!("{title}{}", str_field(&entry, "category")));
            let score = phase_score + overlap + bonus + ktype_bonus;
            match best_entry {
                Some((_, best)) if score <= best => {}
                _ => best_entry = Some((entry, score)),
            }
        }
        if let Some((entry, score)) = best_entry {
            if score >= 2 {
                fallback = Some((entry, score));
            }
        }
    }

    if trace {
        eprintln!("[trace] normalize: {normalized}");
        eprintln!("[trace] stage_ctx : {stage_ctx:?}");
        eprintln!("[trace] Phase A candidates: {candidates:?}");
        eprintln!(
            "[trace] Phase B hits: {:?}",
            hits.iter().map(|(e, _)| str_field(e, "id")).collect::<Vec<_>>()
        );
        eprintln!(
            "[trace] keyword fallback: {}",
            fallback.as_ref().map(|(e, _)| str_field(e, "id")).unwrap_or_default()
        );
    }

    if hits.is_empty() && fallback.is_none() {
        return json!({
            "hit": false,
            "knowledge_gap": true,
            "stage_context": stage_ctx,
            "suggestion": "未命中知识条目；请生成草稿 np_run.py knowledge add NP--- --draft --title '...' --field root_cause=... --field rec_approach=...",
        });
    }

    let best = if !hits.is_empty() {
        // max by (hits, error_signature 数量)，保持 Python key 语义
        hits.iter()
            .max_by(|(e1, n1), (e2, n2)| {
                (n1, str_array(e1, "error_signature").len()).cmp(&(n2, str_array(e2, "error_signature").len()))
            })
            .map(|(e, _)| e.clone())
            .unwrap()
    } else {
        fallback.unwrap().0
    };

    let mut forbid = str_array(&best, "forbid");
    if !forbid.is_empty() && principles_reject(&best, &forbid) {
        forbid.push("(engine Phase D: 命中原则冲突，方案需人工复核)".to_string());
    }

    let mut out = Map::new();
    let simple = [
        ("id", "id"),
        ("ktype", "ktype"),
        ("title", "title"),
        ("category", "category"),
        ("severity", "severity"),
        ("root_cause", "root_cause"),
        ("behavioral_root_cause", "behavioral_root_cause"),
        ("affected_scope", "affected_scope"),
        ("verification_cmd", "verification_cmd"),
        ("rec_approach", "rec_approach"),
        ("rec_command", "rec_command"),
        ("rec_auto_fix", "rec_auto_fix"),
        ("forbid_reason", "forbid_reason"),
        ("fallback_approach", "fallback_approach"),
        ("fallback_command", "fallback_command"),
        ("prerequisite_of", "prerequisite_of"),
        ("source_event", "source_event"),
    ];
    for (py_key, _) in simple {
        if let Some(v) = best.get(py_key) {
            if !is_empty_value(v) {
                out.insert(py_key.to_string(), v.clone());
            }
        }
    }
    if !forbid.is_empty() {
        out.insert("forbid".into(), json!(forbid));
    }
    if !stage_ctx.is_empty() {
        out.insert("stage_context".into(), json!(stage_ctx));
    }
    out.insert("hit".into(), json!(true));
    out.insert("doc".into(), json!(doc_path(&str_field(&best, "id")).file_name().and_then(|s| s.to_str()).unwrap_or("").to_string()));
    out.insert("knowledge_gap".into(), json!(false));

    Value::Object(out)
}

fn is_empty_value(v: &Value) -> bool {
    match v {
        Value::Null => true,
        Value::String(s) => s.is_empty(),
        Value::Array(a) => a.is_empty(),
        Value::Object(o) => o.is_empty(),
        _ => false,
    }
}

/// cmd_engine：打印 JSON；未命中自动草稿（返回 exit 0）
pub fn cmd_engine(symptom: &str, trace: bool) -> i32 {
    let mut result = engine_match(symptom, trace);
    if result.get("knowledge_gap").and_then(|v| v.as_bool()).unwrap_or(false) {
        if let Some(rel) = auto_draft(symptom, stage_context(symptom).as_slice()) {
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            if let Some(obj) = result.as_object_mut() {
                obj.insert("auto_draft".into(), json!(rel_str));
                obj.insert(
                    "suggestion".into(),
                    json!(format!(
                        "已自动生成草稿 {rel_str}（KNOWLEDGE_GAP=true）；人工补充 root_cause/rec_approach 后用 promote 转正式条目。"
                    )),
                );
            }
        }
    }
    let pretty = serde_json::to_string_pretty(&result).unwrap_or_else(|_| "{}".into());
    println!("{pretty}");
    0
}
