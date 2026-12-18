//! 知识图谱访问层：路径、索引读取、JSON 读写、公共工具（对齐 np_knowledge.py）。

use serde_json::Value;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

/// 图谱根：NP_KNOWLEDGE_ROOT 优先，否则 cwd/knowledge（与 Python skill_dir 等价约定）
pub fn graph_root() -> PathBuf {
    if let Ok(root) = env::var("NP_KNOWLEDGE_ROOT") {
        if !root.is_empty() {
            return PathBuf::from(root);
        }
    }
    env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("knowledge")
}

/// 仓库根（用于把路径显示为相对路径；Python 用 scripts/.. 推断）
pub fn repo_root() -> PathBuf {
    graph_root()
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn index_path() -> PathBuf {
    graph_root().join("graph").join("index.tsv")
}

pub fn entry_path(np_id: &str) -> PathBuf {
    graph_root().join("graph").join(format!("{np_id}.json"))
}

pub fn doc_path(np_id: &str) -> PathBuf {
    graph_root().join("doc").join(format!("{np_id}.md"))
}

pub fn read_json(path: &Path) -> Result<Value, String> {
    let text = fs::read_to_string(path)
        .map_err(|e| format!("ERROR: cannot read {}: {e}", path.display()))?;
    serde_json::from_str(&text).map_err(|e| format!("ERROR: cannot parse {}: {e}", path.display()))
}

/// 与 Python `json.dumps(data, ensure_ascii=False, indent=2) + "\n"` 等价
pub fn write_json(path: &Path, data: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
    }
    let mut buf = serde_json::to_string_pretty(data)
        .map_err(|e| format!("cannot serialize: {e}"))?;
    buf.push('\n');
    fs::write(path, buf).map_err(|e| format!("cannot write {}: {e}", path.display()))
}

pub fn today() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let days = now.as_secs() / 86_400;
    // 以 UTC 当日近似 date.today()（对拍种子一致；本地时区差异在跨日边界可忽略）
    let (y, m, d) = civil_from_days(days as i64);
    format!("{y:04}-{m:02}-{d:02}")
}

/// days since 1970-01-01 → (year, month, day)，Howard Hinnant 算法（纯整数）
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m as u32, d as u32)
}

/// 读取 index.tsv → 行对象数组（header 驱动，与 Python dict(zip(header, parts)) 等价）
pub fn load_index() -> Vec<Value> {
    let path = index_path();
    let Ok(text) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    let mut rows = Vec::new();
    let mut header: Vec<String> = Vec::new();
    for line in text.lines() {
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split('\t').collect();
        if header.is_empty() {
            header = parts.iter().map(|s| s.to_string()).collect();
            continue;
        }
        let mut obj = serde_json::Map::new();
        for (i, key) in header.iter().enumerate() {
            let v = parts.get(i).copied().unwrap_or("");
            obj.insert(key.clone(), Value::from(v));
        }
        rows.push(Value::Object(obj));
    }
    rows
}

pub fn has_cjk(text: &str) -> bool {
    text.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c))
}

/// Python re.escape（3.7+）：只转义正则特殊字符及空白控制符
pub fn python_re_escape(text: &str) -> String {
    let special = [
        '(', ')', '[', ']', '{', '}', '?', '*', '+', '-', '|', '^', '$', '\\', '.', '&', '~', '#',
        ' ', '\t', '\n', '\r', '\x0b', '\x0c',
    ];
    let mut out = String::with_capacity(text.len() * 2);
    for ch in text.chars() {
        if special.contains(&ch) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// 字段取值辅助：Value 中取字符串（缺失/非字符串 → ""）
pub fn str_field(v: &Value, key: &str) -> String {
    v.get(key)
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string()
}

/// 字段取值辅助：Value 中取字符串数组
pub fn str_array(v: &Value, key: &str) -> Vec<String> {
    v.get(key)
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|e| e.as_str())
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default()
}
