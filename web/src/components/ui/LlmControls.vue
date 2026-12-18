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
import { useLlm } from '../../stores/llm'
import type { ProviderPreset, ThinkingEffort } from '../../lib/llm-types'
import { effortOptionsForModel, modelsForProvider } from '../../lib/model-options'
import PopoverMenu from './PopoverMenu.vue'
import { APP_ICONS, ICON_STROKE_WIDTH } from '../../lib/icons'

withDefaults(defineProps<{ compact?: boolean }>(), { compact: false })

const llm = useLlm()
const updating = ref(false)

/** 三栏面板宽度：左 210 / 中弹性 / 右 140，窄屏由浮层按视口夹取。 */
const PANEL_WIDTH = 720

const EFFORT_ORDER: ThinkingEffort[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const EFFORT_LABELS: Record<string, string> = { off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '极限' }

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
const efforts = computed(() => effortOptionsForModel(activeModel.value, activeProvider.value ?? undefined, EFFORT_LABELS, EFFORT_ORDER))

async function chooseModel(model: string): Promise<void> {
  if (!activeProvider.value) return
  updating.value = true
  try {
    await llm.select(activeProvider.value.id, model, undefined, undefined, thinkingEffort.value)
  } catch {
    // RPC 网络异常由 store 保留错误状态，选择器只负责恢复交互状态。
  } finally {
    updating.value = false
  }
}

async function chooseEffort(value: ThinkingEffort): Promise<void> {
  updating.value = true
  try {
    if (!activeProvider.value) return
    await llm.select(activeProvider.value.id, activeModelId.value || activeProvider.value.defaultModel, undefined, undefined, value)
  } catch {
    // RPC 网络异常由 store 保留错误状态，选择器只负责恢复交互状态。
  } finally {
    updating.value = false
  }
}

/** 展开面板时把当前供应商、模型与档位滚入视野，长列表里也能立刻看到当前位置。 */
const picker = ref<HTMLElement | null>(null)

async function revealCurrent(): Promise<void> {
  await nextTick()
  for (const body of picker.value?.querySelectorAll('.llm-col-body') ?? []) {
    body.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' })
  }
}

onMounted(() => {
  if (!llm.loaded) void llm.load()
})
</script>

<template>
  <div class="llm-controls" :class="{ compact }">
    <PopoverMenu v-if="llm.status && llm.providers.length" label="选择大语言模型" :title="chipTitle" :panel-width="PANEL_WIDTH" @open="revealCurrent">
      <template #trigger>
        <span class="llm-chip-model">{{ modelName }}</span>
        <span v-if="effortShort" class="llm-chip-effort">{{ effortShort }}</span>
        <component :is="APP_ICONS.chevronDown" :size="12" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
      </template>

      <div ref="picker" class="llm-picker">
        <section class="llm-col">
          <p class="llm-col-head">供应商<span>{{ providers.length }}</span></p>
          <div class="llm-col-body">
            <button
              v-for="provider in providers"
              :key="provider.id"
              class="llm-item"
              type="button"
              :disabled="updating"
              :aria-current="provider.id === activeProviderId ? 'true' : undefined"
              @click.stop="activeProviderId = provider.id"
            >
              <strong>{{ provider.name }}</strong>
              <small>{{ provider.kind === 'local' ? '本地' : '远程' }} · {{ provider.models.length || 1 }} 模型</small>
            </button>
          </div>
        </section>

        <section class="llm-col llm-col-models">
          <p class="llm-col-head">模型<span>{{ models.length }}</span></p>
          <div class="llm-col-body">
            <button
              v-for="model in models"
              :key="model"
              class="llm-item"
              type="button"
              :disabled="updating"
              :aria-current="model === activeModelId ? 'true' : undefined"
              @click="chooseModel(model)"
            >
              <strong>{{ model }}</strong>
              <small v-if="modelMeta(model)">{{ modelMeta(model) }}</small>
            </button>
          </div>
        </section>

        <section class="llm-col">
          <p class="llm-col-head">思考强度</p>
          <div class="llm-col-body">
            <button
              v-for="effort in efforts"
              :key="effort.value"
              class="llm-item"
              type="button"
              :disabled="updating"
              :aria-current="effort.value === thinkingEffort ? 'true' : undefined"
              @click="chooseEffort(effort.value)"
            >
              <strong>{{ effort.label }}</strong>
            </button>
          </div>
        </section>
      </div>
    </PopoverMenu>
    <span v-else class="llm-unavailable">{{ llm.loaded ? 'LLM 未连接' : '连接 LLM…' }}</span>
  </div>
</template>

<style scoped>
.llm-controls { display: inline-flex; min-width: 0; align-items: center; }
.llm-controls :deep(.cs-menu-trigger) { max-width: 220px; gap: 4px; }
.llm-chip-model { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.llm-chip-effort { flex: none; color: var(--color-ink-4); }
.llm-unavailable { color: var(--color-ink-4); font-size: 11px; }

/* 三栏：供应商固定宽、模型弹性、思考强度固定宽；每栏独立滚动。 */
.llm-picker { display: grid; grid-template-columns: minmax(0, 210px) minmax(0, 1fr) minmax(0, 140px); gap: 8px; }
.llm-col { display: flex; min-width: 0; flex-direction: column; padding-right: 8px; border-right: 1px solid var(--color-stroke-1); }
.llm-col:last-child { padding-right: 0; border-right: 0; }
.llm-col-head { display: flex; align-items: center; justify-content: space-between; margin: 0 0 4px; padding: 0 8px; color: var(--color-ink-4); font-size: 10px; letter-spacing: .04em; }
.llm-col-head span { color: var(--color-ink-4); }
.llm-col-body { display: flex; min-height: 0; flex-direction: column; gap: 1px; overflow-y: auto; overscroll-behavior: contain; max-height: 340px; }
.llm-item { display: flex; width: 100%; flex-direction: column; gap: 2px; padding: 6px 8px; border: 0; border-radius: 8px; background: transparent; color: var(--color-ink-1); cursor: pointer; text-align: left; }
.llm-item:hover { background: var(--color-surface-2); }
.llm-item[aria-current='true'] { background: var(--color-accent-soft); }
.llm-item strong { overflow: hidden; font-size: 12px; font-weight: 550; text-overflow: ellipsis; white-space: nowrap; }
.llm-item small { overflow: hidden; color: var(--color-ink-3); font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
.llm-item:disabled { cursor: wait; opacity: .55; }

/* 视口不足以横向容纳三栏时改为纵向堆叠，各区块仍各自滚动。 */
@media (max-width: 760px) {
  .llm-picker { grid-template-columns: minmax(0, 1fr); gap: 6px; }
  .llm-col { padding-right: 0; padding-bottom: 6px; border-right: 0; border-bottom: 1px solid var(--color-stroke-1); }
  .llm-col:last-child { padding-bottom: 0; border-bottom: 0; }
  .llm-col-body { max-height: 148px; }
}
</style>
