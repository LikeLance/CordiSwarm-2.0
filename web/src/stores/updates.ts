import { defineStore } from 'pinia'
import { ref } from 'vue'
import { loadUI, patchUI } from '../lib/persist'

interface Offer {
  version: string
  notes: string[]
  downloadUrl: string
  releaseUrl: string
  size: number
}

export const useUpdates = defineStore('desktopUpdates', () => {
  const version = ref('')
  const prefs = ref({ automatic: true, skipped: '', remindVersion: '', remindAt: 0 })
  const ready = ref(false)
  const checking = ref(false)
  const status = ref('')
  const offer = ref<Offer | null>(null)
  const prompt = ref<'automatic' | 'manual' | null>(null)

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

  return { version, prefs, ready, checking, status, offer, prompt, init, check, setAutomatic, dismiss }
})
