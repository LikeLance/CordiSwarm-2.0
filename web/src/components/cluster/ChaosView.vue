<script setup lang="ts">
/**
 * 混沌控制台（T21，R29）：故障类型 / 目标节点 / 注入步 / 持续步参数化注入。
 * - 注入：驱动 cluster.chaos_inject，展示代表用例的 注入步→检测步→恢复步 / 一致率 / 悬挂数；
 * - 合法性：目标为空、注入步/持续步 < 1、byzantine 不满足 2F+1 ≤ N 时注入按钮禁用；
 * - 回放：以同 seed 重演并定位事件流（emit focus-step）；导出与后端报告字段一致。
 * 颜色只用既有 CSS 变量，无硬编码色值。
 */
import { computed, ref } from 'vue';
import { useCluster } from '../../stores/cluster';
import { idlePanelState } from '../../lib/panel-state';
import PanelState from '../ui/PanelState.vue';
import { FAULT_META, CIRCUIT_STATE_META, RECOVERY_ACTION_LABEL, RECOVERY_FAULT_LABEL } from '../../lib/labels';
import type { FaultKind } from '../../lib/cluster-types';

const emit = defineEmits<{ (e: 'focus-step', step: number): void }>();

const cluster = useCluster();
const targetInput = ref('n2, n5');
const replaying = ref(false);

const FAULT_KINDS = Object.keys(FAULT_META) as FaultKind[];

/** 注入结果、矩阵、熔断与恢复链路四类数据都缺席时，结果区展示状态说明 */
const hasData = computed(() =>
  Boolean(cluster.lastInjected || cluster.chaos || cluster.recoveryReport || cluster.circuitStatus),
);

/** 结果区尚无数据时的加载/错误/空态文案 */
const idleState = computed(() =>
  idlePanelState({
    initialized: cluster.initialized,
    rpcOk: cluster.rpcOk,
    loading: { title: '正在读取混沌数据', description: '等待 runtime 返回故障注入与恢复矩阵结果。' },
    empty: {
      title: '尚未注入故障',
      description: '在上方选择故障类型与目标节点，点击注入后这里展示一致率、悬挂数与恢复链路。',
    },
  }),
);

const chaos = computed(() => cluster.chaos);
const last = computed(() => cluster.lastInjected);
const params = computed(() => cluster.chaosParams);

/** 目标节点数组（解析输入框逗号分隔） */
const targets = computed(() =>
  targetInput.value
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean),
);

const matrixRate = computed(() => {
  const c = chaos.value;
  if (!c || c.cases.length === 0) return 1;
  return c.cases.reduce((s, x) => s + x.consistencyRate, 0) / c.cases.length;
});

// ── u-e36 U17：熔断三态徽标 + 分级恢复链路（只读）──
const circuit = computed(() => cluster.circuitStatus);
const recovery = computed(() => cluster.recoveryReport);
const lastRecovery = computed(() => cluster.lastRecovery);

/** 熔断目标清单（含状态，供徽标渲染） */
const circuitEntries = computed(() =>
  Object.entries(circuit.value?.states ?? {}).map(([target, state]) => ({ target, state })),
);

const recoveryMeta = computed(() => {
  const c = recovery.value;
  if (!c || c.cases.length === 0) return null;
  const avgRate = c.cases.reduce((s, x) => s + x.resumeSuccessRate, 0) / c.cases.length;
  const maxLatency = Math.max(...c.cases.map((x) => x.isolateLatencySteps));
  const maxPerf = Math.max(...c.cases.map((x) => x.perfImpactPct));
  const allSideEffectFree = c.cases.every((x) => x.sideEffectFree);
  return { total: c.total, passed: c.passed, avgRate, maxLatency, maxPerf, allSideEffectFree };
});

async function runRecoveryDrill() {
  await cluster.runRecovery({ kind: 'agent-fail', targets: ['n2'], step: cluster.status?.step });
}

function applyKind(kind: FaultKind) {
  cluster.setChaosParams({ kind });
}
function applyTargets() {
  cluster.setChaosParams({ targets: targets.value });
}
function applyInjectStep(v: string) {
  cluster.setChaosParams({ injectStep: parseInt(v, 10) || 0 });
}
function applyDuration(v: string) {
  cluster.setChaosParams({ durationSteps: parseInt(v, 10) || 0 });
}
function applyN(v: string) {
  cluster.setChaosParams({ n: parseInt(v, 10) || 0 });
}
function applyF(v: string) {
  cluster.setChaosParams({ f: parseInt(v, 10) || 0 });
}

function inject() {
  applyTargets();
  void cluster.injectChaos();
}

async function replay() {
  replaying.value = true;
  try {
    await cluster.replayChaos();
    if (last.value) emit('focus-step', last.value.injectStep);
  } finally {
    replaying.value = false;
  }
}

function exportJsonl() {
  const blob = cluster.exportChaosJson();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([blob], { type: 'application/json' }));
  a.download = 'chaos-report.json';
  a.click();
  URL.revokeObjectURL(a.href);
}

function locateEvent() {
  if (last.value) emit('focus-step', last.value.injectStep);
}
</script>

<template>
  <div class="flex h-full flex-col gap-2 overflow-y-auto p-3">
    <!-- 参数化注入表单 -->
    <div class="glass-soft rounded-xl p-3">
      <div class="mb-2 text-code font-semibold text-ink-2">混沌 · 故障注入（参数化）</div>
      <div class="flex flex-wrap items-end gap-3">
        <!-- 故障类型 -->
        <div class="flex flex-col gap-0.5">
          <span class="text-micro text-ink-5">故障类型</span>
          <select
            :value="params.kind"
            @change="applyKind(($event.target as HTMLSelectElement).value as FaultKind)"
            class="rounded-lg border px-2 py-1 font-mono text-code bg-surface-2 text-ink-2 border-stroke-2"
            data-testid="chaos-kind-select"
          >
            <option v-for="k in FAULT_KINDS" :key="k" :value="k">{{ FAULT_META[k].label }}</option>
          </select>
        </div>
        <!-- 目标节点 -->
        <div class="flex flex-col gap-0.5">
          <span class="text-micro text-ink-5">目标节点</span>
          <input
            :value="targetInput"
            @input="targetInput = ($event.target as HTMLInputElement).value; applyTargets()"
            class="w-28 rounded-lg border px-2 py-1 font-mono text-code bg-surface-2 text-ink-2 border-stroke-2"
            data-testid="chaos-target-input"
            placeholder="n2, n5"
          />
        </div>
        <!-- 注入步 / 持续步 -->
        <div class="flex flex-col gap-0.5">
          <span class="text-micro text-ink-5">注入步</span>
          <input
            type="number"
            min="1"
            :value="params.injectStep"
            @input="applyInjectStep(($event.target as HTMLInputElement).value)"
            class="w-20 rounded-lg border px-2 py-1 font-mono text-code bg-surface-2 text-ink-2 border-stroke-2"
            data-testid="chaos-inject-step"
          />
        </div>
        <div class="flex flex-col gap-0.5">
          <span class="text-micro text-ink-5">持续步</span>
          <input
            type="number"
            min="1"
            :value="params.durationSteps"
            @input="applyDuration(($event.target as HTMLInputElement).value)"
            class="w-20 rounded-lg border px-2 py-1 font-mono text-code bg-surface-2 text-ink-2 border-stroke-2"
            data-testid="chaos-duration-step"
          />
        </div>
        <!-- byzantine 专属：N / F -->
        <template v-if="params.kind === 'byzantine'">
          <div class="flex flex-col gap-0.5">
            <span class="text-micro text-ink-5">节点数 N</span>
            <input
              type="number"
              min="4"
              :value="params.n"
              @input="applyN(($event.target as HTMLInputElement).value)"
              class="w-16 rounded-lg border px-2 py-1 font-mono text-code bg-surface-2 text-ink-2 border-stroke-2"
            />
          </div>
          <div class="flex flex-col gap-0.5">
            <span class="text-micro text-ink-5">容忍拜占庭 F</span>
            <input
              type="number"
              min="0"
              :value="params.f"
              @input="applyF(($event.target as HTMLInputElement).value)"
              class="w-16 rounded-lg border px-2 py-1 font-mono text-code bg-surface-2 text-ink-2 border-stroke-2"
            />
          </div>
        </template>
        <div class="flex gap-1.5">
          <button
            @click="inject"
            :disabled="!cluster.chaosParamsValid()"
            class="rounded-lg border px-3 py-1.5 font-mono text-code font-semibold transition-all"
            data-testid="chaos-inject-btn"
            :style="cluster.chaosParamsValid()
              ? { borderColor: 'var(--color-danger)', color: 'var(--color-surface-1)', background: 'var(--color-danger)' }
              : { borderColor: 'var(--color-stroke-2)', color: 'var(--color-ink-5)', background: 'var(--color-surface-2)', cursor: 'not-allowed' }"
          >▶ 注入</button>
          <button
            @click="replay"
            :disabled="replaying"
            class="rounded-lg border px-3 py-1.5 font-mono text-code transition-colors hover:bg-surface-2 border-stroke-2 text-accent"
            data-testid="chaos-replay-btn"
          >⟲ 回放</button>
        </div>
      </div>
      <div v-if="!cluster.chaosParamsValid()" class="mt-1.5 text-micro text-warn">
        参数非法：{{ params.kind === 'byzantine' ? '需要满足 2F+1 ≤ N' : '目标节点为空或注入步/持续步 < 1' }}
      </div>
    </div>

    <!-- 尚未注入且未拉取到报告时的状态 -->
    <div v-if="!hasData" class="glass-soft flex flex-1 items-center justify-center rounded-xl">
      <PanelState v-bind="idleState" />
    </div>

    <!-- 注入结果 -->
    <div v-if="last" class="glass-soft rounded-xl p-3" data-testid="chaos-result">
      <div class="mb-1.5 flex items-center gap-2 text-code font-semibold text-ink-2">
        结果 · 用例 {{ last.id }}
        <span
          class="rounded-full px-1.5 py-0.5 font-mono text-micro"
          :style="last.pass
            ? { background: 'var(--color-surface-2)', color: 'var(--color-ok)' }
            : { background: 'var(--color-surface-2)', color: 'var(--color-danger)' }"
        >{{ last.pass ? 'PASS' : 'FAIL' }}</span>
      </div>
      <div class="flex flex-wrap gap-2 font-mono text-code">
        <div class="rounded-lg px-2.5 py-1.5 bg-surface-2 text-ink-3">
          注入步 {{ last.injectStep }} → 检测步 {{ last.detectStep }} → <b class="text-accent">恢复步 {{ last.recoverStep }}</b>
        </div>
        <div class="rounded-lg px-2.5 py-1.5 bg-surface-2 text-ink-3">
          一致率 <b class="text-leaf">{{ Math.round(last.consistencyRate * 100) }}%</b>
        </div>
        <div class="rounded-lg px-2.5 py-1.5 bg-surface-2 text-ink-3">
          悬挂事务 <b class="text-ink-1">{{ last.hungTxs }}</b>
        </div>
        <div class="rounded-lg px-2.5 py-1.5 bg-surface-2 text-ink-3">
          双提交 <b class="text-ink-1">{{ last.doubleCommit }}</b>
        </div>
        <div class="flex-1" />
        <button
          @click="exportJsonl"
          class="rounded-lg border px-2.5 py-1 font-mono text-micro transition-colors hover:bg-surface-2 border-stroke-2 text-accent"
        >⤓ 导出 JSON</button>
        <button
          @click="locateEvent"
          class="rounded-lg border px-2.5 py-1 font-mono text-micro transition-colors hover:bg-surface-2 border-stroke-2 text-accent"
        >⌖ 查看事件流定位</button>
      </div>
    </div>

    <!-- 矩阵总览 -->
    <div class="glass-soft rounded-xl p-3">
      <div class="mb-1.5 flex items-center justify-between text-code font-semibold text-ink-2">
        <span>矩阵总览</span>
        <span class="font-mono text-ink-4">
          {{ chaos?.passed ?? 0 }}/{{ chaos?.total ?? 0 }} 通过 · 一致率 {{ Math.round(matrixRate * 100) }}%
        </span>
      </div>
      <div class="mb-2 h-2 overflow-hidden rounded-full bg-surface-2">
        <div
          class="h-full rounded-full transition-all duration-500"
          :style="{ width: `${chaos ? (chaos.passed / Math.max(1, chaos.total)) * 100 : 0}%`, background: 'linear-gradient(90deg, var(--color-leaf), var(--color-accent))' }"
        />
      </div>
      <div class="flex flex-wrap gap-1">
        <span
          v-for="c in chaos?.cases ?? []"
          :key="c.id"
          class="rounded px-1.5 py-0.5 font-mono text-micro"
          :data-testid="`chaos-case-${c.id}`"
          :style="c.pass
            ? { background: 'var(--color-surface-2)', color: 'var(--color-ok)' }
            : { background: 'var(--color-surface-2)', color: 'var(--color-danger)' }"
          :title="`${c.kind} · 注入${c.injectStep} 恢复${c.recoverStep} 一致率${Math.round(c.consistencyRate * 100)}%`"
        >{{ c.kind }}·{{ c.id.split('-').at(-1) }}</span>
      </div>
    </div>

    <!-- u-e36 U17：熔断三态徽标（只读，按目标 Agent 聚合 breaker:<target>） -->
    <div class="glass-soft rounded-xl p-3" data-testid="circuit-panel">
      <div class="mb-1.5 flex items-center justify-between text-code font-semibold text-ink-2">
        <span>熔断三态</span>
        <span class="font-mono text-ink-4">{{ circuitEntries.length }} 个目标</span>
      </div>
      <div v-if="circuitEntries.length === 0" class="text-micro text-ink-4">无熔断目标</div>
      <div v-else class="flex flex-wrap gap-1.5">
        <span
          v-for="e in circuitEntries"
          :key="e.target"
          :data-testid="`circuit-${e.target}`"
          class="flex items-center gap-1.5 rounded-lg px-2 py-1 font-mono text-micro"
          :style="{ background: 'var(--color-surface-2)', color: CIRCUIT_STATE_META[e.state]?.color ?? 'var(--color-ink-4)' }"
          :title="CIRCUIT_STATE_META[e.state]?.desc ?? '未知状态'"
        >
          <i
            class="inline-block h-1.5 w-1.5 rounded-full"
            :style="{ background: CIRCUIT_STATE_META[e.state]?.color ?? 'var(--color-ink-4)' }"
          />
          {{ e.target }}
          <b>{{ CIRCUIT_STATE_META[e.state]?.label ?? e.state }}</b>
        </span>
      </div>
    </div>

    <!-- u-e36 U17：分级恢复链路（只读时间线 + 恢复矩阵聚合） -->
    <div class="glass-soft rounded-xl p-3" data-testid="recovery-panel">
      <div class="mb-1.5 flex items-center justify-between text-code font-semibold text-ink-2">
        <span>分级恢复链路</span>
        <div class="flex items-center gap-2">
          <span v-if="recoveryMeta" class="font-mono text-ink-4">
            {{ recoveryMeta.passed }}/{{ recoveryMeta.total }} 通过 · 平均续传率
            {{ Math.round(recoveryMeta.avgRate * 100) }}%
          </span>
          <button
            @click="runRecoveryDrill"
            :disabled="cluster.running"
            class="rounded-lg border px-2.5 py-1 font-mono text-micro font-semibold transition-all"
            :style="cluster.running
              ? { borderColor: 'var(--color-stroke-2)', color: 'var(--color-ink-5)', background: 'var(--color-surface-2)', cursor: 'not-allowed' }
              : { borderColor: 'var(--color-accent)', color: 'var(--color-accent)' }"
            data-testid="recovery-drill-btn"
          >☄ 演练恢复</button>
        </div>
      </div>

      <!-- 恢复矩阵聚合指标（四量化指标，全来自真实流程机器断言） -->
      <div v-if="recoveryMeta" class="mb-2 grid grid-cols-4 gap-1.5 font-mono text-micro text-ink-3">
        <div class="rounded-lg px-2 py-1.5" :style="{ background: 'var(--color-surface-2)' }">
          续传成功率
          <b :style="{ color: recoveryMeta.avgRate >= 0.99 ? 'var(--color-ok)' : 'var(--color-danger)' }">{{ Math.round(recoveryMeta.avgRate * 100) }}%</b>
        </div>
        <div class="rounded-lg px-2 py-1.5" :style="{ background: 'var(--color-surface-2)' }">
          隔离时延
          <b :style="{ color: recoveryMeta.maxLatency <= 8 ? 'var(--color-ok)' : 'var(--color-danger)' }">{{ recoveryMeta.maxLatency }} 步</b>
        </div>
        <div class="rounded-lg px-2 py-1.5" :style="{ background: 'var(--color-surface-2)' }">
          性能影响
          <b :style="{ color: recoveryMeta.maxPerf < 2 ? 'var(--color-ok)' : 'var(--color-danger)' }">{{ recoveryMeta.maxPerf }}%</b>
        </div>
        <div class="rounded-lg px-2 py-1.5" :style="{ background: 'var(--color-surface-2)' }">
          无副作用
          <b :style="{ color: recoveryMeta.allSideEffectFree ? 'var(--color-ok)' : 'var(--color-danger)' }">{{ recoveryMeta.allSideEffectFree ? '✓' : '✗' }}</b>
        </div>
      </div>

      <!-- 最近一次演练链路（actions 时间线） -->
      <template v-if="lastRecovery">
        <div class="mb-1.5 flex flex-wrap items-center gap-1.5 font-mono text-micro">
          <span
            class="rounded-full px-1.5 py-0.5"
            :style="lastRecovery.tier === 1
              ? { background: 'var(--color-surface-2)', color: 'var(--color-leaf)' }
              : lastRecovery.tier === 2
                ? { background: 'var(--color-surface-2)', color: 'var(--color-warn)' }
                : { background: 'var(--color-surface-2)', color: 'var(--color-danger)' }"
          >L{{ lastRecovery.tier }}
            {{ lastRecovery.tier === 1 ? '组件热切换' : lastRecovery.tier === 2 ? '检查点续传' : '回滚重调度' }}</span>
          <span class="text-ink-3">注入 {{ lastRecovery.injectStep }} → 检测 {{ lastRecovery.detectStep }} → 恢复 {{ lastRecovery.recoverStep }}</span>
          <span class="text-ink-4" v-if="lastRecovery.checkpointId">{{ lastRecovery.checkpointId }}</span>
          <span class="text-ink-4" v-if="lastRecovery.isolatedAgents.length">隔离 [{{ lastRecovery.isolatedAgents.join(', ') }}]</span>
          <span class="text-ok" v-if="lastRecovery.resumedTasks.length">续传 {{ lastRecovery.resumedTasks.length }} 任务</span>
        </div>
        <ol class="flex flex-col gap-1">
          <li
            v-for="(a, i) in lastRecovery.actions"
            :key="`${a.kind}-${a.step}-${i}`"
            class="flex items-center gap-2 rounded-lg px-2 py-1 font-mono text-micro"
            :data-testid="`recovery-action-${i}`"
            :style="{ background: 'var(--color-surface-2)' }"
          >
            <span class="text-accent">{{ RECOVERY_ACTION_LABEL[a.kind]?.icon ?? '▸' }}</span>
            <span class="text-ink-3">步 {{ a.step }}</span>
            <b class="text-ink-1">{{ RECOVERY_ACTION_LABEL[a.kind]?.label ?? a.kind }}</b>
            <span class="text-danger" v-if="a.faults?.length">{{ a.faults.join(', ') }}</span>
            <span class="text-ink-2" v-if="a.nodeId">@{{ a.nodeId }}</span>
            <span class="text-ink-2" v-if="a.componentId">@{{ a.componentId }}</span>
            <span class="text-ink-2" v-if="a.taskId">#{{ a.taskId }}</span>
            <span class="text-ink-4" v-if="a.checkpointId">{{ a.checkpointId }}</span>
            <span class="text-ink-4" v-if="a.from || a.to">{{ a.from ?? '' }} → {{ a.to ?? '' }}</span>
            <span class="text-ok" v-if="a.sideEffectFree !== undefined">{{ a.sideEffectFree ? '✓ 无副作用' : '✗ 有副作用' }}</span>
            <span v-if="a.reason" class="flex-1 truncate text-right text-ink-5">{{ a.reason }}</span>
          </li>
        </ol>
      </template>
      <div v-else-if="recovery" class="flex flex-wrap gap-1">
        <span
          v-for="c in recovery.cases"
          :key="c.id"
          class="rounded px-1.5 py-0.5 font-mono text-micro"
          :data-testid="`recovery-case-${c.id}`"
          :style="c.pass
            ? { background: 'var(--color-surface-2)', color: 'var(--color-ok)' }
            : { background: 'var(--color-surface-2)', color: 'var(--color-danger)' }"
          :title="`${RECOVERY_FAULT_LABEL[c.kind] ?? c.kind} · L${c.tier} · 续传率${Math.round(c.resumeSuccessRate * 100)}% · 隔离${c.isolateLatencySteps}步`"
        >{{ c.kind }}·{{ c.id.split('-').at(-1) }}</span>
      </div>
      <div v-else class="text-micro text-ink-4">尚未执行恢复演练</div>
    </div>
  </div>
</template>
