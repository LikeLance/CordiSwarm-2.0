/** M3 Task 4：coeffect 事件调度器。
 *
 * 统一封装内核事件订阅/发布与存储落盘：
 * - `register` 一次订阅全部 swarm 事件名，返回统一注销函数。
 * - `publish` 既触发内核事件(ctx.emit)，又写入存储事件日志(store.appendEvent)。
 * - `recent` 读取最近落盘事件并序列化为字符串。
 *
 * 协调层(coordinator)通过 register 挂回调实现「实验完成 → 触发验证」等调度语义。
 */

import { nowIso } from "../shared/ids.ts";
import type { KernelContext } from "../kernel.ts";
import type { SwarmStore } from "./store.ts";

/** 事件处理器：收到 (事件名, 数据)。可为异步，调度器仅负责触发，不等待 */
export type SwarmEventHandler = (
  event: string,
  data: unknown,
) => void | Promise<void>;

/** swarm 事件名常量表 */
export const SWARM_EVENTS = {
  TEAM_CREATED: "swarm:team_created",
  TASK_TRANSITION: "swarm:task_transition",
  EXPERIMENT_DONE: "swarm:experiment_done",
  GATE_RESULT: "swarm:gate_result",
  OUTCOME_RECORDED: "swarm:outcome_recorded",
} as const;

export class SwarmScheduler {
  static readonly EVENTS = SWARM_EVENTS;

  private readonly ctx: KernelContext;
  private readonly store: SwarmStore;

  constructor(ctx: KernelContext, store: SwarmStore) {
    this.ctx = ctx;
    this.store = store;
  }

  /** 该调度器订阅的全部事件名（保序） */
  private allEventNames(): string[] {
    return Object.values(SWARM_EVENTS);
  }

  /**
   * 订阅全部 5 个事件名；每个事件触发时以 (eventName, data) 调用 handler。
   * @returns 统一注销函数：调用后所有订阅一并移除
   */
  register(handler: SwarmEventHandler): () => void {
    const disposers = this.allEventNames().map((ev) =>
      this.ctx.on(ev, (...args: unknown[]) => {
        void handler(ev, args[0]);
      }),
    );
    return () => {
      for (const dispose of disposers) dispose();
    };
  }

  /** 触发内核事件并落盘事件日志 */
  publish(event: string, data?: unknown): void {
    this.ctx.emit(event, data);
    this.store.appendEvent({ type: event, data, ts: nowIso() });
  }

  /** 读取最近落盘事件，序列化为 JSON 字符串数组 */
  recent(count = 20): string[] {
    return this.store.readEvents(count).map((e) => JSON.stringify(e));
  }
}
