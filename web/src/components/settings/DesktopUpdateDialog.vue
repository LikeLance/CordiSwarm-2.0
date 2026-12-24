<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { ArrowUpRight, Download, PackageOpen, X } from '@lucide/vue'
import { useUpdates } from '../../stores/updates'
import { macDesktop } from '../../lib/desktop'

const updates = useUpdates()
const offer = computed(() => updates.offer)
const dialog = ref<HTMLDialogElement>()
let first: number
let periodic: number
let deferred: number
let lastInput = 0

function typing() { lastInput = Date.now() }

function showWhenIdle() {
  if (!updates.prompt || !dialog.value) return
  const busy = document.hidden || Date.now() - lastInput < 5000 ||
    document.querySelector('dialog[open], [aria-modal="true"], .cs-menu-panel')
  if (updates.prompt === 'automatic' && busy) {
    deferred = window.setTimeout(showWhenIdle, 2000)
    return
  }
  dialog.value.showModal()
}

watch(() => updates.prompt, mode => {
  clearTimeout(deferred)
  if (mode) showWhenIdle()
  else dialog.value?.close()
}, { flush: 'post' })

onMounted(() => {
  document.addEventListener('input', typing)
  const ready = updates.init()
  first = window.setTimeout(() => void ready.then(() => updates.check()), 3000)
  periodic = window.setInterval(() => void updates.check(), 12 * 60 * 60 * 1000)
})
onBeforeUnmount(() => {
  document.removeEventListener('input', typing)
  clearTimeout(deferred)
  clearTimeout(first)
  clearInterval(periodic)
})
</script>

<template>
  <dialog ref="dialog" class="update-dialog" aria-labelledby="update-heading" @cancel.prevent="updates.dismiss()">
    <template v-if="offer">
      <header>
        <div class="symbol"><PackageOpen :size="24" aria-hidden="true" /></div>
        <div>
          <h2 id="update-heading">发现新版本</h2>
          <div class="versions">CordiSwarm v{{ updates.version }} → <strong>v{{ offer.version }}</strong></div>
        </div>
        <button class="close" aria-label="关闭更新提示" @click="updates.dismiss()"><X :size="18" /></button>
      </header>
      <ul v-if="offer.notes.length">
        <li v-for="(note, i) in offer.notes" :key="i">{{ note }}</li>
      </ul>
      <a class="notes" :href="offer.releaseUrl">查看完整发布说明 <ArrowUpRight :size="14" /></a>
      <p>你可以自行决定是否更新。安装包下载到应用的更新缓存。下载完成后，请先退出 CordiSwarm，{{ macDesktop ? '打开 DMG，将应用拖到「应用程序」并选择替换。' : '再运行安装包完成更新。' }}新版本成功启动后自动清理已安装版本的更新包。</p>
      <button v-if="updates.download.state === 'ready' && updates.download.version === offer.version" class="download" @click="updates.revealDownload()">查看安装包</button>
      <button v-else class="download" :disabled="updates.download.state === 'downloading'" @click="updates.downloadUpdate()">
        <Download :size="16" aria-hidden="true" />下载 {{ macDesktop ? 'Mac' : 'Windows' }} 版 · {{ (offer.size / 1048576).toFixed(1) }} MB
      </button>
      <p v-if="updates.download.state === 'downloading'" role="status">正在下载 {{ (updates.download.bytes / 1048576).toFixed(1) }} / {{ (updates.download.total / 1048576).toFixed(1) }} MB</p>
      <p v-if="updates.download.state === 'error'" role="alert">{{ updates.download.error }}，可点击下载重试。</p>
      <p v-if="updates.status.startsWith('下载未能') || updates.status.startsWith('无法打开')" role="alert">{{ updates.status }}</p>
      <footer>
        <button @click="updates.dismiss(true)">跳过此版本</button>
        <button autofocus @click="updates.dismiss()" title="24 小时内不再提醒此版本">稍后提醒</button>
      </footer>
    </template>
  </dialog>
</template>

<style scoped>
.update-dialog { width:min(410px, calc(100vw - 28px)); max-height:calc(100dvh - 32px); margin:auto; padding:22px; overflow:auto; border-radius:18px; background:var(--color-surface-1-solid); color:var(--color-ink-1); border:1px solid var(--color-stroke-2); box-shadow:0 24px 84px #030b2440; font-size:13px; line-height:1.6; overflow-wrap:anywhere; }
.update-dialog::backdrop { background:#030c205c; backdrop-filter:blur(4px); }
header, footer, .symbol, button, .download, .notes { display:flex; align-items:center; gap:8px; }
.symbol { justify-content:center; width:44px; height:44px; border-radius:13px; background:var(--color-accent-soft); color:var(--color-accent-ink); flex-shrink:0; }
h2 { margin:0; font-size:18px; line-height:1.4; font-weight:650; }
.versions, p, button { color:var(--color-ink-2); }
.versions { font-size:12px; }
strong, .notes, li::marker { color:var(--color-accent-ink); }
.close { margin-left:auto; align-self:flex-start; }
button { padding:6px 8px; background:transparent; border:0; font-size:13px; cursor:pointer; border-radius:7px; }
button:hover { background:var(--color-accent-soft); }
ul { margin:18px 0 0; padding-left:18px; }
li + li { margin-top:6px; }
.notes { margin-top:12px; width:fit-content; gap:2px; text-decoration:none; }
.notes:hover { text-decoration:underline; }
p { margin:16px 0; font-size:12px; }
.download { width:100%; text-decoration:none; justify-content:center; background:var(--color-accent); color:var(--color-on-accent); border-radius:10px; padding:10px; font-weight:600; }
.download:disabled { opacity:.6; cursor:wait; }
.download:hover { filter:brightness(1.06); }
footer { margin:10px -6px -6px; justify-content:space-between; flex-wrap:wrap; }
</style>
