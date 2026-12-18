<script setup lang="ts">
/**
 * 协作网络：以队长为中心的放射式协作图。
 *
 * 几何：队长在中心，成员均匀分布在第一环，任务挂到各成员的外侧弧上，
 * 连线分四类——委派（队长→成员）、归属（成员→任务）、依赖（任务→任务）、沟通（成员之间）。
 * 悬停高亮相邻节点与连线，选中给出可读详情；不展示内部标识与原始状态字段。
 */
import { computed, ref } from 'vue';
import { TASK_KIND_LABEL, TASK_STATE_LABEL, TASK_VERDICT_LABEL } from '../../lib/labels';

export interface WebMember {
  id: string;
  name: string;
  role: string;
  model: string;
  activity: string;
  done: number;
  total: number;
  currentTask: string;
  unread: number;
}
export interface WebTask {
  id: string;
  subject: string;
  state: string;
  assignee: string;
  kind: string;
  verdict: string;
  dependencySubjects: string[];
}
export interface WebLink {
  from: string;
  to: string;
  count: number;
}

const props = defineProps<{
  name: string;
  phase: string;
  halted?: boolean;
  compact?: boolean;
  statusLabel?: string;
  members: readonly WebMember[];
  tasks: readonly WebTask[];
  links: readonly WebLink[];
}>();

const CAPTAIN = '队长';
/** 椭圆环半径：协作区通常宽而矮，椭圆环能让网络铺满可用宽度。 */
const CX = 520;
const CY = 300;
const RING_MEMBER = { x: 250, y: 120 };
const RING_TASK = { x: 430, y: 205 };
const NODE = { captain: { w: 148, h: 46 }, member: { w: 124, h: 42 }, task: { w: 136, h: 38 } };

interface PlacedNode {
  key: string;
  kind: 'captain' | 'member' | 'task';
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
  subtitle: string;
  state: string;
  owner: string;
}

const RING_GAP = 2 * Math.PI;
const PADDING = 16;

/** 放射布局：成员按环均分，任务挂在各自成员的角向外偏。 */
const layout = computed(() => {
  const members = props.members.filter(m => m.name !== CAPTAIN);
  const nodes: PlacedNode[] = [{
    key: '__captain__', kind: 'captain', x: CX, y: CY,
    w: NODE.captain.w, h: NODE.captain.h,
    title: CAPTAIN, subtitle: props.name, state: props.halted ? 'blocked' : 'running', owner: '',
  }];

  const angleOf = new Map<string, number>();
  members.forEach((member, index) => {
    const angle = -Math.PI / 2 + (index * RING_GAP) / Math.max(members.length, 1);
    angleOf.set(member.name, angle);
    nodes.push({
      key: member.name, kind: 'member',
      x: CX + Math.cos(angle) * RING_MEMBER.x,
      y: CY + Math.sin(angle) * RING_MEMBER.y,
      w: NODE.member.w, h: NODE.member.h,
      title: ({ explorer:'探索者', worker:'执行者', validator:'验证者' } as Record<string,string>)[member.name] ?? member.name,
      subtitle: member.currentTask || (member.role && member.role !== member.name ? member.role : '空闲'),
      state: member.activity === 'working' ? 'running' : 'open',
      owner: member.name,
    });
  });

  const tasksByOwner = new Map<string, WebTask[]>();
  for (const task of props.tasks) {
    const bucket = tasksByOwner.get(task.assignee) ?? [];
    bucket.push(task);
    tasksByOwner.set(task.assignee, bucket);
  }
  for (const [owner, list] of tasksByOwner.entries()) {
    const base = angleOf.get(owner);
    list.forEach((task, index) => {
      // 同一属主的多个任务按节点宽度分配角间距，保证相邻节点不重叠。
      const step = (NODE.task.w * 1.2) / RING_TASK.x;
      const spread = list.length === 1 ? 0 : (index - (list.length - 1) / 2) * step;
      const angle = base === undefined
        ? -Math.PI / 2 + (index * RING_GAP) / Math.max(list.length, 1)
        : base + spread;
      const scale = base === undefined ? 0.82 : 1;
      nodes.push({
        key: task.id, kind: 'task',
        x: CX + Math.cos(angle) * RING_TASK.x * scale,
        y: CY + Math.sin(angle) * RING_TASK.y * scale,
        w: NODE.task.w, h: NODE.task.h,
        title: task.subject,
        subtitle: `${TASK_KIND_LABEL[task.kind] ?? '工作'} · ${TASK_STATE_LABEL[task.state] ?? task.state}`,
        state: task.state,
        owner: task.assignee,
      });
    });
  }

  // 抽屉里用双列排列，保留委派、依赖与通信边。
  if (props.compact) {
    nodes[0].x = 160;
    nodes[0].y = 42;
    let y = 120;
    for (const kind of ['member', 'task']) {
      const row = nodes.filter(node => node.kind === kind);
      row.forEach((node, i) => {
        node.x = i === row.length - 1 && i % 2 === 0 ? 160 : 84 + i % 2 * 152;
        node.y = y + Math.floor(i / 2) * 66;
      });
      y += Math.ceil(row.length / 2) * 66 + 18;
    }
  }

  // 坐标归一化：整网平移到画布内，避免节点落在可视区外。
  const minX = Math.min(...nodes.map((node) => node.x - node.w / 2));
  const minY = Math.min(...nodes.map((node) => node.y - node.h / 2));
  const shiftX = minX < PADDING ? PADDING - minX : 0;
  const shiftY = minY < PADDING ? PADDING - minY : 0;
  const placed = shiftX === 0 && shiftY === 0
    ? nodes
    : nodes.map((node) => ({ ...node, x: node.x + shiftX, y: node.y + shiftY }));
  const place = new Map(placed.map((node) => [node.key, node]));
  const subjectToKey = new Map(props.tasks.map((task) => [task.subject, task.id]));

  interface Edge { key: string; d: string; kind: 'delegate' | 'own' | 'depend' | 'talk'; label?: string }
  const edges: Edge[] = [];
  for (const member of members) {
    const target = place.get(member.name);
    const center = place.get('__captain__');
    if (target && center) edges.push({ key: `d-${member.name}`, d: curve(center.x, center.y, target), kind: 'delegate' });
  }
  for (const task of props.tasks) {
    const target = place.get(task.id);
    const owner = place.get(task.assignee === CAPTAIN ? '__captain__' : task.assignee);
    if (target) {
      const source = owner ?? place.get('__captain__')!;
      edges.push({ key: `o-${task.id}`, d: curve(source.x, source.y, target), kind: 'own' });
    }
    for (const upstream of task.dependencySubjects) {
      const key = subjectToKey.get(upstream);
      const from = key === undefined ? undefined : place.get(key);
      if (from && target) edges.push({ key: `p-${key}-${task.id}`, d: arc(from, target), kind: 'depend' });
    }
  }
  for (const link of props.links) {
    const from = link.from === CAPTAIN ? place.get('__captain__') : place.get(link.from);
    const to = link.to === CAPTAIN ? place.get('__captain__') : place.get(link.to);
    if (!from || !to || from.key === to.key) continue;
    edges.push({ key: `t-${link.from}-${link.to}`, d: arc(from, to), kind: 'talk', label: String(link.count) });
  }

  const width = Math.max(props.compact ? 320 : CX * 2, ...placed.map((node) => node.x + node.w / 2 + PADDING));
  const height = Math.max(props.compact ? 0 : CY * 2, ...placed.map((node) => node.y + node.h / 2 + PADDING));
  return { nodes: placed, edges, width, height };
});

/** 中心线连接：两端都从节点中心出发，带水平控制点的曲线。 */
function curve(fromX: number, fromY: number, target: PlacedNode): string {
  if (props.compact) {
    const middle = (fromY + target.y) / 2
    return `M ${fromX} ${fromY} C ${fromX} ${middle}, ${target.x} ${middle}, ${target.x} ${target.y}`;
  }
  const cx = (fromX + target.x) / 2;
  return `M ${fromX} ${fromY} C ${cx} ${fromY}, ${cx} ${target.y}, ${target.x} ${target.y}`;
}

/** 节点之间的弧线：垂直方向留出弯曲量，避免与中心线重合。 */
function arc(from: PlacedNode, to: PlacedNode): string {
  const midX = (from.x + to.x) / 2;
  const midY = (from.y + to.y) / 2 - Math.abs(to.x - from.x) * 0.12 - 26;
  return `M ${from.x} ${from.y} Q ${midX} ${midY} ${to.x} ${to.y}`;
}

const hovered = ref<string>('');
const selectedKey = ref<string>('');
const selectedTask = computed(() => props.tasks.find((task) => task.id === selectedKey.value) ?? null);
const selectedMember = computed(() => props.members.find((member) => member.name === (selectedKey.value === '__captain__' ? CAPTAIN : selectedKey.value)) ?? null);

/** 悬停或选中时，命中的节点与它的连线保持高亮，其余压低。 */
const focusKey = computed(() => hovered.value || selectedKey.value);
const activeEdgeKeys = computed(() => {
  const key = focusKey.value;
  if (key === '') return new Set<string>();
  const hit = new Set<string>();
  for (const edge of layout.value.edges) {
    if (edge.key.includes(key)) hit.add(edge.key);
  }
  return hit;
});

const stateLabel = (state: string): string => TASK_STATE_LABEL[state] ?? state;
const clip = (text: string, limit: number): string => (text.length > limit ? `${text.slice(0, limit)}…` : text);
</script>

<template>
  <div class="web" aria-label="协作网络">
    <header class="web-head">
      <div class="web-title">
        <strong>{{ name }}</strong>
        <span class="web-chip">{{ statusLabel || (phase === 'running' ? '执行中' : '待批准') }}</span>
        <span v-if="halted && statusLabel !== '已暂停'" class="web-chip is-warn">已暂停</span>
      </div>
      <ul class="web-legend">
        <li class="is-delegate">委派</li>
        <li class="is-own">归属</li>
        <li class="is-depend">依赖</li>
        <li class="is-talk">沟通</li>
      </ul>
    </header>

    <div v-if="!members.length && !tasks.length" class="web-empty">当前没有协作成员；团队创建后会在这里展开网络</div>

    <div v-else class="web-stage">
      <svg
        :style="compact ? { height:'auto', aspectRatio: layout.width + '/' + layout.height } : undefined"
        :viewBox="`0 0 ${layout.width} ${layout.height}`"
        width="100%"
        height="100%"
        preserveAspectRatio="xMidYMid meet"
        role="img"
        :aria-label="`协作网络：${members.length} 名成员，${tasks.length} 个任务`"
      >
        <defs>
          <marker id="web-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M2 1L8 5L2 9" fill="none" stroke="#888780" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
          </marker>
        </defs>

        <g :class="{ 'is-dim': focusKey !== '' }">
          <path
            v-for="edge in layout.edges"
            :key="edge.key"
            :d="edge.d"
            class="web-edge"
            :class="[`is-${edge.kind}`, { 'is-active': activeEdgeKeys.has(edge.key) }]"
            :marker-end="edge.kind === 'depend' ? 'url(#web-arrow)' : undefined"
          />
        </g>

        <g
          v-for="node in layout.nodes"
          :key="node.key"
          class="web-node"
          :class="[`is-${node.kind}`, `st-${node.state}`, { 'is-focus': focusKey === node.key, 'is-muted': focusKey !== '' && focusKey !== node.key && !activeEdgeKeys.size }]"
          tabindex="0"
          role="button"
          :aria-label="node.kind === 'task' ? `任务 ${node.title}` : `成员 ${node.title}`"
          @mouseenter="hovered = node.key"
          @mouseleave="hovered = ''"
          @click="selectedKey = selectedKey === node.key ? '' : node.key"
          @keydown.enter="selectedKey = selectedKey === node.key ? '' : node.key"
        >
          <rect :x="node.x - node.w / 2" :y="node.y - node.h / 2" :width="node.w" :height="node.h" rx="10" />
          <text :x="node.x" :y="node.y - 6" text-anchor="middle" font-size="12" dominant-baseline="central">{{ clip(node.title, 10) }}</text>
          <text :x="node.x" :y="node.y + 11" text-anchor="middle" font-size="11" dominant-baseline="central">{{ clip(node.subtitle, 10) }}</text>
        </g>
      </svg>

      <aside v-if="selectedTask || selectedMember || selectedKey === '__captain__'" class="web-detail" aria-label="协作详情">
        <header>
          <strong>{{ selectedTask ? selectedTask.subject : selectedMember?.name ?? '队长' }}</strong>
          <button type="button" aria-label="关闭详情" @click="selectedKey = ''">×</button>
        </header>
        <dl v-if="selectedTask">
          <div><dt>状态</dt><dd>{{ stateLabel(selectedTask.state) }}</dd></div>
          <div><dt>负责人</dt><dd>{{ selectedTask.assignee || '待领取' }}</dd></div>
          <div v-if="selectedTask.verdict"><dt>结论</dt><dd>{{ TASK_VERDICT_LABEL[selectedTask.verdict] ?? selectedTask.verdict }}</dd></div>
          <div v-if="selectedTask.dependencySubjects.length"><dt>依赖</dt><dd>{{ selectedTask.dependencySubjects.join('、') }}</dd></div>
        </dl>
        <dl v-else-if="selectedMember">
          <div><dt>角色</dt><dd>{{ selectedMember.role || '成员' }}</dd></div>
          <div v-if="selectedMember.model"><dt>模型</dt><dd>{{ selectedMember.model }}</dd></div>
          <div><dt>进度</dt><dd>{{ selectedMember.done }}/{{ selectedMember.total }}</dd></div>
          <div><dt>当前任务</dt><dd>{{ selectedMember.currentTask || '空闲' }}</dd></div>
          <div v-if="selectedMember.unread"><dt>未读消息</dt><dd>{{ selectedMember.unread }}</dd></div>
        </dl>
        <dl v-else><div><dt>团队</dt><dd>{{name}}</dd></div><div><dt>分工</dt><dd>{{members.length}} 名成员 · {{tasks.length}} 个任务</dd></div></dl>
        <p v-for="link in links.filter(l => [l.from,l.to].includes(selectedMember?.name ?? CAPTAIN) && !selectedTask)" :key="link.from + link.to">{{link.from}} → {{link.to}} · {{link.count}} 条消息</p>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.web { display: flex; min-height: 0; flex: 1; flex-direction: column; gap: 8px; }
.web-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.web-title { display: flex; align-items: center; gap: 6px; min-width: 0; }
.web-title strong { font-size: 14px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.web-chip { padding: 1px 6px; border-radius: 6px; background: var(--color-background-info, rgba(55,138,221,0.12)); color: var(--color-text-info, #185fa5); font-size: 11px; }
.web-chip.is-warn { background: var(--color-background-warning, rgba(186,117,23,0.14)); color: var(--color-text-warning, #854f0b); }
.web-legend { display: flex; gap: 10px; margin: 0; padding: 0; list-style: none; font-size: 11px; color: var(--color-text-secondary, #5f5e5a); }
.web-legend li { display: inline-flex; align-items: center; gap: 4px; }
.web-legend li::before { content: ''; display: inline-block; width: 16px; height: 0; border-top: 1.5px solid var(--color-text-secondary, #5f5e5a); }
.web-legend .is-own::before { border-top-width: 1px; opacity: .75; }
.web-legend .is-depend::before { border-top-style: dashed; }
.web-legend .is-talk::before { border-top-style: dotted; }
.web-empty { padding: 24px; color: var(--color-text-secondary, #5f5e5a); font-size: 13px; }
.web-stage { position: relative; min-height: 460px; flex: 1; overflow: auto; border: 0.5px solid var(--color-border-tertiary, rgba(0,0,0,0.15)); border-radius: 12px; background: var(--color-background-primary, #fff); }
.web-stage svg { display: block; width: 100%; height: 100%; }
.web-edge { fill: none; }
.web-edge.is-delegate { stroke: var(--color-accent, #185fa5); stroke-width: 1.5; opacity: .55; }
.web-edge.is-own { stroke: var(--color-border-secondary, rgba(0,0,0,0.3)); stroke-width: 1; }
.web-edge.is-depend { stroke: #888780; stroke-width: 1; stroke-dasharray: 4 3; }
.web-edge.is-talk { stroke: var(--color-text-info, #185fa5); stroke-width: 1; stroke-dasharray: 1 3; opacity: .7; }
.web-edge.is-active { opacity: 1; stroke-width: 2; }
.web-node { cursor: pointer; }
.web-node rect { fill: var(--color-background-secondary, #f1efe8); stroke: var(--color-border-secondary, rgba(0,0,0,0.3)); stroke-width: 0.5; }
.web-node text { fill: var(--color-text-primary, #2c2c2a); }
.web-node text + text { fill: var(--color-text-secondary, #5f5e5a); }
.web-node.is-captain rect { fill: #eeedfe; stroke: #534ab7; }
.web-node.st-completed rect { fill: #e1f5ee; stroke: #0f6e56; }
.web-node.st-running rect { fill: #e6f1fb; stroke: #185fa5; }
.web-node.st-blocked rect { fill: #f1efe8; stroke: #888780; stroke-dasharray: 3 2; }
.web-node.st-failed rect { fill: #fcebeb; stroke: #a32d2d; }
.web-node.is-focus rect { stroke-width: 1.5; }
.web-node:focus-visible rect { stroke: #534ab7; stroke-width: 1.5; }
.web-node.is-muted { opacity: .45; }
.web-detail { position: absolute; right: 12px; bottom: 12px; width: min(320px, calc(100% - 24px)); padding: 10px 12px; border: 0.5px solid var(--color-border-tertiary, rgba(0,0,0,0.15)); border-radius: 12px; background: var(--color-background-primary, #fff); box-shadow: 0 6px 20px rgba(0,0,0,0.08); }
.web-detail header { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
.web-detail header strong { font-size: 12.5px; font-weight: 500; }
.web-detail header button { border: 0; background: transparent; color: var(--color-text-secondary, #5f5e5a); cursor: pointer; font-size: 15px; }
.web-detail dl { display: grid; gap: 3px; margin: 0; }
.web-detail dl > div { display: grid; grid-template-columns: 64px 1fr; gap: 8px; font-size: 11.5px; }
.web-detail dt { color: var(--color-text-secondary, #5f5e5a); }
.web-detail dd { margin: 0; }
</style>
