<script setup lang="ts">
withDefaults(defineProps<{
  kind?: 'loading' | 'empty' | 'error';
  title: string;
  description?: string;
}>(), { kind: 'empty' });
</script>

<template>
  <div
    class="panel-state"
    :class="`panel-state--${kind}`"
    :role="kind === 'error' ? 'alert' : 'status'"
    aria-live="polite"
    aria-atomic="true"
    :aria-busy="kind === 'loading' || undefined"
  >
    <div v-if="kind === 'loading'" class="panel-state-skeleton" aria-hidden="true"><i></i><i></i><i></i></div>
    <span v-else class="panel-state-mark" aria-hidden="true">{{ kind === 'error' ? '!' : '—' }}</span>
    <strong>{{ title }}</strong>
    <p v-if="description">{{ description }}</p>
    <slot />
  </div>
</template>

<style scoped>
.panel-state { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; min-height: 160px; padding: 28px 18px; text-align: center; color: var(--color-ink-2); }
.panel-state strong { font-size: 14px; color: var(--color-ink-1); }
.panel-state p { max-width: 52ch; margin: 0; font-size: 12px; line-height: 1.7; color: var(--color-ink-3); overflow-wrap: anywhere; }
.panel-state-mark { display: grid; place-items: center; width: 34px; height: 34px; border: 1px solid var(--color-stroke-2); border-radius: 9px; color: var(--color-ink-3); font-size: 18px; }
.panel-state--error .panel-state-mark { color: var(--color-danger); border-color: currentColor; }
.panel-state-skeleton { display: grid; width: min(260px, 100%); gap: 7px; margin-bottom: 8px; }
.panel-state-skeleton i { height: 9px; background: var(--color-surface-3); border-radius: 4px; }
.panel-state-skeleton i:nth-child(2) { width: 84%; }.panel-state-skeleton i:nth-child(3) { width: 60%; }
</style>
