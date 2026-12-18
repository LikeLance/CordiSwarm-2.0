<script setup lang="ts">
/**
 * 工作流运行面板：一次科研运行的阶段、任务、计量与产物。
 *
 * - 数据：`swarm.run.summary`（运行与计量）+ `agent.teams.snapshot`（看板任务与成员）；
 * - 阶段分组与任务状态取自看板真值，任务 chip 显示负责人头像、执行代际与门禁留痕；
 * - 停止运行前二次确认，携带运行版本号调用 `swarm.run.control`，避免覆盖他人修改；
 * - wide 走横向阶段步进器 + 阶段列网格，narrow 走竖向时间轴，同一份数据两种布局。
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { rpc } from '../../lib/rpc'
import { TASK_KIND_LABEL, TASK_STATE_LABEL } from '../../lib/labels'

export interface RunSummaryTask {
  id: string
  subject: string
  kind: string
  state: string
  assignee: string
  dependencies: number
  attempt: number
  note: string
}
export interface RunSummaryStage {
  id: string
  label: string
  state: string
  done: number
  total: number
  tasks: RunSummaryTask[]
}
export interface RunSummary {
  teamId: string
  sessionId: string
  runId: string
  version: number
  title: string
  status: string
  stage: string
  activeOperation: string
  submissionReady: boolean
  progress: { completed: number; total: number; unit: string }
  usage: { steps: number; promptTokens: number; completionTokens: number; cachedTokens: number; totalTokens: number; metered: boolean }
  artifacts: number
  subagents: { working: number; total: number }
  budget: {
    maxSteps: number
    maxTokens: number
    spentSteps: number
    spentTokens: number
    exceeded: boolean
    label: string
  }
  stages: RunSummaryStage[]
  updatedAt: string
}

const props = withDefaults(
  defineProps<{ sessionId: string | null; variant?: 'wide' | 'narrow'; pollMs?: number }>(),
  { variant: 'wide', pollMs: 10_000 },
)

const summary = ref<RunSummary | null>(null)
const busy = ref(false)
const error = ref('')
const expanded = ref<Set<string>>(new Set())
const stopping = ref(false)
const stopArmed = ref(false)
let timer: ReturnType<typeof setInterval> | null = null

/** 状态文案：把运行状态说成一句人话。 */
const STATUS_LABEL: Record<string, string> = {
  created: '待启动',
  queued: '排队中',
  running: '运行中',
  paused: '已暂停',
  blocked: '已阻塞',
  completed: '已完成',
  failed: '失败',
  stopped: '已停止',
}

const statusLabel = computed(() => STATUS_LABEL[summary.value?.status ?? ''] ?? '未运行')
const tokenLabel = computed(() => {
  const usage = summary.value?.usage
  if (!usage) return '—'
  if (!usage.metered) return '未计量'
  return usage.totalTokens.toLocaleString('zh-CN')
})

const artifactsLabel = computed(() => `${summary.value?.artifacts ?? 0} 个产物`)
const subagentLabel = computed(() => {
  const sub = summary.value?.subagents
  if (!sub) return '—'
  return sub.total === 0 ? '无子代理' : `${sub.working}/${sub.total} 工作中`
})

/** 头像颜色：按名字稳定取色，同一成员在任何位置颜色一致。 */
const AVATAR_COLORS = ['#7f77dd', '#185fa5', '#0f6e56', '#854f0b', '#993c1d', '#993556'] as const
function avatarColor(name: string): string {
  let hash = 0
  for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)!) % 997
  return AVATAR_COLORS[hash % AVATAR_COLORS.length]!
}
function initial(name: string): string {
  return name.trim().slice(0, 1) || '·'
}

const stageList = computed(() => summary.value?.stages ?? [])
const activeStageId = computed(() => stageList.value.find((stage) => stage.state === 'active')?.id ?? '')

function toggleStage(id: string): void {
  const next = new Set(expanded.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  expanded.value = next
}

/** 窄版默认展开当前阶段，宽版全部以列展示。 */
function isOpen(stage: RunSummaryStage): boolean {
  if (props.variant === 'wide') return true
  return expanded.value.has(stage.id) || stage.id === activeStageId.value
}

async function load(): Promise<void> {
  busy.value = true
  try {
    const reply = await rpc.call('swarm.run.summary', props.sessionId ? { sessionId: props.sessionId } : {})
    if (!reply.ok) {
      error.value = reply.error ?? '运行摘要不可用'
      summary.value = null
      return
    }
    const payload = (reply.result ?? {}) as { summary?: RunSummary | null }
    summary.value = payload.summary ?? null
    error.value = ''
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '运行摘要不可用'
    summary.value = null
  } finally {
    busy.value = false
  }
}

/** 停止运行：二次确认后携带版本号提交，失败如实反馈。 */
async function stopRun(): Promise<void> {
  const run = summary.value
  if (!run) return
  if (!stopArmed.value) {
    stopArmed.value = true
    setTimeout(() => { stopArmed.value = false }, 6000)
    return
  }
  stopping.value = true
  try {
    const reply = await rpc.call('swarm.run.control', {
      runId: run.runId,
      action: 'stop',
      expectedVersion: run.version,
      clientRequestId: `stop-${Date.now()}`,
    })
    if (!reply.ok) error.value = reply.error ?? '停止失败'
    else error.value = ''
    await load()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '停止失败'
  } finally {
    stopping.value = false
    stopArmed.value = false
  }
}

onMounted(() => {
  void load()
  timer = setInterval(() => { if (!busy.value) void load() }, props.pollMs)
})
onUnmounted(() => { if (timer) clearInterval(timer) })
watch(() => props.sessionId, () => { expanded.value = new Set(); void load() })
</script>

<template>
  <section class="wfr" :class="`is-${variant}`" aria-label="工作流运行">
    <div v-if="error && !summary" class="wfr-state is-error" role="alert">{{ error }}</div>
    <div v-else-if="!summary" class="wfr-state">当前会话还没有科研运行：发起项目后这里会显示阶段、任务与产物</div>

    <template v-else>
      <header class="wfr-head">
        <div class="wfr-head-main">
          <span class="wfr-dot" :class="`st-${summary.status}`" aria-hidden="true" />
          <strong class="wfr-title" :title="summary.title">{{ summary.title }}</strong>
          <span class="wfr-chip">{{ statusLabel }}</span>
          <span v-if="summary.submissionReady" class="wfr-chip is-ok">可提交</span>
        </div>
        <div class="wfr-head-actions">
          <button type="button" class="wfr-btn" :disabled="busy" @click="load">刷新</button>
          <button
            type="button"
            class="wfr-btn is-danger"
            :disabled="stopping || ['completed', 'failed', 'stopped'].includes(summary.status)"
            :aria-label="stopArmed ? '确认停止运行' : '停止运行'"
            @click="stopRun"
          >{{ stopArmed ? '确认停止' : '停止运行' }}</button>
        </div>
      </header>

      <p class="wfr-meta">
        <span>{{ summary.stage }}</span>
        <span v-if="summary.activeOperation">· {{ summary.activeOperation }}</span>
        <span>· {{ summary.progress.completed }}/{{ summary.progress.total }}{{ summary.progress.unit ? ` ${summary.progress.unit}` : ' 步' }}</span>
        <span>· {{ summary.usage.steps }} 次模型调用 · {{ tokenLabel }} tokens</span>
        <span>· 子代理 {{ subagentLabel }}</span>
        <span>· {{ artifactsLabel }}</span>
        <span :class="{ 'wfr-budget-over': summary.budget.exceeded }">· 预算 {{ summary.budget.label }}</span>
      </p>
      <p v-if="summary.budget.exceeded" class="wfr-inline-error" role="alert">预算超限：运行已暂停，请在会话中调整预算后继续</p>
      <p v-if="error" class="wfr-inline-error" role="alert">{{ error }}</p>

      <div class="wfr-body" :class="`is-${variant}`">
        <div v-if="variant === 'wide'" class="wfr-stepper" role="list" aria-label="阶段进度">
          <button
            v-for="(stage, index) in stageList"
            :key="stage.id"
            type="button"
            class="wfr-step"
            :class="[`st-${stage.state}`, { active: stage.id === activeStageId }]"
            role="listitem"
            @click="toggleStage(stage.id)"
          >
            <span class="wfr-step-dot" aria-hidden="true" />
            <span class="wfr-step-label">{{ stage.label }}</span>
            <span class="wfr-step-count">{{ stage.done }}/{{ stage.total }}</span>
            <span v-if="index < stageList.length - 1" class="wfr-step-line" aria-hidden="true" />
          </button>
        </div>

        <div class="wfr-stages" :class="`is-${variant}`">
          <article v-for="stage in stageList" :key="stage.id" class="wfr-stage" :class="`st-${stage.state}`">
            <button type="button" class="wfr-stage-head" :aria-expanded="isOpen(stage)" @click="toggleStage(stage.id)">
              <span class="wfr-stage-dot" aria-hidden="true" />
              <span class="wfr-stage-name">{{ stage.label }}</span>
              <span class="wfr-stage-count">{{ stage.done }}/{{ stage.total }}</span>
            </button>

            <ul v-if="isOpen(stage)" class="wfr-tasks">
              <li v-for="task in stage.tasks" :key="task.id" class="wfr-task" :class="`st-${task.state}`">
                <span class="wfr-task-mark" aria-hidden="true">{{ task.state === 'completed' ? '✓' : task.state === 'running' ? '◐' : '○' }}</span>
                <span class="wfr-avatar" :style="{ background: avatarColor(task.assignee || '队') }" aria-hidden="true">{{ initial(task.assignee || '队') }}</span>
                <span class="wfr-task-main">
                  <span class="wfr-task-title" :title="task.subject">{{ task.subject }}</span>
                  <span class="wfr-task-sub">
                    {{ TASK_KIND_LABEL[task.kind] ?? '工作' }} · {{ TASK_STATE_LABEL[task.state] ?? task.state }}
                    <template v-if="task.assignee"> · {{ task.assignee }}</template>
                    <template v-if="task.attempt > 1"> · 第 {{ task.attempt }} 次</template>
                    <template v-if="task.dependencies > 0"> · 依赖 {{ task.dependencies }} 项</template>
                  </span>
                  <span v-if="task.note" class="wfr-task-note" :title="task.note">{{ task.note }}</span>
                </span>
              </li>
            </ul>
          </article>
          <p v-if="stageList.length === 0" class="wfr-state">该运行还没有部署任务图</p>
        </div>
      </div>

      <footer class="wfr-foot">
        <span class="wfr-foot-title">产物</span>
        <span class="wfr-foot-count">{{ artifactsLabel }}</span>
        <span v-if="summary.artifacts === 0" class="wfr-foot-empty">暂无数据</span>
        <span v-else class="wfr-foot-empty">在会话画布中查看产物预览与日志</span>
      </footer>
    </template>
  </section>
</template>

<style scoped>
.wfr { display: flex; flex-direction: column; gap: 8px; font-size: 13px; color: var(--color-ink-1); }
.wfr-state { padding: 18px 4px; color: var(--color-ink-3); font-size: 12.5px; }
.wfr-state.is-error { color: var(--color-danger, #a32d2d); }
.wfr-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.wfr-head-main { display: flex; align-items: center; gap: 6px; min-width: 0; }
.wfr-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--color-ink-4); flex: none; }
.wfr-dot.st-running { background: #1d9e75; }
.wfr-dot.st-paused, .wfr-dot.st-blocked { background: #ba7517; }
.wfr-dot.st-completed { background: #185fa5; }
.wfr-dot.st-failed { background: #a32d2d; }
.wfr-title { font-size: 13.5px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wfr-chip { padding: 1px 6px; border-radius: 6px; background: var(--color-surface-2, rgba(0,0,0,0.05)); color: var(--color-ink-3); font-size: 11px; flex: none; }
.wfr-chip.is-ok { background: rgba(29,158,117,0.14); color: #0f6e56; }
.wfr-head-actions { display: flex; gap: 6px; flex: none; }
.wfr-btn { height: var(--btn-h-sm, 24px); padding: 0 10px; border: 1px solid var(--color-stroke-1); border-radius: 8px; background: var(--color-surface-1); color: var(--color-ink-1); font-size: 12px; cursor: pointer; }
.wfr-btn:hover:not(:disabled) { border-color: var(--color-accent); color: var(--color-accent); }
.wfr-btn.is-danger { border-color: color-mix(in srgb, var(--color-danger, #a32d2d) 45%, transparent); color: var(--color-danger, #a32d2d); }
.wfr-btn:disabled { opacity: .5; cursor: not-allowed; }
.wfr-meta { display: flex; flex-wrap: wrap; gap: 4px 6px; margin: 0; color: var(--color-ink-3); font-size: 11.5px; }
.wfr-budget-over { color: var(--color-danger, #a32d2d); font-weight: 500; }
.wfr-inline-error { margin: 0; color: var(--color-danger, #a32d2d); font-size: 11.5px; }
.wfr-body.is-wide { display: grid; gap: 10px; }
.wfr-stepper { display: flex; flex-wrap: wrap; gap: 6px 12px; }
.wfr-step { display: inline-flex; align-items: center; gap: 6px; padding: 0; border: 0; background: none; color: var(--color-ink-2); font-size: 12px; cursor: pointer; }
.wfr-step-dot { width: 10px; height: 10px; border-radius: 50%; border: 1.5px solid var(--color-stroke-2); }
.wfr-step.st-done .wfr-step-dot { background: #1d9e75; border-color: #1d9e75; }
.wfr-step.st-active .wfr-step-dot { background: #ba7517; border-color: #ba7517; }
.wfr-step.active .wfr-step-label { color: var(--color-ink-1); font-weight: 500; }
.wfr-step-count { color: var(--color-ink-4); font-size: 11px; }
.wfr-step-line { width: 18px; height: 1px; background: var(--color-stroke-2); }
.wfr-stages.is-wide { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 8px; align-items: start; }
.wfr-stages.is-narrow { display: flex; flex-direction: column; gap: 4px; }
.wfr-stage { display: flex; flex-direction: column; gap: 4px; padding: 6px 8px; border: 1px solid var(--color-stroke-1); border-radius: 10px; background: var(--color-surface-1); }
.wfr-stage.st-active { border-color: color-mix(in srgb, #ba7517 45%, transparent); }
.wfr-stage-head { display: flex; align-items: center; gap: 6px; padding: 0; border: 0; background: none; color: inherit; font-size: 12.5px; cursor: pointer; text-align: left; }
.wfr-stage-dot { width: 10px; height: 10px; border-radius: 50%; border: 1.5px solid var(--color-stroke-2); flex: none; }
.wfr-stage.st-done .wfr-stage-dot { background: #1d9e75; border-color: #1d9e75; }
.wfr-stage.st-active .wfr-stage-dot { background: #ba7517; border-color: #ba7517; }
.wfr-stage-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wfr-stage-count { color: var(--color-ink-4); font-size: 11px; }
.wfr-tasks { display: flex; flex-direction: column; gap: 3px; margin: 0; padding: 0; list-style: none; }
.wfr-task { display: flex; align-items: flex-start; gap: 6px; padding: 4px 6px; border-radius: 8px; background: var(--color-surface-2, rgba(0,0,0,0.03)); }
.wfr-task.st-running { background: rgba(24,95,165,0.08); }
.wfr-task.st-failed { background: rgba(163,45,45,0.08); }
.wfr-task-mark { flex: none; width: 12px; color: var(--color-ink-3); font-size: 11px; line-height: 1.5; }
.wfr-task.st-completed .wfr-task-mark { color: #0f6e56; }
.wfr-avatar { flex: none; width: 18px; height: 18px; border-radius: 6px; color: #fff; font-size: 11px; display: inline-flex; align-items: center; justify-content: center; }
.wfr-task-main { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.wfr-task-title { font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wfr-task-sub { color: var(--color-ink-3); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wfr-task-note { color: var(--color-warn, #854f0b); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wfr-foot { display: flex; align-items: center; gap: 8px; padding-top: 6px; border-top: 0.5px solid var(--color-stroke-1); font-size: 11.5px; color: var(--color-ink-3); }
.wfr-foot-title { color: var(--color-ink-2); }
.wfr-foot-count { color: var(--color-ink-2); }
.wfr-foot-empty { margin-left: auto; }
</style>
