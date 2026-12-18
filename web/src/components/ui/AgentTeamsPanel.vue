<script setup lang="ts">
/**
 * 右栏「Agent Teams」：团队看板（分段进度 + 成员树 + 任务依赖图 + 队长收件箱）。
 *
 * 数据只来自运行时 RPC `agent.teams.snapshot`：任务真值取自看板持久记录，
 * 成员状态与邮箱未读数由同一份快照给出；无团队时显示空态，RPC 失败时显示错误。
 * 界面只呈现可读信息：依赖按任务标题展示，不展示内部标识、原始状态字段与结果原文。
 * 布局按 DSH dock 度量：行 min-height 44px、radius 8px、13px 字号、0.5px 描边。
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { rpc } from '../../lib/rpc'
import { APP_ICONS, ICON_SIZE, ICON_STROKE_WIDTH } from '../../lib/icons'
import TeamTaskGraph from '../cluster/TeamTaskGraph.vue'
import type { TaskGraphNode } from '../cluster/TeamTaskGraph.vue'

/** 与后端 team-snapshot.ts 的投影字段一一对应。 */
interface SnapshotMember {
  id: string
  name: string
  role: string
  provider: string
  model: string
  activity: 'working' | 'idle' | 'unknown'
  progress: number
  done: number
  total: number
  currentTask: string
  unread: number
}
interface TeamSnapshot {
  teamId: string
  name: string
  description: string
  captainSessionId: string
  phase: string
  halted: boolean
  escalated: boolean
  members: SnapshotMember[]
  tasks: TaskGraphNode[]
  messageCount: number
  captainInbox: Array<{ from: string; content: string }>
  progress: { done: number; total: number; blocked: number; running: number }
}

const props = defineProps<{ sessionId: string | null; pollMs?: number }>()

const teams = ref<TeamSnapshot[]>([])
const busy = ref(false)
const error = ref('')
const selectedTaskId = ref('')
const collapsedMembers = ref<Set<string>>(new Set())
let timer: ReturnType<typeof setInterval> | null = null

const active = computed<TeamSnapshot | null>(() => {
  if (!props.sessionId || teams.value.length === 0) return null
  return teams.value.find((team) => team.captainSessionId === props.sessionId) ?? null
})

/** 分段进度：按结构化种类把任务归到五段，取每段完成比例。 */
const STAGES: ReadonlyArray<{ key: string; label: string; kinds: readonly string[] }> = [
  { key: 'requirements', label: '需求', kinds: ['requirements'] },
  { key: 'implementation', label: '实现', kinds: ['implementation', 'work'] },
  { key: 'verification', label: '验证', kinds: ['verification'] },
  { key: 'review', label: '审查', kinds: ['review', 'repair'] },
  { key: 'integration', label: '集成', kinds: ['integration'] },
]
interface StageSegment { key: string; label: string; done: number; total: number; ratio: number }
const stages = computed<StageSegment[]>(() => {
  const tasks = active.value?.tasks ?? []
  return STAGES.map((stage) => {
    const owned = tasks.filter((task) => stage.kinds.includes(task.kind))
    const done = owned.filter((task) => task.state === 'completed').length
    return { key: stage.key, label: stage.label, done, total: owned.length, ratio: owned.length === 0 ? 0 : done / owned.length }
  })
})

/** 成员按角色分组，便于折叠查看。 */
const memberGroups = computed(() => {
  const groups = new Map<string, SnapshotMember[]>()
  for (const member of active.value?.members ?? []) {
    const role = member.role === '' ? '成员' : member.role
    groups.set(role, [...(groups.get(role) ?? []), member])
  }
  return [...groups.entries()].map(([role, members]) => ({ role, members }))
})

function toggleGroup(role: string): void {
  const next = new Set(collapsedMembers.value)
  if (next.has(role)) next.delete(role)
  else next.add(role)
  collapsedMembers.value = next
}

async function load(): Promise<void> {
  busy.value = true
  try {
    if (!props.sessionId) {
      teams.value = []
      error.value = ''
      return
    }
    const reply = await rpc.call('agent.teams.snapshot', [{ captainSessionId: props.sessionId }])
    if (!reply.ok) {
      error.value = reply.error ?? '团队数据不可用'
      teams.value = []
      return
    }
    const payload = (reply.result ?? {}) as { teams?: TeamSnapshot[] }
    teams.value = Array.isArray(payload.teams) ? payload.teams : []
    error.value = ''
    if (selectedTaskId.value !== '' && !(active.value?.tasks ?? []).some((task) => task.id === selectedTaskId.value)) {
      selectedTaskId.value = ''
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '团队数据不可用'
  } finally {
    busy.value = false
  }
}

/** 暂停或恢复：写入后立即以真实快照刷新。 */
async function toggleHalt(): Promise<void> {
  const team = active.value
  if (!team) return
  const method = team.halted ? 'agent.teams.resume' : 'agent.teams.halt'
  const reply = await rpc.call(method, [{ teamId: team.teamId }])
  if (!reply.ok) error.value = reply.error ?? '操作失败'
  await load()
}

onMounted(() => {
  void load()
  timer = setInterval(() => { if (!busy.value) void load() }, props.pollMs ?? 12_000)
})
onUnmounted(() => { if (timer) clearInterval(timer) })
watch(() => props.sessionId, () => { void load() })
</script>

<template>
  <div class="at-panel" aria-label="Agent Teams 看板">
    <div v-if="busy && !active" class="at-empty">读取团队数据…</div>
    <div v-else-if="error" class="at-empty at-error" role="alert">{{ error }}</div>
    <div v-else-if="!active" class="at-empty">当前没有团队；创建团队后会在这里显示成员与任务</div>

    <template v-else>
      <header class="at-head">
        <div class="at-head-main">
          <strong class="at-title">{{ active.name }}</strong>
          <span class="at-chip">{{ active.phase === 'running' ? '执行中' : '待批准' }}</span>
          <span v-if="active.halted" class="at-chip at-warn">已暂停</span>
          <span v-if="active.escalated" class="at-chip at-danger">待人工</span>
        </div>
        <div class="at-head-side">
          <button type="button" :disabled="busy" @click="toggleHalt">{{ active.halted ? '恢复' : '暂停' }}</button>
          <button type="button" :disabled="busy" @click="load">刷新</button>
        </div>
      </header>

      <section class="at-section" aria-label="阶段进度">
        <div class="at-stages">
          <div v-for="stage in stages" :key="stage.key" class="at-stage" :class="{ 'is-idle': stage.total === 0 }">
            <span class="at-stage-label">{{ stage.label }}</span>
            <span class="at-stage-bar" :aria-label="`${stage.label} ${stage.done}/${stage.total}`">
              <span class="at-stage-fill" :style="{ width: `${Math.round(stage.ratio * 100)}%` }" />
            </span>
            <span class="at-stage-count">{{ stage.done }}/{{ stage.total }}</span>
          </div>
        </div>
        <p class="at-summary">
          任务 {{ active.progress.done }}/{{ active.progress.total }} 完成 ·
          在办 {{ active.progress.running }} · 等依赖 {{ active.progress.blocked }} ·
          消息 {{ active.messageCount }}
        </p>
      </section>

      <section class="at-section" aria-label="成员树">
        <div v-for="group in memberGroups" :key="group.role" class="at-group">
          <button type="button" class="at-group-head" @click="toggleGroup(group.role)">
            <component
              :is="APP_ICONS.chevronDown"
              :size="ICON_SIZE.xs"
              :stroke-width="ICON_STROKE_WIDTH"
              :class="{ 'at-fold': collapsedMembers.has(group.role) }"
              aria-hidden="true"
            />
            <span class="at-group-role">{{ group.role }}</span>
            <span class="at-group-count">{{ group.members.length }}</span>
          </button>
          <ul v-if="!collapsedMembers.has(group.role)" class="at-members">
            <li v-for="member in group.members" :key="member.id" class="at-member">
              <span class="at-dot" :class="`is-${member.activity}`" aria-hidden="true" />
              <span class="at-member-main">
                <span class="at-member-name">{{ member.name }}</span>
                <span class="at-member-task">{{ member.currentTask || '空闲' }}</span>
              </span>
              <span v-if="member.model" class="at-chip at-model">{{ member.model }}</span>
              <span class="at-member-progress">{{ member.done }}/{{ member.total }}</span>
              <span v-if="member.unread > 0" class="at-chip at-unread">{{ member.unread }}</span>
            </li>
          </ul>
        </div>
      </section>

      <section class="at-section" aria-label="任务依赖图">
        <TeamTaskGraph :tasks="active.tasks" :selected-id="selectedTaskId" @select="selectedTaskId = $event" />
      </section>

      <section v-if="active.captainInbox.length" class="at-section" aria-label="队长收件箱">
        <p class="at-section-title">队长收件箱</p>
        <ul class="at-inbox">
          <li v-for="(message, index) in active.captainInbox" :key="index">
            <span class="at-inbox-from">{{ message.from }}</span>
            <span class="at-inbox-body">{{ message.content }}</span>
          </li>
        </ul>
      </section>
    </template>
  </div>
</template>

<style scoped>
.at-panel { display: flex; flex-direction: column; gap: 10px; font-size: 13px; color: var(--color-ink-1); }
.at-empty { padding: 12px 10px; font-size: 12.5px; color: var(--color-ink-3, var(--color-ink-2)); }
.at-error { color: var(--color-danger, #a32d2d); }
.at-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.at-head-main { display: flex; align-items: center; gap: 6px; min-width: 0; }
.at-title { font-size: 13px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.at-head-side { display: flex; gap: 6px; flex: none; }
.at-head-side button { height: 24px; padding: 0 8px; font-size: 12px; border: 1px solid var(--color-border-tertiary, rgba(0,0,0,0.15)); border-radius: 8px; background: var(--color-background-secondary, transparent); color: inherit; cursor: pointer; }
.at-chip { flex: none; padding: 1px 6px; font-size: 11px; border-radius: 6px; background: var(--color-background-info, rgba(55,138,221,0.12)); color: var(--color-text-info, #185fa5); }
.at-model { background: var(--color-background-secondary, rgba(0,0,0,0.05)); color: var(--color-text-secondary, #5f5e5a); }
.at-warn { background: var(--color-background-warning, rgba(186,117,23,0.14)); color: var(--color-text-warning, #854f0b); }
.at-danger { background: var(--color-background-danger, rgba(226,75,74,0.14)); color: var(--color-text-danger, #a32d2d); }
.at-unread { background: var(--color-background-danger, rgba(226,75,74,0.14)); color: var(--color-text-danger, #a32d2d); }
.at-section { display: flex; flex-direction: column; gap: 6px; padding: 8px 0; border-top: 0.5px solid var(--color-border-tertiary, rgba(0,0,0,0.15)); }
.at-section-title { margin: 0; font-size: 12px; color: var(--color-text-secondary, #5f5e5a); }
.at-stages { display: flex; flex-direction: column; gap: 4px; }
.at-stage { display: grid; grid-template-columns: 34px 1fr 34px; align-items: center; gap: 6px; font-size: 11.5px; }
.at-stage.is-idle { opacity: 0.55; }
.at-stage-label { color: var(--color-text-secondary, #5f5e5a); }
.at-stage-bar { height: 6px; border-radius: 3px; background: var(--color-background-secondary, rgba(0,0,0,0.06)); overflow: hidden; }
.at-stage-fill { display: block; height: 100%; background: #1d9e75; }
.at-stage-count { text-align: right; font-variant-numeric: tabular-nums; color: var(--color-text-secondary, #5f5e5a); }
.at-summary { margin: 2px 0 0; font-size: 11.5px; color: var(--color-text-secondary, #5f5e5a); }
.at-group { display: flex; flex-direction: column; }
.at-group-head { display: flex; align-items: center; gap: 6px; height: 24px; padding: 0; border: 0; background: none; color: inherit; font-size: 12px; cursor: pointer; }
.at-fold { transform: rotate(-90deg); }
.at-group-role { font-weight: 500; }
.at-group-count { color: var(--color-text-tertiary, #888780); }
.at-members { display: flex; flex-direction: column; gap: 4px; margin: 2px 0 0; padding: 0; list-style: none; }
.at-member { display: flex; align-items: center; gap: 6px; min-height: 32px; padding: 4px 8px; border: 0.5px solid var(--color-border-tertiary, rgba(0,0,0,0.15)); border-radius: 8px; }
.at-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: #b4b2a9; }
.at-dot.is-working { background: #1d9e75; }
.at-member-main { display: flex; flex-direction: column; min-width: 0; flex: 1; }
.at-member-name { font-size: 12.5px; }
.at-member-task { font-size: 11px; color: var(--color-text-secondary, #5f5e5a); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.at-member-progress { flex: none; font-size: 11px; color: var(--color-text-secondary, #5f5e5a); font-variant-numeric: tabular-nums; }
.at-inbox { display: flex; flex-direction: column; gap: 4px; margin: 0; padding: 0; list-style: none; }
.at-inbox li { display: flex; gap: 6px; font-size: 11.5px; }
.at-inbox-from { flex: none; color: var(--color-text-info, #185fa5); }
.at-inbox-body { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
