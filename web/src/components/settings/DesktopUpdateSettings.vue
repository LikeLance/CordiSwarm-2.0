<script setup lang="ts">
import { useUpdates } from '../../stores/updates'
import { RefreshCw } from '@lucide/vue'

const updates = useUpdates()
</script>

<template>
  <div class="desktop-updates">
    <div class="version-row">
      <strong>CordiSwarm {{ updates.version ? 'v' + updates.version : '' }}</strong>
      <button type="button" :disabled="!updates.ready || updates.checking" @click="updates.check(true)">
        <RefreshCw :size="14" aria-hidden="true" />
        {{ updates.checking ? '正在检查…' : '检查更新' }}
      </button>
    </div>
    <div class="version-row">
      <label>
        <input type="checkbox" :checked="updates.prefs.automatic" :disabled="!updates.ready"
               @change="updates.setAutomatic(($event.target as HTMLInputElement).checked)">
        自动检查更新
      </label>
      <a href="https://github.com/LikeLance/CordiSwarm-2.0/releases/latest">查看 GitHub 发布页 ↗</a>
    </div>
    <p v-if="updates.status && !updates.checking" role="status">{{ updates.status }}</p>
    <p>新版本成功启动后自动清理应用下载的旧更新包。</p>
    <p v-if="updates.download.state === 'downloading'" role="status">正在下载 v{{ updates.download.version }} · {{ (updates.download.bytes / 1048576).toFixed(1) }} / {{ (updates.download.total / 1048576).toFixed(1) }} MB</p>
    <button v-if="updates.download.state === 'ready'" type="button" @click="updates.revealDownload()">查看 v{{ updates.download.version }} 安装包</button>
    <p v-if="updates.download.state === 'error'" role="alert">{{ updates.download.error }}，请重新检查更新后重试。</p>
  </div>
</template>

<style scoped>
.desktop-updates { display:grid; gap:10px; padding:14px 16px; color:var(--color-ink-2); font-size:12px; border-bottom:1px solid var(--color-stroke-1); }
.version-row, label, button { display:flex; align-items:center; gap:6px; }
.version-row { justify-content:space-between; flex-wrap:wrap; gap:10px; }
strong { font-size:14px; font-weight:600; color:var(--color-ink-1); }
a, button { color:var(--color-accent-ink); }
button { border:1px solid var(--color-stroke-2); border-radius:8px; padding:6px 10px; background:var(--color-accent-soft); cursor:pointer; }
button:disabled { cursor:wait; opacity:.6; }
input { accent-color:var(--color-accent); }
a:hover { text-decoration:underline; }
p { margin:0; }
</style>
