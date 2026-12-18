<script setup lang="ts">
/**
 * 拓扑视图（T21，R25）：节点-通道图（@vue-flow）+ 消息脉冲 + hover 本地快照。
 * - 布局：n0 聚合中心 + 其余节点环形排列（与后端星型 gossip 邻接表一致）；
 * - 脉冲：最近事件流中的 (from→to) 消息对对应的边高亮动画；
 * - hover / 点击节点 → 右上浮层显示本地状态快照与状态根哈希。
 * 颜色只用既有 CSS 变量，无硬编码色值。
 */
import { computed, markRaw, nextTick, onMounted, ref, watch } from 'vue';
import { VueFlow, useVueFlow } from '@vue-flow/core';
import '@vue-flow/core/dist/style.css';
import '@vue-flow/core/dist/theme-default.css';
import { Background } from '@vue-flow/background';
import { Controls } from '@vue-flow/controls';
import { MiniMap } from '@vue-flow/minimap';
import { useCluster } from '../../stores/cluster';
import { CLUSTER_ROLE_META } from '../../lib/labels';
import { idlePanelState } from '../../lib/panel-state';
import PanelState from '../ui/PanelState.vue';

const cluster = useCluster();
const { fitView } = useVueFlow();
const hoveredId = ref<string | null>(null);
const selectedId = ref<string | null>(null);

/** 拓扑尚无节点时的加载/错误/空态文案 */
const idleState = computed(() =>
  idlePanelState({
    initialized: cluster.initialized,
    rpcOk: cluster.rpcOk,
    loading: { title: '正在读取集群拓扑', description: '等待 runtime 返回节点与角色分布。' },
    empty: {
      title: '暂无拓扑节点',
      description: '集群尚未建立或节点数为 0，可在运行时侧创建集群后刷新。',
    },
  }),
);

/** 角色配色（仅引用既有 CSS 变量） */
const ROLE_COLOR: Record<string, string> = {
  aggregator: 'var(--color-accent)',
  explorer: 'var(--color-warm)',
  worker: 'var(--color-cool-2)',
  validator: 'var(--color-leaf)',
};

/** 按当前运行时拓扑生成布局，聚合节点居中，其余节点分层环绕。 */
const layout = computed(() => {
  const topology = cluster.topology;
  if (topology.length === 0) return {};

  const center = topology.find((node) => node.role === 'aggregator') ?? topology[0]!;
  const ringNodes = topology.filter((node) => node.id !== center.id);
  const centerX = 400;
  const centerY = 230;
  const ringCapacity = 12;
  const positions: Record<string, { x: number; y: number }> = {
    [center.id]: { x: centerX, y: centerY },
  };

  for (let offset = 0; offset < ringNodes.length; offset += ringCapacity) {
    const ring = ringNodes.slice(offset, offset + ringCapacity);
    const radius = 170 + (offset / ringCapacity) * 100;
    ring.forEach((node, index) => {
      const angle = (2 * Math.PI * index) / ring.length - Math.PI / 2;
      positions[node.id] = {
        x: centerX + radius * Math.cos(angle),
        y: centerY + radius * Math.sin(angle),
      };
    });
  }

  return positions;
});

const nodeStateById = computed(() => new Map(cluster.nodeStates.map((state) => [state.id, state])));

const nodes = computed(() =>
  cluster.topology.map((t) => {
    const ns = nodeStateById.value.get(t.id);
    const pos = layout.value[t.id]!;
    const color = ROLE_COLOR[t.role] ?? 'var(--color-cool-2)';
    return markRaw({
      id: t.id,
      position: pos,
      data: {
        id: t.id,
        label: `${t.id} · ${CLUSTER_ROLE_META[t.role]?.label ?? t.role}`,
        role: t.role,
        color,
        alive: ns?.alive ?? null,
      },
    });
  }),
);

/** 边：星型邻居 + 消息脉冲标记 */
const edges = computed(() => {
  const seen = new Set<string>();
  const pulse = new Set<string>();
  for (const e of cluster.events.slice(-24)) {
    if (e.from && e.to) pulse.add(`${e.from}↔${e.to}`);
  }
  const out: unknown[] = [];
  for (const t of cluster.topology) {
    for (const nb of t.neighbors) {
      const key = [t.id, nb].sort().join('-');
      if (seen.has(key)) continue;
      seen.add(key);
      const active = pulse.has(`${t.id}↔${nb}`);
      out.push(
        markRaw({
          id: `e-${key}`,
          source: t.id,
          target: nb,
          animated: active,
          label: active ? '⇄' : undefined,
          style: {
            stroke: active ? 'var(--color-accent-2)' : 'var(--color-flow-edge)',
            strokeWidth: active ? 2.4 : 1.4,
          },
          labelStyle: { fill: 'var(--color-accent-2)', fontSize: '12px', fontFamily: 'var(--font-mono)' },
        }),
      );
    }
  }
  return out as ReturnType<typeof markRaw>[];
});

const hovered = computed(() => {
  const id = hoveredId.value ?? selectedId.value;
  if (!id) return null;
  const t = cluster.topology.find((x) => x.id === id);
  const ns = nodeStateById.value.get(id);
  if (!t) return null;
  return { node: t, ns };
});

function onNodeMouseEnter(e: { node: { id: string } }) {
  hoveredId.value = e.node.id;
}
function onNodeMouseLeave() {
  hoveredId.value = null;
}
function onNodeClick(e: { node: { id: string } }) {
  selectedId.value = e.node.id;
}
function onPaneClick() {
  selectedId.value = null;
}

function refitTopology() {
  if (cluster.topology.length === 0) return;
  void nextTick(() => void fitView({ padding: 0.3, duration: 200 }));
}

onMounted(refitTopology);
watch(
  () => cluster.topology.map((node) => node.id).join('|'),
  refitTopology,
  { flush: 'post' },
);
</script>

<template>
  <div class="relative h-full w-full">
    <!-- 头部信息 -->
    <div class="absolute left-3 top-2 z-10 rounded-lg px-2 py-1 font-mono text-code glass-soft text-ink-3">
      拓扑 · 步 {{ cluster.step }} · N={{ cluster.topology.length }} ·
      一致性 {{ cluster.consistent ? '✔' : '✘' }} {{ cluster.aliveCount }}/{{ cluster.status?.nodeCount ?? 0 }}
    </div>

    <!-- 无拓扑节点时在画布区展示状态，头部信息保持可见 -->
    <div v-if="cluster.topology.length === 0" class="absolute inset-x-0 bottom-0 top-9 z-10 flex items-center justify-center">
      <PanelState v-bind="idleState" />
    </div>

    <div class="h-full w-full">
      <VueFlow
        :nodes="nodes as any"
        :edges="edges as any"
        :default-viewport="{ x: 0, y: 0, zoom: 0.9 }"
        :min-zoom="0.15"
        :max-zoom="2.5"
        :fit-view-on-init="false"
        :nodes-draggable="true"
        :nodes-connectable="false"
        :elements-selectable="true"
        :pan-on-drag="true"
        :zoom-on-scroll="true"
        :zoom-on-pinch="true"
        :zoom-on-double-click="false"
        @node-mouse-enter="onNodeMouseEnter"
        @node-mouse-leave="onNodeMouseLeave"
        @node-click="onNodeClick"
        @pane-click="onPaneClick"
        class="vue-flow-cluster"
      >
        <Background pattern-color="var(--color-flow-grid)" :gap="26" :size="1.2" />
        <Controls position="bottom-left" />
        <MiniMap
          pannable
          zoomable
          bg-color="var(--color-surface-2)"
          mask-color="var(--color-surface-2)"
          :node-color="(n: any) => n.data?.color ?? 'var(--color-cool-2)'"
        />
        <template #node-default="{ data }">
          <div
            class="cluster-node"
            :style="{
              '--node-color': (data as { color: string }).color,
              opacity: (data as { alive: boolean }).alive ? 1 : 0.45,
            }"
            :data-testid="`topo-node-${(data as { id: string }).id ?? ''}`"
          >
            <span class="cluster-node-dot" />
            <span class="cluster-node-label">{{ (data as { label: string }).label }}</span>
          </div>
        </template>
      </VueFlow>
    </div>

    <!-- 快照浮层（hover / 点击节点） -->
    <div
      v-if="hovered"
      class="glass-soft fade-up absolute right-3 top-10 z-20 w-56 rounded-xl px-3 py-2.5 text-code"
      :data-testid="`topo-snapshot-${hovered.node.id}`"
    >
      <div class="mb-1 flex items-center justify-between">
        <span class="font-semibold text-ink-1">{{ hovered.node.id }} · {{ CLUSTER_ROLE_META[hovered.node.role]?.label ?? hovered.node.role }}</span>
        <span
          class="rounded-full px-1.5 py-0.5 font-mono text-micro"
          :style="hovered.ns?.alive ? { background: 'var(--color-surface-2)', color: 'var(--color-ok)' } : { background: 'var(--color-surface-2)', color: 'var(--color-danger)' }"
        >{{ hovered.ns?.alive ? '存活' : '故障' }}</span>
      </div>
      <div class="space-y-1 font-mono text-micro text-ink-3">
        <div class="flex justify-between"><span>逻辑步</span><span class="text-ink-2">{{ cluster.step }}</span></div>
        <div class="flex justify-between"><span>状态根哈希</span><span class="truncate pl-2 text-ink-2">{{ hovered.ns?.stateRoot || '—' }}</span></div>
        <div class="flex justify-between"><span>版本向量节点</span><span class="text-ink-2">{{ Object.keys(hovered.ns?.vv ?? {}).length }}</span></div>
        <div class="flex justify-between"><span>版本计数</span><span class="text-ink-2">{{ Object.values(hovered.ns?.vv ?? {}).reduce((sum, value) => sum + value, 0) }}</span></div>
      </div>
    </div>

    <!-- 图例 -->
    <div class="pointer-events-none absolute bottom-3 left-1/2 z-10" style="transform: translateX(-50%);">
      <div class="glass-soft flex items-center gap-3 rounded-full px-3.5 py-1.5 text-micro text-ink-4">
        <span class="flex items-center gap-1"><span class="h-2 w-2 rounded-full bg-accent" />聚合中心</span>
        <span class="flex items-center gap-1"><span class="h-2 w-2 rounded-full bg-cool-2" />执行者</span>
        <span class="flex items-center gap-1"><span class="h-2 w-2 rounded-full bg-leaf" />审核者</span>
        <span class="flex items-center gap-1"><span class="h-2 w-2 rounded-full bg-warm" />探索者</span>
        <span class="text-ink-5">边脉冲 = 最近消息</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.cluster-node {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 999px;
  background: linear-gradient(180deg, var(--color-surface-1), var(--color-surface-2));
  border: 1px solid var(--color-stroke-2);
  box-shadow: 0 4px 14px var(--color-shadow);
  cursor: pointer;
  transition: transform 0.15s var(--ease-out);
}
.cluster-node:hover { transform: scale(1.06); }
.cluster-node-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: var(--node-color);
  box-shadow: 0 0 6px var(--node-color);
}
.cluster-node-label {
  font-size: 11px;
  font-family: var(--font-mono);
  color: var(--color-ink-2);
  white-space: nowrap;
}
</style>

<style>
.vue-flow-cluster.vue-flow { background: transparent; width: 100%; height: 100%; }
.vue-flow-cluster .vue-flow__background { background-color: transparent; }
.vue-flow-cluster .vue-flow__edge-path { stroke: var(--color-flow-edge); stroke-width: 1.4; }
.vue-flow-cluster .vue-flow__edge.animated .vue-flow__edge-path {
  stroke-dasharray: 6 5;
  animation: flow-dash 0.7s linear infinite;
}
.vue-flow-cluster .vue-flow__controls {
  border: 1px solid var(--color-stroke-2) !important;
  border-radius: 10px !important;
  overflow: hidden;
  background: var(--color-surface-3) !important;
  margin: 14px !important;
}
.vue-flow-cluster .vue-flow__controls-button {
  background: transparent !important;
  border-bottom: 1px solid var(--color-stroke-1) !important;
  color: var(--color-ink-3) !important;
  width: 28px !important;
  height: 28px !important;
}
.vue-flow-cluster .vue-flow__minimap {
  border: 1px solid var(--color-stroke-2) !important;
  border-radius: 12px !important;
  margin: 14px !important;
  background: var(--color-surface-3) !important;
}
.vue-flow-cluster .vue-flow__attribution { display: none !important; }
</style>
