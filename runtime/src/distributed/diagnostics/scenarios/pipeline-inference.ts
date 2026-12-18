/** 场景 B：分布式推理流水线轨迹 → TraceFixture（u-e30 V05）。
 *
 * 复用既有故障注入机制（**不新造**）：
 * - 网络类故障：`SchedulerFaults`（DeterministicScheduler 注入，FaultPlan 同族）；
 * - 节点故障：`ClusterNode.crash()`。
 * 流水线取关键子链 ≥8 任务（P1 降级，见设计 §8.4）：n0 调度 → n1/n2 worker
 * → n3 外部服务（tool-call 目的地）；每任务 4 条 span（dispatch / input / tool / output）。
 * 同 seed 两次构建 digest 相同；故障与否由注入机制的真实消息流决定（非人工填写）。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { ClusterNode } from "../../node.ts";
import { DeterministicScheduler } from "../../scheduler.ts";
import type { SchedulerFaults } from "../../scheduler.ts";
import { TraceExporter } from "../trace.ts";
import type { TraceSpan } from "../trace.ts";

/** 场景 B 轨迹构建参数（faults/crashNodes 二选一或都不给 = 正常轨迹） */
export interface PipelineInferenceOptions {
  faultId: string;
  seed: number;
  variantSeed: number;
  /** 复用既有 FaultPlan → SchedulerFaults 网络类注入（限时窗口语义一致） */
  faults?: SchedulerFaults;
  /** 复用既有 node.crash() 节点故障注入 */
  crashNodes?: string[];
}

/** 推理流水线关键子链（≥8 任务，确定性固定，P1 降级口径） */
export const PIPELINE_STAGES: readonly string[] = [
  "preprocess",
  "clean",
  "embed",
  "retrieve",
  "rerank",
  "infer",
  "verify",
  "persist",
];

/** 正常轨迹 span 的稳定 seq 定位（篡改与 groundTruth 依赖，V03 故障库复用）
 * 结构：seq0 task-decompose，seq1 context-pass，随后每任务 4 条 span（dispatch/input/tool/output）。
 */
export const PIPE_SEQ = {
  /** stage i 的 skill-output（逻辑 / 提示词 / 幻觉定位点） */
  stageOutput: (i: number): number => 5 + i * 4,
  /** stage i 的 skill-input（上下文丢失定位点） */
  stageInput: (i: number): number => 3 + i * 4,
} as const;

/** 流水线共享上下文哈希（正常轨迹全部一致；context-loss 注入篡改其一） */
export const PIPE_CTX_HASH = "ctx:shared" as const;

/** 任务 → worker 分配：前 4 段归 n1（外部依赖重），后 4 段归 n2 */
function workerOf(i: number): string {
  return i < 4 ? "n1" : "n2";
}

/**
 * 构建推理流水线轨迹：走真实 DeterministicScheduler 消息流，每条 tool-call 发送
 * worker → n3 消息，故障机制（分区丢包 / 节点崩溃）在调度器内生效；span 状态由
 * 真实消息结果（drop 事件 / alive 标志）决定。
 */
export function buildPipelineInferenceNormal(opts: PipelineInferenceOptions): TraceSpan[] {
  const nodes = [
    new ClusterNode({ id: "n0", role: "aggregator" }),
    new ClusterNode({ id: "n1", role: "worker" }),
    new ClusterNode({ id: "n2", role: "worker" }),
    new ClusterNode({ id: "n3", role: "worker" }),
  ];
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  for (const id of opts.crashNodes ?? []) {
    const node = nodeById.get(id);
    if (!node) {
      throw new Error(`pipeline 故障注入 crashNodes 含未知节点 ${id}（可选：${nodes.map((n) => n.id).join(",")}）`);
    }
    node.crash();
  }
  const scheduler = new DeterministicScheduler({ nodes, seed: opts.seed, faults: opts.faults });
  const exp = new TraceExporter({
    seed: opts.seed,
    scenario: "pipeline-inference",
    faultId: opts.faultId,
    variantSeed: opts.variantSeed >>> 0,
  });
  const vs = opts.variantSeed >>> 0;
  const taskId = `pipe-${String(vs % 1000)}`;

  const task = exp.record({
    kind: "task-decompose",
    layer: "orchestration",
    parentId: null,
    nodeId: "n0",
    agentId: "scheduler",
    taskId,
    beginStep: 0,
    endStep: 1,
    status: "ok",
    input: { taskCount: PIPELINE_STAGES.length },
    output: { subchain: PIPELINE_STAGES.join(">") },
  });

  exp.record({
    kind: "context-pass",
    layer: "orchestration",
    parentId: task.spanId,
    nodeId: "n0",
    agentId: "scheduler",
    taskId,
    beginStep: 1,
    status: "ok",
    contextHash: PIPE_CTX_HASH,
  });

  for (let i = 0; i < PIPELINE_STAGES.length; i++) {
    const worker = workerOf(i);
    const stage = PIPELINE_STAGES[i];

    // 分发消息：n0 → worker（调度器投递）
    scheduler.send({
      id: `d${i}`,
      from: "n0",
      to: worker,
      step: scheduler.now(),
      seq: i,
      kind: "sync",
      payload: { stage },
    });
    scheduler.step(1);
    const dispatchAt = scheduler.now();
    const dispatch = exp.record({
      kind: "skill-dispatch",
      layer: "orchestration",
      parentId: task.spanId,
      nodeId: "n0",
      agentId: "scheduler",
      taskId,
      skillId: stage,
      beginStep: dispatchAt - 1,
      endStep: dispatchAt,
      status: "ok",
    });

    // 工具调用消息：worker → 外部服务 n3（丢包/崩溃在此生效）
    const toolMsgId = `t${i}`;
    scheduler.send({
      id: toolMsgId,
      from: worker,
      to: "n3",
      step: scheduler.now(),
      seq: i,
      kind: "sync",
      payload: { op: stage },
    });
    scheduler.step(1);
    const toolAt = scheduler.now();
    const toolDropped = scheduler.eventLog().some((e) => e.kind === "drop" && e.msgId === toolMsgId);
    const workerDown = !nodeById.get(worker)!.alive;

    const input = exp.record({
      kind: "skill-input",
      layer: "skill-execution",
      parentId: dispatch.spanId,
      nodeId: worker,
      agentId: "worker",
      taskId,
      skillId: stage,
      beginStep: toolAt - 1,
      status: "ok",
      contextHash: PIPE_CTX_HASH,
    });

    exp.record({
      kind: "tool-call",
      layer: "skill-execution",
      parentId: input.spanId,
      nodeId: worker,
      agentId: "worker",
      taskId,
      skillId: stage,
      beginStep: toolAt - 1,
      endStep: toolAt,
      status: workerDown || toolDropped ? "failed" : "ok",
      error: workerDown
        ? { code: "tool-call-error", message: `节点 ${worker} 崩溃中断工具调用` }
        : toolDropped
          ? { code: "external-dep", message: `外部服务不可达（消息 ${toolMsgId} 被丢弃）` }
          : undefined,
    });

    exp.record({
      kind: "skill-output",
      layer: "skill-execution",
      parentId: input.spanId,
      nodeId: worker,
      agentId: "worker",
      taskId,
      skillId: stage,
      beginStep: toolAt,
      endStep: toolAt + 1,
      status: "ok",
      output: { stage, nBps: 1000 + (vs % 100) + i },
    });
  }

  return exp.spans();
}
