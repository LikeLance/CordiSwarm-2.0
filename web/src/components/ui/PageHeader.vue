<script setup lang="ts">
import { APP_ICONS, ICON_SIZE, ICON_STROKE_WIDTH } from '../../lib/icons'

withDefaults(defineProps<{
  eyebrow?: string
  title: string
  subtitle?: string
}>(), {
  eyebrow: '',
  subtitle: '',
})

defineEmits<{ back: [] }>()
</script>

<template>
  <header class="cs-page-header">
    <button class="cs-page-back" type="button" @click="$emit('back')">
      <component :is="APP_ICONS.back" :size="ICON_SIZE.sm" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
      工作台
    </button>
    <div class="cs-page-heading">
      <span v-if="eyebrow" class="cs-page-eyebrow">{{ eyebrow }}</span>
      <strong><slot name="title-icon" /><span>{{ title }}</span></strong>
      <span v-if="subtitle" class="cs-page-subtitle">{{ subtitle }}</span>
    </div>
    <div class="cs-page-context"><slot name="context" /></div>
    <div class="cs-page-actions"><slot /></div>
  </header>
</template>

<style scoped>
.cs-page-header { display: flex; min-height: 52px; align-items: center; gap: 12px; padding: 8px 14px; border-bottom: 1px solid var(--color-stroke-1); background: var(--color-surface-1); }
.cs-page-back { display: inline-flex; align-items: center; gap: 6px; min-height: 30px; padding: 6px 10px; border: 1px solid var(--color-stroke-1); border-radius: 7px; background: var(--color-surface-1); color: var(--color-ink-2); cursor: pointer; font-family: var(--font-sans); font-size: 11px; }
.cs-page-back:hover { border-color: var(--color-accent); color: var(--color-accent); }
.cs-page-heading { display: flex; min-width: 0; flex-direction: column; gap: 2px; }
.cs-page-heading strong { display: inline-flex; align-items: center; gap: 6px; color: var(--color-ink-1); font-size: 16px; font-weight: 650; white-space: nowrap; }
.cs-page-heading strong :slotted(svg) { color: var(--color-accent); }
.cs-page-eyebrow { color: var(--color-ink-4); font-size: 9px; letter-spacing: .05em; text-transform: uppercase; }
.cs-page-subtitle { color: var(--color-ink-3); font-size: 10px; white-space: nowrap; }
.cs-page-context { min-width: 0; flex: 1; color: var(--color-ink-3); font-size: 11px; }
.cs-page-actions { display: flex; align-items: center; gap: 8px; }
@media (max-width: 720px) { .cs-page-header { align-items: flex-start; flex-wrap: wrap; }.cs-page-context { order: 4; width: 100%; flex: 0 0 100%; }.cs-page-actions { margin-left: auto; }.cs-page-subtitle { max-width: 180px; overflow: hidden; text-overflow: ellipsis; } }
</style>
