<script setup lang="ts">
/**
 * 供应商配置面板：全字段可自定义。
 * 数据来自 llm.* RPC，桌面版由操作系统管理密钥。
 */
import { nextTick, onMounted, ref, watch } from 'vue';
import { ChevronDown, Cloud, HardDrive, Copy, Pencil, Trash2, Search } from '@lucide/vue';
import { useLlm } from '../../stores/llm';
import ModelSetup from './ModelSetup.vue';
import { desktop } from '../../lib/desktop';
import type { LlmProtocol, ProviderModel, ProviderPreset } from '../../lib/llm-types';

const ALL_PROTOCOLS: Array<{ value: LlmProtocol; label: string }> = [
  { value: 'openai-chat', label: 'Chat Completions (/chat/completions)' },
  { value: 'openai-responses', label: 'Responses (/responses)' },
  { value: 'anthropic-messages', label: 'Anthropic Messages (/messages)' },
  { value: 'gemini-generate', label: 'Gemini GenerateContent' },
];

const llm = useLlm();
const setup = ref(false);
const root = ref<HTMLElement>()
const modelQuery = ref('')
const expandedId = ref<string | null>(null);
const busy = ref(false);
watch(expandedId, async (id) => {
  modelQuery.value = ''
  if (!id) return
  await nextTick()
  const card = root.value?.querySelector<HTMLElement>('.pcp-card.open')
  const list = card?.closest<HTMLElement>('.cs-settings-options')
  if (!list || !card) return
  const offset = card.getBoundingClientRect().top - list.getBoundingClientRect().top
  if (offset < 0 || offset > list.clientHeight * 0.25) list.scrollTop += offset - 10
})

const note = ref('');
const showKey = ref(false);
const probeNote = ref('');
const newModelId = ref('');
const editingModelId = ref<string | null>(null);
const apiKeyInput = ref('');
watch(editingModelId, async (id) => {
  if (!id) return
  await nextTick()
  root.value?.querySelector<HTMLElement>('.pcp-model-editor')?.scrollIntoView?.({ block: 'nearest' })
})
const renameDraft = ref('');
const showAddPicker = ref(false);
const form = ref({
  baseUrl: '',
  protocol: 'openai-chat' as LlmProtocol,
  defaultModel: '',
  timeoutMs: '',
  contextWindow: '',
  defaultMaxTokens: '',
  maxRetries: '',
  apiKeyEnv: '',
  requiresKey: true,
});
const modelForm = ref({ contextWindow: '', maxTokens: '', input: '', name: '' });

function allProtocolOptions(): Array<{ value: LlmProtocol; label: string }> {
  return ALL_PROTOCOLS;
}

function hasKey(preset: ProviderPreset): boolean {
  return preset.apiKeySet === true;
}

function formatCtx(n?: number): string {
  if (n === undefined || !Number.isFinite(n) || n <= 0) return '';
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (n >= 1000) {
    const k = n / 1000;
    return Number.isInteger(k) ? `${k}K` : `${k.toFixed(1).replace(/\.0$/, '')}K`;
  }
  return String(n);
}

function detailOf(preset: ProviderPreset, modelId: string): ProviderModel | undefined {
  return preset.modelDetails?.find((m) => m.id === modelId);
}

function badges(preset: ProviderPreset, modelId: string): string[] {
  const detail = detailOf(preset, modelId);
  const out: string[] = [];
  const ctx = formatCtx(detail?.contextWindow ?? preset.contextWindow);
  if (ctx) out.push(ctx);
  const input = detail?.input ?? preset.defaultInput;
  if (input?.some((t) => t === 'image' || t === 'vision')) out.push('视觉');
  return out;
}

function isEnabled(preset: ProviderPreset, modelId: string): boolean {
  if (!preset.enabledModels?.length) return true;
  return preset.enabledModels.includes(modelId);
}

function num(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function loadForm(preset: ProviderPreset): void {
  renameDraft.value = preset.name;
  form.value = {
    baseUrl: preset.baseUrl,
    protocol: preset.protocol,
    defaultModel: preset.defaultModel,
    timeoutMs: preset.timeoutMs === undefined ? '' : String(preset.timeoutMs),
    contextWindow: preset.contextWindow === undefined ? '' : String(preset.contextWindow),
    defaultMaxTokens: preset.defaultMaxTokens === undefined ? '' : String(preset.defaultMaxTokens),
    maxRetries: preset.retryPolicy?.maxRetries === undefined ? '' : String(preset.retryPolicy.maxRetries),
    apiKeyEnv: preset.apiKeyEnv ?? '',
    requiresKey: preset.requiresKey,
  };
  newModelId.value = '';
  editingModelId.value = null;
  showKey.value = false;
  apiKeyInput.value = '';
  note.value = '';
  probeNote.value = '';
}

function toggleExpand(preset: ProviderPreset): void {
  if (expandedId.value === preset.id) {
    expandedId.value = null;
    return;
  }
  expandedId.value = preset.id;
  loadForm(preset);
}

function loadModelEditor(preset: ProviderPreset, modelId: string): void {
  editingModelId.value = modelId;
  const detail = detailOf(preset, modelId);
  modelForm.value = {
    contextWindow: detail?.contextWindow === undefined ? '' : String(detail.contextWindow),
    maxTokens: detail?.maxTokens === undefined ? '' : String(detail.maxTokens),
    input: (detail?.input ?? []).join(','),
    name: detail?.name ?? '',
  };
}

function payloadFromForm(preset: ProviderPreset, overrides: Partial<{
  name: string;
  baseUrl: string;
  protocol: LlmProtocol;
  defaultModel: string;
  models: string[];
  modelDetails: ProviderModel[];
  enabledModels: string[];
}> = {}): Record<string, unknown> {
  const modelDetails = (overrides.modelDetails ?? preset.modelDetails ?? []).map((m) => ({ ...m }));
  return {
    id: preset.id,
    name: overrides.name ?? (renameDraft.value.trim() || preset.name),
    kind: preset.kind,
    protocol: overrides.protocol ?? form.value.protocol ?? preset.protocol,
    baseUrl: (overrides.baseUrl ?? form.value.baseUrl).trim() || preset.baseUrl,
    defaultModel: (overrides.defaultModel ?? form.value.defaultModel).trim() || preset.defaultModel,
    models: overrides.models ?? [...preset.models],
    ...(modelDetails.length ? { modelDetails } : {}),
    ...(((overrides.enabledModels ?? preset.enabledModels) || []).length
      ? { enabledModels: overrides.enabledModels ?? preset.enabledModels }
      : {}),
    ...(form.value.apiKeyEnv.trim() ? { apiKeyEnv: form.value.apiKeyEnv.trim() } : {}),
    requiresKey: form.value.requiresKey,
    ...(num(form.value.timeoutMs) === undefined ? {} : { timeoutMs: num(form.value.timeoutMs) }),
    ...(num(form.value.contextWindow) === undefined ? {} : { contextWindow: num(form.value.contextWindow) }),
    ...(num(form.value.defaultMaxTokens) === undefined ? {} : { defaultMaxTokens: num(form.value.defaultMaxTokens) }),
    ...(num(form.value.maxRetries) === undefined
      ? {}
      : { retryPolicy: { mode: preset.retryPolicy?.mode ?? 'safe', maxRetries: num(form.value.maxRetries) } }),
  };
}

async function save(preset: ProviderPreset, overrides?: Parameters<typeof payloadFromForm>[1]): Promise<void> {
  busy.value = true;
  note.value = '保存中…';
  try {
    const ok = await llm.upsertProvider(payloadFromForm(preset, overrides));
    note.value = ok ? '已保存' : (llm.error || '保存失败');
    if (ok) await llm.load();
  } finally {
    busy.value = false;
  }
}

async function applyKey(preset: ProviderPreset): Promise<void> {
  const key = apiKeyInput.value.trim();
  if (!key) {
    note.value = '请先粘贴 API Key';
    return;
  }
  busy.value = true;
  note.value = '写入密钥…';
  try {
    const ok = await llm.select(preset.id, form.value.defaultModel || preset.defaultModel, key, form.value.protocol);
    if (!ok) {
      note.value = llm.error || '密钥写入失败';
      return;
    }
    apiKeyInput.value = '';
    note.value = '密钥已写入，正在拉取远程模型列表…';
    await importModels(preset, true);
    note.value = probeNote.value || '密钥已写入，模型列表已导入';
    await llm.load();
  } finally {
    busy.value = false;
  }
}

async function runProbe(preset: ProviderPreset): Promise<void> {
  busy.value = true;
  probeNote.value = '测试中…';
  try {
    const result = await llm.testProvider(preset.id);
    probeNote.value = result.error
      ? `失败${result.status ? ` · HTTP ${result.status}` : ''}：${result.error}`
      : `连接成功 · HTTP ${result.status ?? '—'} · ${result.latencyMs} ms · ${result.modelCount ?? 0} 个模型`;
  } finally {
    busy.value = false;
  }
}

async function importModels(preset: ProviderPreset, silent = false): Promise<void> {
  busy.value = true;
  if (!silent) probeNote.value = '拉取模型…';
  try {
    const result = await llm.providerModels(preset.id);
    if (result.error && !result.models.length) {
      probeNote.value = `导入失败：${result.error}`;
      return;
    }
    const merged = [...preset.models];
    const details = [...(preset.modelDetails ?? [])];
    for (const id of result.models) {
      if (!merged.includes(id)) merged.push(id);
      if (!details.some((m) => m.id === id)) details.push({ id });
    }
    const enabled = preset.enabledModels?.length ? [...preset.enabledModels] : [...preset.models];
    for (const id of merged) {
      if (!enabled.includes(id) && result.models.includes(id)) enabled.push(id);
    }
    const defaultModel = merged.includes(form.value.defaultModel || preset.defaultModel)
      ? (form.value.defaultModel || preset.defaultModel)
      : (merged[0] || preset.defaultModel);
    form.value.defaultModel = defaultModel;
    await save(preset, { models: merged, modelDetails: details, enabledModels: enabled, defaultModel });
    probeNote.value = `已导入 · 现有 ${merged.length} 个模型`;
  } finally {
    busy.value = false;
  }
}

async function openAddPicker(): Promise<void> {
  showAddPicker.value = !showAddPicker.value;
  if (showAddPicker.value) await llm.load();
}

async function installPreset(preset: ProviderPreset): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  note.value = `正在安装 ${preset.name}…`;
  try {
    const ok = await llm.installProvider(preset.id);
    if (!ok) {
      note.value = llm.error || '安装失败';
      return;
    }
    await llm.load();
    showAddPicker.value = false;
    const installed = llm.providers.find((p) => p.id === preset.id);
    if (installed) {
      expandedId.value = installed.id;
      loadForm(installed);
    }
    note.value = `已加入 ${preset.name}（${preset.baseUrl}），粘贴 API Key 后将自动拉取模型列表`;
  } finally {
    busy.value = false;
  }
}

async function removeProvider(preset: ProviderPreset): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  note.value = '删除中…';
  try {
    const ok = await llm.removeProvider(preset.id);
    note.value = ok ? `已删除 ${preset.name}` : (llm.error || '删除失败');
    if (ok && expandedId.value === preset.id) expandedId.value = null;
  } finally {
    busy.value = false;
  }
}

async function addModel(preset: ProviderPreset): Promise<void> {
  const id = newModelId.value.trim();
  if (!id) {
    note.value = '请输入模型 id';
    return;
  }
  if (preset.models.includes(id)) {
    note.value = '模型已存在';
    return;
  }
  const models = [...preset.models, id];
  const details = [...(preset.modelDetails ?? []), { id }];
  if (!preset.enabledModels?.length) {
    await save(preset, { models, modelDetails: details });
  } else {
    await save(preset, { models, modelDetails: details, enabledModels: [...preset.enabledModels, id] });
  }
  newModelId.value = '';
}

async function removeModel(preset: ProviderPreset, modelId: string): Promise<void> {
  const models = preset.models.filter((id) => id !== modelId);
  const details = (preset.modelDetails ?? []).filter((m) => m.id !== modelId);
  const enabled = (preset.enabledModels ?? []).filter((id) => id !== modelId);
  const defaultModel = form.value.defaultModel === modelId || preset.defaultModel === modelId
    ? (models[0] ?? '')
    : form.value.defaultModel || preset.defaultModel;
  form.value.defaultModel = defaultModel;
  if (preset.enabledModels?.length) await save(preset, { models, modelDetails: details, enabledModels: enabled, defaultModel });
  else await save(preset, { models, modelDetails: details, defaultModel });
}

async function toggleModel(preset: ProviderPreset, modelId: string): Promise<void> {
  const currently = isEnabled(preset, modelId);
  let enabled: string[];
  if (!preset.enabledModels?.length) {
    // 缺省全启用 → 关闭某一个
    enabled = preset.models.filter((id) => id !== modelId);
  } else if (currently) {
    enabled = preset.enabledModels.filter((id) => id !== modelId);
  } else {
    enabled = [...preset.enabledModels, modelId];
  }
  await save(preset, { enabledModels: enabled });
  if (currently && llm.status?.model === modelId) {
    const next = enabled.find((id) => id !== modelId) ?? form.value.defaultModel;
    if (next) await llm.select(preset.id, next);
  } else if (!currently) {
    await llm.select(preset.id, modelId);
  }
}

async function pickModel(preset: ProviderPreset, modelId: string): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  try {
    await llm.select(preset.id, modelId);
  } finally {
    busy.value = false;
  }
}

async function saveModelDetail(preset: ProviderPreset): Promise<void> {
  const modelId = editingModelId.value;
  if (!modelId) return;
  const details = [...(preset.modelDetails ?? [])];
  const idx = details.findIndex((m) => m.id === modelId);
  const next: ProviderModel = {
    id: modelId,
    ...(modelForm.value.name.trim() ? { name: modelForm.value.name.trim() } : {}),
    ...(num(modelForm.value.contextWindow) === undefined ? {} : { contextWindow: num(modelForm.value.contextWindow) }),
    ...(num(modelForm.value.maxTokens) === undefined ? {} : { maxTokens: num(modelForm.value.maxTokens) }),
    ...(modelForm.value.input.trim()
      ? { input: modelForm.value.input.split(',').map((s) => s.trim()).filter(Boolean) }
      : {}),
  };
  if (idx >= 0) details[idx] = { ...details[idx], ...next };
  else details.push(next);
  await save(preset, { modelDetails: details });
  editingModelId.value = null;
}

async function copyModel(modelId: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(modelId);
    note.value = `已复制 ${modelId}`;
  } catch {
    note.value = modelId;
  }
}

async function createProvider(): Promise<void> {
  await openAddPicker();
}

async function activate(preset: ProviderPreset): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  try {
    await llm.select(preset.id, form.value.defaultModel || preset.defaultModel, undefined, form.value.protocol);
  } finally {
    busy.value = false;
  }
}

onMounted(() => {
  if (!llm.loaded) void llm.load();
  else void llm.refresh();
});
</script>

<template>
  <div ref="root" class="pcp-root">
    <ModelSetup v-if="setup" @close="setup = false" />
    <div class="pcp-toolbar">
      <span class="pcp-count">{{ llm.providers.length }} 个供应商</span>
      <button v-if="desktop" type="button" class="pcp-btn ghost" @click="setup = true">快速配置</button>
      <button class="pcp-btn primary" type="button" :disabled="busy" @click="createProvider">+ 新增供应商</button>
    </div>

    <div v-if="showAddPicker" class="pcp-picker">
      <div class="pcp-picker-head">
        <span class="pcp-label">选择要新增的供应商（已预置 Base URL）</span>
        <button class="pcp-btn ghost" type="button" @click="showAddPicker = false">收起</button>
      </div>
      <div v-if="!llm.availablePresets.length" class="pcp-note">没有可新增的预设，全部已安装</div>
      <div class="pcp-picker-grid">
        <button
          v-for="preset in llm.availablePresets"
          :key="preset.id"
          class="pcp-preset-card"
          type="button"
          :disabled="busy"
          @click="installPreset(preset)"
        >
          <strong>{{ preset.name }}</strong>
          <small class="mono">{{ preset.baseUrl }}</small>
          <small>{{ preset.protocol }} · {{ preset.defaultModel }}</small>
        </button>
      </div>
    </div>

    <div v-if="!llm.loaded" class="pcp-note" role="status">读取供应商…</div>
    <div v-else-if="llm.error && !llm.providers.length" class="pcp-note" role="alert">{{ llm.error }}</div>
    <div v-else-if="!llm.providers.length" class="pcp-note">暂无已安装供应商，点击「新增供应商」从预设中选择</div>

    <div
      v-for="preset in llm.providers"
      :key="preset.id"
      class="pcp-card"
      :class="{ open: expandedId === preset.id, active: preset.id === llm.selected }"
    >
      <button class="pcp-card-head" type="button" :aria-expanded="expandedId === preset.id" @click="toggleExpand(preset)">
        <span class="pcp-service-icon"><component :is="preset.kind === 'local' ? HardDrive : Cloud" :size="17" /></span>
        <div class="pcp-card-title">
          <strong>{{ preset.name }}</strong>
          <small>{{ preset.id }} · {{ ALL_PROTOCOLS.find(p => p.value === (expandedId === preset.id ? form.protocol : preset.protocol))?.label || preset.protocol }}</small>
        </div>
        <span class="pcp-card-state">
          <span v-if="preset.id === llm.selected" class="pcp-pill active">使用中</span>
          <span v-if="preset.requiresKey && !hasKey(preset)" class="pcp-pill warn">无密钥</span>
          <span v-else-if="preset.requiresKey && hasKey(preset)" class="pcp-pill ok">已配置</span>
          <span class="pcp-pill">{{ preset.kind === 'local' ? '本地' : '远程' }}</span>
        </span>
        <ChevronDown class="pcp-chevron" :size="16" />
      </button>

      <div v-if="expandedId === preset.id" class="pcp-body">
        <div class="pcp-section-title">连接配置</div>
        <label class="pcp-field">
          <span class="pcp-label">供应商名称</span>
          <div class="pcp-row">
            <input v-model="renameDraft" class="pcp-input" type="text" :disabled="busy" />
            <button class="pcp-btn" type="button" :disabled="busy" @click="save(preset)">保存名称</button>
          </div>
        </label>

        <label class="pcp-field">
          <span class="pcp-label">Base URL</span>
          <div class="pcp-row">
            <input v-model="form.baseUrl" class="pcp-input mono" type="url" spellcheck="false" :disabled="busy" />
            <button class="pcp-btn" type="button" :disabled="busy" @click="save(preset)">保存</button>
          </div>
        </label>

        <label class="pcp-field">
          <span class="pcp-label">API 格式</span>
          <select v-model="form.protocol" class="pcp-select" :disabled="busy" @change="save(preset)">
            <option v-for="opt in allProtocolOptions()" :key="opt.value" :value="opt.value">
              {{ opt.label }}
            </option>
          </select>
        </label>

        <div class="pcp-field">
          <div class="pcp-label-row">
            <span class="pcp-label">API Key</span>
            <span class="pcp-hint">{{ form.apiKeyEnv || '免密钥变量' }}{{ hasKey(preset) ? ' · 已写入运行时' : '' }}</span>
          </div>
          <div class="pcp-row">
            <input
              v-model="apiKeyInput"
              class="pcp-input mono"
              :type="showKey ? 'text' : 'password'"
              autocomplete="off"
              :placeholder="preset.requiresKey ? '粘贴 API Key' : '可选'"
              :disabled="busy"
            />
            <button class="pcp-btn ghost" type="button" @click="showKey = !showKey">{{ showKey ? '隐藏' : '显示' }}</button>
            <button class="pcp-btn primary" type="button" :disabled="busy || !apiKeyInput.trim()" @click="applyKey(preset)">写入并拉取模型</button>
          </div>
        </div>

        <label class="pcp-field">
          <span class="pcp-label">密钥环境变量名</span>
          <div class="pcp-row">
            <input v-model="form.apiKeyEnv" class="pcp-input mono" type="text" :disabled="busy" placeholder="例如 BAIYZJ_API_KEY" />
            <button class="pcp-btn" type="button" :disabled="busy" @click="save(preset)">保存</button>
          </div>
        </label>

        <div class="pcp-grid">
          <label class="pcp-field">
            <span class="pcp-label">默认模型</span>
            <input v-model="form.defaultModel" class="pcp-input mono" type="text" :disabled="busy" @change="save(preset)" />
          </label>
          <label class="pcp-field">
            <span class="pcp-label">超时 (ms)</span>
            <input v-model="form.timeoutMs" class="pcp-input mono" type="number" min="0" :disabled="busy" @change="save(preset)" />
          </label>
          <label class="pcp-field">
            <span class="pcp-label">上下文窗口</span>
            <input v-model="form.contextWindow" class="pcp-input mono" type="number" min="0" :disabled="busy" @change="save(preset)" />
          </label>
          <label class="pcp-field">
            <span class="pcp-label">最大输出</span>
            <input v-model="form.defaultMaxTokens" class="pcp-input mono" type="number" min="0" :disabled="busy" @change="save(preset)" />
          </label>
          <label class="pcp-field">
            <span class="pcp-label">重试次数</span>
            <input v-model="form.maxRetries" class="pcp-input mono" type="number" min="0" :disabled="busy" @change="save(preset)" />
          </label>
          <label class="pcp-field pcp-check">
            <input v-model="form.requiresKey" type="checkbox" :disabled="busy" @change="save(preset)" />
            <span class="pcp-label">需要 API Key</span>
          </label>
        </div>

        <div class="pcp-field">
          <div class="pcp-label-row">
            <span class="pcp-section-title">模型列表 · {{ preset.models.length }}</span>
            <div class="pcp-row">
              <button class="pcp-btn" type="button" :disabled="busy" @click="runProbe(preset)">连接测试</button>
              <button class="pcp-btn" type="button" :disabled="busy" @click="importModels(preset)">自动导入模型</button>
              <button class="pcp-btn primary" type="button" :disabled="busy" @click="activate(preset)">设为当前供应商</button>
            </div>
          </div>
          <div class="pcp-row">
            <input v-model="newModelId" class="pcp-input mono" type="text" placeholder="新模型 id" :disabled="busy" @keyup.enter="addModel(preset)" />
            <button class="pcp-btn" type="button" :disabled="busy" @click="addModel(preset)">+ 添加模型</button>
          </div>
          <div v-if="probeNote" class="pcp-note inline">{{ probeNote }}</div>

          <label v-if="preset.models.length > 6" class="pcp-filter"><Search :size="14"/>
            <input v-model="modelQuery" aria-label="筛选模型" type="search" placeholder="筛选模型名称" />
          </label>
          <div class="pcp-models">
            <div
              v-for="model in preset.models.filter(m => m.toLowerCase().includes(modelQuery.trim().toLowerCase()))"
              :key="model"
              class="pcp-model"
              :class="{ active: preset.id === llm.selected && llm.status?.model === model, off: !isEnabled(preset, model) }"
            >
              <button class="pcp-model-name" type="button" :disabled="busy" @click="pickModel(preset, model)">
                {{ model }}
                <span v-for="badge in badges(preset, model)" :key="badge" class="pcp-badge">{{ badge }}</span>
              </button>
              <div class="pcp-model-actions">
                <button class="pcp-icon" type="button" title="复制 id" @click="copyModel(model)"><Copy :size="14"/></button>
                <button class="pcp-icon" type="button" title="编辑参数" @click="loadModelEditor(preset, model)"><Pencil :size="14"/></button>
                <button class="pcp-icon" type="button" title="删除模型" :disabled="busy" @click="removeModel(preset, model)"><Trash2 :size="14"/></button>
                <button
                  class="pcp-switch"
                  :class="{ on: isEnabled(preset, model) }"
                  type="button"
                  :aria-pressed="isEnabled(preset, model)"
                  :aria-label="isEnabled(preset, model) ? '停用模型' : '启用模型'"
                  :disabled="busy"
                  @click="toggleModel(preset, model)"
                />
              </div>
            </div>
            <div v-if="modelQuery && !preset.models.some(m => m.toLowerCase().includes(modelQuery.trim().toLowerCase()))" class="pcp-note inline">没有匹配的模型</div>
            <div v-else-if="!preset.models.length" class="pcp-note inline">暂无模型，可「自动导入模型」或手动添加</div>
          </div>
        </div>

        <div v-if="editingModelId" class="pcp-model-editor">
          <div class="pcp-label">编辑模型：{{ editingModelId }}</div>
          <div class="pcp-grid">
            <label class="pcp-field">
              <span class="pcp-label">显示名</span>
              <input v-model="modelForm.name" class="pcp-input" type="text" :disabled="busy" />
            </label>
            <label class="pcp-field">
              <span class="pcp-label">上下文</span>
              <input v-model="modelForm.contextWindow" class="pcp-input mono" type="number" min="0" :disabled="busy" />
            </label>
            <label class="pcp-field">
              <span class="pcp-label">最大输出</span>
              <input v-model="modelForm.maxTokens" class="pcp-input mono" type="number" min="0" :disabled="busy" />
            </label>
            <label class="pcp-field">
              <span class="pcp-label">模态 (逗号分隔)</span>
              <input v-model="modelForm.input" class="pcp-input mono" type="text" placeholder="text,image" :disabled="busy" />
            </label>
          </div>
          <div class="pcp-row">
            <button class="pcp-btn primary" type="button" :disabled="busy" @click="saveModelDetail(preset)">保存模型参数</button>
            <button class="pcp-btn" type="button" @click="editingModelId = null">取消</button>
          </div>
        </div>

        <div v-if="llm.status && preset.id === llm.selected" class="pcp-meta">
          <div><span>当前模型</span><strong>{{ llm.status.model }}</strong></div>
          <div><span>协议</span><strong>{{ ALL_PROTOCOLS.find(p => p.value === llm.status?.protocol)?.label || llm.status.protocol }}</strong></div>
          <div><span>上下文</span><strong>{{ formatCtx(llm.status.contextWindow) || '—' }}</strong></div>
          <div><span>最大输出</span><strong>{{ llm.status.maxTokens ?? '—' }}</strong></div>
        </div>

        <div v-if="note" class="pcp-note inline" role="status">{{ note }}</div>
        <div class="pcp-end">
          <button class="pcp-btn danger" type="button" :disabled="busy" @click="removeProvider(preset)">删除此供应商</button>
          <button class="pcp-btn ghost" type="button" @click="toggleExpand(preset)">收起配置</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pcp-root { display: grid; gap: 10px; min-width: 0; font-family: var(--font-sans, inherit); }
.pcp-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.pcp-count { color: var(--color-ink-3); font-size: 12px; }
.pcp-card { border: 1px solid var(--color-stroke-1); border-radius: 12px; background: var(--color-surface-1); overflow: hidden; }
.pcp-card.open { border-color: var(--color-accent); }
.pcp-card-head { display: flex; width: 100%; align-items: center; justify-content: space-between; gap: 10px; padding: 12px 14px; border: 0; background: transparent; color: var(--color-ink-1); text-align: left; cursor: pointer; }
.pcp-card-title { display: grid; gap: 2px; min-width: 0; }
.pcp-card-title strong { font-size: 14px; font-weight: 650; }
.pcp-card-title small { color: var(--color-ink-3); font-family: var(--font-mono); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pcp-card-state { display: flex; flex: none; gap: 6px; }
.pcp-pill { padding: 2px 8px; border-radius: 999px; background: var(--color-surface-2); color: var(--color-ink-3); font-size: 11px; }
.pcp-pill.active { background: color-mix(in srgb, var(--color-accent) 15%, var(--color-surface-2)); color: var(--color-accent); }
.pcp-pill.warn { background: color-mix(in srgb, var(--color-warn, #d97706) 18%, var(--color-surface-2)); color: var(--color-warn, #d97706); }
.pcp-pill.ok { background: color-mix(in srgb, var(--color-ok, #059669) 16%, var(--color-surface-2)); color: var(--color-ok, #059669); }
.pcp-picker { display: grid; gap: 8px; padding: 10px; border: 1px solid var(--color-accent); border-radius: 12px; background: var(--color-surface-0); }
.pcp-picker-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.pcp-picker-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 8px; }
.pcp-preset-card { display: grid; gap: 4px; padding: 10px 12px; border: 1px solid var(--color-stroke-1); border-radius: 10px; background: var(--color-surface-1); color: var(--color-ink-1); text-align: left; cursor: pointer; }
.pcp-preset-card:hover:not(:disabled) { border-color: var(--color-accent); }
.pcp-preset-card strong { font-size: 13px; font-weight: 650; }
.pcp-preset-card small { color: var(--color-ink-3); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pcp-preset-card small.mono { font-family: var(--font-mono); }
.pcp-btn.danger { border-color: color-mix(in srgb, var(--color-danger, #dc2626) 40%, var(--color-stroke-1)); color: var(--color-danger, #dc2626); }
.pcp-btn.danger:hover:not(:disabled) { border-color: var(--color-danger, #dc2626); background: color-mix(in srgb, var(--color-danger, #dc2626) 8%, var(--color-surface-1)); }
.pcp-body { display: grid; gap: 12px; padding: 0 12px 14px; border-top: 1px solid var(--color-stroke-1); background: var(--color-surface-0); }
.pcp-field { display: grid; gap: 6px; min-width: 0; }
.pcp-label-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.pcp-label { color: var(--color-ink-3); font-size: 12px; }
.pcp-hint { color: var(--color-ink-4); font-family: var(--font-mono); font-size: 11px; }
.pcp-row { display: flex; min-width: 0; flex-wrap: wrap; align-items: center; gap: 8px; }
.pcp-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; }
.pcp-input,
.pcp-select { min-width: 0; flex: 1; height: 34px; padding: 0 10px; border: 1px solid var(--color-stroke-1); border-radius: 8px; background: var(--color-surface-1); color: var(--color-ink-1); font-size: 12px; }
.pcp-input.mono { font-family: var(--font-mono); }
.pcp-input:focus,
.pcp-select:focus { border-color: var(--color-accent); outline: none; box-shadow: 0 0 0 2px var(--color-accent); }
.pcp-select { appearance: auto; }
.pcp-btn { height: 32px; padding: 0 10px; border: 1px solid var(--color-stroke-1); border-radius: 8px; background: var(--color-surface-1); color: var(--color-ink-1); font-size: 12px; white-space: nowrap; cursor: pointer; }
.pcp-btn:hover:not(:disabled) { border-color: var(--color-accent); color: var(--color-accent); }
.pcp-btn.primary { border-color: var(--color-accent); background: var(--color-accent); color: var(--color-on-accent); }
.pcp-btn.ghost { background: transparent; }
.pcp-btn:disabled { cursor: not-allowed; opacity: .55; }
.pcp-check { display: flex; flex-direction: row; align-items: center; gap: 8px; align-self: end; height: 34px; }
.pcp-models { display: grid; gap: 6px; margin-top: 4px; max-height: 320px; overflow: auto; }
.pcp-model { display: flex; align-items: center; gap: 8px; min-height: 38px; padding: 0 8px 0 10px; border: 1px solid var(--color-stroke-1); border-radius: 8px; background: var(--color-surface-1); }
.pcp-model.active { border-color: var(--color-accent); background: color-mix(in srgb, var(--color-accent) 8%, var(--color-surface-1)); }
.pcp-model.off { opacity: .55; }
.pcp-model-name { display: flex; min-width: 0; flex: 1; flex-wrap: wrap; align-items: center; gap: 6px; border: 0; background: transparent; color: var(--color-ink-1); font-family: var(--font-mono); font-size: 12px; text-align: left; cursor: pointer; }
.pcp-badge { padding: 1px 6px; border-radius: 999px; background: var(--color-surface-2); color: var(--color-ink-3); font-family: var(--font-sans); font-size: 10px; }
.pcp-model-actions { display: flex; flex: none; align-items: center; gap: 4px; }
.pcp-icon { width: 28px; height: 28px; border: 0; border-radius: 6px; background: transparent; color: var(--color-ink-3); font-size: 14px; cursor: pointer; }
.pcp-icon:hover:not(:disabled) { background: var(--color-surface-2); color: var(--color-ink-1); }
.pcp-icon:disabled { opacity: .45; cursor: wait; }
.pcp-switch { position: relative; width: 30px; height: 18px; border: 0; border-radius: 999px; background: var(--color-stroke-2); cursor: pointer; }
.pcp-switch::after { position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: #fff; content: ''; transition: transform .15s ease; }
.pcp-switch.on { background: var(--color-accent); }
.pcp-switch.on::after { transform: translateX(12px); }
.pcp-switch:disabled { opacity: .55; cursor: wait; }
.pcp-model-editor { display: grid; gap: 8px; padding: 10px; border: 1px dashed var(--color-stroke-2); border-radius: 10px; background: var(--color-surface-2); }
.pcp-meta { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 10px; padding: 8px 10px; border: 1px dashed var(--color-stroke-1); border-radius: 8px; }
.pcp-meta > div { display: flex; min-width: 0; justify-content: space-between; gap: 8px; font-size: 11px; }
.pcp-meta span { color: var(--color-ink-4); }
.pcp-meta strong { min-width: 0; overflow: hidden; font-family: var(--font-mono); font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
.pcp-note { padding: 8px 4px; color: var(--color-ink-3); font-size: 12px; }
.pcp-note.inline { padding: 4px 0; color: var(--color-ink-4); font-size: 11px; }
.pcp-root { container-type:inline-size; grid-template-columns:minmax(0,1fr); }
.pcp-toolbar { flex-wrap:wrap; gap:8px; margin-bottom:3px; }
.pcp-count { margin-right:auto; white-space:nowrap; font-size:13px; }
.pcp-card { min-width:0; background:var(--color-surface-0); border-radius:14px; }
.pcp-card.open { border-color:var(--color-accent-line); }
.pcp-card-head { min-width:0; padding:15px; gap:12px; }
.pcp-card-head:hover { background:var(--color-surface-2); }
.pcp-card-title { flex:1; grid-template-columns:minmax(0,1fr); gap:4px; }
.pcp-card-title strong,.pcp-preset-card strong { overflow-wrap:anywhere; }
.pcp-card-title small { font-size:11px; white-space:normal; overflow-wrap:anywhere; }
.pcp-service-icon { display:grid; place-items:center; height:34px; width:34px; flex:none; border:1px solid var(--color-stroke-1); border-radius:10px; background:var(--color-surface-2); color:var(--color-ink-2); }
.active .pcp-service-icon { color:var(--color-accent-ink); border-color:var(--color-accent-line); background:var(--color-accent-soft); }
.pcp-chevron { flex:none; color:var(--color-ink-3); transition:transform .18s; }
.open .pcp-chevron { transform:rotate(180deg); }
.pcp-body,.pcp-field,.pcp-picker,.pcp-models,.pcp-model-editor { min-width:0; grid-template-columns:minmax(0,1fr); }
.pcp-body { background:var(--color-surface-1-solid); gap:14px; padding:16px; }
.pcp-section-title { color:var(--color-ink-1); font-size:13px; font-weight:600; }
.pcp-label { color:var(--color-ink-2); }
.pcp-input,.pcp-select { display:block; max-width:100%; background:var(--color-surface-0); font-size:13px; height:37px; }
.pcp-field > :is(.pcp-input,.pcp-select) { width:100%; }
.pcp-row>.pcp-input { flex:1 1 140px; }
.pcp-row { row-gap:7px; }
.pcp-hint,.pcp-note,.pcp-model-name { overflow-wrap:anywhere; }
.pcp-filter { display:flex; align-items:center; gap:8px; border:1px solid var(--color-stroke-2); border-radius:9px; padding:7px 10px; color:var(--color-ink-3); }
.pcp-filter input { outline:0; font-size:13px; flex:1; min-width:0; color:var(--color-ink-1); }
.pcp-filter:focus-within { border-color:var(--color-accent); }
.pcp-models { max-height:min(310px,42dvh); }
.pcp-model { min-width:0; padding:7px 8px 7px 10px; }
.pcp-icon { display:grid; place-items:center; }
.pcp-end { display:flex; justify-content:space-between; padding-top:12px; border-top:1px solid var(--color-stroke-1); }
.pcp-meta strong { white-space:normal; text-align:right; overflow-wrap:anywhere; }
.pcp-meta span { flex:none; }
@container(max-width:500px) {
  .pcp-row>.pcp-input[autocomplete="off"] { flex-basis:100%; }
  .pcp-card-head { display:grid; grid-template-columns:auto minmax(0,1fr) auto; gap:7px 10px; padding:12px; }
  .pcp-card-state { grid-column:2 / -1; flex-wrap:wrap; }
  .pcp-chevron { grid-column:3; grid-row:1; }
  .pcp-body { padding:12px; }
  .pcp-meta { grid-template-columns:minmax(0,1fr); }
  .pcp-grid { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .pcp-model { flex-wrap:wrap; }
  .pcp-model-name { flex-basis:100%; }
  .pcp-model-actions { margin-left:auto; }
  .pcp-preset-card { min-width:0; }
  .pcp-preset-card small { white-space:normal; overflow-wrap:anywhere; }
  .pcp-picker-grid { grid-template-columns:minmax(0,1fr); }
}
@container(max-width:334px) {
  .pcp-btn { padding-inline:8px; }
  .pcp-toolbar { gap:6px; }
  .pcp-service-icon { display:none; }
  .pcp-card-head { grid-template-columns:minmax(0,1fr) auto; }
  .pcp-chevron { grid-column:2; }
  .pcp-card-state { grid-column:1 / -1; }
}
</style>
