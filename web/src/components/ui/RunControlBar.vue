<script setup lang="ts">
import { computed } from 'vue'
import { useWorkspace } from '../../stores/workspace'
import { APP_ICONS, ICON_SIZE, ICON_STROKE_WIDTH } from '../../lib/icons'

import { stages } from '../../stores/activity'

const ws = useWorkspace()
const units: Record<string,string> = { stage:'阶段', experiment:'实验', experience:'经验', check:'检查项', resource:'资源', round:'轮', figure:'图稿', paper:'论文', delivery:'交付项' }

const run = computed(() => ws.sessionRun)
const progressText = computed(() => {
  const progress = run.value?.progress
  if (!progress) return ''
  return `${units[progress.unit] ?? progress.unit} ${progress.completed}/${progress.total}`
})
const connection = computed(() => (ws.rpcStatus === 'online' ? (ws.lastSyncedAt ? `已连接 · ${ws.lastSyncedAt}` : '已连接') : `未连接 · 最后更新 ${ws.disconnectedAt ?? ws.lastSyncedAt ?? '未知'}`))

/** 运行状态 → 中文；内部事件不再外显。 */
const STATUS_LABEL: Record<string, string> = {
  created: '待启动',
  queued: '排队中',
  running: '运行中',
  pausing:'暂停中', stopping:'停止中',
  paused: '已暂停',
  blocked: '已阻塞',
  completed: '已完成',
  failed: '失败',
  stopped: '已停止',
  awaiting_approval: '待批准计划',
  recovering: '恢复中',
}
const statusLabel = computed(() => run.value?.status === 'running' && run.value.activeOperation?.startsWith('等待主机资源') ? '等待资源' : STATUS_LABEL[run.value?.status ?? ''] ?? '')

function control(action: 'pause' | 'resume' | 'stop') { void ws.controlRun(action) }
</script>

<template>
  <section v-if="run" class="run-bar" aria-label="科研运行状态">
    <header class="run-bar-head">
      <span class="run-dot" :class="`is-${run.status}`" />
      <strong>{{ statusLabel }}</strong>
      <span class="run-stage">阶段 {{ stages[run.stage] ?? run.stage }}</span>
      <span v-if="progressText" class="run-progress">{{ progressText }}</span>
      <span v-if="run.activeOperation" class="run-op">{{ run.activeOperation }}</span>
      <span class="run-conn">{{ connection }}</span>
    </header>

    <p v-if="run.error" class="run-error" role="alert">{{ run.error }}</p>

    <div class="run-actions">
      <button type="button" :disabled="ws.controlBusy || !['queued', 'running', 'recovering'].includes(run.status)" @click="control('pause')">暂停</button>
      <button type="button" :disabled="ws.controlBusy || !['paused', 'blocked', 'stopped'].includes(run.status)" @click="control('resume')">继续</button>
      <button type="button" :disabled="ws.controlBusy || ['completed', 'failed', 'stopped'].includes(run.status)" @click="control('stop')">终止</button>
      <span v-if="ws.artifactView" class="run-artifact">
        <component :is="APP_ICONS.book" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
        <small v-if="ws.artifactView.error">读取失败：{{ ws.artifactView.error }}</small>
        <small v-else>{{ ws.artifactView.text.slice(0, 160) }}{{ ws.artifactView.hasMore ? ' …' : '' }}</small>
      </span>
    </div>
  </section>
</template>

<style scoped>
.run-bar { width: 100%; margin: 0 0 10px; padding: 10px 14px; border: 1px solid var(--color-stroke-1); border-radius: 10px; background: var(--color-surface-1); }
.run-bar-head { display: flex; flex-wrap: wrap; overflow-wrap:anywhere; align-items: center; gap: 8px; color: var(--color-ink-2); font-size: 11px; }
.run-bar-head strong { white-space:nowrap; color: var(--color-ink-1); font-size: 12px; }
.run-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--color-ink-4); }
.run-dot.is-running, .run-dot.is-queued { background: var(--color-accent); }
.run-dot.is-blocked, .run-dot.is-failed { background: var(--color-warn); }
.run-dot.is-completed { background: var(--color-ok); }
.run-stage, .run-progress, .run-op { color: var(--color-ink-3); font-family: var(--font-mono); font-size: 10px; }
.run-conn { margin-left: auto; color: var(--color-ink-4); font-family: var(--font-mono); font-size: 10px; }
.run-error { margin: 8px 0 0; color: var(--color-warn); font-size: 11px; line-height: 1.5; }
.run-actions { display: flex; align-items: center; gap: 6px; margin-top: 8px; }
.run-actions button { min-height: 28px; padding: 0 12px; border: 1px solid var(--color-stroke-2); border-radius: 7px; background: var(--color-surface-2); color: var(--color-ink-2); cursor: pointer; font-family: var(--font-sans); font-size: 11px; }
.run-actions button:disabled { cursor: default; opacity: .5; }
.run-artifact { display: inline-flex; align-items: center; gap: 6px; margin-left: auto; color: var(--color-ink-3); font-family: var(--font-mono); font-size: 9px; }
.run-artifact small { color: var(--color-ink-4); }

</style>
