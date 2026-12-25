import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { loadUI, patchUI } from '../lib/persist'

interface Offer {
  version: string
  notes: string[]
  downloadUrl: string
  releaseUrl: string
  size: number
}
interface DownloadState {
  state: 'idle' | 'downloading' | 'ready' | 'error'
  version: string
  bytes: number
  total: number
  error?: string
}

export const useUpdates = defineStore('desktopUpdates', () => {
  const version = ref('')
  const prefs = ref({ automatic: true, skipped: '', remindVersion: '', remindAt: 0 })
  const ready = ref(false)
  const checking = ref(false)
  const status = ref('')
  const offer = ref<Offer | null>(null)
  const prompt = ref<'automatic' | 'manual' | null>(null)
  const download = ref<DownloadState>({ state: 'idle', version: '', bytes: 0, total: 0 })
  const speed = ref(0)
  const progress = computed(() => {
    const { bytes, total } = download.value
    const rate = speed.value >= 1048576 ? (speed.value / 1048576).toFixed(1) + ' MB/s' : Math.round(speed.value / 1024) + ' KB/s'
    const percent = total ? Math.floor(100 * bytes / total) : 0
    return `${percent}% · ${(bytes / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB` + (speed.value > 0 ? ' · ' + rate : '')
  })
  let sampledAt = 0
  let poll: ReturnType<typeof setTimeout> | undefined

  async function refreshDownload() {
    clearTimeout(poll)
    try {
      const response = await fetch('/desktop/download')
      if (!response.ok) throw new Error()
      const next: DownloadState = await response.json()
      const now = performance.now()
      const previous = download.value
      speed.value = previous.state === 'downloading' && next.state === 'downloading' && previous.version === next.version
        ? Math.max(0, next.bytes - previous.bytes) * 1000 / Math.max(1, now - sampledAt) : 0
      sampledAt = now
      download.value = next
      if (download.value.state === 'downloading') poll = setTimeout(refreshDownload, 750)
    } catch {
      status.value = '暂时无法读取下载状态，请重试'
    }
  }

  async function downloadUpdate() {
    if (!offer.value || download.value.state === 'downloading') return
    try {
      const response = await fetch('/desktop/download', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: offer.value.version }) })
      if (!response.ok) throw new Error()
      await refreshDownload()
    } catch { status.value = '下载未能开始，请检查网络并重新检查更新' }
  }

  async function revealDownload() {
    try {
      const response = await fetch('/desktop/reveal', { method: 'POST' })
      if (!response.ok) throw new Error()
    } catch { status.value = '无法打开下载目录，请重试' }
  }

  async function init() {
    const saved = await loadUI()
    if (saved?.updates) prefs.value = saved.updates
    try {
      const response = await fetch('/desktop/version')
      version.value = (await response.json()).version
    } catch {
      status.value = '暂时无法读取版本'
    }
    ready.value = true
    await refreshDownload()
  }

  async function check(manual = false) {
    if (!ready.value || checking.value || (!manual && (!prefs.value.automatic || prompt.value))) return
    checking.value = true
    try {
      const response = await fetch('/desktop/update')
      if (!response.ok) throw new Error()
      const data: { version: string; update: Offer | null } = await response.json()
      version.value = data.version
      offer.value = data.update
      const next = data.update?.version
      status.value = next ? '可更新到 v' + next : '已是最新正式版'
      const { automatic, skipped, remindVersion, remindAt } = prefs.value
      const muted = next === skipped || (next === remindVersion && Date.now() < remindAt)
      if (next && (manual || (automatic && !muted))) prompt.value = manual ? 'manual' : 'automatic'
    } catch {
      status.value = '暂时无法检查更新，请稍后重试'
    } finally {
      checking.value = false
    }
  }

  function setAutomatic(value: boolean) {
    prefs.value.automatic = value
    if (!value && prompt.value === 'automatic') prompt.value = null
    void patchUI({ updates: prefs.value })
    if (value) void check()
  }

  function dismiss(skip = false) {
    prompt.value = null
    if (!offer.value) return
    const name = offer.value.version
    prefs.value.skipped = skip ? name : ''
    prefs.value.remindVersion = skip ? '' : name
    prefs.value.remindAt = skip ? 0 : Date.now() + 24 * 60 * 60 * 1000
    void patchUI({ updates: prefs.value })
  }

  return { version, prefs, ready, checking, status, offer, prompt, download, progress, init, check, setAutomatic, dismiss,
    downloadUpdate, refreshDownload, revealDownload }
})
