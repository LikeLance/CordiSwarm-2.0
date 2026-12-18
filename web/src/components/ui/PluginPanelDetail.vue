<script setup lang="ts">
/**
 * 插件面板明细：列表型摘要的条目列表。
 *
 * 条目来自面板 source 的真实返回值（plugins store 的 paneData.items）；
 * 最多渲染 50 条，点击任意条目展开该条的原始返回内容（最多 2000 字符）。
 */
import { computed, ref } from 'vue'
import type { PanelItems } from '../../stores/plugins'
import { APP_ICONS, ICON_SIZE, ICON_STROKE_WIDTH } from '../../lib/icons'

const props = defineProps<{ summary: PanelItems }>()

const MAX_ROWS = 50
const MAX_CHARS = 2000

const expanded = ref<number | null>(null)
const rows = computed(() => (props.summary.items ?? []).slice(0, MAX_ROWS))
const hidden = computed(() => Math.max(0, (props.summary.items?.length ?? 0) - MAX_ROWS))

function toggle(index: number): void {
  expanded.value = expanded.value === index ? null : index
}

/** 条目的原始返回值原样展示，超过 2000 字符截断。 */
function rawText(raw: unknown): string {
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2) ?? String(raw)
  return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}…` : text
}
</script>

<template>
  <div class="plugin-detail">
    <div class="plugin-detail-head">
      <span>{{ summary.label }}</span>
      <strong>{{ summary.value }}</strong>
    </div>
    <ul class="plugin-detail-list" :aria-label="`${summary.label} 条目`">
      <li v-for="(row, index) in rows" :key="index">
        <button
          class="plugin-detail-row"
          type="button"
          :aria-expanded="expanded === index"
          :title="row.title"
          @click="toggle(index)"
        >
          <span class="plugin-detail-copy">
            <strong>{{ row.title }}</strong>
            <small v-if="row.subtitle">{{ row.subtitle }}</small>
          </span>
          <component :is="APP_ICONS.chevronDown" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
        </button>
        <pre v-if="expanded === index" class="plugin-detail-json">{{ rawText(row.raw) }}</pre>
      </li>
    </ul>
    <div v-if="hidden > 0" class="plugin-detail-more">还有 {{ hidden }} 条</div>
    <div v-else-if="!rows.length" class="plugin-detail-more">暂无条目</div>
  </div>
</template>

<style scoped>
.plugin-detail { margin-bottom: 8px; }
.plugin-detail-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 4px; color: var(--color-ink-4); font-size: 9.5px; }
.plugin-detail-head strong { color: var(--color-ink-1); font-family: var(--font-mono); font-size: 11px; font-weight: 550; }
.plugin-detail-list { display: flex; margin: 0; padding: 0; flex-direction: column; gap: 2px; list-style: none; }
.plugin-detail-row { display: flex; width: 100%; align-items: center; gap: 6px; padding: 5px 6px; border: 0; border-radius: 8px; background: var(--color-surface-2); color: var(--color-ink-1); cursor: pointer; font-family: var(--font-sans); text-align: left; }
.plugin-detail-row:hover { background: var(--color-surface-3); }
.plugin-detail-copy { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 1px; }
.plugin-detail-copy strong { overflow: hidden; font-size: 11px; font-weight: 550; text-overflow: ellipsis; white-space: nowrap; }
.plugin-detail-copy small { overflow: hidden; color: var(--color-ink-4); font-size: 9.5px; text-overflow: ellipsis; white-space: nowrap; }
.plugin-detail-row svg { flex: 0 0 auto; color: var(--color-ink-4); transition: transform 0.15s var(--ease-out); }
.plugin-detail-row[aria-expanded="true"] svg { transform: rotate(180deg); }
.plugin-detail-json { max-height: 220px; margin: 2px 0 4px; padding: 6px 7px; overflow: auto; border-radius: 8px; background: var(--color-surface-0); color: var(--color-ink-2); font-family: var(--font-mono); font-size: 9.5px; line-height: 1.5; overflow-wrap: anywhere; white-space: pre-wrap; }
.plugin-detail-more { padding: 5px 2px 0; color: var(--color-ink-4); font-size: 10px; }
</style>
