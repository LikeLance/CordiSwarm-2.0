<script setup lang="ts">
/** 主页模式切换：日常 Work / 科研 Work（segmented 控件，轻量降维）。 */
const props = defineProps<{ mode: 'daily' | 'research' }>();
const emit = defineEmits<{ (event: 'select', mode: 'daily' | 'research'): void }>();

const cards = [
  { key: 'daily', title: '日常 Work', desc: '记忆 · 基础工具 · 简洁直达' },
  { key: 'research', title: '科研 Work', desc: '目标约束 · 扩展工具 · 增强审查' },
] as const;
</script>

<template>
  <div class="cs-work-modes" role="radiogroup" aria-label="工作模式">
    <button
      v-for="card in cards"
      :key="card.key"
      type="button"
      class="cs-work-card"
      :class="{ selected: props.mode === card.key }"
      role="radio"
      :aria-checked="props.mode === card.key"
      :title="card.key === 'daily' ? '上下文记忆 · 基础工具集 · 简洁直达' : '目标设定 · 约束配置 · 扩展工具 · 增强审查 · 详尽记录'"
      @click="emit('select', card.key)"
    >
      <span class="cs-work-card-title">{{ card.title }}</span>
      <span class="cs-work-card-desc">{{ card.desc }}</span>
    </button>
  </div>
</template>

<style scoped>
.cs-work-modes {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px;
  width: 100%;
  padding: 4px;
  margin: 0 auto 14px;
  border: 1px solid var(--color-stroke-1);
  border-radius: 13px;
  background: var(--color-surface-2);
}
.cs-work-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 8px 12px;
  border: 0;
  border-radius: 10px;
  text-align: center;
  background: transparent;
  cursor: pointer;
  transition: background 0.16s var(--ease-out), box-shadow 0.16s var(--ease-out), color 0.16s var(--ease-out);
}
.cs-work-card:hover:not(.selected) {
  background: var(--color-interactive-hover);
}
.cs-work-card:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}
.cs-work-card.selected {
  background: var(--color-surface-1-solid);
  box-shadow: 0 1px 3px var(--color-shadow), 0 4px 12px var(--color-shadow);
}
.cs-work-card.selected .cs-work-card-title {
  color: var(--color-accent-ink);
}
.cs-work-card-title {
  display: block;
  font-size: 13px;
  font-weight: 600;
  color: var(--color-ink-1);
  line-height: 1.3;
}
.cs-work-card-desc {
  display: block;
  font-size: 11px;
  color: var(--color-ink-3);
  line-height: 1.4;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}
@media (max-width: 720px) {
  .cs-work-card-desc {
    white-space: normal;
    word-break: break-word;
  }
}
</style>
