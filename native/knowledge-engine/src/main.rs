//! np-knowledge：知识引擎 Rust 实现。
//!
//! 与 np_knowledge.py 的输出契约保持一致（engine / prescan / recipe-search），
//! 供 runtime bridge 以子进程方式调用（NP_KNOWLEDGE_ROOT 指向 knowledge 根）。

mod engine;
mod graph;
mod prescan;
mod recipes;

use std::env;

fn main() {
    let mut argv: Vec<String> = env::args().collect();
    argv.remove(0);
    if argv.is_empty() {
        eprintln!("usage: np-knowledge <engine|prescan|recipe-search> ...");
        std::process::exit(2);
    }
    let command = argv.remove(0);
    let mut args = argv.into_iter();
    let exit = match command.as_str() {
        "engine" => {
            let mut trace = false;
            let mut collect = Vec::new();
            while let Some(a) = args.next() {
                match a.as_str() {
                    "--trace" => trace = true,
                    _ => collect.push(a),
                }
            }
            let symptom = collect.join(" ");
            if symptom.is_empty() {
                eprintln!("engine 需要 symptom 文本");
                2
            } else {
                engine::cmd_engine(&symptom, trace)
            }
        }
        "prescan" => {
            let mut json_out = false;
            let mut no_writeback = false;
            let mut positional = Vec::new();
            while let Some(a) = args.next() {
                match a.as_str() {
                    "--json" => json_out = true,
                    "--no-writeback" => no_writeback = true,
                    _ => positional.push(a),
                }
            }
            let src = positional.join(" ");
            if src.is_empty() {
                eprintln!("prescan 需要 src_dir");
                2
            } else {
                prescan::cmd_prescan(&src, json_out, no_writeback)
            }
        }
        "recipe-search" => {
            let mut query: Option<String> = None;
            let mut stage: Option<String> = None;
            let mut metrics: Option<String> = None;
            let mut top: Option<usize> = None;
            let mut rebuild = false;
            let mut add: Option<String> = None;
            let mut title = String::new();
            let mut topics = String::new();
            let mut adapted = false;
            let mut source = String::new();
            let mut json_out = false;
            while let Some(a) = args.next() {
                match a.as_str() {
                    "--rebuild" => rebuild = true,
                    "--adapted" => adapted = true,
                    "--json" => json_out = true,
                    "--stage" | "-s" => stage = args.next(),
                    "--metrics" | "-m" => metrics = args.next(),
                    "--top" => top = args.next().and_then(|s| s.parse::<usize>().ok()),
                    "--add" => add = args.next(),
                    "--title" => title = args.next().unwrap_or_default(),
                    "--topics" => topics = args.next().unwrap_or_default(),
                    "--source" => source = args.next().unwrap_or_default(),
                    _ => {
                        if query.is_none() {
                            query = Some(a);
                        }
                    }
                }
            }
            recipes::cmd_recipe_search(
                query.as_deref(),
                stage.as_deref(),
                metrics.as_deref(),
                top.unwrap_or(3),
                rebuild,
                add.as_deref(),
                &title,
                &topics,
                adapted,
                &source,
                json_out,
            )
        }
        other => {
            eprintln!("unknown command: {other}");
            2
        }
    };
    std::process::exit(exit);
}
