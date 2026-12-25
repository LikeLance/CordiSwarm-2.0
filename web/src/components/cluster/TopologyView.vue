<script setup lang="ts">
/**
 * 拓扑视图（T21，R25）：节点-通道图（@vue-flow）+ 消息脉冲 + hover 本地快照。
 * - 布局：n0 聚合中心，其余节点对齐固定网格；
 * - 脉冲：最近事件流中的 (from→to) 消息对对应的边高亮动画；
 * - hover / 点击节点 → 右上浮层显示本地状态快照与状态根哈希。
 * 颜色只用既有 CSS 变量，无硬编码色值。
 */
import { computed, markRaw, ref, watch } from 'vue';
import { Handle, VueFlow, useVueFlow, type NodeDragEvent, type Position } from '@vue-flow/core';
import '@vue-flow/core/dist/style.css';
import '@vue-flow/core/dist/theme-default.css';
import { Fullscreen, Lock, Minimize, Scan, Unlock, Minus, Plus } from '@lucide/vue';
import { MiniMap } from '@vue-flow/minimap';
import { useCluster } from '../../stores/cluster';
import { CLUSTER_ROLE_META } from '../../lib/labels';
import { idlePanelState } from '../../lib/panel-state';
import PanelState from '../ui/PanelState.vue';

const props = defineProps<{ fullscreen?: boolean }>();
defineEmits<{ 'toggle-fullscreen': [] }>();
const cluster = useCluster();
const { fitView, zoomIn, zoomOut, dimensions, viewport } = useVueFlow();
const locked = ref(false);
const grid = 24;
const sides = ['top', 'left', 'right', 'bottom'] as Position[];
const moved = ref<Record<string, { x: number; y: number }>>({});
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

/** 四节点用三角星形，其余规模分列，预留中心节点的连线通道。 */
const layout = computed(() => {
  const topology = cluster.topology;
  if (topology.length === 0) return {};

  const center = topology.find((node) => node.role === 'aggregator') ?? topology[0]!;
  const peers = topology.filter((node) => node.id !== center.id);
  const positions: Record<string, { x: number; y: number }> = {
    [center.id]: { x: 0, y: 0 },
  };
  const columns = peers.length > 16 ? 4 : 2;
  peers.forEach((node, i) => {
    if (peers.length === 3) {
      const compact = dimensions.value.height < 320;
      const row = i === 2 ? (compact ? 3 : 5) : (compact ? -2 : -3);
      positions[node.id] = { x: [-9, 9, 0][i]! * grid, y: row * grid };
      return;
    }
    const col = i % columns;
    const rows = Math.ceil((peers.length - col) / columns);
    const spacing = rows <= 3 ? 5 : 2;
    positions[node.id] = {
      x: (col % 2 ? 1 : -1) * (10 + Math.floor(col / 2) * 8) * grid,
      y: Math.round((Math.floor(i / columns) - (rows - 1) / 2) * spacing) * grid,
    };
  });
  return { ...positions, ...moved.value };
});

function onDragStop({ nodes }: NodeDragEvent) {
  for (const node of nodes) moved.value[node.id] = { ...node.position };
}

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
      const active = pulse.has(`${t.id}↔${nb}`) || pulse.has(`${nb}↔${t.id}`);
      const from = layout.value[t.id]!;
      const to = layout.value[nb]!;
      const horizontal = Math.abs(from.x - to.x) > 6 * grid;
      const sourceSide = horizontal ? (to.x > from.x ? 'right' : 'left') : (to.y > from.y ? 'bottom' : 'top');
      const targetSide = horizontal ? (to.x > from.x ? 'left' : 'right') : (to.y > from.y ? 'top' : 'bottom');
      out.push(
        markRaw({
          id: `e-${key}`,
          source: t.id,
          target: nb,
          sourceHandle: `out-${sourceSide}`,
          targetHandle: `in-${targetSide}`,
          animated: active,
          style: {
            stroke: active ? 'var(--color-accent-2)' : 'var(--color-flow-edge)',
            strokeWidth: active ? 2.4 : 1.4,
          },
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
  if (!cluster.topology.length || !dimensions.value.width || !dimensions.value.height) return;
  const compact = dimensions.value.height < 320;
  void fitView({
    padding: { x: '28px', top: props.fullscreen && dimensions.value.width <= 680 ? '98px' : compact ? '38px' : '54px', bottom: compact ? '52px' : '62px' },
    maxZoom: 2,
  });
}

// Vue Flow 在容器尺寸及节点实际尺寸就绪后适配。轮询与逻辑步变化保留用户缩放。
watch(dimensions, refitTopology, { flush: 'post' });
watch(() => cluster.topology.map((node) => node.id).join('|'), () => { moved.value = {}; });
</script>

<template>
  <div class="topology relative h-full w-full" :style="{ '--grid': grid + 'px' }">
    <!-- 头部信息 -->
    <div class="absolute left-3 top-2 z-10 rounded-lg px-2 py-1 font-mono text-code glass-soft text-ink-3">
      {{ cluster.replaying ? '回看' : '拓扑' }} · 步 {{ cluster.step }} ·
      在线 {{ cluster.aliveCount }}/{{ cluster.status?.nodeCount ?? 0 }}
      <span v-if="!cluster.rpcOk"> · 已断开</span>
    </div>

    <!-- 无拓扑节点时在画布区展示状态，头部信息保持可见 -->
    <div v-if="cluster.topology.length === 0" class="absolute inset-x-0 bottom-0 top-9 z-10 flex items-center justify-center">
      <PanelState v-bind="idleState" />
    </div>

    <div class="h-full w-full">
      <VueFlow
        :nodes="nodes as any"
        :edges="edges as any"
        :min-zoom="0.15"
        :max-zoom="2.5"
        :snap-to-grid="true"
        :snap-grid="[grid, grid]"
        :nodes-draggable="!locked"
        :nodes-connectable="false"
        :elements-selectable="!locked"
        :pan-on-drag="true"
        :zoom-on-scroll="true"
        :zoom-on-pinch="true"
        :zoom-on-double-click="false"
        @nodes-initialized="refitTopology"
        @node-drag-stop="onDragStop"
        @node-mouse-enter="onNodeMouseEnter"
        @node-mouse-leave="onNodeMouseLeave"
        @node-click="onNodeClick"
        @pane-click="onPaneClick"
        class="vue-flow-cluster"
      >
        <MiniMap
          v-if="dimensions.width >= 760 && dimensions.height >= 420"
          :width="126"
          :height="78"
          pannable
          zoomable
          bg-color="var(--color-surface-1)"
          mask-color="var(--color-accent-soft)"
          :node-color="(n: any) => n.data?.color ?? 'var(--color-cool-2)'"
        />
        <template #node-default="{ data }">
          <template v-for="side in sides" :key="side">
            <Handle type="source" :id="`out-${side}`" :position="side" />
            <Handle type="target" :id="`in-${side}`" :position="side" />
          </template>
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

    <div class="topology-controls" role="group" aria-label="拓扑视图控制">
      <button type="button" title="放大" aria-label="放大" :disabled="viewport.zoom >= 2.5" @click="zoomIn()"><Plus /></button>
      <button type="button" title="缩小" aria-label="缩小" :disabled="viewport.zoom <= 0.15" @click="zoomOut()"><Minus /></button>
      <button type="button" title="适应画布" aria-label="适应画布" @click="refitTopology"><Scan /></button>
      <button type="button" :title="locked ? '解锁节点' : '锁定节点'" :aria-label="locked ? '解锁节点' : '锁定节点'" @click="locked = !locked">
        <Lock v-if="locked" /><Unlock v-else />
      </button>
      <button type="button" class="topology-fullscreen" :title="fullscreen ? '退出全屏 (Esc)' : '全屏查看拓扑'" @click="$emit('toggle-fullscreen')">
        <Minimize v-if="fullscreen" /><Fullscreen v-else />
        {{ fullscreen ? '退出全屏' : '全屏' }}
      </button>
    </div>

    <!-- 快照浮层（hover / 点击节点） -->
    <div
      v-if="hovered"
      class="glass-soft fade-up absolute right-3 top-14 z-20 w-56 rounded-xl px-3 py-2.5 text-code"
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
    <div class="topology-legend pointer-events-none absolute bottom-3 left-1/2 z-10" style="transform: translateX(-50%);">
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
.topology {
  container-type: inline-size;
  background-color: var(--color-surface-0);
  background-image: linear-gradient(to right, var(--grid-line) 1px, transparent 1px),
    linear-gradient(to bottom, var(--grid-line) 1px, transparent 1px);
  --grid-line: color-mix(in srgb, var(--color-stroke-2) 40%, transparent);
  background-size: var(--grid) var(--grid);
}
.topology-controls {
  position: absolute; left: 12px; bottom: 12px; z-index: 12;
  display: flex; padding: 3px; background: var(--color-surface-1-solid);
  border: 1px solid var(--color-stroke-2); border-radius: 11px; box-shadow: 0 3px 10px var(--color-shadow);
}
.topology-controls button {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  height: 32px; min-width: 32px; border-radius: 7px; cursor: pointer; color: var(--color-ink-2);
}
.topology-controls svg { width: 16px; height: 16px; }
.topology-controls .topology-fullscreen { margin-left: 4px; padding: 0 10px; background: var(--color-accent-soft); color: var(--color-accent-ink); font-size: 12px; font-weight: 600; }
.topology-controls button:hover { background: var(--color-surface-3); color: var(--color-accent-ink); }
.topology-controls button:disabled { opacity: .4; cursor: default; }
@container (max-width: 880px) {
  .topology-legend { display: none; }
}
.cluster-node {
  display: flex;
  width: 132px;
  height: 38px;
  justify-content: center;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 999px;
  background: linear-gradient(180deg, var(--color-surface-1), var(--color-surface-2));
  border: 1px solid color-mix(in srgb, var(--node-color) 68%, var(--color-stroke-2));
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
  font-size: 13px;
  font-family: var(--font-mono);
  color: var(--color-ink-2);
  white-space: nowrap;
}
</style>

<style>
.vue-flow-cluster.vue-flow { background: transparent; width: 100%; height: 100%; }
.vue-flow-cluster .vue-flow__node-default { width: auto; padding: 0; border: 0; background: transparent; border-radius: 999px; }
.vue-flow-cluster .vue-flow__handle { opacity: 0; pointer-events: none; }
.vue-flow-cluster .vue-flow__edge-path { stroke: var(--color-flow-edge); stroke-width: 1.4; }
.vue-flow-cluster .vue-flow__edge.animated .vue-flow__edge-path {
  stroke-dasharray: 6 5;
  animation: flow-dash 0.7s linear infinite;
}
.vue-flow-cluster .vue-flow__minimap {
  border: 1px solid var(--color-stroke-2) !important;
  border-radius: 12px !important;
  margin: 14px !important;
  background: var(--color-surface-3) !important;
}
.vue-flow-cluster .vue-flow__attribution { display: none !important; }
</style>
