//! 预扫描（对齐 np_knowledge.py cmd_prescan）。

use fancy_regex::Regex as FancyRegex;
use regex::RegexBuilder;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::Path;

use crate::graph::{graph_root, read_json, str_field, write_json};

/// Python fnmatch 语义（含 Windows normcase：大小写不敏感）
fn normcase(s: &str) -> String {
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s.to_string()
    }
}

/// fnmatch 转译：* ? [seq] [!seq]
fn fnmatch(name: &str, pattern: &str) -> bool {
    let name = normcase(name);
    let chars: Vec<char> = normcase(pattern).chars().collect();
    let mut re = String::from("^");
    let mut i = 0usize;
    while i < chars.len() {
        match chars[i] {
            '*' => {
                re.push_str(".*");
                i += 1;
            }
            '?' => {
                re.push('.');
                i += 1;
            }
            '[' => {
                re.push('[');
                i += 1;
                if i < chars.len() && (chars[i] == '!' || chars[i] == '^') {
                    re.push('^');
                    i += 1;
                }
                let mut first = true;
                while i < chars.len() {
                    let c = chars[i];
                    if c == ']' && !first {
                        re.push(']');
                        i += 1;
                        break;
                    }
                    first = false;
                    if c == '\\' && i + 1 < chars.len() {
                        re.push('\\');
                        re.push(chars[i + 1]);
                        i += 2;
                    } else {
                        re.push(c);
                        i += 1;
                    }
                }
            }
            '\\' => {
                if i + 1 < chars.len() {
                    re.push_str(&regex::escape(&chars[i + 1].to_string()));
                    i += 2;
                } else {
                    i += 1;
                }
            }
            c => {
                re.push_str(&regex::escape(&c.to_string()));
                i += 1;
            }
        }
    }
    re.push('$');
    RegexBuilder::new(&re).build().map(|r| r.is_match(&name)).unwrap_or(false)
}

fn scope_matches(rule: &Value, rel: &str) -> bool {
    let Some(globs) = rule.get("scope_globs").and_then(|v| v.as_array()) else {
        return true;
    };
    if globs.is_empty() {
        return true;
    }
    let base = Path::new(rel)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    globs.iter().filter_map(|g| g.as_str()).any(|g| {
        let rel_no_sep = rel.replace('\\', "/");
        let base_no_sep = base.replace('\\', "/");
        fnmatch(&rel_no_sep, &g.replace('\\', "/")) || fnmatch(&base_no_sep, &g.replace('\\', "/"))
    })
}

fn safe_compile(pattern: &str) -> Option<FancyRegex> {
    FancyRegex::new(pattern).ok()
}

/// 规则加载：文件规则 + NP 动态派生（PSCAN-{id}）
fn load_rules() -> Vec<Value> {
    let mut rules: Vec<Value> = Vec::new();
    let rules_path = graph_root().join("graph").join("pre-scan-rules.json");
    if rules_path.exists() {
        if let Ok(v) = read_json(&rules_path) {
            if let Some(arr) = v.get("rules").and_then(|x| x.as_array()) {
                rules.extend(arr.iter().cloned());
            }
        }
    }
    let graph_dir = graph_root().join("graph");
    let mut np_paths: Vec<_> = fs::read_dir(&graph_dir)
        .map(|it| {
            it.flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.extension().and_then(|x| x.to_str()) == Some("json")
                        && p.file_stem().and_then(|s| s.to_str()).map_or(false, |s| s.starts_with("NP"))
                })
                .collect()
        })
        .unwrap_or_default();
    np_paths.sort_by(|a, b| a.to_string_lossy().cmp(&b.to_string_lossy()));
    for path in np_paths {
        if let Ok(entry) = read_json(&path) {
            let pattern = str_field(&entry, "prescan_pattern");
            if !pattern.is_empty() {
                let id = str_field(&entry, "id");
                rules.push(json!({
                    "id": format!("PSCAN-{id}"),
                    "pattern": pattern,
                    "kb_ref": id,
                    "auto_generated": true,
                    "hit_count": 0,
                }));
            }
        }
    }
    rules
}

/// 递归收集 .tex/.md（顺序：全部 tex 排序后 + 全部 md 排序后）
fn collect_source_files(src: &Path) -> Vec<std::path::PathBuf> {
    let mut tex = Vec::new();
    let mut md = Vec::new();
    for entry in walkdir::WalkDir::new(src).follow_links(false).into_iter().flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        match p.extension().and_then(|x| x.to_str()) {
            Some("tex") => tex.push(p.to_path_buf()),
            Some("md") => md.push(p.to_path_buf()),
            _ => {}
        }
    }
    tex.sort_by(|a, b| a.to_string_lossy().cmp(&b.to_string_lossy()));
    md.sort_by(|a, b| a.to_string_lossy().cmp(&b.to_string_lossy()));
    tex.into_iter().chain(md).collect()
}

/// findall 匹配数：fancy-regex find_iter 的非重叠匹配计数（与 Python findall 长度一致）
fn count_findall(re: &FancyRegex, text: &str) -> usize {
    let mut count = 0;
    for m in re.find_iter(text) {
        if m.is_ok() {
            count += 1;
        }
    }
    count
}

pub fn cmd_prescan(src_dir: &str, json_out: bool, no_writeback: bool) -> i32 {
    let src = Path::new(src_dir);
    if !src.is_dir() {
        println!("ERROR: {} is not a directory", src.display());
        return 1;
    }
    let mut rules = load_rules();
    let rules_path = graph_root().join("graph").join("pre-scan-rules.json");

    // 编译（跳过空 pattern 与非法正则）
    let compiled: Vec<(usize, FancyRegex)> = rules
        .iter()
        .enumerate()
        .filter(|(_, r)| !str_field(r, "pattern").is_empty())
        .filter_map(|(i, r)| {
            safe_compile(&str_field(r, "pattern")).map(|re| (i, re))
        })
        .collect();

    let mut hits: Vec<Value> = Vec::new();
    for text_path in collect_source_files(src) {
        let Ok(text) = fs::read_to_string(&text_path) else {
            continue;
        };
        let rel = text_path
            .strip_prefix(src)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| text_path.to_string_lossy().to_string());
        for (idx, re) in &compiled {
            let rule = &rules[*idx];
            if !scope_matches(rule, &rel) {
                continue;
            }
            let count = count_findall(re, &text);
            if count > 0 {
                let mut hit = Map::new();
                hit.insert("rule".into(), json!(str_field(rule, "id")));
                hit.insert("pattern".into(), json!(str_field(rule, "pattern")));
                hit.insert("file".into(), json!(rel));
                hit.insert("count".into(), json!(count));
                // Python 恒保留 kb_ref / solution_hint 键（无值时为 null）
                hit.insert("kb_ref".into(), rule.get("kb_ref").cloned().unwrap_or(Value::Null));
                hit.insert("solution_hint".into(), rule.get("solution_hint").cloned().unwrap_or(Value::Null));
                hit.insert(
                    "auto_generated".into(),
                    json!(rule.get("auto_generated").and_then(|v| v.as_bool()).unwrap_or(false)),
                );
                hits.push(Value::Object(hit));
                if !no_writeback && rule.get("kb_ref").and_then(|v| v.as_str()).map_or(false, |s| !s.is_empty()) {
                    if let Some(rc) = rules[*idx].get_mut("hit_count") {
                        let prev = rc.as_u64().unwrap_or(0);
                        *rc = json!(prev + count as u64);
                    }
                }
            }
        }
    }

    if !no_writeback && rules_path.exists() {
        let _ = write_json(&rules_path, &json!({ "rules": rules }));
    }

    let total = hits.len();
    if json_out {
        let out = json!({ "hits": hits, "total": total });
        println!("{}", serde_json::to_string_pretty(&out).unwrap_or_else(|_| "{}".into()));
    } else if total == 0 {
        println!("PRESCAN: PASS (no rule hits)");
    } else {
        println!("PRESCAN: {total} hit(s)");
        for hit in &hits {
            let mut line = format!(
                "  [{}] {} x{}",
                str_field(hit, "rule"),
                str_field(hit, "file"),
                hit.get("count").and_then(|v| v.as_u64()).unwrap_or(0)
            );
            if let Some(kb_ref) = hit.get("kb_ref").and_then(|v| v.as_str()) {
                line.push_str(&format!(" (kb_ref={kb_ref})"));
            }
            if let Some(hint) = hit.get("solution_hint").and_then(|v| v.as_str()) {
                line.push_str(&format!(" — {hint}"));
            }
            println!("{line}");
        }
    }
    0
}
