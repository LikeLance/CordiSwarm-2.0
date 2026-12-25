<script setup lang="ts">
/**
 * 模型与思考强度：chip 展开后是三栏选择器（供应商 | 模型 | 思考强度）。
 *
 * 三栏各自独立滚动，避免单个超长列表把屏幕撑满；左栏只切换浏览的供应商，
 * 中栏选中模型时才真正切换运行时的供应商与模型。
 *
 * 只显示 Runtime 返回的真实供应商与模型；未连接时显示未连接状态。
 */
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { Check, Search, ChevronDown, Server, Cpu, SlidersHorizontal } from '@lucide/vue'
import { useLlm } from '../../stores/llm'
import type { ProviderPreset, ThinkingEffort } from '../../lib/llm-types'
import { effortOptionsForModel, modelsForProvider } from '../../lib/model-options'
import PopoverMenu from './PopoverMenu.vue'
import { APP_ICONS, ICON_STROKE_WIDTH } from '../../lib/icons'

withDefaults(defineProps<{ compact?: boolean }>(), { compact: false })

const llm = useLlm()
const updating = ref(false)

const query = ref('')
const selectionError = ref('')
const PANEL_WIDTH = 684

const EFFORT_ORDER: ThinkingEffort[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const EFFORT_LABELS: Record<string, string> = { off: '关闭', minimal: '炼气（低）', low: '炼气（低）', medium: '筑基（中）', high: '金丹（高）', xhigh: '元婴（极高）', max: '元婴（极高）' }

const thinkingEffort = computed<ThinkingEffort>(() => llm.status?.thinkingEffort ?? 'off')
const effortShort = computed(() => (thinkingEffort.value === 'off' ? '' : EFFORT_LABELS[thinkingEffort.value] ?? ''))
const modelName = computed(() => llm.status?.model ?? llm.current?.defaultModel ?? '')
const providerName = computed(() => llm.status?.providerName ?? llm.selected ?? '')
const chipTitle = computed(() => [providerName.value, modelName.value, effortShort.value && `思考强度：${effortShort.value}`].filter(Boolean).join(' · '))

/** 左栏：真实供应商；点击只切换中栏浏览目标。 */
const providers = computed<ProviderPreset[]>(() => llm.providers)
const activeProviderId = ref(llm.selected)
watch(() => llm.selected, (value) => { activeProviderId.value = value })
const activeProvider = computed<ProviderPreset | null>(() => providers.value.find((provider) => provider.id === activeProviderId.value) ?? null)

/** 中栏：当前浏览供应商的模型；ollama 使用本地服务的实时列表。 */
const models = computed<string[]>(() => (activeProvider.value ? modelsForProvider(activeProvider.value, llm.ollama?.models ?? []) : []))
const activeModelId = computed(() => activeProviderId.value === llm.selected ? modelName.value : activeProvider.value?.defaultModel ?? '')
const activeModel = computed(() => activeProvider.value?.modelDetails?.find((model) => model.id === activeModelId.value))

/** 模型公开参数（上下文窗口 / 最大输出），来自 Runtime 真实回包。 */
function modelMeta(id: string): string {
  const detail = activeProvider.value?.modelDetails?.find((model) => model.id === id)
  if (!detail) return ''
  return [detail.contextWindow ? `ctx ${detail.contextWindow}` : '', detail.maxTokens ? `out ${detail.maxTokens}` : ''].filter(Boolean).join(' · ')
}

/** 右栏：所选模型声明的档位优先，未声明时回落到规范档位。 */
const effortTier = (value: ThinkingEffort): string => {
  if (value === 'off') return 'off'
  if (value === 'minimal' || value === 'low') return 'low'
  if (value === 'medium') return 'medium'
  if (value === 'high') return 'high'
  return 'xhigh'
}
const EFFORT_TIER_LABELS: Record<string, string> = {
  off: '关闭', low: '炼气（低）', medium: '筑基（中）', high: '金丹（高）', xhigh: '元婴（极高）',
}
const EFFORT_TIER_ORDER = ['xhigh', 'high', 'medium', 'low', 'off']
const efforts = computed(() => {
  const byTier = new Map<string, ThinkingEffort>()
  for (const option of effortOptionsForModel(activeModel.value, activeProvider.value ?? undefined, EFFORT_LABELS, EFFORT_ORDER)) {
    const tier = effortTier(option.value)
    const previous = byTier.get(tier)
    if (!previous || EFFORT_ORDER.indexOf(option.value) > EFFORT_ORDER.indexOf(previous)) byTier.set(tier, option.value)
  }
  return [...byTier]
    .sort(([left], [right]) => EFFORT_TIER_ORDER.indexOf(left) - EFFORT_TIER_ORDER.indexOf(right))
    .map(([tier, value]) => ({ tier, value, label: EFFORT_TIER_LABELS[tier] }))
})

const filtered = computed(() => {
  const needle = query.value.trim().toLowerCase()
  return needle ? models.value.filter(id => id.toLowerCase().includes(needle)) : models.value
})

async function select(model: string, effort: ThinkingEffort, close: () => void) {
  if (updating.value || !activeProvider.value || !model) return
  updating.value = true
  selectionError.value = ''
  try {
    if (await llm.select(activeProvider.value.id, model, undefined, undefined, effort)) close()
    else selectionError.value = llm.error || '模型切换失败，请重试'
  } catch {
    selectionError.value = llm.error || '模型切换失败，请检查连接后重试'
  } finally {
    updating.value = false
  }
}

const picker = ref<HTMLElement>()
function revealCurrent() {
  activeProviderId.value = llm.selected
  query.value = selectionError.value = ''
  void nextTick(() => requestAnimationFrame(() => {
    // 仅移动各列自己的滚动条，避免触发外层工作台或锚点跳动。
    for (const list of picker.value?.querySelectorAll<HTMLElement>('.llm-col-body') ?? []) {
      const item = list.querySelector<HTMLElement>('[aria-current="true"]')
      if (item) list.scrollTop = item.offsetTop - (list.clientHeight - item.offsetHeight) / 2
    }
  }))
}
watch(activeProviderId, () => { query.value = selectionError.value = '' })
watch([activeProviderId, query], () => {
  const body = picker.value?.querySelector('.llm-col-models .llm-col-body')
  if (body) body.scrollTop = 0
})

onMounted(() => {
  if (!llm.loaded) void llm.load()
})
</script>

<template>
  <div class="llm-controls" :class="{ compact }">
    <PopoverMenu v-if="llm.status && llm.providers.length" label="选择大语言模型" align="right" :title="chipTitle" :panel-width="PANEL_WIDTH" @open="revealCurrent">
      <template #trigger>
        <span class="llm-chip-model">{{ modelName }}</span>
        <span v-if="effortShort" class="llm-chip-effort">{{ effortShort }}</span>
        <component :is="APP_ICONS.chevronDown" :size="12" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
      </template>

      <template #default="{ close }">
        <div ref="picker" class="llm-picker" @click.stop>
          <section class="llm-col llm-providers">
            <div class="llm-col-head"><Server :size="14" />供应商<span>{{ providers.length }}</span></div>
            <select v-model="activeProviderId" aria-label="切换供应商" :disabled="updating">
              <option v-for="p in providers" :key="p.id" :value="p.id">{{ p.name }}</option>
            </select>
            <div class="llm-col-body">
              <button v-for="p in providers" :key="p.id" type="button" class="llm-item"
                :disabled="updating" :aria-current="p.id === activeProviderId ? 'true' : undefined"
                @click="activeProviderId = p.id">
                <strong>{{ p.name }}</strong>
                <small>{{ p.kind === 'local' ? '本地' : '远程' }} · {{ modelsForProvider(p, llm.ollama?.models ?? []).length }} 个模型</small>
                <ChevronDown v-if="p.id === activeProviderId" :size="14" class="indicator arrow" />
              </button>
            </div>
          </section>
          <section class="llm-col llm-col-models">
            <div class="llm-col-head"><Cpu :size="14" />模型<span>{{ models.length }}</span></div>
            <label v-if="models.length > 6" class="llm-search">
              <Search :size="14" />
              <input v-model="query" type="search" placeholder="搜索模型" aria-label="搜索模型"
                @keydown.enter.prevent="!$event.isComposing && filtered.length === 1 && select(filtered[0]!, thinkingEffort, close)">
            </label>
            <div class="llm-col-body">
              <button v-for="model in filtered" :key="model" type="button" class="llm-item" :title="model"
                :disabled="updating" :aria-current="model === activeModelId ? 'true' : undefined"
                @click="select(model, thinkingEffort, close)">
                <strong>{{ model }}</strong>
                <small v-if="modelMeta(model)">{{ modelMeta(model) }}</small>
                <Check v-if="model === activeModelId" class="indicator" :size="15" />
              </button>
              <p v-if="!filtered.length" role="status">{{ query ? '没有匹配的模型' : '暂无可选模型，请检查供应商设置' }}</p>
            </div>
          </section>
          <section class="llm-col llm-efforts">
            <div class="llm-col-head"><SlidersHorizontal :size="14"/>思考强度</div>
            <div class="llm-col-body">
              <button v-for="effort in efforts" :key="effort.tier" type="button" class="llm-item"
                :disabled="updating || !models.length" :aria-current="effort.tier === effortTier(thinkingEffort) ? 'true' : undefined"
                @click="select(activeModelId, effort.value, close)">
                <strong>{{ effort.label }}</strong>
                <Check v-if="effort.tier === effortTier(thinkingEffort)" class="indicator" :size="15" />
              </button>
            </div>
          </section>
        </div>
        <p v-if="selectionError" role="alert" class="llm-error">{{ selectionError }}</p>
      </template>
    </PopoverMenu>
    <span v-else class="llm-unavailable">{{ llm.loaded ? 'LLM 未连接' : '连接 LLM…' }}</span>
  </div>
</template>

<style scoped>
.llm-controls { display:flex; min-width:0; align-items:center; }
.llm-controls :deep(.cs-menu-trigger) { max-width:220px; gap:5px; }
.llm-chip-effort { flex:none; color:var(--color-ink-3); }
.llm-unavailable { color:var(--color-ink-3); font-size:12px; }
.llm-picker { display:grid; grid-template-columns:minmax(0, 1.4fr) minmax(0,2.35fr) minmax(118px, .85fr); }
.llm-col { display:flex; min-width:0; flex-direction:column; max-height:min(394px, var(--menu-height, 100dvh) - 20px); padding:0 8px; border-right:1px solid var(--color-stroke-1); }
.llm-col:first-child { padding-left:0; }
.llm-col:last-child { padding-right:0; border-right:0; }
.llm-col-head { display:flex; align-items:center; gap:7px; flex:none; padding:9px; color:var(--color-ink-3); font:500 12px/18px var(--font-sans); }
.llm-col-head span { margin-left:auto; border-radius:6px; padding:1px 6px; font:11px/16px var(--font-mono); background:var(--color-surface-2); }
.llm-col-body { position:relative; min-height:0; overflow-y:auto; overscroll-behavior:contain; scroll-padding:5px; }
.llm-item { position:relative; display:flex; flex-direction:column; justify-content:center; align-items:flex-start; width:100%; min-height:38px; padding:8px 10px; gap:3px; margin-bottom:2px; border:0; border-radius:9px; color:var(--color-ink-1); text-align:left; cursor:pointer; }
.llm-item:hover { background:var(--color-surface-2); }
.llm-item[aria-current=true] { background:var(--color-accent-soft); color:var(--color-accent-ink); padding-right:29px; }
.llm-item strong { max-width:100%; overflow-wrap:anywhere; font:500 13px/1.5 var(--font-sans); }
.llm-item small,.llm-col-body p { color:var(--color-ink-3); font-size:11.5px; line-height:1.45; }
.llm-col-body p,.llm-error { padding:10px; }
.llm-error { font-size:12px; color:var(--color-danger); }
.indicator { position:absolute; top:50%; right:9px; transform:translateY(-50%); }
.indicator.arrow { transform:translateY(-50%) rotate(-90deg); }
.llm-item:disabled { opacity:.55; }
.llm-search,.llm-providers select { flex:none; border:1px solid var(--color-stroke-2); border-radius:9px; color:var(--color-ink-2); background:var(--color-surface-0); font-size:13px; }
.llm-search { display:flex; align-items:center; gap:7px; margin:0 0 6px; padding:6px 9px; }
.llm-search input { min-width:0; flex:1; outline:none; }
.llm-search:focus-within { border-color:var(--color-accent); }
.llm-providers select { display:none; }
@media(max-width:640px) {
  .llm-picker { display:flex; flex-direction:column; gap:6px; padding:3px; }
  .llm-col { padding:0; border:none; max-height:none; }
  .llm-providers,.llm-efforts { flex-direction:row; align-items:center; gap:4px; }
  .llm-providers select { display:block; min-width:0; flex:1; padding:8px; }
  .llm-providers .llm-col-body,.llm-providers .llm-col-head span { display:none; }
  .llm-col-models .llm-col-body { max-height:clamp(115px, var(--menu-height, 100dvh) - 204px, 300px); }
  .llm-col-models { border-block:1px solid var(--color-stroke-1); padding-bottom:4px; }
  .llm-efforts .llm-col-body { display:flex; flex:1; flex-wrap:wrap; gap:3px; }
  .llm-efforts .llm-item { width:auto; min-height:32px; flex-direction:row; gap:6px; align-items:center; }
  .llm-efforts .llm-item[aria-current=true] { padding-right:10px; }
  .llm-efforts .indicator { position:static; transform:none; }
}
</style>
