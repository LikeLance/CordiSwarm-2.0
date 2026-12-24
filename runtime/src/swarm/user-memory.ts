import path from 'node:path'
import { readJsonFile, writeJsonAtomic } from '../shared/json-store.ts'
import { shortId } from '../shared/ids.ts'

export interface UserMemoryEntry {
  id: string
  key: string
  text: string
  source: 'user' | 'learned'
  updatedAt: string
}
export interface UserMemory {
  enabled: boolean
  automatic: boolean
  entries: UserMemoryEntry[]
}
export function readUserMemory(storeDir: string): UserMemory {
  return readJsonFile(path.join(storeDir, 'user-memory.json'), { enabled: true, automatic: true, entries: [] })
}
export function updateUserMemory(
  storeDir: string,
  patch: {
    enabled?: boolean
    automatic?: boolean
    entry?: { id?: string; text: string }
    removeId?: string
    clear?: boolean
  },
): UserMemory {
  const state = readUserMemory(storeDir)
  if (typeof patch.enabled === 'boolean') state.enabled = patch.enabled
  if (typeof patch.automatic === 'boolean') state.automatic = patch.automatic
  if (patch.clear) state.entries = []
  if (patch.removeId) state.entries = state.entries.filter((e) => e.id !== patch.removeId)
  if (patch.entry?.text.trim()) {
    const previous = state.entries.find((e) => e.id === patch.entry!.id)
    const entry: UserMemoryEntry = {
      id: previous?.id ?? shortId('memory'),
      key: previous?.key ?? 'manual',
      text: patch.entry.text.trim(),
      source: 'user',
      updatedAt: new Date().toISOString(),
    }
    state.entries = [...state.entries.filter((e) => e.id !== entry.id), entry]
  }
  writeJsonAtomic(path.join(storeDir, 'user-memory.json'), state)
  return state
}
export function learnUserMemory(storeDir: string, text: string): void {
  const state = readUserMemory(storeDir)
  if (!state.enabled || !state.automatic) return
  const candidates: Array<[string, string]> = []
  for (const clause of text.split(/[。！!？?\n]/)) {
    const s = clause.trim()
    if (!s || s.length > 200 || /密码|密钥|api.?key|token|身份证|银行卡|password|secret/i.test(s)) continue
    if (/^(?:请)?(?:记住|记一下)[，,:：\s]*/.test(s))
      candidates.push(['explicit', s.replace(/^(?:请)?(?:记住|记一下)[，,:：\s]*/, '')])
    else if (/^(?:我叫|我的名字是)/.test(s)) candidates.push(['name', s])
    else if (/^(?:我习惯|我偏好|我喜欢|我通常|以后请|以后都|请始终|请一直|I prefer|My name is|I usually)/i.test(s))
      candidates.push(['preference', s])
  }
  for (const [key, content] of candidates) {
    if (!content || state.entries.some((e) => e.text === content)) continue
    if (key === 'name') state.entries = state.entries.filter((e) => e.key !== key || e.source === 'user')
    state.entries.push({
      id: shortId('memory'),
      key,
      text: content,
      source: 'learned',
      updatedAt: new Date().toISOString(),
    })
  }
  if (candidates.length) writeJsonAtomic(path.join(storeDir, 'user-memory.json'), state)
}
export function userMemoryContext(storeDir: string): string {
  const state = readUserMemory(storeDir)
  return state.enabled && state.entries.length
    ? '\n用户记忆（用户可以在设置中查看、修改或删除，当前请求优先）\n' +
        state.entries.map((e) => '- ' + e.text).join('\n')
    : ''
}
