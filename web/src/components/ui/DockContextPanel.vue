<script setup lang="ts">
/**
 * 右栏「上下文」面板：复刻 DSH 的上下文预算视图。
 *
 * 数据来自 context.budget.snapshot（当前会话真实用量）：预算条按真实 percent 渲染，
 * estimated 为真时如实标注「估算」；分区按 tokens 降序，注入列表最多 20 条。
 * 「折叠历史」调用 context.budget.compress，成功后重取 snapshot 并显示真实降幅；
 * 空态、无会话与 RPC 失败都显示真实状态，不填充占位数据。
 */
import { computed, ref, watch } from 'vue'
import { usePlugins } from '../../stores/plugins'

const props = defineProps<{ paneId: string; sessionId: string | null }>()

const plugins = usePlugins()
const KEEP_LAST = 20
const MAX_INJECTIONS = 20

const pane = computed(() => plugins.panes.find((item) => item.id === props.paneId) ?? null)
const busy = computed(() => plugins.paneBusy[props.paneId] === true)
const error = computed(() => plugins.paneError[props.paneId] ?? '')
const sessionId = computed(() => props.sessionId)

/** 上下文用量分区（context.budget.snapshot 的 sections 项）。 */
interface BudgetSection { key: string; label: string; tokens: number; chars: number; count: number }
/** 上下文注入项（context.budget.snapshot 的 injections 项）。 */
interface BudgetInjection { id: string; sequence: number; name: string; form?: string; summary: string; chars: number }

/** 视图中用到的字段：只从真实回包里取，缺失即为零值。 */
interface BudgetView {
  windowTokens: number
  usedTokens: number
  percent: number
  estimated: boolean
  sections: BudgetSection[]
  injections: BudgetInjection[]
}

/** 数字字段：非有限数时返回 0。 */
function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** 文本字段：非字符串时返回空串。 */
function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 分区项：字段缺失的项丢弃，不做补值。 */
function sectionOf(value: unknown): BudgetSection | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  return {
    key: text(raw.key),
    label: text(raw.label) || text(raw.key),
    tokens: num(raw.tokens),
    chars: num(raw.chars),
    count: num(raw.count),
  }
}

/** 注入项：name 取 RPC 的 name，缺失时回落到 summary。 */
function injectionOf(value: unknown): BudgetInjection | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  return {
    id: text(raw.id),
    sequence: num(raw.sequence),
    name: text(raw.name) || text(raw.summary),
    ...(text(raw.form) ? { form: text(raw.form) } : {}),
    summary: text(raw.summary),
    chars: num(raw.chars),
  }
}

/** 把 context.budget.snapshot 回包读成视图字段：budget/usage 两种字段名都接受。 */
function readSnapshot(value: unknown): BudgetView | null {
  if (!value || typeof value !== 'object') return null
  const data = value as Record<string, unknown>
  const raw = data.budget ?? data.usage
  if (!raw || typeof raw !== 'object') return null
  const budget = raw as Record<string, unknown>
  return {
    windowTokens: num(budget.windowTokens),
    usedTokens: num(budget.usedTokens),
    percent: num(budget.percent),
    estimated: budget.estimated === true,
    sections: Array.isArray(data.sections)
      ? data.sections.flatMap((item) => { const one = sectionOf(item); return one ? [one] : [] })
      : [],
    injections: Array.isArray(data.injections)
      ? data.injections.flatMap((item) => { const one = injectionOf(item); return one ? [one] : [] })
      : [],
  }
}

const view = computed<BudgetView | null>(() => readSnapshot(plugins.paneRaw[props.paneId]))

/** 分区按 tokens 降序；tokens 相同保持 RPC 返回顺序。 */
/** 快照附带的真实指标（如消息数、重载次数）。 */
const snapshotMetrics = computed(() => {
  const data = plugins.paneData[props.paneId]
  if (!data) return []
  return data.metrics.filter((metric) => metric.label !== 'usedTokens' && metric.label !== 'windowTokens' && metric.label !== 'percent' && metric.label !== 'estimated')
})
const sections = computed(() => [...(view.value?.sections ?? [])].sort((a, b) => b.tokens - a.tokens))
const injections = computed(() => (view.value?.injections ?? []).slice(0, MAX_INJECTIONS))
/** 真实占用百分比：超预算时如实显示（如 109.5），条形与 aria 用 0–100 的钳位值。 */
const percent = computed(() => Math.max(0, view.value?.percent ?? 0))
const percentBar = computed(() => Math.min(100, percent.value))
const hasBudget = computed(() => (view.value?.usedTokens ?? 0) > 0 || (view.value?.windowTokens ?? 0) > 0)

/** 压缩结果：真实折叠条数、保留条数与省下的字符数。 */
const compressed = ref<{ foldedCount: number; keptCount: number; savedChars: number } | null>(null)
const compressBusy = ref(false)
const compressMessage = ref('')

/** 请求 snapshot：用面板自己的 source 与 params（$session 已在 store 内替换）。 */
async function loadSnapshot(): Promise<void> {
  const target = pane.value
  if (!target || !sessionId.value) return
  await plugins.loadPane(target, sessionId.value)
}

watch(() => [props.paneId, sessionId.value] as const, () => {
  compressed.value = null
  compressMessage.value = ''
  plugins.forgetPane(props.paneId)
  void loadSnapshot()
}, { immediate: true })

/** 折叠历史：折叠 keepLast 之前的消息，成功后重取 snapshot 显示真实降幅。 */
async function compress(): Promise<void> {
  const id = sessionId.value
  const target = pane.value
  if (!id || !target?.source || compressBusy.value) return
  compressBusy.value = true
  const reply = await plugins.compressContext(target.source, id, KEEP_LAST)
  compressBusy.value = false
  if (!reply.ok) {
    compressMessage.value = reply.error
    return
  }
  compressed.value = reply.result
  compressMessage.value = ''
  await loadSnapshot()
}

/** token 数与字符数的紧凑显示；真实值小于 1000 时原样显示。 */
function count(value: number): string {
  return value >= 1000 ? (value / 1000).toFixed(1) + 'k' : String(value)
}
</script>

<template>
  <section class="plugin-panel dock-context" aria-label="上下文">
    <p v-if="pane?.description" class="plugin-desc">{{ pane.description }}</p>

    <div v-if="!sessionId" class="plugin-empty">先选择会话</div>
    <div v-else-if="error" class="plugin-empty" role="alert">{{ error }}</div>
    <div v-else-if="busy && !view" class="plugin-empty">读取上下文…</div>

    <template v-else-if="view">
      <div class="dock-budget">
        <div class="dock-budget-head">
          <span>窗口占用</span>
          <strong>{{ percent.toFixed(1) }}%</strong>
        </div>
        <div class="dock-budget-track" role="progressbar" aria-label="上下文窗口占用" :aria-valuenow="percentBar" :aria-valuetext="percent.toFixed(1) + '%'" aria-valuemin="0" aria-valuemax="100">
          <span class="dock-budget-fill" :style="{ width: percentBar + '%' }" />
        </div>
        <div class="dock-budget-foot">
          <span class="dock-budget-tokens">{{ count(view.usedTokens) }} / {{ count(view.windowTokens) }}</span>
          <span v-for="metric in snapshotMetrics" :key="metric.label">{{ metric.label }} {{ metric.value }}</span>
          <span v-if="view.estimated" class="dock-budget-estimated" title="由 runtime 按字符估算的 token 数">估算</span>
        </div>
      </div>

      <div v-if="sections.length" class="dock-section">
        <span class="dock-section-label">分区</span>
        <div v-for="section in sections" :key="section.key || section.label" class="dock-row">
          <span class="dock-row-title">{{ section.label }}</span>
          <span class="dock-row-value">{{ count(section.tokens) }} tok · {{ count(section.chars) }} 字符 · {{ section.count }} 条</span>
        </div>
      </div>

      <div class="dock-section">
        <span class="dock-section-label">上下文注入 · {{ injections.length }}</span>
        <div v-for="item in injections" :key="item.id || String(item.sequence)" class="dock-row">
          <span class="dock-row-title">上下文注入 · {{ item.name }}</span>
          <span class="dock-row-value">{{ item.form ? item.form + ' · ' : '' }}{{ count(item.chars) }} 字符</span>
          <small class="dock-row-summary" :title="item.summary">{{ item.summary }}</small>
        </div>
        <div v-if="!injections.length" class="plugin-empty">暂无上下文注入</div>
      </div>

      <div v-if="!sections.length && !hasBudget" class="plugin-empty">该会话暂无可读的上下文用量</div>

      <div class="dock-actions">
        <button type="button" :disabled="compressBusy" @click="compress">{{ compressBusy ? '折叠中…' : '折叠历史' }}</button>
        <button type="button" :disabled="busy" @click="loadSnapshot">刷新</button>
      </div>
      <p v-if="compressed" class="dock-note">{{ compressed.foldedCount > 0 ? '已折叠 ' + compressed.foldedCount + ' 条消息，保留最近 ' + compressed.keptCount + ' 条，省下 ' + count(compressed.savedChars) + ' 字符' : '没有可折叠的历史消息，保留最近 ' + compressed.keptCount + ' 条' }}</p>
      <p v-if="compressMessage" class="dock-note is-error" role="alert">{{ compressMessage }}</p>
    </template>
  </section>
</template>

<style scoped>
.dock-context { display: flex; flex-direction: column; gap: 10px; }
.dock-budget { display: flex; flex-direction: column; gap: 5px; }
.dock-budget-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; color: var(--color-ink-3); font-size: 10px; }
.dock-budget-head strong { color: var(--color-ink-1); font-family: var(--font-mono); font-size: 13px; font-weight: 550; }
.dock-budget-track { height: 6px; overflow: hidden; border-radius: 3px; background: var(--color-surface-2); }
.dock-budget-fill { display: block; height: 100%; border-radius: 3px; background: var(--color-accent); transition: width 0.3s var(--ease-out); }
.dock-budget-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; color: var(--color-ink-4); font-size: 10px; }
.dock-budget-tokens { color: var(--color-ink-2); font-family: var(--font-mono); }
.dock-budget-estimated { padding: 1px 6px; border-radius: 8px; background: var(--color-surface-2); color: var(--color-ink-3); }
.dock-section { display: flex; flex-direction: column; gap: 3px; }
.dock-section-label { color: var(--color-ink-4); font-size: 9.5px; }
.dock-row { display: flex; min-width: 0; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 2px 8px; padding: 5px 7px; border-radius: 8px; background: var(--color-surface-2); }
.dock-row-title { min-width: 0; overflow: hidden; color: var(--color-ink-1); font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
.dock-row-value { flex: 0 0 auto; color: var(--color-ink-4); font-family: var(--font-mono); font-size: 9.5px; }
.dock-row-summary { flex: 1 1 100%; min-width: 0; overflow: hidden; color: var(--color-ink-3); font-size: 9.5px; text-overflow: ellipsis; white-space: nowrap; }
.dock-actions { display: flex; gap: 6px; }
.dock-actions button { height: 24px; padding: 0 10px; border: 1px solid var(--color-stroke-1); border-radius: 12px; background: transparent; color: var(--color-ink-2); cursor: pointer; font-family: var(--font-sans); font-size: 11px; }
.dock-actions button:hover:not(:disabled) { background: var(--color-surface-2); }
.dock-actions button:disabled { cursor: default; opacity: 0.55; }
.dock-note { margin: 0; color: var(--color-ink-3); font-size: 10px; line-height: 1.5; }
.dock-note.is-error { color: var(--color-ink-1); }
</style>
