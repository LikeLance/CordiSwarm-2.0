<script setup lang="ts">
/** 待发送的附件与内容条目：会话页与新会话首页共用。 */
import { useWorkspace } from '../../stores/workspace'
import { APP_ICONS, ICON_SIZE, ICON_STROKE_WIDTH } from '../../lib/icons'

const ws = useWorkspace()
</script>

<template>
  <div v-if="ws.pendingAttachments.length" class="cs-attachment-row">
    <span v-for="item in ws.pendingAttachments" :key="item.path" class="cs-attachment-chip">
      <span class="cs-attachment-thumb">
        <component :is="item.kind === 'dir' ? APP_ICONS.folder : APP_ICONS.book" :size="ICON_SIZE.lg" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
        <button class="cs-attachment-remove" type="button" :aria-label="'移除 ' + item.name" title="移除" @click="ws.removeAttachment(item.path)">×</button>
      </span>
      <span class="cs-attachment-name" :title="item.name">{{ item.name }}</span>
    </span>
  </div>
</template>

<style scoped>
.cs-attachment-row { display: flex; flex-wrap: wrap; gap: 10px; padding: 10px 12px 0; }
.cs-attachment-chip { display: inline-flex; min-width: 0; flex-direction: column; align-items: center; gap: 4px; }
.cs-attachment-thumb { position: relative; display: grid; width: 64px; height: 64px; place-items: center; border: .5px solid var(--color-stroke-1); border-radius: 16px; background: var(--color-surface-2); color: var(--color-ink-3); }
.cs-attachment-remove { position: absolute; top: 4px; right: 4px; display: grid; width: 18px; height: 18px; place-items: center; padding: 0; border: 0; border-radius: 50%; background: var(--color-surface-0); color: var(--color-ink-2); cursor: pointer; font-size: 11px; line-height: 1; opacity: 0; transition: opacity .2s ease-in-out; }
.cs-attachment-chip:hover .cs-attachment-remove, .cs-attachment-remove:focus-visible { opacity: 1; }
.cs-attachment-remove:hover { background: var(--color-surface-3); color: var(--color-ink-1); }
.cs-attachment-name { max-width: 64px; overflow: hidden; color: var(--color-ink-3); font-size: 11px; text-align: center; text-overflow: ellipsis; white-space: nowrap; }
@media (pointer: coarse) { .cs-attachment-remove { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .cs-attachment-remove { transition: none; } }
</style>
