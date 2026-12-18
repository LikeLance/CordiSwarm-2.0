/**
 * LLM 多供应商 Pinia store（与后端 providers 模块一一对应）。
 *
 * - RPC 走既有 lib/rpc.ts：llm.providers / llm.status / llm.select / llm.chat
 *   + ollama.status / ollama.start / ollama.stop
 *   + llm.provider.test / llm.provider.models / llm.provider.upsert / llm.provider.remove；
 * - 服务不可达时保持空状态，页面展示真实连接错误；
 * - 供应商选择由后端持久化（runtime/store/llm-config.json），API Key 不落盘。
 */
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { rpc } from '../lib/rpc';
import type {
  ChatMessage,
  ChatResult,
  ChatStreamEvent,
  LlmProvidersPayload,
  LlmStatus,
  OllamaStatus,
  ProviderPreset,
  ThinkingEffort,
} from '../lib/llm-types';

export const useLlm = defineStore('llm', () => {
  const loaded = ref(false);
  const providers = ref<ProviderPreset[]>([]);
  const availablePresets = ref<ProviderPreset[]>([]);
  const selected = ref('deepseek');
  const status = ref<LlmStatus | null>(null);
  const error = ref('');
  const busyOllama = ref(false);

  const current = computed(() => providers.value.find((p) => p.id === selected.value) ?? null);
  const ollama = computed(() => status.value?.ollama ?? null);

  async function load(): Promise<void> {
    const [p, s] = await Promise.all([
      rpc.call('llm.providers'),
      rpc.call('llm.status'),
    ]);
    if (p.ok && p.result) {
      const payload = p.result as LlmProvidersPayload;
      providers.value = payload.providers ?? [];
      availablePresets.value = payload.availablePresets ?? [];
      selected.value = payload.selected;
    } else {
      providers.value = [];
      availablePresets.value = [];
      selected.value = '';
      error.value = p.error ?? 'LLM 供应商服务不可用';
    }
    if (s.ok && s.result) {
      status.value = s.result as LlmStatus;
      error.value = '';
    } else {
      status.value = null;
      error.value = s.error ?? 'LLM 状态服务不可用';
    }
    loaded.value = true;
  }

  async function refresh(): Promise<void> {
    const s = await rpc.call('llm.status');
    if (s.ok && s.result) {
      status.value = s.result as LlmStatus;
      error.value = '';
    } else {
      status.value = null;
      error.value = s.error ?? 'LLM 状态服务不可用';
    }
  }

  /** 切换供应商；失败时 error 中给出原因 */
  async function select(provider: string, model?: string, apiKey?: string, protocol?: string, thinkingEffort?: ThinkingEffort): Promise<boolean> {
    const r = await rpc.call('llm.select', {
      provider,
      ...(model ? { model } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(protocol ? { protocol } : {}),
      ...(thinkingEffort ? { thinkingEffort } : {}),
    });
    if (r.ok && r.result) {
      selected.value = provider;
      status.value = r.result as LlmStatus;
      error.value = '';
      return true;
    }
    error.value = r.error ?? '切换供应商失败';
    return false;
  }

  /** 调用当前供应商对话（真实 LLM），失败时 error 可读 */
  async function chat(messages: ChatMessage[]): Promise<ChatResult> {
    const r = await rpc.call('llm.chat', { messages });
    if (r.ok && r.result) return r.result as ChatResult;
    return {
      ok: false,
      content: '',
      provider: selected.value,
      providerName: status.value?.providerName ?? '—',
      model: status.value?.model ?? '—',
      latencyMs: 0,
      error: r.error ?? 'LLM 服务不可用',
    };
  }

  async function setThinkingEffort(effort: ThinkingEffort): Promise<boolean> {
    if (!selected.value || !status.value) return false;
    return select(selected.value, status.value?.model, undefined, status.value?.protocol, effort);
  }

  async function streamChat(messages: ChatMessage[], onEvent: (event: ChatStreamEvent) => void): Promise<void> {
    await rpc.stream('llm.chat.stream', { messages }, onEvent);
  }

  async function startOllama(): Promise<boolean> {
    busyOllama.value = true;
    const r = await rpc.call('ollama.start');
    busyOllama.value = false;
    if (r.ok && r.result && status.value) {
      status.value = { ...status.value, ollama: r.result as OllamaStatus };
      error.value = '';
      return true;
    }
    error.value = r.error ?? 'Ollama 启动失败';
    return false;
  }

  async function stopOllama(): Promise<boolean> {
    busyOllama.value = true;
    const r = await rpc.call('ollama.stop');
    busyOllama.value = false;
    if (r.ok && r.result && status.value) {
      status.value = { ...status.value, ollama: r.result as OllamaStatus };
      error.value = '';
      return true;
    }
    error.value = r.error ?? 'Ollama 停止失败';
    return false;
  }

  /** 探测供应商 /models：真实连接测试。 */
  async function testProvider(id: string): Promise<{ ok: boolean; status?: number; latencyMs: number; modelCount?: number; error?: string }> {
    const r = await rpc.call('llm.provider.test', { id });
    if (r.ok && r.result) return r.result as { ok: boolean; status?: number; latencyMs: number; modelCount?: number; error?: string };
    return { ok: false, latencyMs: 0, error: r.error ?? '连接测试失败' };
  }

  /** 拉取供应商真实模型列表。 */
  async function providerModels(id: string): Promise<{ models: string[]; error?: string }> {
    const r = await rpc.call('llm.provider.models', { id });
    if (r.ok && r.result) return r.result as { models: string[]; error?: string };
    return { models: [], error: r.error ?? '模型列表获取失败' };
  }

  /** 新增/更新自定义供应商（Runtime 持久化）。 */
  async function upsertProvider(input: Record<string, unknown>): Promise<boolean> {
    const r = await rpc.call('llm.provider.upsert', input);
    if (r.ok && r.result) {
      const payload = r.result as { providers?: ProviderPreset[]; availablePresets?: ProviderPreset[] };
      providers.value = payload.providers ?? providers.value;
      if (payload.availablePresets) availablePresets.value = payload.availablePresets;
      error.value = '';
      return true;
    }
    error.value = r.error ?? '保存供应商失败';
    return false;
  }

  /** 从预设目录安装供应商（预置 Base URL / 协议 / 默认模型）。 */
  async function installProvider(id: string): Promise<boolean> {
    const r = await rpc.call('llm.provider.install', { id });
    if (r.ok && r.result) {
      const payload = r.result as { providers?: ProviderPreset[]; availablePresets?: ProviderPreset[] };
      providers.value = payload.providers ?? [];
      availablePresets.value = payload.availablePresets ?? [];
      error.value = '';
      return true;
    }
    error.value = r.error ?? '安装供应商预设失败';
    return false;
  }

  /** 删除自定义供应商。 */
  async function removeProvider(id: string): Promise<boolean> {
    const r = await rpc.call('llm.provider.remove', { id });
    if (r.ok && r.result) {
      const payload = r.result as { providers?: ProviderPreset[]; availablePresets?: ProviderPreset[] };
      providers.value = payload.providers ?? [];
      if (payload.availablePresets) availablePresets.value = payload.availablePresets;
      error.value = '';
      return true;
    }
    error.value = r.error ?? '删除供应商失败';
    return false;
  }

  return {
    loaded,
    providers,
    availablePresets,
    selected,
    status,
    error,
    busyOllama,
    current,
    ollama,
    load,
    refresh,
    select,
    setThinkingEffort,
    chat,
    streamChat,
    startOllama,
    stopOllama,
    testProvider,
    providerModels,
    upsertProvider,
    installProvider,
    removeProvider,
  };
});
