<script setup lang="ts">
/**
 * 诊断子页（u-e30 V19）：span 瀑布 + 异常标记 + 根因结论 + 冷启动/自进化前后对比。
 * - 只读展示（P1）：数据源 cluster.diagnostics（cluster.diag_report，snake_case 与后端一致），
 *   RPC 不可达或旧报告缺少 spans 时保持空态；span 瀑布来自报告中的真实轨迹；
 * - 前后对比：冷启动 vs 自进化后 detection/attribution 双柱 + 收敛曲线（accuracySeries）；
 * - 运行：cluster.runDiagMatrix 驱动 cluster.diag_run（含自进化闭环）。
 * 颜色只用既有 CSS 变量，无硬编码色值。
 */
import { computed, ref, watch } from 'vue';
import { useCluster } from '../../stores/cluster';
import {
  DIAG_ANOMALY_META,
  DIAG_ROOT_TYPE_META,
  DIAG_SCENARIO_LABEL,
  DIAG_SPAN_KIND_LABEL,
} from '../../lib/labels';
import type { DiagnosticCaseJson, DiagSpanRow } from '../../lib/cluster-types';
import PanelState from '../ui/PanelState.vue';

const cluster = useCluster();

const report = computed(() => cluster.diagnostics);
const evolution = computed(() => cluster.diagEvolution);
const running = computed(() => cluster.running);
const loading = computed(() => cluster.diagnosticsLoading);
const selectedId = ref<string | null>(null);

const cases = computed(() => report.value?.cases ?? []);

/** 选中的用例（缺省第一个） */
const selected = computed<DiagnosticCaseJson | null>(() => {
  if (cases.value.length === 0) return null;
  return cases.value.find((c) => c.fault_id === selectedId.value) ?? cases.value[0] ?? null;
});

/** span 瀑布（后端报告中的真实轨迹） */
const spans = computed<DiagSpanRow[]>(() => selected.value?.spans ?? []);

/** 场景分组的用例（供 chips 选择） */
const grouped = computed(() => {
  const map = new Map<string, DiagnosticCaseJson[]>();
  for (const c of cases.value) {
    const arr = map.get(c.scenario) ?? [];
    arr.push(c);
    map.set(c.scenario, arr);
  }
  return [...map.entries()];
});

/** 前后对比柱（冷启动 vs 自进化） */
const compareBars = computed(() => {
  const r = report.value;
  if (!r) return [];
  return [
    { label: '检测准确率', cold: r.cold_start.detection_accuracy, evolved: r.evolved.detection_accuracy },
    { label: '归因准确率', cold: r.cold_start.attribution_accuracy, evolved: r.evolved.attribution_accuracy },
  ];
});

/** 收敛曲线（accuracySeries，每轮一步） */
const series = computed(() => evolution.value?.accuracySeries ?? []);

/** 七指标摘要 */
const metrics = computed(() => {
  const r = report.value;
  if (!r) return null;
  return {
    covered: r.covered_types.length,
    passed: r.passed,
    total: r.total,
    improve: r.evolution.improve_pct,
    cv: r.evolution.cv,
    reduction: r.manual_effort.reduction_pct,
    noRegression: r.evolution.no_regression,
  };
});

watch(
  cases,
  (cs) => {
    if (cs.length > 0 && !selectedId.value) selectedId.value = cs[0]!.fault_id;
  },
  { immediate: true },
);

function run() {
  void cluster.runDiagMatrix();
}

function fmtPct(v: number): string {
  return `${Math.round(v * 100)}%`;
}
</script>

<template>
  <div class="diag-shell flex h-full flex-col gap-2 overflow-y-auto p-3">
    <!-- 顶部：运行 + 七指标摘要 -->
    <div class="diag-header glass-soft flex shrink-0 items-center gap-3 rounded-xl px-3 py-2">
      <div class="diag-heading flex flex-col gap-0.5">
        <span class="text-micro text-ink-5">故障诊断 · 越用越准</span>
        <span class="font-mono text-micro text-ink-4">diag:{{ report?.scenario ?? '—' }}</span>
      </div>
      <div class="diag-summary flex flex-1 flex-wrap items-center gap-1.5 font-mono text-micro">
        <template v-if="metrics">
          <span class="rounded-lg px-2 py-1" :style="{ background: 'var(--color-surface-2)', color: 'var(--color-ink-3)' }">
            覆盖 <b :style="{ color: 'var(--color-leaf)' }">{{ metrics.covered }}</b> 类
          </span>
          <span class="rounded-lg px-2 py-1" :style="{ background: 'var(--color-surface-2)', color: 'var(--color-ink-3)' }">
            用例 <b :style="{ color: metrics.passed === metrics.total ? 'var(--color-ok)' : 'var(--color-danger)' }">{{ metrics.passed }}/{{ metrics.total }}</b>
          </span>
          <span class="rounded-lg px-2 py-1" :style="{ background: 'var(--color-surface-2)', color: 'var(--color-ink-3)' }">
            提升 <b :style="{ color: 'var(--color-accent)' }">{{ metrics.improve.toFixed(0) }}%</b>
          </span>
          <span class="rounded-lg px-2 py-1" :style="{ background: 'var(--color-surface-2)', color: 'var(--color-ink-3)' }">
            CV <b :style="{ color: metrics.cv <= 0.1 ? 'var(--color-ok)' : 'var(--color-danger)' }">{{ metrics.cv.toFixed(3) }}</b>
          </span>
          <span class="rounded-lg px-2 py-1" :style="{ background: 'var(--color-surface-2)', color: 'var(--color-ink-3)' }">
            降幅 <b :style="{ color: 'var(--color-leaf)' }">{{ fmtPct(metrics.reduction) }}</b>
          </span>
          <span class="rounded-lg px-2 py-1" :style="{ background: 'var(--color-surface-2)', color: metrics.noRegression ? 'var(--color-ok)' : 'var(--color-danger)' }">
            {{ metrics.noRegression ? '无退化' : '有退化' }}
          </span>
        </template>
        <span v-else class="rounded-lg px-2 py-1 bg-surface-2 text-ink-4">{{ loading ? '读取中…' : '未运行 —— 点击「运行诊断」' }}</span>
      </div>
      <button
        @click="run"
        :disabled="running || loading"
        class="diag-run-btn rounded-lg border px-3 py-1.5 font-mono text-code font-semibold transition-all"
        :style="running
          ? { borderColor: 'var(--color-stroke-2)', color: 'var(--color-ink-5)', background: 'var(--color-surface-2)', cursor: 'not-allowed' }
          : { borderColor: 'var(--color-accent)', color: 'var(--color-accent)' }"
        data-testid="diag-run-btn"
      >{{ running ? '运行中…' : loading ? '读取中…' : '▶ 运行诊断' }}</button>
    </div>

    <div v-if="loading && !report" class="glass-soft shrink-0 rounded-xl">
      <PanelState kind="loading" title="正在读取诊断报告" description="等待 runtime 返回报告、收敛数据与逐条 span 轨迹。" />
    </div>

    <!-- 前后对比：冷启动 vs 自进化 -->
    <div v-if="report" class="glass-soft shrink-0 rounded-xl p-3">
      <div class="mb-1.5 flex items-center justify-between text-code font-semibold text-ink-2">
        <span>冷启动 vs 自进化后 · 前后对比</span>
        <span v-if="evolution" class="font-mono text-micro text-ink-4">
          {{ evolution.rounds }} 轮收敛 · 提升 {{ evolution.improvePct.toFixed(0) }}% · CV {{ evolution.cv.toFixed(3) }}
        </span>
      </div>
      <div v-if="compareBars.length" class="diag-compare flex gap-4">
        <div v-for="bar in compareBars" :key="bar.label" class="flex flex-1 flex-col gap-1" :data-testid="`diag-compare-${bar.label}`">
          <div class="flex items-center justify-between font-mono text-micro text-ink-4">
            <span>{{ bar.label }}</span>
            <span>{{ fmtPct(bar.cold) }} → {{ fmtPct(bar.evolved) }}</span>
          </div>
          <div class="flex h-6 items-end gap-1">
            <div class="flex flex-1 flex-col justify-end">
              <div class="rounded-t bg-surface-2" :style="{ height: `${bar.cold * 100}%` }" :title="`冷启动 ${fmtPct(bar.cold)}`" />
              <span class="text-center text-micro text-ink-5">冷</span>
            </div>
            <div class="flex flex-1 flex-col justify-end">
              <div class="rounded-t" :style="{ height: `${bar.evolved * 100}%`, background: 'linear-gradient(180deg, var(--color-accent), var(--color-leaf))' }" :title="`自进化后 ${fmtPct(bar.evolved)}`" />
              <span class="text-center text-micro text-ink-5">进化</span>
            </div>
          </div>
        </div>
        <!-- 收敛曲线（accuracySeries 迷你柱） -->
        <div v-if="series.length > 1" class="flex flex-1 flex-col gap-1">
          <div class="flex items-center justify-between font-mono text-micro text-ink-4">
            <span>收敛曲线（每轮）</span>
            <span>{{ series.map((s) => `${Math.round(s * 100)}%`).join(' → ') }}</span>
          </div>
          <div class="flex h-6 items-end gap-0.5">
            <div
              v-for="(s, i) in series"
              :key="i"
              class="w-full rounded-t"
              :style="{ height: `${s * 100}%`, background: i === series.length - 1 ? 'var(--color-leaf)' : 'var(--color-accent)' }"
              :title="`轮 ${i + 1}：${fmtPct(s)}`"
            />
          </div>
        </div>
      </div>
      <div v-else class="text-micro text-ink-4">尚无报告数据</div>
    </div>

    <!-- 用例选择 + span 瀑布 + 根因结论 -->
    <template v-if="selected">
      <div class="diag-case-picker glass-soft flex shrink-0 items-center gap-2 rounded-xl px-3 py-2">
        <label class="shrink-0 text-code font-semibold text-ink-2" for="diag-case-select">诊断用例</label>
        <select
          id="diag-case-select"
          v-model="selectedId"
          class="min-w-0 flex-1 rounded-lg border px-2 py-1.5 font-mono text-code bg-surface-2 border-stroke-2 text-ink-2"
          data-testid="diag-case-select"
        >
          <optgroup v-for="[scenario, cs] in grouped" :key="scenario" :label="DIAG_SCENARIO_LABEL[scenario] ?? scenario">
            <option v-for="c in cs" :key="c.fault_id" :value="c.fault_id">{{ c.fault_id }}</option>
          </optgroup>
        </select>
        <span class="shrink-0 font-mono text-micro text-ink-4">{{ cases.length }} 个用例</span>
      </div>

      <div class="diag-detail-grid grid min-h-0 grid-cols-2 gap-2">
        <!-- span 瀑布 -->
        <div class="glass-soft flex min-h-0 flex-col overflow-hidden rounded-xl">
          <div class="flex shrink-0 items-center justify-between px-3 py-1.5">
            <span class="text-code font-semibold text-ink-2">span 瀑布 · {{ selected.fault_id }}</span>
            <span class="font-mono text-micro text-ink-4">trace {{ selected.trace_id.slice(-12) }}…</span>
          </div>
          <div class="diag-span-list min-h-0 flex-1 overflow-auto px-3 pb-2">
            <div v-if="spans.length">
              <div
                v-for="sp in spans"
                :key="sp.span_id"
                class="flex items-center gap-2 rounded px-1.5 py-0.5 font-mono text-micro"
                :data-testid="`diag-span-${sp.seq}`"
                :style="sp.status === 'failed'
                  ? { background: 'var(--color-surface-3)', outline: '1px solid var(--color-danger)' }
                  : {}"
              >
              <span class="w-7 shrink-0 text-right text-ink-5">{{ sp.seq }}</span>
              <span class="w-16 shrink-0 text-accent">{{ DIAG_SPAN_KIND_LABEL[sp.kind] ?? sp.kind }}</span>
              <span class="w-20 shrink-0 text-micro text-ink-4">{{ sp.layer === 'orchestration' ? '编排层' : '执行层' }}</span>
              <span class="shrink-0 text-micro text-ink-4">{{ sp.node_id }}</span>
              <span
                v-if="sp.status === 'failed'"
                class="shrink-0 rounded-full px-1.5 py-0.5 text-micro"
                :style="{ background: 'var(--color-surface-2)', color: 'var(--color-danger)' }"
              >{{ DIAG_ANOMALY_META[sp.anomaly ?? '']?.label ?? sp.anomaly ?? '异常' }}</span>
              <span v-else-if="sp.status === 'pending'" class="shrink-0 text-warn">处理中</span>
              <span v-else class="shrink-0 text-leaf">✓</span>
              <span v-if="sp.anomaly || sp.error_code" class="flex-1 truncate text-right text-micro text-ink-5">{{ sp.error_code ?? sp.anomaly }}</span>
              </div>
            </div>
            <div v-else class="flex min-h-28 items-center justify-center px-4 text-center text-code text-ink-4">
              当前报告未包含逐条 span 轨迹。
            </div>
          </div>
        </div>

        <!-- 根因结论 -->
        <div class="diag-root-panel glass-soft flex min-h-0 flex-col gap-2 overflow-y-auto rounded-xl p-3">
          <div class="text-code font-semibold text-ink-2">根因结论 · 归因分析</div>
          <div class="flex flex-wrap gap-1.5">
            <div class="rounded-lg px-2 py-1.5" :style="{ background: 'var(--color-surface-2)' }">
              <div class="text-micro text-ink-5">真实根因（groundTruth）</div>
              <div class="font-mono text-code" :style="{ color: DIAG_ROOT_TYPE_META[selected.ground_truth_type]?.color ?? 'var(--color-ink-2)' }">
                {{ DIAG_ROOT_TYPE_META[selected.ground_truth_type]?.label ?? selected.ground_truth_type }}
              </div>
            </div>
            <div class="rounded-lg px-2 py-1.5" :style="{ background: 'var(--color-surface-2)' }">
              <div class="text-micro text-ink-5">诊断结论（归因）</div>
              <div class="font-mono text-code" :style="{ color: DIAG_ROOT_TYPE_META[selected.root_cause_type]?.color ?? 'var(--color-ink-2)' }">
                {{ DIAG_ROOT_TYPE_META[selected.root_cause_type]?.label ?? selected.root_cause_type }}
              </div>
            </div>
            <div class="rounded-lg px-2 py-1.5" :style="{ background: 'var(--color-surface-2)' }">
              <div class="text-micro text-ink-5">归因判定</div>
              <div
                class="font-mono text-code"
                :style="{ color: selected.accuracy.attribution_accuracy === 1 ? 'var(--color-ok)' : 'var(--color-danger)' }"
              >{{ selected.accuracy.attribution_accuracy === 1 ? '✓ 命中' : '✗ 偏差' }}</div>
            </div>
            <div class="rounded-lg px-2 py-1.5" :style="{ background: 'var(--color-surface-2)' }">
              <div class="text-micro text-ink-5">置信度</div>
              <div class="font-mono text-code" :style="{ color: 'var(--color-accent)' }">{{ selected.confidence.toFixed(2) }}</div>
            </div>
          </div>
          <div class="rounded-lg px-2 py-1.5 font-mono text-micro" :style="{ background: 'var(--color-surface-2)', color: 'var(--color-ink-3)' }">
            {{ selected.phenomenon.symptom }}
          </div>
          <div class="flex flex-wrap gap-1.5">
            <div class="rounded-lg px-2 py-1.5" :style="{ background: 'var(--color-surface-2)' }">
              <span class="text-micro text-ink-5">异常模式：</span>
              <span
                v-for="p in selected.phenomenon.anomaly_patterns"
                :key="p"
                class="mr-1 rounded-full px-1.5 py-0.5 text-micro"
                :style="{ background: 'var(--color-surface-2)', color: DIAG_ANOMALY_META[p]?.color ?? 'var(--color-ink-3)' }"
              >{{ DIAG_ANOMALY_META[p]?.label ?? p }}</span>
            </div>
          </div>
          <div class="rounded-lg px-2 py-1.5" :style="{ background: 'var(--color-surface-2)' }">
            <div class="text-micro text-ink-5">影响范围</div>
            <div class="flex flex-wrap gap-1 pt-1">
              <span v-for="n in selected.impact_scope.impacted_nodes" :key="n" class="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-micro text-danger">{{ n }}</span>
              <span v-for="t in selected.impact_scope.impacted_tasks" :key="t" class="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-micro text-ink-3">#{{ t }}</span>
            </div>
          </div>
          <div class="flex-1" />
          <div class="rounded-lg px-2 py-1.5 font-mono text-micro" :style="{ background: 'var(--color-surface-2)', color: 'var(--color-ink-5)' }">
            digest {{ selected.trace_digest }} · 报告 {{ selected.report_id }}
          </div>
        </div>
      </div>
    </template>
    <div v-else-if="!loading && !cluster.rpcOk" class="glass-soft flex flex-1 items-center justify-center rounded-xl">
      <PanelState kind="error" title="运行时不可达" description="诊断报告需要 runtime 连接，请检查服务后刷新。" />
    </div>
    <div v-else-if="!loading" class="glass-soft flex flex-1 items-center justify-center rounded-xl text-code text-ink-4">
      点击「运行诊断」执行故障注入 → 检测 → 追踪 → 根因定位 → 自进化闭环
    </div>
  </div>
</template>

<style scoped>
.diag-detail-grid {
  flex: 0 0 min(360px, 44vh);
  min-height: 240px;
}
.diag-header { min-width: 0; }
.diag-heading, .diag-summary { min-width: 0; }
.diag-run-btn { flex: 0 0 auto; }
.diag-compare > * { min-width: 0; }
.diag-span-list { scrollbar-gutter: stable; }
.diag-case-picker select:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 1px;
}
@media (max-width: 720px) {
  .diag-header {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: start;
  }
  .diag-heading { grid-column: 1; }
  .diag-run-btn { grid-column: 2; grid-row: 1; }
  .diag-summary { grid-column: 1 / -1; }
  .diag-compare {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
  }
  .diag-detail-grid {
    grid-template-columns: minmax(0, 1fr);
    flex: 0 0 auto;
    min-height: 0;
  }
  .diag-detail-grid > * { min-height: 240px; }
  .diag-case-picker { align-items: stretch; flex-wrap: wrap; }
  .diag-case-picker select { flex-basis: 100%; }
  .diag-case-picker span { margin-left: auto; }
}
</style>
