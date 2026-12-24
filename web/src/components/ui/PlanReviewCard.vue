<script setup lang="ts">
import { computed } from 'vue'
import { usePlugins } from '../../stores/plugins'
import { useWorkbench } from '../../stores/workbench'
import { useWorkspace } from '../../stores/workspace'
import { APP_ICONS, ICON_SIZE, ICON_STROKE_WIDTH } from '../../lib/icons'

/**
 * 待确认计划卡（紧凑版）：默认只显示标题与一段预览，
 * 「查看完整计划 →」在右侧边栏展开完整计划（含步/动作明细）。
 */
const ws = useWorkspace()
const plugins = usePlugins()
const workbench = useWorkbench()

const plan = computed(() => ws.sessionPlan)
const approval = computed(() => ws.sessionApproval)
const pending = computed(() => approval.value?.status === 'pending' && approval.value.kind !== 'destructive' && plan.value !== null)
const run = computed(() => ws.sessionRun)
const clarification = computed(() => ws.pendingClarification)

const PURPOSE_LABEL: Record<string, string> = {
  baseline: '基线',
  comparison: '对比',
  ablation: '消融',
  main: '主实验',
}

const firstExperiment = computed(() => plan.value?.experiments[0] ?? null)
const preview = computed(() => {
  const experiment = firstExperiment.value
  if (!experiment) return plan.value?.evidenceCriteria.join('；') ?? ''
  const metrics = experiment.metrics.length > 0 ? ` · 指标 ${experiment.metrics.join('/')}` : ''
  return `[${PURPOSE_LABEL[experiment.purpose] ?? experiment.purpose}] ${experiment.title} — ${experiment.evaluationCommand}${metrics}`
})

function openFullPlan(): void {
  workbench.setDockCollapsed(false)
  plugins.openPane('session-plan')
}

function approve() { void ws.reviewPlan('approve') }
function revise() { void ws.reviewPlan('revise') }
</script>

<template>
  <section v-if="pending && plan" class="plan-review" aria-label="待确认科研计划">
    <header class="plan-review-head">
      <component :is="APP_ICONS.book" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
      <strong>待确认计划 v{{ plan.version }}</strong>
      <span v-if="run" class="plan-review-run">运行 {{ run.status }} · 阶段 {{ run.stage }}</span>
    </header>

    <h3 class="plan-title">{{ plan.objective }}</h3>

    <p v-if="preview" class="plan-preview">{{ preview }}</p>

    <div class="plan-open-row">
      <button type="button" class="plan-open-full" @click="openFullPlan">查看完整计划 →</button>
    </div>

    <div class="plan-review-actions">
      <textarea
        v-model="ws.planFeedback"
        rows="2"
        aria-label="计划反馈"
        placeholder="补充要求或说明需要修改的地方"
      />
      <div class="plan-review-buttons">
        <button type="button" class="plan-review-approve" :disabled="ws.reviewBusy" @click="approve">批准计划</button>
        <button type="button" :disabled="ws.reviewBusy" @click="revise">提交修订</button>
      </div>
    </div>
  </section>

  <ul v-else-if="clarification.length > 0" class="plan-clarify" aria-label="待补充的科研条件">
    <li v-for="item in clarification" :key="item">待补充：{{ item }}</li>
  </ul>
</template>

<style scoped>
.plan-review { width: 100%; margin: 0 0 10px; padding: 12px 14px; border: 1px solid var(--color-accent-line); border-radius: 12px; background: var(--color-surface-1); box-shadow: 0 5px 20px var(--color-shadow); }
.plan-review-head { display: flex; align-items: center; gap: 8px; color: var(--color-accent-ink); font-size: 12px; }
.plan-review-head strong { font-size: 13px; }
.plan-review-run { margin-left: auto; color: var(--color-ink-3); font-family: var(--font-mono); font-size: 10px; }
.plan-title { margin: 8px 0 6px; font-size: 14px; font-weight: 600; line-height: 1.45; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.plan-preview { margin: 0 0 10px; color: var(--color-ink-2); font-size: 12.5px; line-height: 1.55; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; }
.plan-open-row { display: flex; justify-content: center; margin-bottom: 10px; }
.plan-open-full { padding: 6px 18px; border: 1px solid var(--color-stroke-2); border-radius: 999px; background: var(--color-surface-0); color: var(--color-ink-1); font-size: 12.5px; cursor: pointer; }
.plan-open-full:hover { border-color: var(--color-accent); color: var(--color-accent); }
.plan-review-actions { display: flex; flex-direction: column; gap: 8px; }
.plan-review-actions textarea { width: 100%; box-sizing: border-box; padding: 8px 10px; border: 1px solid var(--color-stroke-2); border-radius: 10px; background: var(--color-surface-0); color: var(--color-ink-1); font-family: var(--font-sans); font-size: 12.5px; line-height: 1.5; resize: vertical; }
.plan-review-buttons { display: flex; justify-content: flex-end; gap: 8px; }
.plan-review-approve, .plan-review-buttons button { padding: 6px 14px; border-radius: 10px; font-size: 12.5px; cursor: pointer; }
.plan-review-approve { border: 1px solid transparent; background: var(--color-accent); color: var(--color-on-accent); }
.plan-review-buttons button:last-child { border: 1px solid var(--color-stroke-2); background: var(--color-surface-0); color: var(--color-ink-1); }
.plan-review-buttons button:disabled { opacity: .5; cursor: not-allowed; }
.plan-clarify { width: 100%; margin: 0 0 10px; padding: 8px 14px 8px 28px; border: 1px solid var(--color-stroke-1); border-radius: 10px; background: var(--color-surface-2); color: var(--color-ink-2); font-size: 11px; line-height: 1.6; }
</style>
