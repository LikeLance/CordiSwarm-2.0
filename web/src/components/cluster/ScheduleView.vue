<script setup lang="ts">
/**
 * 调度视图（T21，R27）：甘特图（行=节点、块=任务）+ 负载条 + 冲突块标记。
 * - 甘特：每个任务块按 (节点, 起始步, 结束步) 三元组绝对定位（与 schedule.assignments 同源）；
 * - 冲突块：conflict 标记的任务块以危险色虚线描边，点击定位冲突消解记录；
 * - 负载条：按节点工作量占比展示，不均衡度 σ 取自报告字段 loadStdDev。
 * 颜色只用既有 CSS 变量，无硬编码色值。
 */
import { computed, ref } from 'vue';
import { useCluster } from '../../stores/cluster';
import { idlePanelState } from '../../lib/panel-state';
import PanelState from '../ui/PanelState.vue';

const cluster = useCluster();
const selectedConflict = ref<string | null>(null);

const schedule = computed(() => cluster.schedule);
const assignments = computed(() => cluster.schedule?.assignments ?? []);

/** 尚未产生调度结果时的加载/错误/空态文案 */
const idleState = computed(() =>
  idlePanelState({
    initialized: cluster.initialized,
    rpcOk: cluster.rpcOk,
    loading: { title: '正在读取调度数据', description: '等待 runtime 返回任务分配与甘特数据。' },
    empty: {
      title: '暂无调度结果',
      description: '点击「运行调度」后，这里展示任务分配、冲突与时间线。',
    },
  }),
);

/** 甘特横轴范围（0..maxEnd） */
const maxStep = computed(() => {
  const s = schedule.value;
  const maxEnd = assignments.value.reduce((m, a) => Math.max(m, a.endStep), 0);
  return Math.max(s?.makespan ?? maxEnd, maxEnd, 1);
});

/** 节点列表（按 nodeId 字典序） */
const nodeIds = computed(() => {
  const set = new Set<string>();
  for (const a of assignments.value) set.add(a.nodeId);
  return [...set].sort();
});

/** 节点负载占比（0-100） */
function loadPct(nodeId: string): number {
  const load = schedule.value?.load ?? {};
  const total = Object.values(load).reduce((s, v) => s + v, 0);
  if (total <= 0) return 0;
  return (load[nodeId] ?? 0) / total * 100;
}

/** 甘特块样式 */
function blockStyle(a: { startStep: number; endStep: number }) {
  const left = (a.startStep / maxStep.value) * 100;
  const width = Math.max(0.8, ((a.endStep - a.startStep) / maxStep.value) * 100);
  return { left: `${left}%`, width: `${width}%` };
}

const conflicts = computed(() => schedule.value?.conflicts ?? []);
const conflictAssignments = computed(() => assignments.value.filter((a) => a.conflict));

function focusConflict(taskId: string) {
  selectedConflict.value = taskId;
}
</script>

<template>
  <div v-if="!schedule" class="flex h-full items-center justify-center p-3">
    <PanelState v-bind="idleState" />
  </div>
  <div v-else class="flex h-full flex-col gap-2 p-3">
    <!-- 头部统计 -->
    <div class="flex flex-wrap items-center gap-2 text-code">
      <div class="glass-soft rounded-lg px-2.5 py-1.5 font-mono text-ink-3">
        调度器 <b class="text-accent">{{ schedule ? '演化优化器' : '—' }}</b>
      </div>
      <div class="glass-soft rounded-lg px-2.5 py-1.5 font-mono text-ink-3">
        任务 <b class="text-ink-1">{{ schedule?.taskCount ?? 0 }}</b> / 节点 {{ schedule?.nodeCount ?? 0 }}
      </div>
      <div class="glass-soft rounded-lg px-2.5 py-1.5 font-mono text-ink-3">
        完成 <b class="text-ink-1">{{ schedule?.makespan ?? 0 }}</b> 步
      </div>
      <div class="glass-soft rounded-lg px-2.5 py-1.5 font-mono text-ink-3">
        不均衡度 σ=<b class="text-warn">{{ schedule?.loadStdDev?.toFixed(2) ?? '—' }}</b>
      </div>
      <div class="glass-soft rounded-lg px-2.5 py-1.5 font-mono text-ink-3">
        利用率 <b class="text-leaf">{{ schedule ? `${Math.round(schedule.utilization * 100)}%` : '—' }}</b>
      </div>
      <div class="flex-1" />
      <button
        @click="cluster.runSchedule()"
        class="rounded-lg border px-2.5 py-1 font-mono text-code transition-colors hover:bg-surface-2 border-stroke-2 text-accent"
      >⟳ 同 seed 重跑</button>
    </div>

    <!-- 甘特图 -->
    <div class="glass-soft min-h-0 flex-1 overflow-auto rounded-xl p-3">
      <div class="mb-2 flex items-center justify-between text-code">
        <span class="font-semibold text-ink-2">调度甘特图（行=节点、块=任务）</span>
        <span class="font-mono text-ink-5">逻辑步 0 → {{ maxStep }}</span>
      </div>
      <!-- 刻度条 -->
      <div class="relative mb-1 h-4 border-b font-mono text-micro border-stroke-2 text-ink-5">
        <span v-for="k in 7" :key="k" class="absolute -translate-x-1/2" :style="{ left: `${(k / 7) * 100}%` }">{{ Math.round((k / 7) * maxStep) }}</span>
      </div>
      <div class="space-y-1.5">
        <div
          v-for="nid in nodeIds"
          :key="nid"
          class="relative h-8 rounded-md bg-surface-2"
          :data-testid="`gantt-row-${nid}`"
        >
          <span class="absolute left-1 top-1 z-10 font-mono text-micro text-ink-4">{{ nid }}</span>
          <div
            v-for="a in assignments.filter((x) => x.nodeId === nid)"
            :key="a.taskId"
            class="absolute top-1 h-6 cursor-pointer rounded px-1 font-mono text-micro leading-6 transition-transform hover:scale-y-110"
            :class="a.conflict ? 'gantt-conflict' : ''"
            :data-testid="`gantt-block-${a.taskId}`"
            :style="{
              ...blockStyle(a),
              background: a.conflict ? 'var(--color-surface-3)' : 'var(--color-accent)',
              color: a.conflict ? 'var(--color-danger)' : 'var(--color-surface-1)',
              borderColor: a.conflict ? 'var(--color-danger)' : 'transparent',
            }"
            :title="`${a.taskId} · ${a.nodeId} · 步 ${a.startStep}–${a.endStep}${a.conflict ? '（冲突）' : ''}${a.deps?.length ? ' · 依赖 ' + a.deps.join(',') : ''}`"
            @click="focusConflict(a.taskId)"
          >{{ a.taskId }}</div>
        </div>
      </div>

      <!-- 冲突消解记录 -->
      <div v-if="conflicts.length || conflictAssignments.length" class="mt-2 rounded-lg px-2 py-1.5 text-micro bg-surface-2 text-ink-4">
        <span class="font-semibold text-danger">冲突消解记录：</span>
        <template v-if="conflicts.length">
          <span v-for="c in conflicts" :key="`${c.step}-${c.resource}`" class="mr-2 font-mono">
            步{{ c.step }} · {{ c.resource }} · 竞争者 {{ c.claimants.join('/') }} → 胜者 {{ c.winner }}（{{ c.rounds }} 轮）
          </span>
        </template>
        <template v-else>
          <span class="font-mono">{{ conflictAssignments.length }} 处冲突块（点击块定位）</span>
        </template>
        <span v-if="selectedConflict" class="ml-1 font-mono text-accent">当前选中：{{ selectedConflict }}</span>
      </div>
    </div>

    <!-- 负载条 -->
    <div class="glass-soft shrink-0 rounded-xl p-3">
      <div class="mb-1.5 text-code font-semibold text-ink-2">节点负载</div>
      <div class="flex flex-wrap gap-2">
        <div v-for="nid in nodeIds" :key="nid" class="flex flex-1 flex-col gap-0.5" :data-testid="`load-bar-${nid}`">
          <span class="font-mono text-micro text-ink-4">{{ nid }}</span>
          <div class="h-1.5 overflow-hidden rounded-full bg-surface-2">
            <div
              class="h-full rounded-full transition-all duration-500"
              :style="{ width: `${loadPct(nid)}%`, background: 'var(--color-accent)' }"
            />
          </div>
          <span class="font-mono text-micro text-ink-5">{{ Math.round(loadPct(nid)) }}%</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.gantt-conflict {
  border: 1px dashed var(--color-danger);
  box-shadow: 0 0 0 1px var(--color-danger);
}
</style>
