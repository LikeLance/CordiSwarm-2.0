/** 故障隔离：L1 组件热切换 + 异常 Agent 自动摘除（u-e36 U06）。
 *
 * - ComponentRegistry：组件 primary 失效 → 按声明序切 fallback，degrade 记录事件；
 * - FaultIsolator：节点 crash + 从状态共享层剔除（邻居表移除，不再收 gossip）+ 记录事件；
 *   隔离时延 = isolateStep - faultStep（指标 2，上限 K=8）；
 * - 确定性纪律：step 一律取 scheduler.now()，无 Date.now / Math.random。
 */

import type { ClusterNode } from "./node.ts";
import type { DeterministicScheduler } from "./scheduler.ts";
import type { StateShareLayer } from "./state-share.ts";

/** 组件类别：工具 / 技能 / 记忆 */
export type ComponentKind = "tool" | "skill" | "memory";

/** 组件规格：primary 为默认实例，fallbacks 为按序备用实例，active 为当前生效实例 */
export interface ComponentSpec {
  id: string;
  kind: ComponentKind;
  primary: string;
  fallbacks: string[];
  active: string;
}

/** 降级事件：primary 失效切换到备用实例 */
export interface DegradeEvent {
  componentId: string;
  kind: ComponentKind;
  from: string;
  to: string;
  step: number;
}

/** 摘除事件：异常 Agent 被隔离 */
export interface IsolateEvent {
  nodeId: string;
  step: number;
  reason: string;
}

/** L1 组件热切换注册表 */
export class ComponentRegistry {
  private readonly specs = new Map<string, ComponentSpec>();
  private readonly degradeEvents: DegradeEvent[] = [];

  register(spec: ComponentSpec): void {
    if (!spec || typeof spec.id !== "string" || spec.id.length === 0) {
      throw new Error("ComponentRegistry.register 需要 spec.id 形如非空字符串");
    }
    if (spec.kind !== "tool" && spec.kind !== "skill" && spec.kind !== "memory") {
      throw new Error(`ComponentRegistry.register(${spec.id}) 需要 spec.kind ∈ {"tool","skill","memory"}`);
    }
    if (typeof spec.primary !== "string" || spec.primary.length === 0) {
      throw new Error(`ComponentRegistry.register(${spec.id}) 需要 spec.primary 形如非空字符串`);
    }
    if (!Array.isArray(spec.fallbacks)) {
      throw new Error(`ComponentRegistry.register(${spec.id}) 需要 spec.fallbacks 形如 string[]`);
    }
    if (typeof spec.active !== "string" || spec.active.length === 0) {
      throw new Error(`ComponentRegistry.register(${spec.id}) 需要 spec.active 形如非空字符串`);
    }
    const chain = [spec.primary, ...spec.fallbacks];
    if (!chain.includes(spec.active)) {
      throw new Error(
        `ComponentRegistry.register(${spec.id}) 的 active 不在 primary/fallbacks 链中：${spec.active}`,
      );
    }
    if (this.specs.has(spec.id)) {
      throw new Error(`ComponentRegistry.register 拒绝重复注册 componentId=${spec.id}`);
    }
    this.specs.set(spec.id, { ...spec, fallbacks: [...spec.fallbacks] });
  }

  /** 降级：active 失效 → 按声明序切换下一个 fallback；已到链尾则返回 null */
  degrade(componentId: string, step: number): DegradeEvent | null {
    const spec = this.specs.get(componentId);
    if (!spec) throw new Error(`ComponentRegistry.degrade 未注册组件：${componentId}`);
    if (!Number.isInteger(step) || step < 0) {
      throw new Error(`ComponentRegistry.degrade(${componentId}) 需要 step 形如非负整数`);
    }
    const chain = [spec.primary, ...spec.fallbacks];
    const idx = chain.indexOf(spec.active);
    if (idx === -1 || idx >= chain.length - 1) return null; // 链尾无可用 fallback
    const to = chain[idx + 1];
    const ev: DegradeEvent = { componentId, kind: spec.kind, from: spec.active, to, step };
    spec.active = to;
    this.degradeEvents.push(ev);
    return ev;
  }

  /** 当前生效实例 */
  activeOf(componentId: string): string {
    const spec = this.specs.get(componentId);
    if (!spec) throw new Error(`ComponentRegistry.activeOf 未注册组件：${componentId}`);
    return spec.active;
  }

  /** 是否已降级（active ≠ primary） */
  degraded(componentId: string): boolean {
    const spec = this.specs.get(componentId);
    if (!spec) throw new Error(`ComponentRegistry.degraded 未注册组件：${componentId}`);
    return spec.active !== spec.primary;
  }

  /** 全部降级事件（可观测性/报告） */
  events(): DegradeEvent[] {
    return [...this.degradeEvents];
  }
}

/** 异常 Agent 自动摘除：crash + 状态共享层剔除 + 记录事件（隔离时延可度量） */
export class FaultIsolator {
  private readonly nodes: ClusterNode[];
  private readonly nodeById: Map<string, ClusterNode>;
  private readonly scheduler: DeterministicScheduler;
  private readonly stateShare: StateShareLayer;
  private readonly isolatedNodes: string[] = [];
  private readonly isolateEvents: IsolateEvent[] = [];

  constructor(opts: { nodes: ClusterNode[]; stateShare: StateShareLayer; scheduler: DeterministicScheduler }) {
    if (!Array.isArray(opts?.nodes) || opts.nodes.length === 0) {
      throw new Error("FaultIsolator 需要 opts.nodes 形如 ClusterNode[]（非空数组）");
    }
    if (!opts?.stateShare) throw new Error("FaultIsolator 需要 opts.stateShare 形如 StateShareLayer");
    if (!opts?.scheduler) throw new Error("FaultIsolator 需要 opts.scheduler 形如 DeterministicScheduler");
    this.nodes = opts.nodes;
    this.nodeById = new Map(opts.nodes.map((n) => [n.id, n]));
    this.scheduler = opts.scheduler;
    this.stateShare = opts.stateShare;
  }

  /** 摘除节点：crash + 邻居表剔除（不再收 gossip）+ 记录事件；幂等（已隔离直接返回既有事件） */
  isolate(nodeId: string, reason: string): IsolateEvent {
    const node = this.nodeById.get(nodeId);
    if (!node) throw new Error(`FaultIsolator.isolate 未找到节点：${nodeId}`);
    if (typeof reason !== "string" || reason.length === 0) {
      throw new Error(`FaultIsolator.isolate(${nodeId}) 需要 reason 形如非空字符串`);
    }
    const existing = this.isolateEvents.find((e) => e.nodeId === nodeId);
    if (existing) return existing; // 幂等
    node.crash();
    this.stateShare.exclude(nodeId); // 邻居表剔除：隔离节点不再收 gossip
    const ev: IsolateEvent = { nodeId, step: this.scheduler.now(), reason };
    this.isolatedNodes.push(nodeId);
    this.isolateEvents.push(ev);
    return ev;
  }

  /** 隔离时延（指标 2）：isolateStep - faultStep；未隔离返回 0 */
  latencySteps(faultStep: number): number {
    if (!Number.isInteger(faultStep) || faultStep < 0) {
      throw new Error(`FaultIsolator.latencySteps 需要 faultStep 形如非负整数（收到：${String(faultStep)}）`);
    }
    if (this.isolateEvents.length === 0) return 0;
    return Math.max(0, this.isolateEvents[0].step - faultStep);
  }

  /** 已隔离节点 id 列表 */
  isolated(): string[] {
    return [...this.isolatedNodes];
  }

  /** 全部摘除事件（可观测性/报告） */
  events(): IsolateEvent[] {
    return [...this.isolateEvents];
  }
}
