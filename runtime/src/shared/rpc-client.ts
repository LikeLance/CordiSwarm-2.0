import type { RunEvent } from "../swarm/types.ts";

/** RPC 调用结果：失败时保留后端错误码。 */
export interface RpcReply<T = unknown> {
  ok: boolean;
  result?: T;
  error?: string;
  code?: string;
}

/** CLI 共用的 Runtime RPC 客户端：Web、CLI 与画布委托同一个 Runtime。 */
export class RuntimeRpcClient {
  readonly url: string;
  private readonly timeoutMs: number;

  constructor(url: string, timeoutMs = 30_000) {
    this.url = url;
    this.timeoutMs = timeoutMs;
  }

  /** 调用 HTTP RPC；网络失败与业务失败都返回 ok=false。 */
  async call<T = unknown>(method: string, params: unknown = {}): Promise<RpcReply<T>> {
    try {
      const response = await fetch(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method, params }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
      return (await response.json()) as RpcReply<T>;
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** 事件订阅：按游标补读，逐条交给回调；返回最后已应用水位。 */
  async follow(input: {
    runId?: string;
    sessionId?: string;
    afterSequence?: number;
    onEvent: (event: RunEvent) => void;
    signal?: AbortSignal;
    reconnectDelayMs?: number;
  }): Promise<number> {
    let cursor = Math.max(0, Math.floor(input.afterSequence ?? 0));
    const streamUrl = this.url.endsWith("/") ? `${this.url}stream` : `${this.url}/stream`;
    for (;;) {
      if (input.signal?.aborted) return cursor;
      try {
        const response = await fetch(streamUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            method: "swarm.run.stream",
            params: {
              ...(input.runId ? { runId: input.runId } : { sessionId: input.sessionId }),
              afterSequence: cursor,
            },
          }),
          ...(input.signal ? { signal: input.signal } : {}),
        });
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let finished = false;
        for (;;) {
          const { done, value } = await reader.read();
          buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
          const blocks = buffer.split(/\r?\n\r?\n/);
          buffer = blocks.pop() ?? "";
          for (const block of blocks) {
            const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
            if (!data) continue;
            let event: { type?: string; sequence?: number; payload?: Record<string, unknown>; runId?: string; sessionId?: string };
            try {
              event = JSON.parse(data) as { type?: string; sequence?: number; payload?: Record<string, unknown> };
            } catch {
              continue;
            }
            if (event.type === "reconnect_required") {
              finished = true;
              break;
            }
            if (event.type === "end") {
              finished = true;
              break;
            }
            if (typeof event.sequence === "number" && event.sequence > cursor) cursor = event.sequence;
            input.onEvent(event as RunEvent);
          }
          if (finished || done) break;
        }
        if (finished) return cursor;
      } catch (error) {
        if (input.signal?.aborted) return cursor;
        void error;
      }
      if (input.signal?.aborted) return cursor;
      await new Promise((resolve) => setTimeout(resolve, input.reconnectDelayMs ?? 1000));
    }
  }
}

/** 端点解析：--url 优先，其次 CORDISWARM_URL，默认本机 Runtime。 */
export function resolveRpcUrl(argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): string {
  const index = argv.indexOf("--url");
  if (index >= 0 && argv[index + 1]) return normalizeRpcUrl(argv[index + 1]);
  if (env.CORDISWARM_URL) return normalizeRpcUrl(env.CORDISWARM_URL);
  return "http://127.0.0.1:8123/rpc";
}

/** 归一化为 /rpc 端点。 */
export function normalizeRpcUrl(value: string): string {
  const trimmed = value.replace(/\/+$/, "");
  return trimmed.endsWith("/rpc") ? trimmed : `${trimmed}/rpc`;
}
