<script setup lang="ts">
/**
 * Agent Teams 画布（synapse 风格）：成员卡片 + spawn/任务/消息边。
 *
 * - 数据来自 a2a.topology（TeamClusterService 投影），血缘用 parentId 锚定；
 * - 坐标可拖拽，仅视觉元数据；选中卡片展示 AgentCard 扩展字段；
 * - 边：实线 spawn、虚线任务、细线消息。
 */
import { computed, onMounted, ref } from 'vue';
import { useTeamCluster } from '../../stores/team-cluster';
import { APP_ICONS, ICON_SIZE, ICON_STROKE_WIDTH } from '../../lib/icons';

const props = defineProps<{ sessionId?: string | null }>();
const cluster = useTeamCluster();
const selectedId = ref<string | null>(null);
const positions = ref<Record<string, { x: number; y: number }>>({});
const collapsed = ref<Set<string>>(new Set());

const topo = computed(() => cluster.topology);
const nodes = computed(() => topo.value?.nodes ?? []);
const nodeMap = computed(() => new Map(nodes.value.map((n) => [n.id, n])));

/** 折叠某节点时隐藏其后代。 */
function hiddenIds(): Set<string> {
  const hidden = new Set<string>();
  if (!collapsed.value.size || !topo.value) return hidden;
  const children = new Map<string, string[]>();
  for (const node of nodes.value) {
    if (!node.parentId) continue;
    const bucket = children.get(node.parentId) ?? [];
    bucket.push(node.id);
    children.set(node.parentId, bucket);
  }
  const walk = (id: string): void => {
    for (const child of children.get(id) ?? []) {
      hidden.add(child);
      walk(child);
    }
  };
  for (const id of collapsed.value) walk(id);
  return hidden;
}

const visibleNodes = computed(() => {
  const hidden = hiddenIds();
  return nodes.value.filter((n) => !hidden.has(n.id));
});

const posOf = (id: string, fallback: { x: number; y: number }): { x: number; y: number } =>
  positions.value[id] ?? fallback;

const visibleEdges = computed(() => {
  const hidden = hiddenIds();
  return (topo.value?.edges ?? []).filter((e) => !hidden.has(e.source) && !hidden.has(e.target));
});

const selected = computed(() => nodes.value.find((n) => n.id === selectedId.value) ?? null);
/** 隶属关系用成员名表达，不直出内部 id。 */
const parentNameOf = (parentId: string | null): string =>
  parentId === null ? '队长' : nodeMap.value.get(parentId)?.name ?? '队长';

const canvasStyle = computed(() => {
  const list = visibleNodes.value;
  const maxX = list.reduce((m, n) => Math.max(m, posOf(n.id, n).x + 300), 800);
  const maxY = list.reduce((m, n) => Math.max(m, posOf(n.id, n).y + 180), 480);
  return { width: `${maxX}px`, height: `${maxY}px` };
});

const STATUS_CLASS: Record<string, string> = {
  working: 'is-working',
  idle: 'is-idle',
  blocked: 'is-blocked',
  done: 'is-done',
};

const STATUS_LABEL: Record<string, string> = {
  working: '工作',
  idle: '空闲',
  blocked: '阻塞',
  done: '完成',
};

function edgePath(sourceId: string, targetId: string): string {
  const s = nodeMap.value.get(sourceId);
  const t = nodeMap.value.get(targetId);
  if (!s || !t) return '';
  const sp = posOf(s.id, s);
  const tp = posOf(t.id, t);
  const x1 = sp.x + 140;
  const y1 = sp.y + 56;
  const x2 = tp.x + 140;
  const y2 = tp.y + 56;
  const mid = (y1 + y2) / 2;
  return `M ${x1} ${y1} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`;
}

function onPointerDown(event: PointerEvent, id: string): void {
  selectedId.value = id;
  const node = nodes.value.find((n) => n.id === id);
  if (!node) return;
  const start = posOf(id, node);
  const ox = event.clientX;
  const oy = event.clientY;
  const move = (e: PointerEvent): void => {
    positions.value = {
      ...positions.value,
      [id]: { x: Math.max(0, start.x + (e.clientX - ox)), y: Math.max(0, start.y + (e.clientY - oy)) },
    };
  };
  const up = (): void => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    void cluster.savePositions(positions.value);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

function toggleCollapse(id: string): void {
  const next = new Set(collapsed.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  collapsed.value = next;
}

onMounted(() => {
  void cluster.load(props.sessionId ?? cluster.sessionId ?? null);
});
</script>

<template>
  <div class="team-canvas" aria-label="Agent Teams 画布">
    <header class="tc-head">
      <div class="tc-title">
        <component :is="APP_ICONS.cluster" :size="ICON_SIZE.sm" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
        <strong>{{ topo?.goal || 'Agent Teams' }}</strong>
        <small v-if="topo">A2A {{ topo.protocolVersion }} · {{ nodes.length }} 成员</small>
      </div>
      <div class="tc-legend">
        <span class="lg lg-spawn">spawn</span>
        <span class="lg lg-task">task</span>
        <span class="lg lg-msg">message</span>
      </div>
    </header>

    <div v-if="cluster.busy && !topo" class="tc-empty" role="status">读取 A2A 拓扑…</div>
    <div v-else-if="cluster.error && !topo" class="tc-empty" role="alert">{{ cluster.error }}</div>
    <div v-else-if="!nodes.length" class="tc-empty">
      <div class="tc-empty-dots" aria-hidden="true">
        <span class="dot dot-explorer" />
        <span class="dot dot-worker" />
        <span class="dot dot-validator" />
      </div>
      <strong>还没有蜂群成员</strong>
      <span>在会话中输入研究目标并发起，探索者、执行者与验证者会在这里列队协同。</span>
    </div>

    <div v-else class="tc-stage">
      <svg class="tc-edges" :width="canvasStyle.width" :height="canvasStyle.height" aria-hidden="true">
        <path
          v-for="edge in visibleEdges"
          :key="edge.id"
          :d="edgePath(edge.source, edge.target)"
          class="tc-edge"
          :class="`edge-${edge.kind}`"
        />
      </svg>

      <div
        v-for="node in visibleNodes"
        :key="node.id"
        class="tc-card"
        :class="[STATUS_CLASS[node.status] || '', { active: selectedId === node.id }]"
        :style="{ left: `${posOf(node.id, node).x}px`, top: `${posOf(node.id, node).y}px` }"
        @pointerdown="onPointerDown($event, node.id)"
      >
        <div class="tc-card-head">
          <span class="tc-kind">{{ node.kind === 'main' ? '主代理' : '子代理' }}</span>
          <span class="tc-status" :class="STATUS_CLASS[node.status]">{{ STATUS_LABEL[node.status] || node.status }}</span>
        </div>
        <strong class="tc-name">{{ node.name }}</strong>
        <p v-if="node.taskTitle" class="tc-task">{{ node.taskTitle }}</p>
        <p v-else-if="node.summary" class="tc-sum">{{ node.summary }}</p>
        <div class="tc-actions">
          <button type="button" class="tc-btn" :aria-label="'折叠 ' + node.name" @click.stop="toggleCollapse(node.id)">
            {{ collapsed.has(node.id) ? '展开' : '折叠' }}
          </button>
        </div>
      </div>
    </div>

    <aside v-if="selected" class="tc-detail" aria-label="成员 A2A 详情">
      <header>
        <strong>{{ selected.name }}</strong>
        <button type="button" class="tc-detail-close" aria-label="关闭详情" @click="selectedId = null">×</button>
      </header>
      <dl>
        <div><dt>角色</dt><dd>{{ selected.kind === 'main' ? '主代理' : '子代理' }}</dd></div>
        <div><dt>隶属</dt><dd>{{ parentNameOf(selected.parentId) }}</dd></div>
        <div><dt>状态</dt><dd>{{ STATUS_LABEL[selected.status] || '状态未知' }}</dd></div>
        <div><dt>可续聊</dt><dd>{{ selected.resumable ? '是' : '否' }}</dd></div>
        <div v-if="selected.taskTitle"><dt>当前任务</dt><dd>{{ selected.taskTitle }}</dd></div>
        <div v-if="selected.card"><dt>技能</dt><dd>{{ (selected.card.skills || []).map((s) => s.name).join('、') || '—' }}</dd></div>
      </dl>
    </aside>
  </div>
</template>

<style scoped>
.team-canvas { display: flex; min-height: 0; flex: 1; flex-direction: column; gap: 8px; padding: 8px 12px 12px; overflow: hidden; }
.tc-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.tc-title { display: flex; min-width: 0; align-items: center; gap: 8px; }
.tc-title strong { font-size: 14px; }
.tc-title small { color: var(--color-ink-3); font-size: 11px; }
.tc-legend { display: flex; gap: 8px; }
.lg { font-size: 11px; color: var(--color-ink-3); }
.lg-spawn::before, .lg-task::before, .lg-msg::before { content: ''; display: inline-block; width: 18px; height: 0; margin-right: 4px; border-top: 2px solid var(--color-ink-3); vertical-align: middle; }
.lg-task::before { border-top-style: dashed; }
.lg-msg::before { border-top-width: 1px; opacity: .6; }
.tc-empty { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 32px 20px; color: var(--color-ink-3); font-size: 12px; text-align: center; line-height: 1.7; }
.tc-empty strong { color: var(--color-ink-2); font-size: 13px; font-weight: 600; }
.tc-empty-dots { display: flex; gap: 8px; margin-bottom: 6px; }
.tc-empty-dots .dot { width: 10px; height: 10px; border-radius: 50%; }
.tc-empty-dots .dot-explorer { background: var(--role-explorer); }
.tc-empty-dots .dot-worker { background: var(--role-worker); }
.tc-empty-dots .dot-validator { background: var(--role-validator); }
.tc-stage { position: relative; min-height: 320px; flex: 1; overflow: auto; border: 1px solid var(--color-stroke-1); border-radius: 12px; background: var(--color-surface-0); }
.tc-edges { position: absolute; top: 0; left: 0; pointer-events: none; }
.tc-edge { fill: none; stroke: var(--color-stroke-2); stroke-width: 1.5; }
.tc-edge.edge-spawn { stroke: var(--color-accent); stroke-width: 2; }
.tc-edge.edge-task { stroke: var(--color-ink-3); stroke-dasharray: 6 4; }
.tc-edge.edge-message { stroke: var(--color-ink-4); stroke-width: 1; opacity: .7; }
.tc-card { position: absolute; width: 280px; min-height: 112px; padding: 10px 12px; border: 1px solid var(--color-stroke-1); border-radius: 14px; background: var(--color-surface-1); box-shadow: 0 4px 14px var(--color-shadow); cursor: grab; user-select: none; }
.tc-card.active { border-color: var(--color-accent); }
.tc-card.is-working { border-color: var(--color-ok); }
.tc-card.is-blocked { border-color: var(--color-danger); }
.tc-card.is-done { opacity: .72; }
.tc-card-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px; }
.tc-kind { color: var(--color-ink-4); font-size: 10px; letter-spacing: .04em; text-transform: uppercase; }
.tc-status { font-size: 11px; color: var(--color-ink-3); }
.tc-status.is-working { color: var(--color-ok); }
.tc-status.is-blocked { color: var(--color-danger); }
.tc-name { display: block; font-size: 14px; font-weight: 550; }
.tc-task, .tc-sum { margin: 4px 0 0; color: var(--color-ink-3); font-size: 12px; line-height: 1.45; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.tc-actions { display: flex; gap: 6px; margin-top: 8px; }
.tc-btn { min-height: var(--btn-h-sm); min-width: var(--btn-h-sm); padding: 0 8px; border: 1px solid var(--color-stroke-1); border-radius: 8px; background: transparent; color: var(--color-ink-2); font-size: 11px; cursor: pointer; }
.tc-detail { position: absolute; right: 16px; bottom: 16px; z-index: 2; width: min(340px, calc(100% - 32px)); padding: 12px 14px; border: 1px solid var(--color-stroke-1); border-radius: 14px; background: var(--color-surface-0); box-shadow: 0 10px 28px var(--color-shadow); }
.tc-detail header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.tc-detail header button { border: 0; background: transparent; color: var(--color-ink-3); cursor: pointer; font-size: 16px; }
.tc-detail dl { margin: 0; display: grid; gap: 4px; }
.tc-detail dl > div { display: grid; grid-template-columns: 72px 1fr; gap: 8px; font-size: 12px; }
.tc-detail dt { color: var(--color-ink-4); }
.tc-detail dd { margin: 0; font-family: var(--font-mono); font-size: 11px; word-break: break-all; }
.tc-detail-close { min-width: 32px; min-height: 32px; display: inline-flex; align-items: center; justify-content: center; }
@media (max-width: 768px) {
  .tc-card { width: 220px; }
  .tc-detail { width: min(260px, calc(100% - 32px)); }
}
@media (max-width: 480px) {
  .tc-card { width: 180px; }
}
</style>
