<script setup lang="ts">
/**
 * 评测子页（u-e31 W19）：五维评分卡 + 漂移诊断矩阵 + 优化前后对比 + 分层归因 + 用例全表。
 * - 只读展示（P1）：数据源 cluster.evalReport（cluster.eval_report，snake_case 与后端 eval-report.json 一致），
 *   RPC 不可达时保持空态；
 * - 五维评分卡：correctness/reliability/consistency/resource/roi 横向条形（值 = five_dim）；
 * - 漂移诊断：report.drift 混淆矩阵（groundTruth → predicted）+ accuracy/fp；
 * - 优化前后对比：evolution.quality_series 首末点（冷启动 vs 自进化后）+ 逐轮收敛迷你柱
 *   + repeats 重复优化次数与 composite_cv + manual_effort 人工介入降幅；
 * - 运行：cluster.runEval 驱动 cluster.eval_run（全链路评测 → 落盘 eval-report.json）。
 * 颜色只用既有 CSS 变量，无硬编码色值。
 */
import { computed } from 'vue';
import { useCluster } from '../../stores/cluster';
import {
  DIAG_SCENARIO_LABEL,
  EVAL_CASE_KIND_META,
  EVAL_DIMENSION_META,
  EVAL_DRIFT_META,
  EVAL_LAYER_LABEL,
} from '../../lib/labels';
import PanelState from '../ui/PanelState.vue';

const cluster = useCluster();

const report = computed(() => cluster.evalReport);
const running = computed(() => cluster.running);
const loading = computed(() => cluster.evalLoading);

/** 顶部摘要指标 */
const summary = computed(() => {
  const r = report.value;
  if (!r) return null;
  return {
    dims: r.dimension_count,
    passed: r.cases.filter((c) => c.passed).length,
    total: r.cases.length,
    composite: r.suite.composite,
    rho: r.spearman_oracle.rho,
    improve: r.evolution.improve_pct,
    cv: r.evolution.cv,
    noRegression: r.evolution.no_regression,
    reduction: r.manual_effort.reduction_pct,
    seed: r.seed,
  };
});

/** 五维评分卡（维度顺序 = 报告 dimensions） */
const dims = computed(() => {
  const r = report.value;
  if (!r) return [];
  return r.dimensions.map((d) => ({
    key: d,
    label: EVAL_DIMENSION_META[d]?.label ?? d,
    value: r.five_dim[d] ?? 0,
    color: EVAL_DIMENSION_META[d]?.color ?? 'var(--color-accent)',
    hint: EVAL_DIMENSION_META[d]?.hint ?? '',
  }));
});

/** 漂移混淆矩阵展示（行 = 真实 groundTruth；列 = 预测 predicted） */
const drift = computed(() => {
  const r = report.value;
  if (!r) return null;
  const confusion = r.drift.confusion ?? {};
  const rowKinds = Object.keys(confusion).filter((k) => k in EVAL_DRIFT_META);
  const predSet = new Set<string>();
  for (const m of Object.values(confusion)) for (const k of Object.keys(m)) predSet.add(k);
  const colKinds = Object.keys(EVAL_DRIFT_META).filter((k) => predSet.has(k));
  const rows = rowKinds.map((gt) => ({
    gt,
    label: EVAL_DRIFT_META[gt]?.label ?? gt,
    color: EVAL_DRIFT_META[gt]?.color ?? 'var(--color-ink-3)',
    cells: colKinds.map((p) => confusion[gt]?.[p] ?? 0),
  }));
  return {
    rows,
    colKinds,
    accuracy: r.drift.accuracy,
    fp: r.drift.false_positive_rate,
    total: r.drift.total,
  };
});

/** 优化闭环：冷启动 = quality_series 首点，进化后 = 末点 */
const qualitySeries = computed(() => report.value?.evolution.quality_series ?? []);
const coldComposite = computed(() => {
  const q = qualitySeries.value;
  return q.length > 0 ? (q[0] ?? 0) : (report.value?.suite.composite ?? 0);
});
const evolvedComposite = computed(() => {
  const q = qualitySeries.value;
  return q.length > 0 ? (q[q.length - 1] ?? 0) : (report.value?.suite.composite ?? 0);
});

/** 分层归因（share 降序条形） */
const attribution = computed(() => report.value?.attribution ?? []);
const compAccuracy = computed(() => report.value?.component_identification.accuracy ?? 0);
const rootAccuracy = computed(() => report.value?.root_attribution.accuracy ?? 0);

/** 用例全表（按场景分组） */
const groupedCases = computed(() => {
  const r = report.value;
  if (!r) return [];
  const map = new Map<string, typeof r.cases>();
  for (const c of r.cases) {
    const arr = map.get(c.scenario) ?? [];
    arr.push(c);
    map.set(c.scenario, arr);
  }
  return [...map.entries()];
});

function run() {
  void cluster.runEval();
}

function fmtPct(v: number): string {
  return `${Math.round(v * 100)}%`;
}

function fmtPct1(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}
</script>

<template>
  <div class="flex h-full flex-col gap-2 overflow-y-auto p-3">
    <!-- 顶部：运行 + 摘要指标 -->
    <div class="eval-header glass-soft flex shrink-0 items-center gap-3 rounded-xl px-3 py-2">
      <div class="eval-heading flex flex-col gap-0.5">
        <span class="text-micro text-ink-5">Agent 评测 · 可控自进化 · 永不退化</span>
        <span class="font-mono text-micro text-ink-4">eval:{{ report?.scenario ?? '—' }} · seed {{ report?.seed ?? cluster.seed }}</span>
      </div>
      <div class="eval-summary flex flex-1 flex-wrap items-center gap-1.5 font-mono text-micro">
        <template v-if="summary">
          <span class="rounded-lg px-2 py-1" :style="{ background: 'var(--color-surface-2)', color: 'var(--color-ink-3)' }">
            五维 <b :style="{ color: 'var(--color-leaf)' }">{{ summary.dims }}</b>
          </span>
          <span class="rounded-lg px-2 py-1" :style="{ background: 'var(--color-surface-2)', color: 'var(--color-ink-3)' }">
            用例 <b :style="{ color: summary.passed === summary.total ? 'var(--color-ok)' : 'var(--color-danger)' }">{{ summary.passed }}/{{ summary.total }}</b>
          </span>
          <span class="rounded-lg px-2 py-1" :style="{ background: 'var(--color-surface-2)', color: 'var(--color-ink-3)' }">
            composite <b :style="{ color: 'var(--color-accent)' }">{{ summary.composite.toFixed(3) }}</b>
          </span>
          <span class="rounded-lg px-2 py-1" :style="{ background: 'var(--color-surface-2)', color: 'var(--color-ink-3)' }">
            Spearman <b :style="{ color: summary.rho >= 0.8 ? 'var(--color-ok)' : 'var(--color-danger)' }">{{ summary.rho.toFixed(3) }}</b>
          </span>
          <span class="rounded-lg px-2 py-1" :style="{ background: 'var(--color-surface-2)', color: 'var(--color-ink-3)' }">
            提升 <b :style="{ color: 'var(--color-accent)' }">{{ summary.improve.toFixed(0) }}%</b>
          </span>
          <span class="rounded-lg px-2 py-1" :style="{ background: 'var(--color-surface-2)', color: 'var(--color-ink-3)' }">
            CV <b :style="{ color: summary.cv <= 0.1 ? 'var(--color-ok)' : 'var(--color-danger)' }">{{ summary.cv.toFixed(3) }}</b>
          </span>
          <span class="rounded-lg px-2 py-1" :style="{ background: 'var(--color-surface-2)', color: 'var(--color-ink-3)' }">
            降幅 <b :style="{ color: 'var(--color-leaf)' }">{{ fmtPct1(summary.reduction) }}</b>
          </span>
          <span class="rounded-lg px-2 py-1" :style="{ background: 'var(--color-surface-2)', color: summary.noRegression ? 'var(--color-ok)' : 'var(--color-danger)' }">
            {{ summary.noRegression ? '无退化' : '有退化' }}
          </span>
        </template>
        <span v-else class="rounded-lg px-2 py-1 bg-surface-2 text-ink-4">{{ loading ? '读取中…' : '未运行 —— 点击「运行评测」' }}</span>
      </div>
      <button
        @click="run"
        :disabled="running || loading"
        class="eval-run-btn rounded-lg border px-3 py-1.5 font-mono text-code font-semibold transition-all"
        :style="running
          ? { borderColor: 'var(--color-stroke-2)', color: 'var(--color-ink-5)', background: 'var(--color-surface-2)', cursor: 'not-allowed' }
          : { borderColor: 'var(--color-accent)', color: 'var(--color-accent)' }"
        data-testid="eval-run-btn"
      >{{ running ? '运行中…' : loading ? '读取中…' : '▶ 运行评测' }}</button>
    </div>

    <div v-if="loading && !report" class="glass-soft shrink-0 rounded-xl">
      <PanelState kind="loading" title="正在读取评测报告" description="等待 runtime 返回评分、漂移矩阵与收敛数据。" />
    </div>

    <template v-else-if="report">
      <!-- 五维评分卡 -->
      <div class="glass-soft shrink-0 rounded-xl p-3">
        <div class="mb-1.5 flex items-center justify-between text-code font-semibold text-ink-2">
          <span>五维量化评测 · 评分卡</span>
          <span class="font-mono text-micro text-ink-4">
            composite = 0.30×正确 + 0.20×可靠 + 0.15×一致 + 0.15×资源 + 0.20×ROI
          </span>
        </div>
        <div class="flex flex-col gap-1.5">
          <div v-for="d in dims" :key="d.key" class="flex items-center gap-2" :data-testid="`eval-dim-${d.key}`">
            <span class="w-14 shrink-0 text-micro text-ink-3" :title="d.hint">{{ d.label }}</span>
            <div class="flex h-5 flex-1 items-center gap-1">
              <div class="h-full flex-1 overflow-hidden rounded" :style="{ background: 'var(--color-surface-2)', border: '1px solid var(--color-stroke-1)' }">
                <div
                  class="h-full rounded-l transition-all"
                  :style="{ width: `${d.value * 100}%`, background: `linear-gradient(90deg, ${d.color}, ${d.color})` }"
                />
              </div>
              <span class="w-12 shrink-0 text-right font-mono text-micro" :style="{ color: d.color }">{{ fmtPct(d.value) }}</span>
            </div>
          </div>
        </div>
      </div>

      <!-- 优化前后对比 + 收敛曲线 -->
      <div class="glass-soft shrink-0 rounded-xl p-3">
        <div class="mb-1.5 flex items-center justify-between text-code font-semibold text-ink-2">
          <span>自优化前后对比 · 收敛验证</span>
          <span class="font-mono text-micro text-ink-4">
            {{ report.evolution.rounds }} 轮收敛 · 提升 {{ report.evolution.improve_pct.toFixed(1) }}% ·
            重复 {{ report.repeats.count }} 次 CV {{ report.repeats.composite_cv.toFixed(3) }} ·
            人工介入 {{ fmtPct1(report.manual_effort.reduction_pct) }}
          </span>
        </div>
        <div class="eval-compare flex gap-4">
          <div class="flex flex-1 flex-col gap-1" data-testid="eval-compare-cold">
            <div class="flex items-center justify-between font-mono text-micro text-ink-4">
              <span>冷启动（进化前）</span>
              <span>{{ coldComposite.toFixed(3) }}</span>
            </div>
            <div class="flex h-6 items-end gap-1">
              <div class="flex h-full flex-1 items-end">
                <div class="w-full rounded-t bg-surface-2" :style="{ height: `${coldComposite * 100}%` }" />
              </div>
            </div>
          </div>
          <div class="flex flex-1 flex-col gap-1" data-testid="eval-compare-evolved">
            <div class="flex items-center justify-between font-mono text-micro text-ink-4">
              <span>自进化后</span>
              <span>{{ evolvedComposite.toFixed(3) }}</span>
            </div>
            <div class="flex h-6 items-end gap-1">
              <div class="flex h-full flex-1 items-end">
                <div class="w-full rounded-t" :style="{ height: `${evolvedComposite * 100}%`, background: 'linear-gradient(180deg, var(--color-accent), var(--color-leaf))' }" />
              </div>
            </div>
          </div>
          <div v-if="qualitySeries.length > 1" class="flex flex-1 flex-col gap-1" data-testid="eval-series">
            <div class="flex items-center justify-between font-mono text-micro text-ink-4">
              <span>收敛曲线（每轮 composite）</span>
              <span>{{ qualitySeries.map((s) => s.toFixed(2)).join(' → ') }}</span>
            </div>
            <div class="flex h-6 items-end gap-0.5">
              <div
                v-for="(s, i) in qualitySeries"
                :key="i"
                class="w-full rounded-t"
                :data-testid="`eval-series-${i}`"
                :style="{ height: `${s * 100}%`, background: i === qualitySeries.length - 1 ? 'var(--color-leaf)' : 'var(--color-accent)' }"
                :title="`轮 ${i + 1}：${s.toFixed(3)}`"
              />
            </div>
          </div>
        </div>
      </div>

      <!-- 漂移诊断矩阵（2 模型档 × 2 框架档 混淆矩阵） -->
      <div v-if="drift" class="glass-soft shrink-0 rounded-xl p-3">
        <div class="mb-1.5 flex items-center justify-between text-code font-semibold text-ink-2">
          <span>漂移诊断 · 混淆矩阵（2 模型档 × 2 框架档）</span>
          <span class="font-mono text-micro text-ink-4">
            total {{ drift.total }} ·
            accuracy <b :style="{ color: drift.accuracy >= 0.85 ? 'var(--color-ok)' : 'var(--color-danger)' }">{{ drift.accuracy.toFixed(3) }}</b> ·
            误报率 <b :style="{ color: drift.fp <= 0.15 ? 'var(--color-ok)' : 'var(--color-danger)' }">{{ drift.fp.toFixed(3) }}</b>
          </span>
        </div>
        <div class="overflow-x-auto">
          <table class="w-full border-collapse font-mono text-micro">
            <thead>
              <tr>
                <th class="border px-2 py-1 text-left font-normal border-stroke-1 text-ink-5">真实 \\ 预测</th>
                <th
                  v-for="c in drift.colKinds"
                  :key="c"
                  class="border px-2 py-1 text-center font-normal border-stroke-1 text-ink-4"
                >{{ EVAL_DRIFT_META[c]?.label ?? c }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in drift.rows" :key="row.gt">
                <td class="border px-2 py-1 font-semibold" :style="{ borderColor: 'var(--color-stroke-1)', color: row.color }">
                  {{ row.label }}
                </td>
                <td
                  v-for="(v, i) in row.cells"
                  :key="`${row.gt}-${drift.colKinds[i]}`"
                  class="border px-2 py-1 text-center"
                  :data-testid="`eval-drift-cell-${row.gt}-${drift.colKinds[i]}`"
                  :style="drift.colKinds[i] === row.gt
                    ? { borderColor: 'var(--color-stroke-1)', background: 'var(--color-surface-2)', color: 'var(--color-ok)' }
                    : { borderColor: 'var(--color-stroke-1)', color: 'var(--color-ink-4)' }"
                >{{ v || '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 分层归因 + 组件级识别 / 根因归因 -->
      <div class="glass-soft shrink-0 rounded-xl p-3">
        <div class="mb-1.5 flex items-center justify-between text-code font-semibold text-ink-2">
          <span>整体 → 组件分层归因 · ablation</span>
          <span class="font-mono text-micro text-ink-4">
            组件识别 <b :style="{ color: compAccuracy >= 0.85 ? 'var(--color-ok)' : 'var(--color-danger)' }">{{ fmtPct(compAccuracy) }}</b> ·
            根因归因 <b :style="{ color: rootAccuracy >= 0.8 ? 'var(--color-ok)' : 'var(--color-danger)' }">{{ fmtPct(rootAccuracy) }}</b>
          </span>
        </div>
        <div class="flex flex-col gap-1">
          <div v-for="a in attribution" :key="a.ref" class="eval-attribution-row flex items-center gap-2" :data-testid="`eval-attribution-${a.ref}`">
            <span class="w-14 shrink-0 text-micro text-ink-4">{{ EVAL_LAYER_LABEL[a.layer] ?? a.layer }}</span>
            <span class="eval-attribution-ref w-44 shrink-0 truncate font-mono text-micro text-ink-2" :title="a.ref">{{ a.ref }}</span>
            <div class="eval-attribution-bar h-4 flex-1 overflow-hidden rounded" :style="{ background: 'var(--color-surface-2)', border: '1px solid var(--color-stroke-1)' }">
              <div class="h-full rounded-l" :style="{ width: `${Math.round(a.share * 100)}%`, background: 'linear-gradient(90deg, var(--color-accent), var(--color-cool-2))' }" />
            </div>
            <span class="eval-attribution-share w-16 shrink-0 text-right font-mono text-micro text-ink-3">
              {{ (a.share * 100).toFixed(1) }}% · Δ{{ a.delta.toFixed(3) }}
            </span>
          </div>
        </div>
      </div>

      <!-- 用例全表（2 场景分组） -->
      <div class="glass-soft shrink-0 rounded-xl p-3">
        <div class="mb-1.5 text-code font-semibold text-ink-2">用例执行 · 两差异化场景端到端</div>
        <div class="flex flex-col gap-2">
          <div v-for="[scenario, cs] in groupedCases" :key="scenario" class="flex flex-wrap items-center gap-1">
            <span class="mr-0.5 rounded-full px-1.5 py-0.5 text-micro bg-surface-2 text-ink-3">
              {{ DIAG_SCENARIO_LABEL[scenario] ?? scenario }}
            </span>
            <span
              v-for="c in cs"
              :key="c.case_id"
              class="flex items-center gap-1 rounded-full px-1.5 py-0.5 font-mono text-micro"
              :data-testid="`eval-case-${c.case_id}`"
              :style="{
                background: 'var(--color-surface-2)',
                color: c.passed ? 'var(--color-ink-3)' : 'var(--color-danger)',
              }"
              :title="`${c.case_id} · ${c.composite.toFixed(3)}`"
            >
              <span :style="{ color: EVAL_CASE_KIND_META[c.kind]?.color ?? 'var(--color-ink-3)' }">{{ EVAL_CASE_KIND_META[c.kind]?.label ?? c.kind }}</span>
              <span :style="{ color: c.passed ? 'var(--color-ok)' : 'var(--color-danger)' }">{{ c.passed ? '✓' : '✗' }}</span>
            </span>
          </div>
        </div>
      </div>
    </template>

    <div v-else-if="!cluster.rpcOk" class="glass-soft flex flex-1 items-center justify-center rounded-xl">
      <PanelState kind="error" title="运行时不可达" description="评测报告需要 runtime 连接，请检查服务后刷新。" />
    </div>
    <div v-else class="glass-soft flex flex-1 items-center justify-center rounded-xl text-code text-ink-4">
      点击「运行评测」执行：冷启动矩阵 → 分层归因 → 漂移检测 → 可控自优化 → 进化后矩阵
    </div>
  </div>
</template>

<style scoped>
.eval-header { min-width: 0; }
.eval-heading, .eval-summary { min-width: 0; }
.eval-run-btn { flex: 0 0 auto; }
.eval-compare > * { min-width: 0; }
.eval-attribution-row { min-width: 0; }

@media (max-width: 720px) {
  .eval-header {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: start;
  }
  .eval-heading { grid-column: 1; }
  .eval-run-btn { grid-column: 2; grid-row: 1; }
  .eval-summary { grid-column: 1 / -1; }
  .eval-compare {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
  }
  .eval-attribution-row { flex-wrap: wrap; }
  .eval-attribution-ref { width: auto; flex: 1 1 180px; }
  .eval-attribution-bar { flex-basis: 100%; order: 3; }
  .eval-attribution-share { margin-left: auto; }
}
</style>
