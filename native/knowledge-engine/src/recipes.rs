//! 配方检索（对齐 np_knowledge.py recipe-search / _build_recipe_catalog）。

use regex::Regex;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::PathBuf;

use crate::graph::{graph_root, read_json, write_json};

const RECIPE_HEADER: &str =
    "# recipe-catalog.tsv — 配方特征索引（缓存，可 --rebuild 重建；事实源是 recipes/R###.json）";

fn catalog_path() -> PathBuf {
    graph_root().join("recipes").join("catalog.tsv")
}

fn recipe_tokenize(text: &str) -> Vec<String> {
    let re = Regex::new(r"[\s\-_+():：，,。.、/]+").unwrap();
    re.split(&text.to_lowercase())
        .filter(|t| t.chars().count() > 1)
        .map(|s| s.to_string())
        .collect()
}

fn jaccard(a: &[String], b: &[String]) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let sa: std::collections::HashSet<&str> = a.iter().map(|s| s.as_str()).collect();
    let sb: std::collections::HashSet<&str> = b.iter().map(|s| s.as_str()).collect();
    let inter = sa.intersection(&sb).count();
    let union: std::collections::HashSet<&str> = sa.union(&sb).copied().collect();
    if union.is_empty() {
        0.0
    } else {
        inter as f64 / union.len() as f64
    }
}

/// Python round(score, 3)：banker's round（half to even）
fn round3(x: f64) -> f64 {
    let scaled = x * 1000.0;
    (scaled.round_ties_even() as f64) / 1000.0
}

fn build_recipe_catalog() -> usize {
    let recipes_dir = graph_root().join("recipes");
    let mut rows: Vec<String> = Vec::new();
    let mut files: Vec<_> = fs::read_dir(&recipes_dir)
        .map(|it| {
            it.flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.extension().and_then(|x| x.to_str()) == Some("json")
                        && p.file_stem().and_then(|s| s.to_str()).map_or(false, |s| s.starts_with("R"))
                })
                .collect()
        })
        .unwrap_or_default();
    files.sort_by(|a, b| a.to_string_lossy().cmp(&b.to_string_lossy()));
    for rf in files {
        let Ok(entry) = read_json(&rf) else {
            continue;
        };
        let topics = recipe_tokenize(&entry.get("topics").and_then(|v| v.as_array()).map(|arr| {
            arr.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join(" ")
        }).unwrap_or_default());
        let mut topics_sorted = topics.clone();
        topics_sorted.sort();
        let metrics = recipe_tokenize(&entry.get("metrics").and_then(|v| v.as_array()).map(|arr| {
            arr.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join(" ")
        }).unwrap_or_default());
        let mut metrics_sorted = metrics.clone();
        metrics_sorted.sort();
        let id = entry
            .get("id")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| {
                rf.file_stem().and_then(|s| s.to_str()).unwrap_or("").to_string()
            });
        let title = entry.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let stage = entry.get("stage").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let adapted = if entry.get("adapted").and_then(|v| v.as_bool()).unwrap_or(false) { "1" } else { "0" };
        let rel = rf
            .strip_prefix(graph_root())
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| rf.to_string_lossy().to_string());
        rows.push(format!(
            "{id}\t{title}\t{stage}\t{}\t{}\t{adapted}\t{rel}",
            topics_sorted.join(","),
            metrics_sorted.join(",")
        ));
    }
    let _ = fs::write(catalog_path(), format!("{RECIPE_HEADER}\n{}\n", rows.join("\n")));
    rows.len()
}

fn load_recipe_catalog() -> Vec<Value> {
    let path = catalog_path();
    if !path.exists() {
        build_recipe_catalog();
    }
    let Ok(text) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    let mut rows = Vec::new();
    for line in text.lines() {
        if line.starts_with('#') || line.trim().is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split('\t').collect();
        if parts.len() != 7 {
            continue;
        }
        rows.push(json!({
            "id": parts[0],
            "title": parts[1],
            "stage": parts[2],
            "topics": parts[3].split(',').filter(|s| !s.is_empty()).collect::<Vec<_>>(),
            "metrics": parts[4].split(',').filter(|s| !s.is_empty()).collect::<Vec<_>>(),
            "adapted": parts[5] == "1",
            "path": parts[6],
        }));
    }
    rows
}

fn recipe_query(query: &str, stage: Option<&str>, metrics: Option<&str>, top: usize) -> Vec<Value> {
    let catalog = load_recipe_catalog();
    let q_topics = recipe_tokenize(query);
    let q_metrics: Vec<String> = metrics
        .unwrap_or("")
        .split(',')
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let mut results: Vec<(f64, Value)> = Vec::new();
    for row in &catalog {
        let topics: Vec<String> = row
            .get("topics")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str()).map(|s| s.to_string()).collect())
            .unwrap_or_default();
        let row_metrics: Vec<String> = row
            .get("metrics")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str()).map(|s| s.to_string()).collect())
            .unwrap_or_default();
        let mut score = jaccard(&q_topics, &topics) * 0.45;
        if let Some(st) = stage {
            if str_field(row, "stage") == st {
                score += 0.30;
            }
        }
        if !q_metrics.is_empty() {
            score += jaccard(&q_metrics, &row_metrics) * 0.25;
        }
        if row.get("adapted").and_then(|v| v.as_bool()).unwrap_or(false) {
            score += 0.05;
        }
        if score > 0.10 {
            results.push((round3(score), row.clone()));
        }
    }
    results.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    results.truncate(top);
    results
        .into_iter()
        .map(|(score, row)| {
            let mut item = Map::new();
            item.insert("score".into(), json!(score));
            if let Some(obj) = row.as_object() {
                for (k, v) in obj {
                    item.insert(k.clone(), v.clone());
                }
            }
            Value::Object(item)
        })
        .collect()
}

fn str_field(v: &Value, key: &str) -> String {
    v.get(key).and_then(|x| x.as_str()).unwrap_or("").to_string()
}

pub fn cmd_recipe_search(
    query: Option<&str>,
    stage: Option<&str>,
    metrics: Option<&str>,
    top: usize,
    rebuild: bool,
    add: Option<&str>,
    title: &str,
    topics: &str,
    adapted: bool,
    source: &str,
    json_out: bool,
) -> i32 {
    if rebuild {
        let n = build_recipe_catalog();
        println!("配方目录重建: {n} 条 → {}", catalog_path().display());
        return 0;
    }
    if let Some(rid) = add {
        let entry = json!({
            "id": rid,
            "title": title,
            "stage": stage.unwrap_or(""),
            "topics": topics.split('|').map(|s| s.trim()).filter(|s| !s.is_empty()).collect::<Vec<_>>(),
            "metrics": metrics.unwrap_or("").split('|').map(|s| s.trim()).filter(|s| !s.is_empty()).collect::<Vec<_>>(),
            "adapted": adapted,
            "source": source,
        });
        let target = graph_root().join("recipes").join(format!("{rid}.json"));
        if target.exists() {
            println!("ERROR: {rid} 已存在");
            return 1;
        }
        if write_json(&target, &entry).is_err() {
            println!("ERROR: 写入配方失败");
            return 1;
        }
        let n = build_recipe_catalog();
        println!("OK: 配方 {rid} 已写入并重建目录（{n} 条）");
        return 0;
    }
    let Some(q) = query else {
        println!("ERROR: 需要检索词（或 --rebuild / --add R###）");
        return 1;
    };
    if q.is_empty() {
        println!("ERROR: 需要检索词（或 --rebuild / --add R###）");
        return 1;
    }
    let results = recipe_query(q, stage, metrics, top);
    if results.is_empty() {
        let catalog_count = load_recipe_catalog().len();
        println!("无相似配方（语料 {catalog_count} 条）——从空白模板起步；成功后用 recipe add 沉淀");
        return 0;
    }
    if json_out {
        println!("{}", serde_json::to_string_pretty(&results).unwrap_or_else(|_| "[]".into()));
        return 0;
    }
    println!("配方检索: {q}（stage={} , metrics={}）", stage.unwrap_or("自动"), metrics.unwrap_or("未知"));
    for (i, r) in results.iter().enumerate() {
        let adapted_suffix = if r.get("adapted").and_then(|v| v.as_bool()).unwrap_or(false) { " +已适配" } else { "" };
        println!(
            "  {}. {} {}  [{}] score={}{}",
            i + 1,
            str_field(r, "id"),
            str_field(r, "title"),
            str_field(r, "stage"),
            r.get("score").and_then(|v| v.as_f64()).unwrap_or(0.0),
            adapted_suffix
        );
        if let Some(metrics_arr) = r.get("metrics").and_then(|v| v.as_array()) {
            if !metrics_arr.is_empty() {
                let joined: Vec<String> = metrics_arr.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).take(8).collect();
                println!("     指标: {}", joined.join(", "));
            }
        }
        println!("     骨架: {}", str_field(r, "path"));
    }
    println!("  💡 用法: 以 top1 骨架为底稿生成首稿，而非从空白模板起步");
    0
}
