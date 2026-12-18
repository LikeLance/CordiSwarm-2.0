/**
 * RPC 客户端：对接运行时控制面
 * 协议：POST /rpc（同源相对路径），请求 { method, params }，响应 { ok, result | error }。
 * 生产：由 runtime 单进程托管前端，同源直接可达；
 * 开发：vite.config.ts 已配置 proxy "/rpc" → http://127.0.0.1:8123。
 * 不可达时返回 ok=false，调用方显示运行时不可达和空数据状态。
 */
import type { ChatStreamEvent } from './llm-types';
import type { RpcReply } from './types';

export const DEFAULT_RPC_URL = '/rpc';

/** 单次调用默认超时（毫秒）；耗时长的接口按调用点用 timeoutMs 覆盖。 */
export const DEFAULT_CALL_TIMEOUT_MS = 30_000;

/** 健康探测超时（毫秒）：离线判定要快，避免首屏长时间停在未知状态。 */
export const PING_TIMEOUT_MS = 5_000;

/** 服务端 SSE 心跳间隔（毫秒）：runtime/server.ts 每 15s 写一行 `: ping` 注释。 */
export const STREAM_HEARTBEAT_MS = 15_000;

/**
 * 流式停滞超时（毫秒）：心跳间隔的 3 倍，允许连续丢 2 次心跳。
 * 超过即认为对端已死（进程退出、网络中断），不再无限等待。
 * 注意：不能设得比心跳间隔短，否则会把"服务端仍在跑长任务"误判为断连。
 */
export const STREAM_IDLE_TIMEOUT_MS = STREAM_HEARTBEAT_MS * 3;

/** 流式首字节超时（毫秒）：与单次调用超时一致，覆盖连接建立与首个数据块之前。 */
export const STREAM_FIRST_CHUNK_TIMEOUT_MS = DEFAULT_CALL_TIMEOUT_MS;

export class RpcClient {
  url: string;
  online = false;

  constructor(url: string = DEFAULT_RPC_URL) {
    this.url = url;
  }

  async call(
    method: string,
    params: unknown = {},
    opts: { timeoutMs?: number } = {},
  ): Promise<RpcReply> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, params }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as RpcReply;
      this.online = true;
      return data;
    } catch (err) {
      this.online = false;
      return {
        ok: false,
        error: controller.signal.aborted ? `请求超时（${timeoutMs}ms）：${method}` : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async ping(): Promise<boolean> {
    const r = await this.call('runtime.status', {}, { timeoutMs: PING_TIMEOUT_MS });
    return r.ok;
  }

  async stream(
    method: string,
    params: unknown,
    onEvent: (event: ChatStreamEvent) => void,
  ): Promise<void> {
    await this.streamRaw(method, params, (event) => onEvent(event as unknown as ChatStreamEvent));
  }

  /**
   * 通用 SSE 订阅：swarm.run.stream 与 llm.chat.stream 共用同一解析与断连处理，
   * 事件按原样交给调用方，由 store 按游标去重与补读。
   */
  async streamRaw(
    method: string,
    params: unknown,
    onEvent: (event: Record<string, unknown>) => void,
    opts: { signal?: AbortSignal; idleTimeoutMs?: number } = {},
  ): Promise<void> {
    // 内部控制器承担超时中止；调用方的 signal 用于主动取消，两者合并到同一个 fetch。
    const controller = new AbortController();
    const idleTimeoutMs = opts.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS;
    let sawChunk = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    /** 收到任何数据（含服务端心跳注释行）就续期；首块之前用的是首字节超时。 */
    const armTimeout = (): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, sawChunk ? idleTimeoutMs : STREAM_FIRST_CHUNK_TIMEOUT_MS);
    };
    const forwardAbort = (): void => controller.abort();
    opts.signal?.addEventListener('abort', forwardAbort);
    try {
      armTimeout();
      const streamUrl = this.url.endsWith('/') ? `${this.url}stream` : `${this.url}/stream`;
      const res = await fetch(streamUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, params }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      this.online = true;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const consume = (block: string) => {
        const data = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('\n');
        // 心跳是 `: ping` 注释行，不含 data:，走到这里 data 为空直接跳过，只用于续期超时。
        if (!data || data === '[DONE]') return;
        try { onEvent(JSON.parse(data) as Record<string, unknown>); } catch { /* ignore malformed event */ }
      };
      for (;;) {
        const { done, value } = await reader.read();
        sawChunk = true;
        armTimeout();
        buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() ?? '';
        for (const block of blocks) consume(block);
        if (done && buffer.trim()) consume(buffer);
        if (done) break;
      }
    } catch (err) {
      if (opts.signal?.aborted) return;
      this.online = false;
      const reason = timedOut
        ? `流式响应超时（${sawChunk ? `停滞 ${idleTimeoutMs}ms` : `首字节 ${STREAM_FIRST_CHUNK_TIMEOUT_MS}ms`}）：${method}`
        : String(err);
      onEvent({ type: 'error', error: reason });
    } finally {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', forwardAbort);
    }
  }
}

export const rpc = new RpcClient();