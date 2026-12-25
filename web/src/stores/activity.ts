import { computed, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import { rpc } from '../lib/rpc'
import { patchUI, retryUI, UI_STORE_KEY } from '../lib/persist'
import { startVisibleInterval } from '../lib/visibility'

export interface Activity {
  id: string
  title: string
  teamId?: string
  runId?: string
  runStatus?: string
  updatedAt: string
  runUpdatedAt?: string
  stage?: string
  activeOperation?: string
  progress?: { completed: number; total: number; unit: string }
  running?: boolean
  waitingForHost?: boolean
  experimentsCompleted?: boolean
  runningSubagentCount?: number
  subagent?: boolean
  pendingInteraction?: 'question' | 'approval' | 'plan-review' | null
  queuePosition?: number | null
  error?: string
}
const labels: Record<string, string> = {
  queued: '排队中', running: '运行中', paused: '已暂停', pausing: '暂停中', stopping: '停止中',
  stopped: '已停止', recovering: '恢复中', blocked: '已阻塞', failed: '执行失败', completed: '实验完成',
  awaiting_approval: '待确认', draft: '草稿', idle: '空闲', resource: '等待资源',
  question: '待回答', 'plan-review': '待审阅', approval: '待审批',
}
export function stateOf(a?: Partial<Activity>) {
  const key = a?.pendingInteraction || (a?.waitingForHost ? 'resource' : a?.runStatus)
    || (a?.error ? 'failed' : a?.running ? 'running' : 'idle')
  const group = ['approval','plan-review','question','awaiting_approval','failed','blocked'].includes(key) ? 'waiting'
    : ['queued','resource'].includes(key) ? 'queued'
    : ['running','recovering'].includes(key) ? 'running' : key === 'completed' ? 'done' : key
  return { key: group, label: labels[key] ?? key }
}
export const stages: Record<string,string> = {
  clarify: '澄清', explore: '探索', plan: '计划', prepare: '资源准备', experiment: '实验执行', evaluate: '评估',
  learn: '经验沉淀', figures: '绘图', write: '写作', validate: '验证', deliver: '交付',
}
export const useActivity = defineStore('activity', () => {
  const sessions = ref<Activity[]>([])
  const byId = computed(() => new Map(sessions.value.map(s => [s.id, s])))
  const error = ref('')
  const sampled = ref('')
  const prefs = ref({ pins: [] as string[], stars: [] as string[], recent: [] as string[], monitor: '', seen: {} as Record<string,string> })
  const dock = ref<'monitor'|'plugins'|'artifacts'>('monitor')
  const section = ref('概览')
  const filter = ref('all')
  const active = computed(() => sessions.value.filter(s => !s.subagent && ['running','queued'].includes(stateOf(s).key)))
  const notifications = computed(() => sessions.value.filter(s => s.experimentsCompleted || ['waiting','done'].includes(stateOf(s).key))
    .sort((a,b) => (b.runUpdatedAt ?? b.updatedAt).localeCompare(a.runUpdatedAt ?? a.updatedAt)))
  const notice = (a: Activity) => a.experimentsCompleted && stateOf(a).key !== 'waiting' ? '实验完成' : stateOf(a).label
  const marker = (a: Activity) => notice(a) + (notice(a) === '实验完成' ? a.runId : a.runUpdatedAt ?? a.updatedAt)
  const unread = (a: Activity) => prefs.value.seen[a.id] !== marker(a)
  const unseen = computed(() => notifications.value.filter(unread).length)
  function visit(id: string) {
    const a = byId.value.get(id)
    if (a) prefs.value.seen[id] = marker(a)
    prefs.value.recent = [id, ...prefs.value.recent.filter(x => x !== id)].slice(0, 20)
  }
  function toggle(key: 'pins'|'stars', id: string) {
    const list = prefs.value[key]
    prefs.value[key] = list.includes(id) ? list.filter(x => x !== id) : [id, ...list]
  }
  function forget(id: string) {
    const old = prefs.value
    const seen = { ...old.seen }
    delete seen[id]
    const keep = (item: string) => item !== id
    prefs.value = { pins: old.pins.filter(keep), stars: old.stars.filter(keep), recent: old.recent.filter(keep),
      monitor: old.monitor === id ? '' : old.monitor, seen }
    sessions.value = sessions.value.filter(item => item.id !== id)
  }
  let busy = false
  async function refresh() {
    if (busy) return
    busy = true
    try {
      const res = await rpc.call('agent.session.activity', {}, { timeoutMs: 5000 })
      if (!res.ok) { error.value = res.error ?? '连接中断'; return }
      const data = res.result as { sessions: Activity[]; sampledAt: string }
      retryUI()
      sessions.value = data.sessions ?? []
      if (ready && prefs.value.monitor && !byId.value.has(prefs.value.monitor)) prefs.value.monitor = ''
      sampled.value = data.sampledAt
      error.value = ''
    } finally { busy = false }
  }
  let ready = false
  async function restore() {
    const reply = await rpc.call('store.read', { key: UI_STORE_KEY })
    const doc = (reply.result as { value?: { activity?: typeof prefs.value } })?.value
    if (doc?.activity) Object.assign(prefs.value, doc.activity)
    ready = true
  }
  watch(prefs, value => { if (ready) void patchUI({ activity: value }) }, { deep:true, flush:'sync' })
  function start() {
    void restore()
    void refresh()
    return startVisibleInterval(() => void refresh(), 1600)
  }
  return { sessions, byId, active, section, notice, notifications, unseen, unread, sampled, error, prefs, filter, dock, refresh, start, toggle, visit, forget }
})
