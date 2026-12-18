<script setup lang="ts">
/**
 * 底部统计行：只呈现 Runtime 真实返回的会话用量。
 *
 * 左侧＝轮/步计数与输出速度，右侧＝累计 token 与缓存命中率。
 * stats 为 null、或某个字段为 0 时不呈现该数字，也不补默认值。
 */
import { computed } from 'vue'
import { APP_ICONS, ICON_SIZE, ICON_STROKE_WIDTH } from '../../lib/icons'
import type { SessionStatsView } from '../../stores/workspace'

const props = defineProps<{ stats?: SessionStatsView | null }>()

/** 千位以上按 K/M 收敛，与 DSH 的紧凑 token 显示同形。 */
function scaled(value: number): string {
  return value >= 100 ? String(Math.round(value)) : String(Math.round(value * 10) / 10)
}

function formatTokens(value: number): string {
  if (value < 1000) return String(value)
  if (value < 1_000_000) return scaled(value / 1000) + 'K'
  return scaled(value / 1_000_000) + 'M'
}

function formatSpeed(value: number): string {
  return value >= 100 ? String(Math.round(value)) : String(Math.round(value * 10) / 10)
}

/** 缓存命中率取整数百分比：部分命中只向下取整，绝不舍入成 100%。 */
function cacheHitPercent(rate: number): string {
  if (rate >= 1) return '100'
  const percent = Math.floor(rate * 100 + 1e-9)
  return String(Math.max(0, Math.min(99, percent)))
}

/** 轮/步计数：为 0 的项不显示。 */
const countsText = computed(() => {
  const value = props.stats
  if (!value) return ''
  const parts: string[] = []
  if (value.turns > 0) parts.push(value.turns + ' 轮')
  if (value.steps > 0) parts.push(value.steps + ' 步')
  return parts.join(' ')
})

const speedText = computed(() => {
  const value = props.stats
  return value && value.tokensPerSecond > 0 ? formatSpeed(value.tokensPerSecond) + ' tok/s' : ''
})

const totalText = computed(() => {
  const value = props.stats
  if (!value) return ''
  const total = value.promptTokens + value.completionTokens
  return total > 0 ? formatTokens(total) + ' tok' : ''
})

const cacheText = computed(() => {
  const value = props.stats
  return value && value.cacheHitRate > 0 ? '缓存命中 ' + cacheHitPercent(value.cacheHitRate) + '%' : ''
})

const hasTime = computed(() => countsText.value !== '' || speedText.value !== '')
const hasUsage = computed(() => totalText.value !== '' || cacheText.value !== '')
</script>

<template>
  <div v-if="hasTime || hasUsage" class="cs-stats">
    <span v-if="hasTime" class="cs-stats-pill">
      <component :is="APP_ICONS.timer" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
      <span v-if="countsText">{{ countsText }}</span>
      <template v-if="countsText && speedText"><span class="cs-stats-sep" aria-hidden="true">·</span></template>
      <span v-if="speedText">{{ speedText }}</span>
    </span>
    <span v-if="hasUsage" class="cs-stats-pill">
      <component :is="APP_ICONS.store" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
      <span v-if="totalText">{{ totalText }}</span>
      <template v-if="totalText && cacheText"><span class="cs-stats-sep" aria-hidden="true">·</span></template>
      <span v-if="cacheText">{{ cacheText }}</span>
    </span>
  </div>
</template>

<style scoped>
.cs-stats { display: flex; justify-content: center; gap: 12px; margin-top: 4px; font-size: 13px; line-height: 20px; }
.cs-stats-pill { display: inline-flex; min-width: 0; align-items: center; gap: 6px; padding: 1px 8px; border-radius: 24px; color: var(--color-ink-3); font-variant-numeric: tabular-nums; white-space: nowrap; }
.cs-stats-pill svg { width: 14px; height: 14px; flex: none; }
.cs-stats-sep { color: var(--color-stroke-3); }
@media (max-width: 720px) { .cs-stats { gap: 8px; flex-wrap: wrap; } }
</style>
