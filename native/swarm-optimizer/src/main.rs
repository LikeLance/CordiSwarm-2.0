//! swarm-optimizer：从 stdin 读取 instance/options JSON，输出演化调度结果 JSON。
//!
//! 契约与 runtime 侧一致：同 seed 下 hash 与 best 逐位复现 TS 实现。

mod determinism;
mod optimizer;

use serde::Deserialize;
use std::io::Read;

#[derive(Deserialize)]
struct CliInput {
    instance: optimizer::LoadInstance,
    #[serde(default)]
    options: CliOptions,
}

#[derive(Deserialize)]
#[serde(default)]
struct CliOptions {
    population: usize,
    generations: usize,
    local_weight: f64,
    global_weight: f64,
    async_interval: usize,
}

impl Default for CliOptions {
    fn default() -> Self {
        Self {
            population: 24,
            generations: 60,
            local_weight: 0.4,
            global_weight: 0.6,
            async_interval: 8,
        }
    }
}

fn main() {
    let mut buf = String::new();
    if std::io::stdin().read_to_string(&mut buf).is_err() {
        eprintln!("无法读取 stdin");
        std::process::exit(2);
    }
    let input: CliInput = match serde_json::from_str(&buf) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("输入 JSON 解析失败：{e}");
            std::process::exit(2);
        }
    };
    let result = optimizer::optimize(optimizer::OptimizerOptions {
        instance: input.instance,
        population: input.options.population,
        generations: input.options.generations,
        local_weight: input.options.local_weight,
        global_weight: input.options.global_weight,
        async_interval: input.options.async_interval,
    });
    // 输出契约与 TS OptimizerResult 一致（camelCase）
    let assignments: Vec<_> = result
        .best
        .assignments
        .iter()
        .map(|a| {
            serde_json::json!({
                "taskId": a.task_id,
                "nodeId": a.node_id,
                "startStep": a.start_step,
                "endStep": a.end_step,
            })
        })
        .collect();
    let out = serde_json::json!({
        "best": { "assignments": assignments },
        "fitness": result.fitness,
        "generations": result.generations,
        "commRounds": result.comm_rounds,
        "hash": result.hash,
    });
    println!("{}", serde_json::to_string_pretty(&out).unwrap_or_else(|_| "{}".into()));
}
