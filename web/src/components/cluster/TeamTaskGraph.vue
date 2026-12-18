<script setup lang="ts">
/**
 * 团队任务依赖图：按深度分层的可交互 DAG。
 *
 * 数据来自 `agent.teams.snapshot` 的任务行；节点只显示种类与标题，
 * 依赖用任务标题展示，选中后给出状态、负责人、模型、轮次与结论，
 * 不展示内部标识、原始状态字段与结果原文。
 */
import { computed } from 'vue';
import { TASK_KIND_LABEL, TASK_STATE_LABEL, TASK_VERDICT_LABEL } from '../../lib/labels';

export interface TaskGraphNode {
  id: string;
  subject: string;
  state: string;
  assignee: string;
  model: string;
  dependencySubjects: string[];
  depth: number;
  kind: string;
  round: number;
  verdict: string;
}

const props = defineProps<{
  tasks: readonly TaskGraphNode[];
  selectedId?: string;
}>();

const emit = defineEmits<{ select: [id: string] }>();

const NODE_W = 168;
const NODE_H = 46;
const GAP_X = 18;
const GAP_Y = 28;

interface Placed extends TaskGraphNode { x: number; y: number }

const graph = computed<{ nodes: Placed[]; edges: string[]; width: number; height: number }>(() => {
  const tasks = props.tasks ?? [];
  if (tasks.length === 0) return { nodes: [], edges: [], width: 0, height: 0 };
  const rows = new Map<number, TaskGraphNode[]>();
  for (const task of tasks) {
    const list = rows.get(task.depth) ?? [];
    list.push(task);
    rows.set(task.depth, list);
  }
  const nodes: Placed[] = [];
  let width = 0;
  for (const [depth, list] of [...rows.entries()].sort((a, b) => a[0] - b[0])) {
    list.forEach((task, index) => {
      const x = 10 + index * (NODE_W + GAP_X);
      const y = 10 + depth * (NODE_H + GAP_Y);
      nodes.push({ ...task, x, y });
      width = Math.max(width, x + NODE_W + 10);
    });
  }
  /** 依赖按标题回指上游节点，同层内的相对顺序决定连线的起止。 */
  const index = new Map(nodes.map((node, i) => [node.id, i]));
  const edges = nodes.flatMap((node) =>
    node.dependencySubjects.flatMap((subject) => {
      const upstream = nodes.find((candidate) => candidate.subject === subject && (index.get(candidate.id) ?? 0) < (index.get(node.id) ?? 0));
      if (!upstream) return [];
      const startX = upstream.x + NODE_W / 2;
      const startY = upstream.y + NODE_H;
      const endX = node.x + NODE_W / 2;
      const endY = node.y;
      const mid = (startY + endY) / 2;
      return [`M ${startX} ${startY} L ${startX} ${mid} L ${endX} ${mid} L ${endX} ${endY}`];
    }),
  );
  const height = nodes.reduce((max, node) => Math.max(max, node.y + NODE_H), 0) + 10;
  return { nodes, edges, width: Math.max(width, 320), height };
});

const selected = computed<TaskGraphNode | null>(
  () => props.tasks.find((task) => task.id === props.selectedId) ?? null,
);

const stateLabel = (state: string): string => TASK_STATE_LABEL[state] ?? state;
const kindLabel = (kind: string): string => TASK_KIND_LABEL[kind] ?? '工作';
const verdictLabel = (verdict: string): string => TASK_VERDICT_LABEL[verdict] ?? '';
const clip = (text: string, limit: number): string => (text.length > limit ? `${text.slice(0, limit)}…` : text);

function toggle(id: string): void {
  emit('select', id === props.selectedId ? '' : id);
}
</script>

<template>
  <div class="ttg" aria-label="任务依赖图">
    <div class="ttg-canvas">
      <svg :viewBox="`0 0 ${graph.width} ${graph.height}`" :width="graph.width" :height="graph.height" role="img" :aria-label="`任务依赖图，共 ${graph.nodes.length} 个任务`">
        <defs>
          <marker id="ttg-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M2 1L8 5L2 9" fill="none" stroke="#888780" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
          </marker>
        </defs>
        <path v-for="(edge, i) in graph.edges" :key="i" :d="edge" fill="none" stroke="#B4B2A9" stroke-width="0.5" marker-end="url(#ttg-arrow)" />
        <g
          v-for="node in graph.nodes"
          :key="node.id"
          class="ttg-node"
          :class="[`is-${node.state}`, { 'is-selected': node.id === selectedId }]"
          @click="toggle(node.id)"
        >
          <rect :x="node.x" :y="node.y" :width="NODE_W" :height="NODE_H" rx="8" stroke-width="0.5" />
          <text :x="node.x + 10" :y="node.y + 17" font-size="12" dominant-baseline="central">{{ kindLabel(node.kind) }} · {{ stateLabel(node.state) }}</text>
          <text :x="node.x + 10" :y="node.y + 33" font-size="11" dominant-baseline="central">{{ clip(node.subject, 18) }}</text>
        </g>
      </svg>
    </div>

    <div v-if="selected" class="ttg-detail">
      <p class="ttg-detail-title">{{ selected.subject }}</p>
      <dl>
        <div><dt>状态</dt><dd>{{ stateLabel(selected.state) }}</dd></div>
        <div><dt>负责人</dt><dd>{{ selected.assignee || '待领取' }}</dd></div>
        <div v-if="selected.model"><dt>模型</dt><dd>{{ selected.model }}</dd></div>
        <div v-if="selected.round"><dt>轮次</dt><dd>第 {{ selected.round }} 轮</dd></div>
        <div v-if="selected.verdict"><dt>结论</dt><dd>{{ verdictLabel(selected.verdict) }}</dd></div>
        <div v-if="selected.dependencySubjects.length"><dt>依赖</dt><dd>{{ selected.dependencySubjects.join('、') }}</dd></div>
      </dl>
    </div>
  </div>
</template>

<style scoped>
.ttg { display: flex; flex-direction: column; gap: 8px; }
.ttg-canvas { overflow-x: auto; }
.ttg-node { cursor: pointer; }
.ttg-node rect { fill: var(--color-background-secondary, #f1efe8); stroke: var(--color-border-secondary, rgba(0,0,0,0.3)); }
.ttg-node text { fill: var(--color-text-primary, #2c2c2a); }
.ttg-node.is-completed rect { fill: #e1f5ee; stroke: #0f6e56; }
.ttg-node.is-running rect { fill: #e6f1fb; stroke: #185fa5; }
.ttg-node.is-blocked rect { fill: #f1efe8; stroke: #888780; stroke-dasharray: 3 2; }
.ttg-node.is-failed rect { fill: #fcebeb; stroke: #a32d2d; }
.ttg-node.is-selected rect { stroke-width: 1.5px; stroke: #534ab7; }
.ttg-detail { display: flex; flex-direction: column; gap: 4px; padding: 8px; border-radius: 8px; background: var(--color-background-secondary, rgba(0,0,0,0.04)); }
.ttg-detail-title { margin: 0; font-size: 12.5px; font-weight: 500; }
.ttg-detail dl { display: grid; grid-template-columns: 1fr 1fr; gap: 2px 10px; margin: 0; }
.ttg-detail dl div { display: flex; gap: 6px; font-size: 11.5px; }
.ttg-detail dt { color: var(--color-text-secondary, #5f5e5a); }
.ttg-detail dd { margin: 0; }
</style>
