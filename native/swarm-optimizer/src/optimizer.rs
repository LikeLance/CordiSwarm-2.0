//! 演化调度优化器：移植 runtime/src/distributed/optimizer/evolutionary.ts 的完整逻辑。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::determinism::{canonical_json, derive_seed, fnv1a_hex, mulberry32};

#[derive(Deserialize, Clone)]
pub struct TaskSpec {
    pub id: String,
    pub cost: f64,
    #[serde(default)]
    pub deps: Vec<String>,
    pub resource: String,
}

#[derive(Deserialize, Clone)]
pub struct NodeSpec {
    pub id: String,
    pub speed: f64,
    #[serde(default)]
    pub capabilities: Vec<String>,
}

#[derive(Deserialize, Clone)]
pub struct LoadInstance {
    pub tasks: Vec<TaskSpec>,
    pub nodes: Vec<NodeSpec>,
    pub seed: u32,
}

#[derive(Serialize, Clone)]
pub struct Assignment {
    pub task_id: String,
    pub node_id: String,
    pub start_step: i64,
    pub end_step: i64,
}

#[derive(Serialize, Clone)]
pub struct Schedule {
    pub assignments: Vec<Assignment>,
}

pub struct LoadMetrics {
    pub load_std_dev: f64,
    pub utilization: f64,
    pub makespan: i64,
}

#[derive(Serialize)]
pub struct OptimizerResult {
    pub best: Schedule,
    pub fitness: f64,
    pub generations: usize,
    pub comm_rounds: usize,
    pub hash: String,
}

fn task_cost_duration(task: &TaskSpec, node: &NodeSpec) -> i64 {
    let dur = (task.cost / node.speed).ceil() as i64;
    dur.max(1)
}

/// 可行解修复：无能力节点 → 确定性重分配给有能力的节点（负载最小 + id 字典序）
pub fn feasible_repair(instance: &LoadInstance, assignment: &mut Vec<String>) -> Vec<String> {
    let node_by_id: std::collections::HashMap<&str, &NodeSpec> =
        instance.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    for i in 0..instance.tasks.len() {
        let task = &instance.tasks[i];
        let ok = assignment
            .get(i)
            .and_then(|id| node_by_id.get(id.as_str()).copied())
            .map(|n| n.capabilities.iter().any(|c| c == &task.resource))
            .unwrap_or(false);
        if ok {
            continue;
        }
        let mut capable: Vec<&NodeSpec> = instance
            .nodes
            .iter()
            .filter(|n| n.capabilities.iter().any(|c| c == &task.resource))
            .collect();
        capable.sort_by(|a, b| a.id.cmp(&b.id));
        if capable.is_empty() {
            panic!("优化器：任务 {} 需要的资源 {} 无任何节点具备", task.id, task.resource);
        }
        let mut load: std::collections::HashMap<&str, i64> = instance
            .nodes
            .iter()
            .map(|n| (n.id.as_str(), 0))
            .collect();
        for j in 0..i {
            if let Some(n) = assignment.get(j).and_then(|id| node_by_id.get(id.as_str()).copied()) {
                let entry = load.get_mut(n.id.as_str()).unwrap();
                *entry += task_cost_duration(&instance.tasks[j], n);
            }
        }
        let mut best_node = capable[0];
        let mut best_load = i64::MAX;
        for n in &capable {
            let l = *load.get(n.id.as_str()).unwrap_or(&0);
            if l < best_load {
                best_load = l;
                best_node = n;
            }
        }
        assignment[i] = best_node.id.clone();
    }
    assignment.clone()
}

/// Kahn 拓扑序（就绪集取最小下标，确定性）
pub fn topo_order(tasks: &[TaskSpec]) -> Vec<usize> {
    let index_of: std::collections::HashMap<&str, usize> =
        tasks.iter().enumerate().map(|(i, t)| (t.id.as_str(), i)).collect();
    let mut indeg: Vec<usize> = tasks
        .iter()
        .map(|t| t.deps.iter().filter(|d| index_of.contains_key(d.as_str())).count())
        .collect();
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); tasks.len()];
    for (i, t) in tasks.iter().enumerate() {
        for d in &t.deps {
            if let Some(&j) = index_of.get(d.as_str()) {
                if j != i {
                    adj[j].push(i);
                }
            }
        }
    }
    let mut ready: Vec<usize> = (0..tasks.len()).filter(|&i| indeg[i] == 0).collect();
    let mut out: Vec<usize> = Vec::new();
    while !ready.is_empty() {
        ready.sort();
        let i = ready.remove(0);
        out.push(i);
        for &j in &adj[i] {
            indeg[j] -= 1;
            if indeg[j] == 0 {
                ready.push(j);
            }
        }
    }
    out
}

pub fn schedule_from_assignment(instance: &LoadInstance, assignment: &[String]) -> Schedule {
    let node_by_id: std::collections::HashMap<&str, &NodeSpec> =
        instance.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let mut finish_by_task: std::collections::HashMap<&str, i64> = std::collections::HashMap::new();
    let mut node_free: std::collections::HashMap<&str, i64> =
        instance.nodes.iter().map(|n| (n.id.as_str(), 0)).collect();
    let mut out = Vec::new();
    let order = topo_order(&instance.tasks);
    for i in order {
        let task = &instance.tasks[i];
        let node = node_by_id.get(assignment[i].as_str()).copied().expect("无效分配");
        let mut dep_end = 0i64;
        for d in &task.deps {
            if let Some(&fe) = finish_by_task.get(d.as_str()) {
                if fe > dep_end {
                    dep_end = fe;
                }
            }
        }
        let free = *node_free.get(node.id.as_str()).unwrap_or(&0);
        let start_step = dep_end.max(free);
        let end_step = start_step + task_cost_duration(task, node);
        finish_by_task.insert(task.id.as_str(), end_step);
        node_free.insert(node.id.as_str(), end_step);
        out.push(Assignment {
            task_id: task.id.clone(),
            node_id: node.id.clone(),
            start_step,
            end_step,
        });
    }
    Schedule { assignments: out }
}

pub fn schedule_metrics(instance: &LoadInstance, schedule: &Schedule) -> LoadMetrics {
    let mut work: std::collections::HashMap<&str, i64> =
        instance.nodes.iter().map(|n| (n.id.as_str(), 0)).collect();
    let mut makespan = 0i64;
    for a in &schedule.assignments {
        let dur = a.end_step - a.start_step;
        if let Some(w) = work.get_mut(a.node_id.as_str()) {
            *w += dur;
        }
        if a.end_step > makespan {
            makespan = a.end_step;
        }
    }
    let load_arr: Vec<f64> = instance.nodes.iter().map(|n| *work.get(n.id.as_str()).unwrap_or(&0) as f64).collect();
    let mean = load_arr.iter().sum::<f64>() / load_arr.len() as f64;
    let variance = load_arr.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / load_arr.len() as f64;
    let total_speed: f64 = instance.nodes.iter().map(|n| n.speed).sum();
    let total_work: f64 = load_arr.iter().sum();
    let utilization = if makespan > 0 && total_speed > 0.0 {
        total_work / (makespan as f64 * total_speed)
    } else {
        0.0
    };
    LoadMetrics {
        load_std_dev: variance.sqrt(),
        utilization,
        makespan,
    }
}

fn round_robin_assignment(instance: &LoadInstance) -> Vec<String> {
    let resources: Vec<&str> = {
        let mut v: Vec<&str> = instance.tasks.iter().map(|t| t.resource.as_str()).collect();
        v.sort();
        v.dedup();
        v
    };
    let mut capable_by_resource: std::collections::HashMap<&str, Vec<String>> = std::collections::HashMap::new();
    let mut pointer: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    for r in &resources {
        let mut capable: Vec<String> = instance
            .nodes
            .iter()
            .filter(|n| n.capabilities.iter().any(|c| c == r))
            .map(|n| n.id.clone())
            .collect();
        capable.sort();
        capable_by_resource.insert(r, capable);
        pointer.insert(r, 0);
    }
    instance
        .tasks
        .iter()
        .map(|t| {
            let list = capable_by_resource
                .get(t.resource.as_str())
                .cloned()
                .unwrap_or_else(|| instance.nodes.iter().map(|n| n.id.clone()).collect());
            let idx = *pointer.get(t.resource.as_str()).unwrap_or(&0);
            pointer.insert(t.resource.as_str(), idx + 1);
            list[idx % list.len()].clone()
        })
        .collect()
}

pub fn assignment_objective(
    instance: &LoadInstance,
    assignment: &[String],
    local_weight: f64,
    global_weight: f64,
) -> f64 {
    let m = schedule_metrics(instance, &schedule_from_assignment(instance, assignment));
    let total_cost: f64 = instance.tasks.iter().map(|t| t.cost).sum();
    let avg_work = total_cost / (instance.nodes.len().max(1) as f64);
    let std_norm = if avg_work > 0.0 { m.load_std_dev / avg_work } else { 0.0 };
    let total_speed: f64 = instance.nodes.iter().map(|n| n.speed).sum();
    let span_norm = total_cost / total_speed.max(1.0);
    let makespan_norm = if span_norm > 0.0 { m.makespan as f64 / span_norm } else { m.makespan as f64 };
    local_weight * std_norm + global_weight * makespan_norm
}

pub struct OptimizerOptions {
    pub instance: LoadInstance,
    pub population: usize,
    pub generations: usize,
    pub local_weight: f64,
    pub global_weight: f64,
    pub async_interval: usize,
}

pub fn optimize(opts: OptimizerOptions) -> OptimizerResult {
    let instance = opts.instance;
    let mut rng = mulberry32(derive_seed(instance.seed, "optimizer"));

    // 初始种群：轮询基线修复 + 随机个体
    let mut pop: Vec<Vec<String>> = vec![feasible_repair(&instance, &mut round_robin_assignment(&instance))];
    while pop.len() < opts.population {
        let ind = random_individual(&instance, &mut rng);
        pop.push(feasible_repair(&instance, &mut ind.clone()));
    }
    let mut fitnesses: Vec<f64> = pop
        .iter()
        .map(|ind| assignment_objective(&instance, ind, opts.local_weight, opts.global_weight))
        .collect();
    let mut best_idx = 0usize;
    for i in 1..fitnesses.len() {
        if fitnesses[i] < fitnesses[best_idx] {
            best_idx = i;
        }
    }

    let mutate_rate = 0.2;
    for _ in 0..opts.generations {
        let mut next: Vec<Vec<String>> = Vec::new();
        next.push(pop[best_idx].clone());
        while next.len() < opts.population {
            let pa = pop[tournament_select(&mut rng, &fitnesses)].clone();
            let pb = pop[tournament_select(&mut rng, &fitnesses)].clone();
            let child = uniform_crossover(&mut rng, &pa, &pb);
            let child = mutate(&mut rng, &child, mutate_rate, &instance);
            next.push(feasible_repair(&instance, &mut child.clone()));
        }
        pop = next;
        fitnesses = pop
            .iter()
            .map(|ind| assignment_objective(&instance, ind, opts.local_weight, opts.global_weight))
            .collect();
        best_idx = 0;
        for i in 1..fitnesses.len() {
            if fitnesses[i] < fitnesses[best_idx] {
                best_idx = i;
            }
        }
    }

    let best_assignment = pop[best_idx].clone();
    let best = schedule_from_assignment(&instance, &best_assignment);
    let comm_rounds = 3 + (opts.generations as f64 / (opts.async_interval.max(1) as f64)).ceil() as usize;
    let hash = fnv1a_hex(&canonical_json(&opt_to_json(&best)));
    OptimizerResult {
        best,
        fitness: fitnesses[best_idx],
        generations: opts.generations,
        comm_rounds,
        hash,
    }
}

/// TS：hash = fnv1aHex(canonicalJson(best))，best={assignments:[{taskId,nodeId,startStep,endStep}]}
fn opt_to_json(schedule: &Schedule) -> Value {
    let arr: Vec<Value> = schedule
        .assignments
        .iter()
        .map(|a| {
            json!({
                "taskId": a.task_id,
                "nodeId": a.node_id,
                "startStep": a.start_step,
                "endStep": a.end_step,
            })
        })
        .collect();
    json!({ "assignments": arr })
}

fn random_individual(instance: &LoadInstance, rng: &mut impl FnMut() -> f64) -> Vec<String> {
    let capable_of: Vec<Vec<String>> = instance
        .tasks
        .iter()
        .map(|t| {
            instance
                .nodes
                .iter()
                .filter(|n| n.capabilities.iter().any(|c| c == &t.resource))
                .map(|n| n.id.clone())
                .collect()
        })
        .collect();
    instance
        .tasks
        .iter()
        .enumerate()
        .map(|(i, _)| {
            let list = &capable_of[i];
            if list.is_empty() {
                instance.nodes[0].id.clone()
            } else {
                let idx = (rng() * list.len() as f64).floor() as usize % list.len();
                list[idx].clone()
            }
        })
        .collect()
}

fn tournament_select(rng: &mut impl FnMut() -> f64, fitnesses: &[f64]) -> usize {
    let k = 3usize;
    let mut best_idx = (rng() * fitnesses.len() as f64).floor() as usize % fitnesses.len();
    let mut best_f = fitnesses[best_idx];
    for _ in 1..k {
        let idx = (rng() * fitnesses.len() as f64).floor() as usize % fitnesses.len();
        if fitnesses[idx] < best_f {
            best_f = fitnesses[idx];
            best_idx = idx;
        }
    }
    best_idx
}

fn uniform_crossover(rng: &mut impl FnMut() -> f64, a: &[String], b: &[String]) -> Vec<String> {
    a.iter()
        .enumerate()
        .map(|(i, gene)| if rng() < 0.5 { gene.clone() } else { b[i].clone() })
        .collect()
}

fn mutate(rng: &mut impl FnMut() -> f64, individual: &[String], mutate_rate: f64, instance: &LoadInstance) -> Vec<String> {
    let capable_of: Vec<Vec<String>> = instance
        .tasks
        .iter()
        .map(|t| {
            instance
                .nodes
                .iter()
                .filter(|n| n.capabilities.iter().any(|c| c == &t.resource))
                .map(|n| n.id.clone())
                .collect()
        })
        .collect();
    individual
        .iter()
        .enumerate()
        .map(|(i, gene)| {
            if rng() >= mutate_rate {
                return gene.clone();
            }
            let list = &capable_of[i];
            if list.is_empty() {
                gene.clone()
            } else {
                let idx = (rng() * list.len() as f64).floor() as usize % list.len();
                list[idx].clone()
            }
        })
        .collect()
}
