/** 场景 A：swarm 三角色闭环轨迹 → 编排层 span（u-e30 V04）。
 *
 * 三角色（explorer / worker / validator）闭环：任务分解 → 执行分发 → 上下文传递
 * → Skill 执行（输入 / 工具 / 输出）→ 验证分发 → 验证执行。swarm 侧 Attempt/决策轨迹
 * 仅被**读取映射**为编排层 span（swarm/experience.ts、coordinator.ts 只读不改）；
 * 时间一律取逻辑步，随机一律由 variantSeed 派生，同 seed 两次构建 digest 相同。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import { TraceExporter } from "../trace.ts";
import type { TraceSpan } from "../trace.ts";

/** 场景 A 正常轨迹构建参数 */
export interface SwarmNormalOptions {
  faultId: string;
  seed: number;
  variantSeed: number;
}

/** 正常轨迹 span 的稳定 seq 索引（篡改与 groundTruth 定位依赖，V03 故障库复用） */
export const SWARM_SEQ = {
  /** worker skill-input（上下文丢失定位点） */
  skillInput: 3,
  /** worker tool-call（外部依赖 / 工具调用定位点） */
  toolCall: 4,
  /** worker skill-output（逻辑 / 提示词 / 幻觉定位点） */
  skillOutput: 5,
} as const;

/**
 * 构建 swarm 三角色闭环**正常**轨迹（8 条 span 的可读决策轨迹映射）。
 * variantSeed 只影响细节字段（taskId 尾段 / 输出计数），故障模式与结构不变。
 */
export function buildSwarmClosedLoopNormal(opts: SwarmNormalOptions): TraceSpan[] {
  const exp = new TraceExporter({
    seed: opts.seed,
    scenario: "swarm-closed-loop",
    faultId: opts.faultId,
    variantSeed: opts.variantSeed >>> 0,
  });
  const vs = opts.variantSeed >>> 0;
  const taskId = `task-${String(vs % 1000)}`;

  // 决策轨迹映射：按角色动作逐条产出编排层 span（任务分解 / 分发 / 上下文传递 / 执行 / 验证）
  const root = exp.record({
    kind: "task-decompose",
    layer: "orchestration",
    parentId: null,
    nodeId: "n0",
    agentId: "explorer",
    taskId,
    beginStep: 0,
    endStep: 1,
    status: "ok",
    input: { goal: "医学影像二分类" },
    output: { subtasks: ["检索", "实验", "评审"] },
  });

  const dispatch = exp.record({
    kind: "skill-dispatch",
    layer: "orchestration",
    parentId: root.spanId,
    nodeId: "n1",
    agentId: "worker",
    taskId,
    skillId: "exp-runner",
    beginStep: 2,
    endStep: 3,
    status: "ok",
  });

  const ctxPass = exp.record({
    kind: "context-pass",
    layer: "orchestration",
    parentId: root.spanId,
    nodeId: "n0",
    agentId: "explorer",
    taskId,
    beginStep: 4,
    status: "ok",
    contextHash: "ctx:a1",
  });

  const skillInput = exp.record({
    kind: "skill-input",
    layer: "skill-execution",
    parentId: dispatch.spanId,
    nodeId: "n1",
    agentId: "worker",
    taskId,
    skillId: "exp-runner",
    beginStep: 4,
    status: "ok",
    contextHash: "ctx:a1",
  });

  exp.record({
    kind: "tool-call",
    layer: "skill-execution",
    parentId: skillInput.spanId,
    nodeId: "n1",
    agentId: "worker",
    taskId,
    skillId: "exp-runner",
    beginStep: 5,
    endStep: 6,
    status: "ok",
    input: { op: "load-dataset" },
  });

  exp.record({
    kind: "skill-output",
    layer: "skill-execution",
    parentId: skillInput.spanId,
    nodeId: "n1",
    agentId: "worker",
    taskId,
    skillId: "exp-runner",
    beginStep: 7,
    endStep: 8,
    status: "ok",
    output: { aucBps: 850 + (vs % 100), driftRate: 0.05 },
  });

  const auditDispatch = exp.record({
    kind: "skill-dispatch",
    layer: "orchestration",
    parentId: root.spanId,
    nodeId: "n2",
    agentId: "validator",
    taskId,
    skillId: "audit-runner",
    beginStep: 9,
    endStep: 10,
    status: "ok",
  });

  exp.record({
    kind: "skill-input",
    layer: "skill-execution",
    parentId: auditDispatch.spanId,
    nodeId: "n2",
    agentId: "validator",
    taskId,
    skillId: "audit-runner",
    beginStep: 10,
    status: "ok",
    contextHash: "ctx:a1",
  });

  exp.record({
    kind: "skill-output",
    layer: "skill-execution",
    parentId: auditDispatch.spanId,
    nodeId: "n2",
    agentId: "validator",
    taskId,
    skillId: "audit-runner",
    beginStep: 11,
    endStep: 12,
    status: "ok",
    output: { approved: true },
  });

  return exp.spans();
}
