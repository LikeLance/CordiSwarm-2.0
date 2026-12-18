/** RPC 客户端超时与在线状态契约 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PING_TIMEOUT_MS,
  RpcClient,
  STREAM_FIRST_CHUNK_TIMEOUT_MS,
  STREAM_HEARTBEAT_MS,
  STREAM_IDLE_TIMEOUT_MS,
} from '../rpc';

/** 永不返回的 fetch：只有收到 abort 才 reject，用来模拟运行时无响应。 */
function hangingFetch(): void {
  vi.stubGlobal('fetch', (_url: unknown, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('RpcClient', () => {
  it('后端无响应时按 timeoutMs 中止并给出超时错误', async () => {
    vi.useFakeTimers();
    hangingFetch();
    const client = new RpcClient('/rpc');

    const pending = client.call('demo.slow', {}, { timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    const reply = await pending;

    expect(reply.ok).toBe(false);
    expect(reply.error).toContain('请求超时');
    expect(reply.error).toContain('demo.slow');
    expect(client.online).toBe(false);
  });

  it('ping 使用更短的探测超时', async () => {
    vi.useFakeTimers();
    hangingFetch();
    const client = new RpcClient('/rpc');

    const pending = client.ping();
    await vi.advanceTimersByTimeAsync(PING_TIMEOUT_MS);
    expect(await pending).toBe(false);
  });

  it('正常回包时返回结果并标记在线', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { status: 'ok' } }),
    }));
    const client = new RpcClient('/rpc');

    const reply = await client.call('runtime.status');

    expect(reply.ok).toBe(true);
    expect(reply.result).toEqual({ status: 'ok' });
    expect(client.online).toBe(true);
  });

  it('HTTP 错误如实回传状态并标记离线', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 503, json: async () => ({}) }));
    const client = new RpcClient('/rpc');

    const reply = await client.call('runtime.status');

    expect(reply.ok).toBe(false);
    expect(reply.error).toContain('HTTP 503');
    expect(client.online).toBe(false);
  });
});

/**
 * 可控的 SSE reader：push 一次推进一个数据块，未 push 时 read 挂起（模拟对端静默）；
 * 收到 abort（超时或调用方取消）时让挂起的 read reject，与真实 fetch 行为一致。
 */
function controllableStream(): {
  setSignal: (signal?: AbortSignal | null) => void;
  push: (chunk: string) => void;
  reader: { read: () => Promise<{ done: boolean; value?: Uint8Array }> };
} {
  let pending: { resolve: (r: { done: boolean; value?: Uint8Array }) => void; reject: (e: Error) => void } | null = null;
  let aborted: Error | null = null;
  const queue: Uint8Array[] = [];
  return {
    setSignal(signal?: AbortSignal | null) {
      signal?.addEventListener('abort', () => {
        aborted = new Error('aborted');
        if (pending) {
          pending.reject(aborted);
          pending = null;
        }
      });
    },
    push(chunk: string) {
      const value = new TextEncoder().encode(chunk);
      if (pending) {
        pending.resolve({ done: false, value });
        pending = null;
      } else {
        queue.push(value);
      }
    },
    reader: {
      read() {
        if (aborted) return Promise.reject(aborted);
        const queued = queue.shift();
        if (queued) return Promise.resolve({ done: false, value: queued });
        return new Promise((resolve, reject) => { pending = { resolve, reject }; });
      },
    },
  };
}

function stubStream(stream: ReturnType<typeof controllableStream>): void {
  vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
    stream.setSignal(init?.signal);
    return { ok: true, status: 200, body: { getReader: () => stream.reader } };
  });
}

describe('RpcClient.streamRaw 超时', () => {
  it('连接后迟迟没有首字节时按首字节超时报错', async () => {
    vi.useFakeTimers();
    hangingFetch();
    const client = new RpcClient('/rpc');
    const events: Record<string, unknown>[] = [];

    const pending = client.streamRaw('demo.stream', {}, (e) => events.push(e));
    await vi.advanceTimersByTimeAsync(STREAM_FIRST_CHUNK_TIMEOUT_MS);
    await pending;

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('error');
    expect(String(events[0].error)).toContain('首字节');
    expect(String(events[0].error)).toContain('demo.stream');
  });

  it('流中途静默超过停滞阈值时报错（服务端 15s 心跳不再到达）', async () => {
    vi.useFakeTimers();
    const stream = controllableStream();
    stubStream(stream);
    const client = new RpcClient('/rpc');
    const events: Record<string, unknown>[] = [];

    const pending = client.streamRaw('swarm.run.stream', {}, (e) => events.push(e));
    await vi.advanceTimersByTimeAsync(0);
    stream.push('data: {"type":"run.started"}\n\n');
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS);
    await pending;

    expect(events).toHaveLength(2);
    expect(String(events[1].error)).toContain('停滞');
  });

  it('心跳持续到达时不误判断连（长任务跑多久都不该被掐断）', async () => {
    vi.useFakeTimers();
    const stream = controllableStream();
    stubStream(stream);
    const client = new RpcClient('/rpc');
    const events: Record<string, unknown>[] = [];

    const pending = client.streamRaw('swarm.run.stream', {}, (e) => events.push(e));
    await vi.advanceTimersByTimeAsync(0);
    // 连续 5 分钟心跳：总时长远超停滞阈值，但每次都续期
    for (let i = 0; i < 20; i += 1) {
      await vi.advanceTimersByTimeAsync(STREAM_HEARTBEAT_MS);
      stream.push(': ping\n\n');
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(events).toEqual([]);
    expect(client.online).toBe(true);
    pending.catch(() => undefined);
  });

  it('调用方主动取消时静默结束，不产生 error 事件', async () => {
    const stream = controllableStream();
    stubStream(stream);
    const client = new RpcClient('/rpc');
    const events: Record<string, unknown>[] = [];
    const controller = new AbortController();

    const pending = client.streamRaw('demo.stream', {}, (e) => events.push(e), { signal: controller.signal });
    await Promise.resolve();
    controller.abort();
    stream.push('data: {"type":"ignored"}\n\n');
    await Promise.resolve();
    await pending;

    expect(events).toEqual([]);
  });
});
