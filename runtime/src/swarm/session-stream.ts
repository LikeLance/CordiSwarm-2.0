/** 会话轮次事件流：进程内按会话广播轮次事件，带序号环形缓冲供断连续传。
 *
 * 事件序号按会话单调递增；缓冲只保留最近 bufferSize 条，
 * 客户端断线后带 afterSequence 续传，缓冲已滚过时要求重新同步会话。
 */

/** 一条会话轮次事件 */
export interface SessionStreamEvent {
  sessionId: string;
  /** 会话内单调递增序号 */
  sequence: number;
  type: "turn_state" | "message" | "message_delta" | "tool" | "done";
  [key: string]: unknown;
}

/** 断连续传结果 */
export interface SessionStreamPage {
  events: SessionStreamEvent[];
  /** 缓冲已滚过请求游标：调用方需重新读取会话权威消息后再续订 */
  missed: boolean;
  latestSequence: number;
}

export class SessionStreamHub {
  private readonly buffers = new Map<string, SessionStreamEvent[]>();
  private readonly counters = new Map<string, number>();
  private readonly listeners = new Map<string, Set<(event: SessionStreamEvent) => void>>();
  private readonly bufferSize: number;

  constructor(bufferSize = 200) {
    this.bufferSize = Number.isFinite(bufferSize) && bufferSize > 0 ? Math.floor(bufferSize) : 200;
  }

  /** 发布一条事件并广播给订阅者；单个订阅者异常不影响其它订阅者。 */
  publish(sessionId: string, event: { type: SessionStreamEvent["type"] } & Record<string, unknown>): SessionStreamEvent {
    const sequence = this.lastSequence(sessionId) + 1;
    this.counters.set(sessionId, sequence);
    const record: SessionStreamEvent = { ...event, sessionId, sequence };
    const buffer = this.buffers.get(sessionId) ?? [];
    buffer.push(record);
    if (buffer.length > this.bufferSize) buffer.splice(0, buffer.length - this.bufferSize);
    this.buffers.set(sessionId, buffer);
    for (const listener of this.listeners.get(sessionId) ?? []) {
      try {
        listener(record);
      } catch {
        // 单个订阅者失败不影响事件分发
      }
    }
    return record;
  }

  /** 会话已发布的最大序号；无事件为 0。 */
  lastSequence(sessionId: string): number {
    return this.counters.get(sessionId) ?? 0;
  }

  /** 读取 afterSequence 之后的缓冲事件。 */
  read(sessionId: string, afterSequence = 0): SessionStreamPage {
    const latestSequence = this.lastSequence(sessionId);
    const buffer = this.buffers.get(sessionId) ?? [];
    const earliest = buffer.length > 0 ? buffer[0]!.sequence : latestSequence + 1;
    const missed = afterSequence + 1 < earliest;
    return {
      events: missed ? [] : buffer.filter((event) => event.sequence > afterSequence),
      missed,
      latestSequence,
    };
  }

  /** 订阅会话事件；返回取消订阅函数。 */
  subscribe(sessionId: string, listener: (event: SessionStreamEvent) => void): () => void {
    const set = this.listeners.get(sessionId) ?? new Set();
    set.add(listener);
    this.listeners.set(sessionId, set);
    return () => {
      const current = this.listeners.get(sessionId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(sessionId);
    };
  }

  clear(sessionId: string): void {
    this.buffers.delete(sessionId);
    this.counters.delete(sessionId);
    this.listeners.delete(sessionId);
  }

  /** 当前订阅者数量（诊断与测试用）。 */
  subscriberCount(sessionId: string): number {
    return this.listeners.get(sessionId)?.size ?? 0;
  }
}
