<script setup lang="ts">
/**
 * 共识视图（T21，R26）：轮次时间轴 + 节点取值收敛热力矩阵 + 拜占庭标记。
 * - 列 = 轮次（R1..RmaxRounds），格 = 节点该轮取值，同色 = 已收敛；
 * - 拜占庭节点行标记 ▨（伪造值 v9 恒为危险色）；
 * - 头部展示收敛轮次 / 一致率 / 消息数；
 * - 交互：切换引擎（gossip / pbft）、注入拜占庭 F=n 直接驱动后端参数。
 * 颜色只用既有 CSS 变量，无硬编码色值。
 */
import { computed, ref } from 'vue';
import { useCluster } from '../../stores/cluster';
import { idlePanelState } from '../../lib/panel-state';
import PanelState from '../ui/PanelState.vue';
import type { ConsensusMatrixRow } from '../../lib/cluster-types';

const cluster = useCluster();
const fValue = ref(2);

/** 尚未产生共识结果时的加载/错误/空态文案 */
const idleState = computed(() =>
  idlePanelState({
    initialized: cluster.initialized,
    rpcOk: cluster.rpcOk,
    loading: { title: '正在读取共识数据', description: '等待 runtime 返回节点矩阵与决议状态。' },
    empty: {
      title: '暂无共识结果',
      description: '选择容错阈值 F 后点击「运行共识」，这里展示消息矩阵与收敛轮次。',
    },
  }),
);

/** 取值 → 颜色（同值同色 = 已收敛的可视化口径） */
const VALUE_COLOR: Record<string, string> = {
  v1: 'var(--color-accent)',
  v2: 'var(--color-cool-2)',
  v3: 'var(--color-warm)',
  v9: 'var(--color-danger)',
};
const VALUE_BG: Record<string, string> = {
  v1: 'var(--color-surface-3)',
  v2: 'var(--color-surface-2)',
  v3: 'var(--color-surface-2)',
  v9: 'var(--color-surface-2)',
};

const rows = computed<ConsensusMatrixRow[]>(() => cluster.consensus?.matrix ?? []);
const maxRounds = computed(() => cluster.consensus?.maxRounds ?? 8);
const roundList = computed(() => Array.from({ length: maxRounds.value }, (_, i) => i + 1));

/** 一致率展示（% 或 16/16 口径） */
const agreementLabel = computed(() => {
  const c = cluster.consensus;
  if (!c) return '—';
  return `${Math.round(c.agreementRate * 100)}%`;
});

const byzantineIds = computed(() => cluster.consensus?.byzantine ?? []);

function colorOf(value: string | null): string {
  if (value === null) return 'var(--color-ink-5)';
  return VALUE_COLOR[value] ?? 'var(--color-cool-2)';
}
function bgOf(value: string | null): string {
  if (value === null) return 'var(--color-surface-2)';
  return VALUE_BG[value] ?? 'var(--color-surface-2)';
}

function switchEngine(engine: 'gossip' | 'pbft') {
  if (engine === 'pbft') {
    void cluster.runConsensus({ engine: 'pbft', f: fValue.value });
  } else {
    void cluster.runConsensus({ engine: 'gossip' });
  }
}

function injectByzantine() {
  void cluster.runConsensus({ engine: 'pbft', f: fValue.value });
}
</script>

<template>
  <div v-if="!cluster.consensus" class="flex h-full items-center justify-center p-3">
    <PanelState v-bind="idleState" />
  </div>
  <div v-else class="flex h-full flex-col gap-2 p-3">
    <!-- 头部统计 -->
    <div class="flex flex-wrap items-center gap-2 text-code">
      <div class="glass-soft flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-mono">
        <span class="text-ink-4">引擎</span>
        <span class="font-semibold text-accent">{{ cluster.consensus?.engine ?? '—' }}</span>
      </div>
      <div class="glass-soft rounded-lg px-2.5 py-1.5 font-mono text-ink-3">
        收敛轮次 <b class="text-ink-1">{{ cluster.consensus?.rounds ?? 0 }}</b> / 上限 {{ maxRounds }}
      </div>
      <div class="glass-soft rounded-lg px-2.5 py-1.5 font-mono text-ink-3">
        一致率 <b class="text-leaf">{{ agreementLabel }}</b>
      </div>
      <div class="glass-soft rounded-lg px-2.5 py-1.5 font-mono text-ink-3">
        消息数 <b class="text-ink-1">{{ cluster.consensus?.messages ?? 0 }}</b>
      </div>
      <div class="glass-soft rounded-lg px-2.5 py-1.5 font-mono text-ink-3">
        决议 <b class="text-accent">{{ cluster.consensus?.decided ?? '未决' }}</b>
        <span v-if="cluster.consensus?.valid" class="ml-1 text-ok">validity ✔</span>
      </div>
      <div class="flex-1" />
      <div class="flex items-center gap-1.5">
        <button
          v-for="e in (['gossip', 'pbft'] as const)"
          :key="e"
          @click="switchEngine(e)"
          class="rounded-lg border px-2.5 py-1 font-mono text-code transition-colors"
          :style="cluster.consensus?.engine === e
            ? { background: 'var(--color-accent)', color: 'var(--color-surface-1)', borderColor: 'var(--color-accent)' }
            : { background: 'var(--color-surface-2)', color: 'var(--color-ink-3)', borderColor: 'var(--color-stroke-2)' }"
        >{{ e === 'gossip' ? '切换引擎 gossip' : '切换引擎 pbft' }}</button>
      </div>
    </div>

    <!-- 拜占庭注入工具条 -->
    <div class="flex items-center gap-2 text-code text-ink-4">
      <span>拜占庭容错规模</span>
      <button
        v-for="f in [1, 2, 3]"
        :key="f"
        @click="fValue = f"
        class="h-6 w-6 rounded-md border font-mono text-micro transition-colors"
        :style="fValue === f
          ? { background: 'var(--color-surface-3)', color: 'var(--color-accent)', borderColor: 'var(--color-accent)' }
          : { background: 'var(--color-surface-2)', color: 'var(--color-ink-3)', borderColor: 'var(--color-stroke-2)' }"
      >F={{ f }}</button>
      <button
        @click="injectByzantine"
        class="rounded-lg border px-2.5 py-1 font-mono text-code transition-colors hover:bg-surface-2 border-danger text-danger"
      >☇ 注入拜占庭</button>
      <span v-if="byzantineIds.length" class="font-mono text-danger">
        拜占庭节点：{{ byzantineIds.join(', ') }}
      </span>
    </div>

    <!-- 后端提供逐轮轨迹时展示收敛矩阵 -->
    <div v-if="rows.length" class="glass-soft min-h-0 flex-1 overflow-auto rounded-xl p-3">
      <div class="mb-2 text-code font-semibold text-ink-2">
        取值收敛矩阵（列 = 轮次，格 = 节点该轮取值，同色 = 已收敛，▨ = 拜占庭）
      </div>
      <table class="w-full border-separate font-mono text-code" style="border-spacing: 2px;">
        <thead>
          <tr>
            <th class="px-1 py-0.5 text-left font-normal text-ink-5">节点</th>
            <th
              v-for="r in roundList"
              :key="r"
              class="px-1 py-0.5 text-center font-normal"
              :style="r <= (cluster.consensus?.rounds ?? 0) ? { color: 'var(--color-accent)' } : { color: 'var(--color-ink-5)' }"
            >R{{ r }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.nodeId">
            <td class="px-1 py-0.5 whitespace-nowrap">
              <span class="text-ink-2">{{ row.nodeId }}</span>
              <span
                v-if="row.byzantine"
                class="ml-1 rounded px-1 text-micro bg-surface-3 text-danger"
                data-testid="byzantine-mark"
              >▨</span>
            </td>
            <td
              v-for="(v, ri) in row.values"
              :key="ri"
              class="rounded px-1 py-0.5 text-center"
              :data-testid="`consensus-cell-${row.nodeId}-${ri + 1}`"
              :style="{
                background: bgOf(v),
                color: colorOf(v),
              }"
              :title="v === null ? '该轮无取值' : `取值 ${v}`"
            >{{ v === null ? '·' : v }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="glass-soft flex min-h-0 flex-1 items-center justify-center rounded-md p-6 text-center text-xs text-ink-4">
      当前运行时返回共识结果、轮数、消息数与摘要；逐节点轮次轨迹尚未记录。
    </div>

    <!-- 阶段条提示 -->
    <div class="shrink-0 text-center font-mono text-micro text-ink-5">
      <template v-if="(cluster.consensus?.engine ?? '') === 'pbft'">阶段条（BFT 模式）· pre-prepare ▸ prepare ▸ commit ▸ decided</template>
      <template v-else>gossip 聚合 · 每轮 push 交换 · 多数聚合收敛</template>
    </div>
  </div>
</template>
