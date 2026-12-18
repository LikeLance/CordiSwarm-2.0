<script setup lang="ts">
/**
 * 完整计划面板（右栏）：目标、创新候选、实验与评价（步/动作明细）、资源与验收标准。
 * 数据来自 `ws.sessionPlan`（与会话内计划卡同源）；无计划时显示空态。
 */
import { computed } from 'vue'
import { useWorkspace } from '../../stores/workspace'
import { usePlugins } from '../../stores/plugins'

const ws = useWorkspace()
const plugins = usePlugins()

const paneReply = computed(() => {
  const raw = plugins.paneRaw['session-plan']
  return raw && typeof raw === 'object' ? raw as { plan?: typeof ws.sessionPlan; approval?: typeof ws.sessionApproval } : {}
})
const plan = computed(() => paneReply.value.plan ?? ws.sessionPlan)
const approval = computed(() => paneReply.value.approval ?? ws.sessionApproval)

const PURPOSE_LABEL: Record<string, string> = {
  baseline: '基线',
  comparison: '对比',
  ablation: '消融',
  main: '主实验',
}
/** 实验分组的步前缀：基线 A、对比 B、消融 C、主实验 M。 */
const PURPOSE_LETTER: Record<string, string> = { baseline: 'A', comparison: 'B', ablation: 'C', main: 'M' }

const resourceKindLabel: Record<string, string> = {
  dataset: '数据集',
  weights: '权重',
  model: '模型',
}

interface StepRow { id: string; action: string; chips: string[] }

/** 步/动作明细：每个实验展开为若干行（评价命令 + 调用参数 + 指标）。 */
const stepGroups = computed(() => {
  const planValue = plan.value
  if (!planValue) return []
  return planValue.experiments.map((experiment, groupIndex) => {
    const letter = PURPOSE_LETTER[experiment.purpose] ?? `G${groupIndex + 1}`
    const rows: StepRow[] = [
      { id: `${letter}1`, action: '数据', chips: [experiment.datasetRef] },
      { id: `${letter}2`, action: '模型', chips: [experiment.modelRef] },
      { id: `${letter}3`, action: '代码', chips: [experiment.codePath] },
      { id: `${letter}4`, action: '评价命令', chips: [experiment.evaluationCommand] },
      { id: `${letter}5`, action: '调用参数', chips: experiment.args ?? [] },
      { id: `${letter}6`, action: '指标', chips: experiment.metrics },
      { id: `${letter}7`, action: '依赖', chips: experiment.dependsOn ?? [] },
    ].filter((row) => row.chips.length > 0)
    return {
      id: experiment.id,
      letter,
      title: experiment.title,
      purpose: PURPOSE_LABEL[experiment.purpose] ?? experiment.purpose,
      rows,
    }
  })
})
</script>

<template>
  <div class="sp" aria-label="完整计划">
    <div v-if="!plan" class="sp-empty">当前会话没有待确认的计划</div>

    <template v-else>
      <header class="sp-head">
        <strong class="sp-title">{{ plan.objective }}</strong>
        <span class="sp-chip">v{{ plan.version }}</span>
      </header>

      <section class="sp-section" aria-label="创新候选">
        <p class="sp-section-title">创新候选</p>
        <ul class="sp-list">
          <li v-for="item in plan.hypotheses" :key="item.id">
            <span>{{ item.statement }}</span>
            <small v-if="item.rationale">{{ item.rationale }}</small>
          </li>
        </ul>
      </section>

      <section
        v-for="group in stepGroups"
        :key="group.id"
        class="sp-section"
        aria-label="实验步与动作"
      >
        <p class="sp-section-title">{{ group.purpose }} · {{ group.title }}</p>
        <table class="sp-steps" role="table">
          <thead>
            <tr><th scope="col">步</th><th scope="col">动作</th></tr>
          </thead>
          <tbody>
            <tr v-for="row in group.rows" :key="row.id">
              <td class="sp-step-id">{{ row.id }}</td>
              <td>
                <span class="sp-step-action">{{ row.action }}</span>
                <span class="sp-chips">
                  <code v-for="chip in row.chips" :key="chip">{{ chip }}</code>
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </section>

      <section v-if="plan.resourceAssignments.length" class="sp-section" aria-label="资源">
        <p class="sp-section-title">资源</p>
        <ul class="sp-list">
          <li v-for="item in plan.resourceAssignments" :key="item.id">
            <span>{{ resourceKindLabel[item.kind] ?? item.kind }}：{{ item.locator }}</span>
          </li>
        </ul>
      </section>

      <section v-if="plan.evidenceCriteria.length" class="sp-section" aria-label="验收标准">
        <p class="sp-section-title">验收标准</p>
        <ul class="sp-list">
          <li v-for="item in plan.evidenceCriteria" :key="item">{{ item }}</li>
        </ul>
      </section>

      <footer v-if="approval" class="sp-foot">
        <span class="sp-foot-chip">审批 {{ approval.status }}</span>
        <span class="sp-foot-digest" :title="approval.actionDigest">{{ approval.actionDigest.slice(0, 12) }}</span>
      </footer>
    </template>
  </div>
</template>

<style scoped>
.sp { display: flex; flex-direction: column; gap: 10px; font-size: 12.5px; color: var(--color-ink-1); }
.sp-empty { padding: 18px 4px; color: var(--color-ink-3); font-size: 12.5px; }
.sp-head { display: flex; align-items: flex-start; gap: 6px; }
.sp-title { margin: 0; font-size: 13.5px; font-weight: 600; line-height: 1.5; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; }
.sp-chip { flex: none; padding: 1px 6px; border-radius: 6px; background: var(--color-surface-2, rgba(0,0,0,0.05)); color: var(--color-ink-3); font-size: 11px; }
.sp-section { display: flex; flex-direction: column; gap: 4px; padding: 8px 0; border-top: 0.5px solid var(--color-stroke-1); }
.sp-section-title { margin: 0; font-size: 12px; color: var(--color-ink-3); }
.sp-list { display: flex; flex-direction: column; gap: 4px; margin: 0; padding-left: 14px; line-height: 1.55; }
.sp-list small { display: block; color: var(--color-ink-3); }
.sp-steps { width: 100%; border-collapse: collapse; font-size: 11.5px; }
.sp-steps th { padding: 2px 6px; text-align: left; color: var(--color-ink-3); font-weight: 500; border-bottom: 0.5px solid var(--color-stroke-1); }
.sp-steps td { padding: 6px; border-bottom: 0.5px solid var(--color-stroke-1); vertical-align: top; }
.sp-step-id { width: 34px; font-family: var(--font-mono); color: var(--color-ink-2); }
.sp-step-action { display: block; margin-bottom: 3px; }
.sp-chips { display: flex; flex-wrap: wrap; gap: 3px; }
.sp-chips code { padding: 1px 5px; border-radius: 5px; background: var(--color-surface-2, rgba(0,0,0,0.05)); color: var(--color-ink-2); font-family: var(--font-mono); font-size: 10.5px; overflow-wrap: anywhere; }
.sp-foot { display: flex; align-items: center; gap: 8px; padding-top: 6px; border-top: 0.5px solid var(--color-stroke-1); font-size: 11px; color: var(--color-ink-3); }
.sp-foot-chip { padding: 1px 6px; border-radius: 6px; background: var(--color-surface-2, rgba(0,0,0,0.05)); }
.sp-foot-digest { font-family: var(--font-mono); }
</style>
