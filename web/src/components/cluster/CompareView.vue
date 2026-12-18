<script setup lang="ts">
/**
 * 对比视图（T21，R28）：四策略 × 四指标分组柱状 + 95% CI 误差棒 + 相对基线百分比。
 * - 数值取自 benchmark 报告（BenchmarkComparison），柱高 / 误差棒 / 百分比标签同一数据源；
 * - 柱状图纯 div 自绘（无新依赖），误差棒映射 ci95 区间；
 * - 相对基线：bft-optimizer 相对 round-robin 的百分比（significant 判定取自报告 relative 字段）；
 * - 导出 JSON 与报告字节同构；复现命令复制 runtime 复现入口。
 * 颜色只用既有 CSS 变量，无硬编码色值。
 */
import { computed, ref } from 'vue';
import { useCluster } from '../../stores/cluster';
import { METRIC_META, STRATEGY_META } from '../../lib/labels';
import { idlePanelState } from '../../lib/panel-state';
import PanelState from '../ui/PanelState.vue';
import type { MetricCell, StrategyName } from '../../lib/cluster-types';

const cluster = useCluster();
const copied = ref(false);

const benchmark = computed(() => cluster.benchmark);

/** 无基准数据时的加载/错误/空态文案 */
const idleState = computed(() =>
  idlePanelState({
    initialized: cluster.initialized,
    rpcOk: cluster.rpcOk,
    loading: { title: '正在读取基准对比', description: '等待 runtime 返回四策略基准结果。' },
    empty: {
      title: '暂无基准对比数据',
      description: '运行 runtime 的 npm run bench 生成基准报告后，这里展示四策略 × 四指标的对比。',
    },
  }),
);

/** 展示的四项指标（对应报告字段） */
const METRICS = [
  { key: 'makespan' as const, cellKey: 'makespan' as const },
  { key: 'commRounds' as const, cellKey: 'commRounds' as const },
  { key: 'utilization' as const, cellKey: 'utilization' as const },
  { key: 'throughput' as const, cellKey: 'throughput' as const },
];

const strategies = computed(() => benchmark.value?.strategies ?? []);

/** 柱状图高度（px）与顶部留白（误差棒/标签用） */
const CHART_H = 110;
const PAD_TOP = 26;

/** 每指标的最大值（取所有策略 ci 上界），用于归一化 */
function maxOf(key: 'makespan' | 'commRounds' | 'utilization' | 'throughput'): number {
  const rows = strategies.value;
  if (rows.length === 0) return 1;
  return Math.max(1e-6, ...rows.map((r) => r[key].ci95[1] ?? r[key].mean));
}

function cellOf(strategy: StrategyName, key: 'makespan' | 'commRounds' | 'utilization' | 'throughput'): MetricCell {
  return strategies.value.find((r) => r.strategy === strategy)?.[key] ?? { mean: 0, ci95: [0, 0] };
}

/** 柱高 px（与 mean 线性映射，供测试断言同一数据源） */
function barHeight(cell: MetricCell, maxV: number): number {
  return Math.max(2, (cell.mean / maxV) * CHART_H);
}

function barStyle(key: 'makespan' | 'commRounds' | 'utilization' | 'throughput', strategy: StrategyName) {
  const maxV = maxOf(key);
  const cell = cellOf(strategy, key);
  const h = barHeight(cell, maxV);
  const errTop = PAD_TOP + CHART_H - (cell.ci95[1] / maxV) * CHART_H;
  const errH = Math.max(2, ((cell.ci95[1] - cell.ci95[0]) / maxV) * CHART_H);
  return { h, errTop, errH, label: METRIC_META[key].fmt(cell.mean) };
}

/** bft-optimizer 相对 round-robin 的展示百分比 */
function relativeOf(key: 'makespan' | 'commRounds' | 'utilization' | 'throughput'): { text: string; sign: boolean } | null {
  const bft = strategies.value.find((r) => r.strategy === 'bft-optimizer');
  const rr = strategies.value.find((r) => r.strategy === 'round-robin');
  if (!bft || !rr) return null;
  if (key === 'makespan') {
    const rel = benchmark.value?.relative.makespan_vs_round_robin;
    return rel ? { text: `${rel.pct.toFixed(0)}%`, sign: rel.significant } : null;
  }
  if (key === 'commRounds') {
    const rel = benchmark.value?.relative.comm_rounds_vs_round_robin;
    return rel ? { text: `${rel.pct.toFixed(0)}%`, sign: rel.significant } : null;
  }
  if (key === 'utilization') {
    const pp = (bft.utilization.mean - rr.utilization.mean) * 100;
    return { text: `${pp >= 0 ? '▲' : '▼'}${Math.abs(pp).toFixed(0)}pp`, sign: pp > 0 };
  }
  const ratio = bft.throughput.mean / Math.max(1e-9, rr.throughput.mean);
  return { text: `${ratio >= 1 ? '▲' : '▼'}${ratio.toFixed(2)}×`, sign: ratio > 1 };
}

const STRATEGY_COLOR: Record<string, string> = {
  centralized: 'var(--color-ink-4)',
  'round-robin': 'var(--color-warm)',
  gossip: 'var(--color-cool-2)',
  'bft-optimizer': 'var(--color-accent)',
};

function exportJson() {
  const blob = JSON.stringify(benchmark.value ?? {}, null, 2);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([blob], { type: 'application/json' }));
  a.download = 'benchmark-comparison.json';
  a.click();
  URL.revokeObjectURL(a.href);
}

function copyCommand() {
  const cmd = 'cd runtime && npm run bench';
  void navigator.clipboard?.writeText(cmd);
  copied.value = true;
  setTimeout(() => (copied.value = false), 1200);
}
</script>

<template>
  <div v-if="!benchmark" class="flex h-full items-center justify-center p-3">
    <PanelState v-bind="idleState" />
  </div>
  <div v-else class="flex h-full flex-col gap-2 overflow-y-auto p-3">
    <!-- 头部信息 -->
    <div class="flex flex-wrap items-center gap-2 text-code">
      <div class="glass-soft rounded-lg px-2.5 py-1.5 font-mono text-ink-3">
        基准 · {{ benchmark?.scenario ?? '—' }}
      </div>
      <div class="glass-soft rounded-lg px-2.5 py-1.5 font-mono text-ink-3">
        任务 <b class="text-ink-1">40</b> / 节点 8 / seed {{ benchmark?.seeds.length ?? 0 }}
      </div>
      <div class="flex-1" />
      <button
        @click="exportJson"
        class="rounded-lg border px-2.5 py-1 font-mono text-code transition-colors hover:bg-surface-2 border-stroke-2 text-accent"
      >⤓ 导出 JSON</button>
      <button
        @click="copyCommand"
        class="rounded-lg border px-2.5 py-1 font-mono text-code transition-colors hover:bg-surface-2 border-stroke-2 text-accent"
      >{{ copied ? '已复制 ⧉' : '复现命令 ⧉' }}</button>
    </div>

    <!-- 指标摘要表 -->
    <div class="glass-soft rounded-xl p-3">
      <table class="w-full border-separate font-mono text-micro" style="border-spacing: 0 2px;">
        <thead>
          <tr>
            <th class="px-2 py-1 text-left font-normal text-ink-5">指标</th>
            <th v-for="s in strategies" :key="s.strategy" class="px-2 py-1 text-right font-normal text-ink-4">
              {{ STRATEGY_META[s.strategy] ?? s.strategy }}
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="m in METRICS" :key="m.key" :data-testid="`compare-row-${m.key}`">
            <td class="px-2 py-1 text-ink-2">{{ METRIC_META[m.key].label }}</td>
            <td
              v-for="s in strategies"
              :key="s.strategy"
              class="px-2 py-1 text-right text-ink-1"
              :data-testid="`compare-cell-${m.key}-${s.strategy}`"
            >
              {{ METRIC_META[m.key].fmt(s[m.cellKey].mean) }}
              <span class="text-ink-5">±{{ ((s[m.cellKey].ci95[1] - s[m.cellKey].ci95[0]) / 2).toFixed(m.key === 'utilization' ? 3 : 1) }}</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- 分组柱状图（四指标 × 四策略 + CI 误差棒 + 相对基线） -->
    <div class="glass-soft rounded-xl p-3">
      <div class="grid gap-3" style="grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));">
        <div v-for="m in METRICS" :key="m.key" :data-testid="`chart-group-${m.key}`">
          <div class="mb-1 text-code font-semibold text-ink-2">
            {{ METRIC_META[m.key].label }} <span class="text-ink-5">({{ METRIC_META[m.key].unit }})</span>
          </div>
          <div class="relative rounded-lg" :style="{ height: `${CHART_H + PAD_TOP}px`, background: 'var(--color-surface-2)' }">
            <!-- 网格线 -->
            <div
              v-for="g in 3"
              :key="g"
              class="absolute w-full border-t"
              :style="{ top: `${PAD_TOP + (CHART_H * (3 - g)) / 3}px`, borderColor: 'var(--color-stroke-1)' }"
            />
            <!-- 四策略柱 -->
            <div
              v-for="(s, i) in strategies"
              :key="s.strategy"
              class="absolute bottom-0 flex flex-col items-center"
              :style="{ left: `${4 + i * 24}%`, width: '18%', height: `${CHART_H + PAD_TOP}px` }"
            >
              <!-- 相对基线标签（bft-optimizer） -->
              <div
                v-if="s.strategy === 'bft-optimizer' && relativeOf(m.key)"
                class="absolute top-0 whitespace-nowrap rounded px-1 font-mono text-micro"
                :data-testid="`compare-relative-${m.key}`"
                :style="relativeOf(m.key)!.sign
                  ? { background: 'var(--color-surface-3)', color: 'var(--color-ok)' }
                  : { background: 'var(--color-surface-3)', color: 'var(--color-warn)' }"
              >{{ relativeOf(m.key)!.text }}</div>
              <!-- 误差棒 -->
              <div
                class="absolute w-px"
                :data-testid="`err-${m.key}-${s.strategy}`"
                :style="{ top: `${barStyle(m.key, s.strategy).errTop}px`, height: `${barStyle(m.key, s.strategy).errH}px`, background: 'var(--color-ink-3)' }"
              />
              <!-- 柱 -->
              <div
                class="absolute w-full rounded-t transition-all duration-500"
                :data-testid="`bar-${m.key}-${s.strategy}`"
                :style="{
                  height: `${barStyle(m.key, s.strategy).h}px`,
                  bottom: 0,
                  background: STRATEGY_COLOR[s.strategy],
                }"
              />
            </div>
          </div>
          <div class="mt-0.5 flex justify-around font-mono text-micro text-ink-5">
            <span v-for="s in strategies" :key="s.strategy">{{ STRATEGY_META[s.strategy]?.slice(0, 4) ?? s.strategy }}</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
