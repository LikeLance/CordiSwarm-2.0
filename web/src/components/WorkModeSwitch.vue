<script setup lang="ts">
/**
 * 侧栏顶部模式切换：日常 / 科研。
 * 对话过程中可切换；仅切换模式，不自动清空当前会话。
 */
const props = defineProps<{
  mode: 'daily' | 'research'
  /** 会话进行中：切换时不重置会话。 */
  inConversation?: boolean
}>();
const emit = defineEmits<{
  (event: 'switch', mode: 'daily' | 'research'): void
}>();

const options = [
  { key: 'daily', label: '日常' },
  { key: 'research', label: '科研' },
] as const;

function choose(key: 'daily' | 'research'): void {
  if (key === props.mode) return;
  emit('switch', key);
}
</script>

<template>
  <div class="cs-mode-switch" role="group" aria-label="工作模式">
    <button
      v-for="option in options"
      :key="option.key"
      type="button"
      class="cs-mode-option"
      :class="{ active: props.mode === option.key }"
      :aria-pressed="props.mode === option.key"
      :title="props.inConversation ? '切换模式（不中断当前对话）' : '切换工作模式'"
      @click="choose(option.key)"
    >
      {{ option.label }}
    </button>
  </div>
</template>

<style scoped>
.cs-mode-switch {
  display: inline-flex;
  align-items: stretch;
  justify-content: center;
  margin: 0 12px 10px;
  overflow: hidden;
  border: 1px solid var(--color-stroke-1);
  border-radius: 999px;
  background: var(--color-surface-2);
}
.cs-mode-option {
  display: inline-flex;
  min-width: 56px;
  height: 28px;
  align-items: center;
  justify-content: center;
  padding: 0 14px;
  border: 0;
  background: transparent;
  color: var(--color-ink-3);
  cursor: pointer;
  font-family: var(--font-sans);
  font-size: 13px;
  font-weight: 500;
  line-height: 28px;
  text-align: center;
  white-space: nowrap;
  transition: background 0.15s ease, box-shadow 0.15s ease, color 0.15s ease;
}
.cs-mode-option:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}
.cs-mode-option.active {
  background: var(--color-surface-0);
  box-shadow: 0 1px 4px var(--color-shadow);
  color: var(--color-ink-1);
  font-weight: 600;
}
.cs-mode-option:hover:not(.active) { color: var(--color-ink-1); }
</style>