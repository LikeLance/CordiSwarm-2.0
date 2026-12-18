//! 确定性原语 Rust 复刻：mulberry32 / FNV-1a / canonical JSON（与 TS 侧逐位一致）。

/// FNV-1a 32 位（按 UTF-16 code unit 计算，对齐 JS charCodeAt）
pub fn hash_string(s: &str) -> u32 {
    let mut hash: u32 = 0x811c9dc5;
    for u in s.encode_utf16() {
        hash ^= u as u32;
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

/// mulberry32：精确模拟 JS 的 i32 运算语义（a>>>x / imul）
pub fn mulberry32(seed: u32) -> impl FnMut() -> f64 {
    let mut a: u32 = seed;
    move || {
        let mut x = a as i32; // JS: a |= 0
        x = x.wrapping_add(0x6d2b79f5); // JS: a = (a + C) | 0
        a = x as u32;
        // JS: t = Math.imul(a ^ (a >>> 15), 1 | a)
        let a_u = a;
        let term1 = (a_u as i32) ^ ((a_u >> 15) as i32);
        let term2 = 1_i32 | (a_u as i32); // JS: 1 | a（按位或）
        let mut t = term1.wrapping_mul(term2);
        // JS: t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        let old = t;
        let old_u = old as u32;
        let inner = (old_u as i32) ^ ((old_u >> 7) as i32);
        t = old
            .wrapping_add(inner.wrapping_mul(61_i32 | old)) // JS: 61 | t（按位或）
            ^ old;
        // JS: ((t ^ (t >>> 14)) >>> 0) / 4294967296
        let out_u = ((t as u32) ^ ((t as u32) >> 14)) as u32;
        out_u as f64 / 4294967296.0
    }
}

/// deriveSeed：hashString(contextKey) xor seed
pub fn derive_seed(seed: u32, context_key: &str) -> u32 {
    hash_string(context_key) ^ seed
}

/// fnv1aHex：0x + 8 位十六进制
pub fn fnv1a_hex(s: &str) -> String {
    format!("0x{:08x}", hash_string(s))
}

/// canonicalJson：键字典序递归排序、数组保序；undefined/函数跳过（Rust 侧无此类值）
pub fn canonical_json(v: &serde_json::Value) -> String {
    canonical_inner(v).unwrap_or_else(|| "null".to_string())
}

fn canonical_inner(v: &serde_json::Value) -> Option<String> {
    match v {
        serde_json::Value::Null => Some("null".to_string()),
        serde_json::Value::Bool(b) => Some(if *b { "true".to_string() } else { "false".to_string() }),
        serde_json::Value::Number(n) => Some(n.to_string()),
        serde_json::Value::String(s) => Some(serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string())),
        serde_json::Value::Array(arr) => {
            let parts: Vec<String> = arr.iter().map(|x| canonical_inner(x).unwrap_or_else(|| "null".to_string())).collect();
            Some(format!("[{}]", parts.join(",")))
        }
        serde_json::Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .iter()
                .filter_map(|k| {
                    let inner = canonical_inner(map.get(*k)?)?;
                    Some(format!("{}:{}", serde_json::to_string(k).ok()?, inner))
                })
                .collect();
            Some(format!("{{{}}}", parts.join(",")))
        }
    }
}
