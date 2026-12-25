<script setup lang="ts">
/**
 * 会话画布（synapse 会话地图形式）：真实存档线程卡片 + 血缘连线 + Agent Teams 投影。
 *
 * - 会话/阶段/产物来自 swarm.archive 与 swarm.canvas.snapshot；
 * - 成员卡片来自 a2a.topology（与 TeamClusterService 同源）；
 * - 坐标可拖拽，仅视觉元数据；折叠只影响显示。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useWorkbench } from '../../stores/workbench';
import type { SessionNode } from '../../stores/workbench';
import { useTeamCluster } from '../../stores/team-cluster';
import { APP_ICONS, ICON_SIZE, ICON_STROKE_WIDTH } from '../../lib/icons';

const emit = defineEmits<{ openCode: [newResearch?: boolean] }>();
const wb = useWorkbench();
const cluster = useTeamCluster();
const canvasView = ref<'canvas' | 'timeline' | 'agents'>('canvas');
const stageWrap = ref<HTMLElement | null>(null);
const zoom = ref(1);
const runPanelClosed = ref(false);
const reloadMessage = ref('');
const folded = ref<Set<string>>(new Set());
const positions = ref<Record<string, { x: number; y: number }>>({});
let stageObserver: ResizeObserver | null = null;

const selectedId = computed(() => wb.selectedSessionId);
const selectedSession = computed(() => wb.selectedSession);
const currentTeam = computed(() => wb.currentTeam);
const latestExperiment = computed(() => wb.latestExperiment);
const latestOutcome = computed(() => wb.latestOutcome);
const zoomPercent = computed(() => `${Math.round(zoom.value * 100)}%`);
const recentTeams = computed(() => [...wb.teams]
  .sort((a, b) => timestamp(b.updatedAt || b.createdAt) - timestamp(a.updatedAt || a.createdAt))
  .slice(0, 18));
const stageSize = computed(() => {
  const right = wb.sessions.length > 0 ? Math.max(...wb.sessions.map((session) => (positions.value[session.id]?.x ?? session.x) + 300)) + 40 : 960;
  const bottom = wb.sessions.length > 0 ? Math.max(...wb.sessions.map((session) => (positions.value[session.id]?.y ?? session.y) + 160)) + 40 : 620;
  const agentRight = agentNodes.value.reduce((m, n) => Math.max(m, agentPos(n.id, n).x + 280), 0);
  const agentBottom = agentNodes.value.reduce((m, n) => Math.max(m, agentPos(n.id, n).y + 140), 0);
  return { width: Math.max(760, right, agentRight), height: Math.max(560, bottom, agentBottom) };
});
const recentLogs = computed(() => {
  const teamId = currentTeam.value?.id;
  if (!teamId) return [];
  const taskIds = wb.currentTeamTasks.map((task) => task.id);
  return wb.logs.filter((log) => log.agent === teamId
    || taskIds.some((taskId) => log.agent === taskId || log.agent.endsWith(`· ${taskId}`))).slice(0, 10);
});

const edges = computed(() => {
  const out: Array<{ id: string; from: { x: number; y: number }; to: { x: number; y: number }; multi: boolean }> = [];
  const hidden = folded.value;
  wb.sessions.forEach((session) => {
    if (hidden.has(session.id)) return;
    session.sources.forEach((sourceId) => {
      if (sourceId === 'root') return;
      const source = wb.sessions.find((candidate) => candidate.id === sourceId);
      if (!source || hidden.has(source.id)) return;
      const from = posOf(source.id, { x: source.x, y: source.y });
      const to = posOf(session.id, { x: session.x, y: session.y });
      out.push({
        id: `${sourceId}-${session.id}`,
        from: { x: from.x + 300, y: from.y + 70 },
        to: { x: to.x, y: to.y + 70 },
        multi: session.sources.length > 1,
      });
    });
  });
  return out;
});

function posOf(id: string, fallback: { x: number; y: number }): { x: number; y: number } {
  return positions.value[id] ?? fallback;
}

function isFolded(id: string): boolean {
  return folded.value.has(id);
}

function toggleFold(id: string): void {
  const next = new Set(folded.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  folded.value = next;
}

function dragSession(event: PointerEvent, session: SessionNode): void {
  const start = posOf(session.id, { x: session.x, y: session.y });
  const ox = event.clientX;
  const oy = event.clientY;
  const move = (e: PointerEvent): void => {
    positions.value = {
      ...positions.value,
      [session.id]: { x: Math.max(0, start.x + (e.clientX - ox) / zoom.value), y: Math.max(0, start.y + (e.clientY - oy) / zoom.value) },
    };
  };
  const up = (): void => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

/** Agent Teams 卡片：A2A 拓扑节点（synapse 风格成员卡）。 */
const agentNodes = computed(() => cluster.topology?.nodes ?? []);
const agentEdges = computed(() => cluster.topology?.edges ?? []);
const agentPos = (id: string, fallback: { x: number; y: number }): { x: number; y: number } =>
  positions.value[`a2a:${id}`] ?? fallback;

function agentEdgePath(sourceId: string, targetId: string): string {
  const s = agentNodes.value.find((n) => n.id === sourceId);
  const t = agentNodes.value.find((n) => n.id === targetId);
  if (!s || !t) return '';
  const sp = agentPos(s.id, s);
  const tp = agentPos(t.id, t);
  const x1 = sp.x + 140;
  const y1 = sp.y + 50;
  const x2 = tp.x + 140;
  const y2 = tp.y + 50;
  const mid = (y1 + y2) / 2;
  return `M ${x1} ${y1} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`;
}

function dragAgent(event: PointerEvent, id: string, fallback: { x: number; y: number }): void {
  const key = `a2a:${id}`;
  const start = agentPos(id, fallback);
  const ox = event.clientX;
  const oy = event.clientY;
  const move = (e: PointerEvent): void => {
    positions.value = {
      ...positions.value,
      [key]: { x: Math.max(0, start.x + (e.clientX - ox) / zoom.value), y: Math.max(0, start.y + (e.clientY - oy) / zoom.value) },
    };
  };
  const up = (): void => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

function statusClass(session: SessionNode): string {
  return `sc-node-${session.status}`;
}

/** 科研流程阶段节点：状态、摘要与产物入口都由后端按真实记录给出。 */
const stageNodes = computed(() => wb.stageNodes);
const openStage = computed(() => stageNodes.value.find((node) => node.stage === wb.selectedStage) ?? null);

/** 展开阶段的真实产物：只取该阶段节点登记的产物 id。 */
const stageArtifacts = computed(() => {
  const ids = new Set(openStage.value?.artifactIds ?? []);
  return (wb.canvas?.artifacts ?? []).filter((artifact) => ids.has(artifact.id));
});

/** 已打开的产物内容只在该产物属于当前阶段时展示。 */
const stageArtifactContent = computed(() => {
  const content = wb.artifactContent;
  if (!content) return null;
  return stageArtifacts.value.some((artifact) => artifact.id === content.id) ? content : null;
});

function toggleStage(stage: string): void {
  void wb.selectStage(wb.selectedStage === stage ? null : stage);
}

function openStageArtifact(artifact: { id: string; sessionId: string }): void {
  void wb.openArtifact(artifact.sessionId, artifact.id);
}

function stageStatusLabel(status: string): string {
  const map: Record<string, string> = { pending: '待开始', running: '进行中', done: '已完成', failed: '失败' };
  return map[status] ?? status;
}

function statusLabel(status: string): string {
  const map: Record<string, string> = {
    idle: '待开始',
    assigned: '已分配',
    running: '运行中',
    awaiting_review: '等待复核',
    approved: '已通过',
    needs_revision: '待修订',
    invalidated: '已失效',
  };
  return map[status] ?? status;
}

function roleLabel(role: string): string {
  if (role === 'explorer') return '探索者';
  if (role === 'worker') return '执行者';
  if (role === 'validator') return '验证者';
  return '未知角色';
}

function roleShort(role: string): string {
  if (role === 'explorer') return '探';
  if (role === 'worker') return '工';
  if (role === 'validator') return '验';
  return '?';
}

function formatTime(value: string): string {
  if (!value) return '未提供';
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return value;
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(parsed);
}

function formatMetric(value: number | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(4) : '未提供';
}

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compactPath(value: string): string {
  const parts = value.split(/[\\/]/).filter(Boolean);
  return parts.slice(-3).join('/');
}

function selectNode(id: string): void {
  wb.selectSession(id);
}

function zoomDir(delta: number): void {
  zoom.value = Math.min(1.6, Math.max(0.5, Number((zoom.value + delta).toFixed(2))));
}

function fitCanvas(): void {
  const viewport = stageWrap.value;
  if (!viewport || wb.sessions.length === 0 || viewport.clientWidth <= 0 || viewport.clientHeight <= 0) return;
  zoom.value = Math.min(1, Math.max(0.25, Number(Math.min(viewport.clientWidth / stageSize.value.width, viewport.clientHeight / stageSize.value.height).toFixed(2))));
  void resetStageScroll();
}

async function resetStageScroll(): Promise<void> {
  await nextTick();
  if (stageWrap.value && typeof stageWrap.value.scrollTo === 'function') {
    stageWrap.value.scrollTo({ top: 0, left: 0 });
  }
}

function setCanvasView(): void {
  canvasView.value = 'canvas';
  void resetStageScroll();
}

function setTimelineView(): void {
  canvasView.value = 'timeline';
  void resetStageScroll();
}

function selectTeam(teamId: string): void {
  wb.selectTeam(teamId);
  canvasView.value = 'canvas';
}

function taskCount(teamId: string): number {
  return wb.tasks.filter((task) => task.teamId === teamId).length;
}

function teamDotClass(status: string): string {
  return `is-${status || 'idle'}`;
}

function goToCode(newResearch = false): void {
  emit('openCode', newResearch);
}

function goToCodeFromClick(): void {
  goToCode(false);
}

function goToNewResearch(): void {
  goToCode(true);
}

async function reloadArchive(): Promise<void> {
  reloadMessage.value = '正在重新读取存档…';
  await wb.refresh();
  if (wb.selectedSessionId) await wb.loadRun(wb.selectedSessionId);
  reloadMessage.value = wb.error ? `读取失败：${wb.error}` : '已读取最新存档';
  window.setTimeout(() => { reloadMessage.value = ''; }, 2200);
}

watch(
  () => wb.selectedSessionId,
  (id) => {
    runPanelClosed.value = false;
    if (id) void cluster.load(id);
  },
);
watch(
  () => [wb.runSnapshot?.runId, wb.runSnapshot?.updatedAt, wb.runSnapshot?.status],
  () => {
    runPanelClosed.value = false;
  },
);
watch(
  () => wb.sessions.length,
  () => {
    if (canvasView.value === 'canvas') void nextTick(() => fitCanvas());
  },
);

onMounted(() => {
  if (typeof ResizeObserver !== 'undefined' && stageWrap.value) {
    stageObserver = new ResizeObserver(() => {
      if (canvasView.value === 'canvas') fitCanvas();
    });
    stageObserver.observe(stageWrap.value);
  }
  void cluster.load(wb.selectedSessionId ?? null);
  void nextTick(() => fitCanvas());
});

onBeforeUnmount(() => {
  stageObserver?.disconnect();
  stageObserver = null;
});
</script>

<template>
  <div class="sc-shell">
    <header class="sc-topbar">
      <div class="sc-brand">
        <component :is="APP_ICONS.canvas" :size="ICON_SIZE.sm" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
        <strong>会话画布</strong>
        <span class="sc-brand-badge">会话地图</span>
      </div>
      <div v-if="currentTeam" class="sc-team-context">
        <span class="sc-team-goal" :title="currentTeam.goal">{{ currentTeam.goal }}</span>
        <code>{{ currentTeam.id }}</code>
      </div>
      <div class="sc-view-switch" role="tablist" aria-label="会话视图">
        <button id="canvas-view-canvas" class="sc-view-btn" :class="{ active: canvasView === 'canvas' }" :aria-selected="canvasView === 'canvas'" aria-controls="session-canvas-panel" role="tab" @click="setCanvasView">画布</button>
        <button id="canvas-view-agents" class="sc-view-btn" :class="{ active: canvasView === 'agents' }" :aria-selected="canvasView === 'agents'" aria-controls="session-canvas-panel" role="tab" @click="canvasView = 'agents'">Agent</button>
        <button id="canvas-view-timeline" class="sc-view-btn" :class="{ active: canvasView === 'timeline' }" :aria-selected="canvasView === 'timeline'" aria-controls="session-canvas-panel" role="tab" @click="setTimelineView">时间线</button>
      </div>
      <div class="sc-canvas-controls" aria-label="画布控件">
        <button class="sc-text-btn" :disabled="wb.refreshing" title="重新读取真实存档" @click="reloadArchive">
          <component :is="APP_ICONS.refresh" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
          {{ wb.refreshing ? '读取中' : '刷新' }}
        </button>
        <button class="sc-text-btn" title="进入 Code" @click="goToCodeFromClick">
          <component :is="APP_ICONS.code" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
          进入 Code
        </button>
        <template v-if="canvasView === 'canvas'">
          <button class="sc-icon-btn" title="缩小" aria-label="缩小" @click="zoomDir(-0.1)">
            <component :is="APP_ICONS.zoomOut" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
          </button>
          <span class="sc-zoom-pct" aria-live="polite">{{ zoomPercent }}</span>
          <button class="sc-icon-btn" title="放大" aria-label="放大" @click="zoomDir(0.1)">
            <component :is="APP_ICONS.zoomIn" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
          </button>
          <button class="sc-icon-btn" title="适应视口" aria-label="适应视口" @click="fitCanvas">
            <component :is="APP_ICONS.fit" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
          </button>
        </template>
      </div>
    </header>
    <p v-if="reloadMessage" class="sc-reload-message" role="status">{{ reloadMessage }}</p>

    <div v-if="wb.error" class="sc-alert" role="alert">
      <span class="sc-alert-mark" aria-hidden="true">!</span>
      <span>{{ wb.error }}</span>
    </div>

    <div class="sc-body">
      <aside class="sc-sidebar" aria-label="团队记录">
        <button class="sc-new-session" @click="goToCode(true)">
          <component :is="APP_ICONS.code" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
          <span>新建研究任务</span>
        </button>
        <div class="sc-sidebar-heading">
          <span>团队记录</span>
          <span class="sc-session-nav-count">{{ recentTeams.length }}</span>
        </div>
        <div class="sc-thread-tree">
          <button
            v-for="team in recentTeams"
            :key="team.id"
            class="sc-tree-row"
            :class="{ active: currentTeam?.id === team.id }"
            @click="selectTeam(team.id)"
          >
            <i class="sc-tree-dot" :class="teamDotClass(team.status)" aria-hidden="true" />
            <span :title="team.goal">{{ team.goal }}</span>
            <i>{{ taskCount(team.id) }}</i>
          </button>
          <div v-if="!recentTeams.length" class="sc-tree-empty">暂无团队记录</div>
        </div>
        <button class="sc-sidebar-code" @click="goToCodeFromClick">
          <component :is="APP_ICONS.code" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
          <span>进入 Code</span>
        </button>
      </aside>

      <div class="sc-main-stage">
        <section v-if="stageNodes.length" class="sc-pipeline" aria-label="科研流程节点">
          <div class="sc-pipeline-head">
            <span class="sc-section-label">科研流程</span>
            <span class="sc-pipeline-source">swarm.canvas.snapshot</span>
          </div>
          <div class="sc-pipeline-flow">
            <button
              v-for="node in stageNodes"
              :key="node.id"
              type="button"
              class="sc-pipeline-node"
              :class="[`is-${node.status}`, { 'is-open': wb.selectedStage === node.stage }]"
              :data-stage="node.stage"
              :aria-expanded="wb.selectedStage === node.stage"
              @click="toggleStage(node.stage)"
            >
              <span class="sc-pipeline-dot" aria-hidden="true" />
              <span class="sc-pipeline-copy">
                <strong>{{ node.label }}</strong>
                <span class="sc-pipeline-detail" :title="node.detail">{{ node.detail }}</span>
                <span class="sc-pipeline-meta">{{ stageStatusLabel(node.status) }} · 日志 {{ node.logCount }} · 产物 {{ node.artifactIds.length }}</span>
              </span>
            </button>
          </div>

          <div v-if="openStage" class="sc-stage-detail" :data-stage="openStage.stage">
            <header class="sc-stage-detail-head">
              <strong>{{ openStage.label }}</strong>
              <span class="sc-stage-detail-summary">{{ openStage.detail }}</span>
              <button class="sc-detail-btn" type="button" @click="toggleStage(openStage.stage)">收起</button>
            </header>

            <div class="sc-stage-detail-block">
              <span class="sc-section-label">阶段日志</span>
              <div v-if="wb.stageLogsLoading" class="sc-stage-detail-note">读取中…</div>
              <p v-else-if="wb.stageLogsError" class="sc-stage-detail-error" role="alert">{{ wb.stageLogsError }}</p>
              <div v-else-if="wb.stageLogs.length" class="sc-stage-logs">
                <div v-for="entry in wb.stageLogs" :key="entry.id" class="sc-stage-log-row">
                  <span class="sc-stage-log-time">{{ formatTime(entry.at) }}</span>
                  <span class="sc-stage-log-type">{{ entry.type }}</span>
                  <span class="sc-stage-log-summary">{{ entry.summary }}</span>
                </div>
              </div>
              <div v-else class="sc-stage-detail-note">该阶段暂无真实事件记录</div>
            </div>

            <div class="sc-stage-detail-block">
              <span class="sc-section-label">阶段产物</span>
              <div v-if="stageArtifacts.length" class="sc-stage-detail-artifacts">
                <button
                  v-for="artifact in stageArtifacts"
                  :key="artifact.id"
                  type="button"
                  :title="artifact.summary || artifact.relativePath"
                  @click="openStageArtifact(artifact)"
                >{{ artifact.kind }} · {{ compactPath(artifact.relativePath) }}</button>
              </div>
              <div v-else class="sc-stage-detail-note">该阶段暂无已登记产物</div>
              <pre v-if="stageArtifactContent" class="sc-stage-detail-content">{{ stageArtifactContent.error ?? stageArtifactContent.text.slice(0, 800) }}{{ stageArtifactContent.hasMore ? ' …' : '' }}</pre>
            </div>
          </div>
        </section>

        <section v-if="wb.runSnapshot && !runPanelClosed" class="sc-run" aria-label="当前运行状态">
          <header>
            <span class="sc-run-dot" :class="`is-${wb.runSnapshot.status}`" />
            <strong>{{ wb.runSnapshot.status }}</strong>
            <span class="sc-run-stage">阶段 {{ wb.runSnapshot.stage }}</span>
            <span v-if="wb.runSnapshot.progress" class="sc-run-progress">{{ wb.runSnapshot.progress.completed }}/{{ wb.runSnapshot.progress.total }} {{ wb.runSnapshot.progress.unit }}</span>
            <span v-if="wb.runSnapshot.activeOperation" class="sc-run-op">{{ wb.runSnapshot.activeOperation }}</span>
            <span class="sc-run-updated">{{ wb.runSnapshot.updatedAt }}</span>
            <button class="sc-run-close" type="button" aria-label="关闭运行状态" title="关闭运行状态" @click="runPanelClosed = true">×</button>
          </header>
          <p v-if="wb.runSnapshot.error" class="sc-run-error" role="alert">{{ wb.runSnapshot.error }}</p>
          <div v-if="wb.runArtifacts.length" class="sc-run-artifacts">
            <button v-for="artifact in wb.runArtifacts" :key="artifact.id" type="button" @click="wb.openArtifact(wb.selectedSessionId ?? '', artifact.id)">
              {{ artifact.kind }} · {{ artifact.relativePath }}
            </button>
          </div>
          <pre v-if="wb.artifactContent" class="sc-run-content">{{ wb.artifactContent.error ?? wb.artifactContent.text.slice(0, 800) }}{{ wb.artifactContent.hasMore ? ' …' : '' }}</pre>
        </section>

        <div id="session-canvas-panel" ref="stageWrap" class="sc-stage-wrap" :class="{ 'is-zoomed': zoom > 1 }" role="tabpanel" :aria-label="canvasView === 'timeline' ? '会话时间线' : canvasView === 'agents' ? 'Agent 图' : '会话图'">
          <div v-if="!wb.sessions.length && canvasView !== 'agents'" class="sc-empty">
            <div class="sc-empty-mark" aria-hidden="true">
              <component :is="APP_ICONS.canvas" :size="ICON_SIZE.lg" :stroke-width="ICON_STROKE_WIDTH" />
            </div>
            <strong>当前存档没有可展示的角色任务</strong>
            <span>会话节点会在真实团队和任务写入运行时后出现。</span>
            <div class="sc-empty-actions">
              <button class="sc-empty-action primary" @click="goToNewResearch">新建研究任务</button>
              <button class="sc-empty-action" :disabled="wb.refreshing" @click="wb.refresh()">重新读取存档</button>
            </div>
          </div>

          <div v-else-if="canvasView === 'agents'" class="sc-stage-frame is-canvas" :style="{ width: `${stageSize.width * zoom}px`, height: `${stageSize.height * zoom}px` }">
            <div class="sc-stage" :style="{ width: `${stageSize.width}px`, height: `${stageSize.height}px`, transform: `scale(${zoom})` }">
              <svg class="sc-edges" :width="stageSize.width" :height="stageSize.height" aria-hidden="true">
                <path
                  v-for="edge in agentEdges"
                  :key="edge.id"
                  :d="agentEdgePath(edge.source, edge.target)"
                  class="sc-edge"
                  :class="`sc-edge-${edge.kind}`"
                />
              </svg>
              <div v-if="!agentNodes.length" class="sc-empty-mark sc-agent-empty">暂无 Agent 成员：先在会话派出子代理</div>
              <article
                v-for="node in agentNodes"
                :key="node.id"
                class="sc-thread-card sc-agent-card"
                :class="`is-${node.status}`"
                :style="{ left: `${agentPos(node.id, node).x}px`, top: `${agentPos(node.id, node).y}px` }"
                @pointerdown="dragAgent($event, node.id, node)"
              >
                <span class="sc-node-handle" aria-hidden="true" />
                <div class="sc-thread-head">
                  <i class="sc-topic-dot" aria-hidden="true" />
                  <strong class="sc-thread-title">{{ node.name }}</strong>
                  <span class="sc-status-chip">{{ node.status }}</span>
                </div>
                <div class="sc-thread-meta">
                  <span>{{ node.kind === 'main' ? '主代理' : '子代理' }}</span>
                  <span>A2A</span>
                  <span class="sc-meta-badge">{{ node.resumable ? '可续接' : '一次性' }}</span>
                </div>
                <div class="sc-thread-body">{{ node.summary || node.taskTitle || node.sessionId }}</div>
              </article>
            </div>
          </div>

          <div v-else-if="canvasView === 'timeline'" class="sc-stage" data-timeline="1">
            <div class="sc-timeline-list">
              <article v-for="session in wb.sessions" :key="`timeline-${session.id}`" class="sc-timeline-item">
                <i class="sc-topic-dot" :class="`role-${session.role}`" aria-hidden="true" />
                <div class="sc-timeline-main">
                  <div class="sc-timeline-head">
                    <strong>{{ roleLabel(session.role) }}</strong>
                    <span class="sc-status-chip">{{ statusLabel(session.status) }}</span>
                    <span class="sc-timeline-time">{{ formatTime(session.updatedAt ?? '') }}</span>
                  </div>
                  <div class="sc-timeline-title">{{ session.title }}</div>
                  <div class="sc-timeline-result">{{ session.result || '尚未写入任务结果' }}</div>
                </div>
              </article>
              <div v-if="recentLogs.length" class="sc-timeline-events">
                <div class="sc-section-label">最近执行事件</div>
                <div v-for="log in recentLogs" :key="log.id" class="sc-event-row">
                  <span class="sc-event-level" :class="log.level">{{ log.level === 'error' ? '✕' : log.level === 'warn' ? '!' : log.level === 'success' ? '✓' : '·' }}</span>
                  <span class="sc-event-time">{{ formatTime(log.time) }}</span>
                  <span class="sc-event-agent">{{ log.agent }}</span>
                  <span class="sc-event-message">{{ log.message }}</span>
                </div>
              </div>
            </div>
          </div>

          <div v-else class="sc-stage-frame is-canvas" :style="{ width: `${stageSize.width * zoom}px`, height: `${stageSize.height * zoom}px` }">
            <div
              id="sc-stage"
              class="sc-stage"
              :style="{ width: `${stageSize.width}px`, height: `${stageSize.height}px`, transform: `scale(${zoom})` }"
            >
              <svg class="sc-edges" :viewBox="`0 0 ${stageSize.width} ${stageSize.height}`" preserveAspectRatio="none" aria-hidden="true">
                <path
                  v-for="edge in edges"
                  :key="edge.id"
                  :d="`M ${edge.from.x} ${edge.from.y} C ${edge.from.x + 72} ${edge.from.y}, ${edge.to.x - 72} ${edge.to.y}, ${edge.to.x} ${edge.to.y}`"
                  class="sc-edge"
                  :class="{ 'sc-edge-converge': edge.multi, 'sc-edge-branch': !edge.multi }"
                />
              </svg>

              <article
                v-for="session in wb.sessions"
                :key="session.id"
                class="sc-thread-card sc-node"
                :class="[statusClass(session), { 'sc-node-selected': selectedId === session.id }]"
                :style="{ left: `${posOf(session.id, { x: session.x, y: session.y }).x}px`, top: `${posOf(session.id, { x: session.x, y: session.y }).y}px` }"
                tabindex="0"
                @pointerdown="dragSession($event, session)"
                @click="selectNode(session.id)"
                @keydown.enter="selectNode(session.id)"
              >
                <span class="sc-node-handle" aria-hidden="true" />
                <div class="sc-thread-head">
                  <i class="sc-topic-dot" :class="`role-${session.role}`" aria-hidden="true" />
                  <strong class="sc-thread-title" :title="session.title">{{ session.title }}</strong>
                  <span class="sc-status-chip">{{ statusLabel(session.status) }}</span>
                </div>
                <div class="sc-thread-meta">
                  <span>{{ roleLabel(session.role) }}</span>
                  <span>复核 {{ session.validationRounds }}</span>
                  <span class="sc-meta-badge">{{ roleShort(session.role) }}</span>
                </div>
                <div class="sc-thread-body">{{ session.result || '尚未写入任务结果' }}</div>
                <footer class="sc-thread-foot">
                  <button class="sc-thread-action" type="button" @click.stop="toggleFold(session.id)">{{ isFolded(session.id) ? '展开' : '折叠' }}</button>
                  <button class="sc-thread-action" type="button" @click.stop="selectNode(session.id)">详情</button>
                </footer>
                <button class="sc-graph-continue" type="button" aria-label="查看详情" title="查看详情" @click.stop="selectNode(session.id)">+</button>
              </article>
            </div>
          </div>
        </div>
      </div>

      <aside class="sc-inspector" aria-label="会话详情">
        <div class="sc-inspector-head">
          <div class="sc-inspector-meta">
            <span>{{ selectedSession ? roleLabel(selectedSession.role) : '未选择任务' }}</span>
            <span>runtime</span>
          </div>
          <strong>{{ selectedSession?.title || '存档详情' }}</strong>
        </div>

        <div class="sc-inspector-scroll">
          <template v-if="selectedSession">
            <div class="sc-inspector-block">
              <span class="sc-inspector-label">任务标题</span>
              <p>{{ selectedSession.title }}</p>
              <code>{{ selectedSession.taskId }}</code>
            </div>
            <div class="sc-inspector-grid">
              <div><span>状态</span><strong>{{ statusLabel(selectedSession.status) }}</strong></div>
              <div><span>复核轮数</span><strong>{{ selectedSession.validationRounds }}</strong></div>
            </div>
            <div class="sc-inspector-block">
              <span class="sc-inspector-label">任务结果</span>
              <p class="sc-inspector-result">{{ selectedSession.result || '尚未写入任务结果' }}</p>
            </div>
          </template>
          <div v-else class="sc-inspector-empty">从画布选择一个真实角色任务。</div>

          <div class="sc-inspector-divider" />
          <div class="sc-inspector-block">
            <span class="sc-inspector-label">最新实验中间产物</span>
            <strong class="sc-inspector-experiment">{{ latestExperiment?.id || '暂无实验' }}</strong>
            <span v-if="latestExperiment" class="sc-source-badge" :class="latestExperiment.valid ? 'valid' : 'invalid'">{{ latestExperiment.valid ? '已校验' : '需处理' }}</span>
          </div>
          <template v-if="latestExperiment">
            <div v-if="latestExperiment.input" class="sc-input-facts">
              <div><span>seed</span><strong>{{ latestExperiment.input.seed }}</strong></div>
              <div><span>样本</span><strong>{{ latestExperiment.input.samples }}</strong></div>
              <div><span>迭代</span><strong>{{ latestExperiment.input.iterations }}</strong></div>
            </div>
            <div v-if="latestExperiment.metrics" class="sc-metric-grid">
              <div><span>AUC</span><strong>{{ formatMetric(latestExperiment.metrics.auc) }}</strong></div>
              <div><span>Accuracy</span><strong>{{ formatMetric(latestExperiment.metrics.accuracy) }}</strong></div>
              <div><span>F1</span><strong>{{ formatMetric(latestExperiment.metrics.f1) }}</strong></div>
              <div><span>预测行</span><strong>{{ latestExperiment.predictionCount }}</strong></div>
            </div>
            <div class="sc-file-row"><span>input.json</span><code :title="latestExperiment.inputPath">{{ compactPath(latestExperiment.inputPath) }}</code></div>
            <div class="sc-file-row"><span>metrics.json</span><code :title="latestExperiment.metricsPath">{{ compactPath(latestExperiment.metricsPath) }}</code></div>
            <div class="sc-file-row"><span>predictions.csv</span><code :title="latestExperiment.predictionsPath">{{ compactPath(latestExperiment.predictionsPath) }}</code></div>
          </template>
          <div v-else class="sc-inspector-empty">真实存档中暂无实验中间产物。</div>

          <div v-if="latestOutcome" class="sc-outcome-line">
            <span>最新结果</span>
            <strong>{{ latestOutcome.verdict }} · {{ formatMetric(latestOutcome.score) }}</strong>
          </div>
        </div>
      </aside>
    </div>

    <footer class="sc-legend">
      <span><i class="sc-legend-node role-explorer" />探索者</span>
      <span><i class="sc-legend-node role-worker" />执行者</span>
      <span><i class="sc-legend-node role-validator" />验证者</span>
      <span><i class="sc-legend-line" />角色任务顺序（派生视图）</span>
      <span class="sc-legend-source">数据来源：{{ currentTeam?.id || '空存档' }}</span>
    </footer>
  </div>
</template>

<style scoped>
/* synapse 会话地图视觉：侧栏线程树 + 灰色画布 + 白卡片 + 右侧检查器 */
.sc-shell {
  /* 画布配色统一走设计令牌：随主题切换，不再自带一套本地色 */
  --sc-accent: var(--color-accent);
  --sc-ink: var(--color-ink-1);
  --sc-ink-2: var(--color-ink-2);
  --sc-ink-3: var(--color-ink-3);
  --sc-ink-4: var(--color-ink-4);
  --sc-muted: var(--color-ink-4);
  --sc-border: var(--color-stroke-2);
  --sc-border-soft: var(--color-stroke-1);
  --sc-canvas: var(--color-bg-0);
  --sc-surface: var(--color-surface-1);
  --sc-surface-2: var(--color-surface-2);
  --sc-sidebar: var(--color-surface-0);
  --sc-shadow: 0 3px 11px var(--color-shadow);
  --sc-shadow-strong: 0 8px 20px var(--color-shadow-strong);
  --sc-connector: var(--color-flow-edge);
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  /* 画布按自身容器宽度响应：嵌入会话标签后可用宽度远小于视口 */
  container-type: inline-size;
  background: var(--color-surface-0, var(--sc-surface));
  color: var(--color-ink-1, var(--sc-ink));
}

/* —— topbar —— */
.sc-topbar {
  display: flex;
  flex: none;
  align-items: center;
  gap: 14px;
  min-height: 46px;
  padding: 0 14px;
  border-bottom: 1px solid var(--color-stroke-1, var(--sc-border-soft));
  background: var(--color-surface-1, var(--sc-surface));
}
.sc-brand { display: flex; min-width: 0; align-items: center; gap: 8px; }
.sc-brand strong { font-size: 14px; font-weight: 650; white-space: nowrap; }
.sc-brand-badge {
  flex: none;
  border-radius: 3px;
  background: var(--color-ink-1, var(--sc-ink));
  padding: 2px 5px;
  color: var(--color-surface-1-solid, #fff);
  font-size: 10px;
  font-weight: 400;
  line-height: 1;
  white-space: nowrap;
}
.sc-team-context {
  display: flex;
  min-width: 0;
  flex: 1;
  align-items: center;
  gap: 8px;
  overflow: hidden;
}
.sc-team-goal {
  max-width: 280px;
  overflow: hidden;
  color: var(--color-ink-2, var(--sc-ink-2));
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sc-team-context code {
  color: var(--color-ink-4, var(--sc-ink-4));
  font-family: var(--font-mono);
  font-size: 10px;
}
.sc-view-switch {
  display: flex;
  flex: none;
  gap: 2px;
  margin-left: auto;
  padding: 3px;
  border: 1px solid var(--color-stroke-2, var(--sc-border));
  border-radius: 999px;
  background: rgba(255, 255, 255, .96);
}
.sc-view-btn {
  min-height: 28px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  padding: 0 11px;
  color: var(--color-ink-4, var(--sc-muted));
  font-size: 12px;
  font-weight: 650;
  cursor: pointer;
}
.sc-view-btn:hover { background: var(--color-surface-2, #e5e7eb); color: var(--color-ink-1, var(--sc-ink)); }
.sc-view-btn.active { background: var(--color-ink-1, var(--sc-ink)); color: var(--color-surface-1-solid, #fff); }
.sc-canvas-controls { display: flex; flex: none; align-items: center; gap: 5px; }
.sc-text-btn,
.sc-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-height: 28px;
  border: 1px solid var(--color-stroke-1, var(--sc-border));
  border-radius: 6px;
  background: var(--color-surface-0, var(--sc-surface));
  color: var(--color-ink-2, var(--sc-ink-2));
  font-size: 12px;
  cursor: pointer;
}
.sc-text-btn { padding: 0 9px; white-space: nowrap; }
.sc-icon-btn { width: 28px; padding: 0; }
.sc-text-btn:hover,
.sc-icon-btn:hover { border-color: var(--color-ink-3, var(--sc-ink-3)); color: var(--color-ink-1, var(--sc-ink)); }
.sc-text-btn:disabled { cursor: wait; opacity: .55; }
.sc-zoom-pct {
  min-width: 40px;
  color: var(--color-ink-4, var(--sc-muted));
  font-family: var(--font-mono);
  font-size: 11px;
  text-align: center;
}
.sc-alert {
  display: flex;
  flex: none;
  align-items: flex-start;
  gap: 8px;
  margin: 10px 14px 0;
  padding: 9px 11px;
  border: 1px solid color-mix(in srgb, var(--color-danger, #b91c1c) 30%, var(--color-stroke-1, var(--sc-border)));
  border-radius: 8px;
  background: color-mix(in srgb, var(--color-danger, #b91c1c) 7%, var(--color-surface-1, #fff));
  color: var(--color-danger, #991b1b);
  font-size: 12px;
  line-height: 1.5;
}
.sc-reload-message { margin: 0; padding: 6px 14px; border-bottom: 1px solid var(--color-stroke-1); color: var(--color-ink-3); font-size: 12px; }
.sc-alert-mark {
  display: inline-flex;
  width: 17px;
  height: 17px;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  background: var(--color-danger, #b91c1c);
  color: #fff;
  font-weight: 700;
}

/* —— body grid —— */
.sc-body {
  display: grid;
  grid-template-columns: 260px minmax(0, 1fr) 320px;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

/* —— sidebar（synapse thread tree） —— */
.sc-sidebar {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  gap: 0;
  padding: 8px 10px;
  border-right: 1px solid var(--color-stroke-1, var(--sc-border-soft));
  background: var(--color-sidebar, var(--sc-sidebar));
}
.sc-new-session {
  display: flex;
  width: calc(100% - 4px);
  height: 38px;
  flex: none;
  align-items: center;
  justify-content: center;
  gap: 6px;
  margin: 0 2px 10px;
  border: 1px solid color-mix(in srgb, #000 10%, transparent);
  border-radius: 12px;
  background: var(--color-surface-0, var(--sc-surface));
  color: var(--color-ink-1, var(--sc-ink));
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
.sc-new-session:hover { background: #f7f7f8; }
.sc-sidebar-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin: 4px 4px 8px;
  color: var(--color-ink-4, #7c8798);
  font-size: 12px;
}
.sc-session-nav-count {
  min-width: 18px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--color-surface-2, #eef2f6);
  color: var(--color-ink-4, var(--sc-ink-4));
  font-family: var(--font-mono);
  font-size: 10px;
  text-align: center;
}
.sc-thread-tree {
  display: grid;
  gap: 3px;
  min-height: 0;
  flex: 1;
  overflow: auto;
  padding-bottom: 8px;
}
.sc-tree-row {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  padding: 7px 8px;
  color: var(--color-ink-2, #4b5563);
  text-align: left;
  cursor: pointer;
}
.sc-tree-row:hover { background: #f3f4f6; }
.sc-tree-row.active { background: #e5e7eb; color: var(--color-ink-1, var(--sc-ink)); font-weight: 650; }
.sc-tree-row span:nth-child(2) {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sc-tree-row > i:last-child {
  margin-left: auto;
  color: var(--color-ink-4, #94a3b8);
  font-size: 10px;
  font-style: normal;
}
.sc-tree-dot {
  width: 8px;
  height: 8px;
  flex: none;
  border-radius: 50%;
  background: var(--color-ink-4, #6b7280);
}
.sc-tree-dot.is-converged { background: var(--color-ok, #16a34a); }
.sc-tree-dot.is-created { background: var(--sc-accent); }
.sc-tree-dot.is-failed { background: var(--color-danger, #b91c1c); }
.sc-tree-empty { padding: 16px 6px; color: var(--color-ink-4, #94a3b8); font-size: 11px; text-align: center; }
.sc-sidebar-code {
  display: inline-flex;
  min-height: 34px;
  flex: none;
  align-items: center;
  justify-content: center;
  gap: 6px;
  margin: 6px 2px 0;
  border: 1px solid var(--color-stroke-2, var(--sc-border));
  border-radius: var(--radius-control, 10px);
  background: var(--color-surface-2, var(--sc-surface-2));
  color: var(--color-ink-2, var(--sc-ink-2));
  font-size: 12px;
  font-weight: var(--font-weight-medium, 500);
  cursor: pointer;
}
.sc-sidebar-code:hover {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  color: var(--color-accent-ink, var(--sc-accent));
}

/* —— main stage —— */
.sc-main-stage {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;
  background: var(--color-surface-0, var(--sc-surface));
}
.sc-pipeline {
  flex: none;
  margin: 10px 12px 0;
  padding: 8px 10px 10px;
  border: 1px solid var(--color-stroke-1, var(--sc-border-soft));
  border-radius: 8px;
  background: var(--color-surface-1, var(--sc-surface));
}
.sc-pipeline-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}
.sc-pipeline-source {
  color: var(--color-ink-4, var(--sc-ink-4));
  font-family: var(--font-mono);
  font-size: 10px;
}
.sc-pipeline-flow {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
}
.sc-pipeline-node {
  position: relative;
  display: flex;
  min-width: 140px;
  max-width: 220px;
  align-items: flex-start;
  gap: 7px;
  padding: 7px 9px;
  border: 1px solid var(--color-stroke-1, var(--sc-border));
  border-radius: 7px;
  background: var(--color-surface-2, var(--sc-surface-2));
  color: var(--color-ink-1, var(--sc-ink));
  text-align: left;
  cursor: pointer;
}
.sc-pipeline-node + .sc-pipeline-node::before {
  position: absolute;
  top: 50%;
  left: -8px;
  width: 8px;
  height: 1px;
  background: var(--sc-connector);
  content: '';
}
.sc-pipeline-node:hover,
.sc-pipeline-node.is-open { border-color: var(--sc-accent); }
.sc-pipeline-node.is-open { background: color-mix(in srgb, var(--sc-accent) 8%, var(--sc-surface-2, #fff)); }
.sc-pipeline-dot {
  width: 7px;
  height: 7px;
  flex: 0 0 auto;
  margin-top: 4px;
  border-radius: 50%;
  background: var(--color-ink-4, var(--sc-ink-4));
}
.sc-pipeline-node.is-running .sc-pipeline-dot { background: var(--sc-accent); }
.sc-pipeline-node.is-done .sc-pipeline-dot { background: var(--color-ok, #16a34a); }
.sc-pipeline-node.is-failed .sc-pipeline-dot { background: var(--color-danger, #b91c1c); }
.sc-pipeline-copy { display: flex; min-width: 0; flex-direction: column; gap: 2px; }
.sc-pipeline-copy strong { font-size: 11px; font-weight: 650; }
.sc-pipeline-detail {
  overflow: hidden;
  color: var(--color-ink-2, var(--sc-ink-2));
  font-size: 10px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sc-pipeline-meta {
  color: var(--color-ink-4, var(--sc-ink-4));
  font-family: var(--font-mono);
  font-size: 10px;
}
.sc-stage-detail {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--color-stroke-1, var(--sc-border-soft));
}
.sc-stage-detail-head { display: flex; align-items: center; gap: 8px; }
.sc-stage-detail-head strong { font-size: 12px; }
.sc-stage-detail-summary {
  min-width: 0;
  overflow: hidden;
  color: var(--color-ink-3, var(--sc-ink-3));
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sc-stage-detail-head .sc-detail-btn { margin-left: auto; }
.sc-stage-detail-block { margin-top: 8px; }
.sc-section-label {
  display: block;
  margin-bottom: 6px;
  color: var(--color-ink-4, var(--sc-ink-4));
  font-size: 10px;
  letter-spacing: .04em;
  text-transform: uppercase;
}
.sc-stage-detail-note { padding: 6px 0; color: var(--color-ink-4, var(--sc-ink-4)); font-size: 10px; }
.sc-stage-detail-error { margin: 4px 0 0; color: var(--color-danger, #b91c1c); font-size: 10px; line-height: 1.5; }
.sc-stage-logs { display: flex; max-height: 160px; flex-direction: column; overflow-y: auto; margin-top: 4px; }
.sc-stage-log-row {
  display: grid;
  grid-template-columns: 80px 90px minmax(0, 1fr);
  gap: 8px;
  padding: 5px 0;
  border-bottom: 1px solid var(--color-stroke-1, var(--sc-border-soft));
  color: var(--color-ink-3, var(--sc-ink-3));
  font-size: 10px;
}
.sc-stage-log-row:last-child { border-bottom: 0; }
.sc-stage-log-time { color: var(--color-ink-4, var(--sc-ink-4)); font-family: var(--font-mono); }
.sc-stage-log-type {
  overflow: hidden;
  color: var(--sc-accent);
  font-family: var(--font-mono);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sc-stage-log-summary { min-width: 0; overflow-wrap: anywhere; line-height: 1.45; }
.sc-stage-detail-artifacts { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 4px; }
.sc-stage-detail-artifacts button {
  padding: 3px 7px;
  border: 1px solid var(--color-stroke-1, var(--sc-border));
  border-radius: 6px;
  background: var(--color-surface-2, var(--sc-surface-2));
  color: var(--color-ink-2, var(--sc-ink-2));
  font-family: var(--font-mono);
  font-size: 10px;
  cursor: pointer;
}
.sc-stage-detail-artifacts button:hover { border-color: var(--sc-accent); color: var(--sc-accent); }
.sc-detail-btn {
  border: 0;
  background: transparent;
  color: var(--sc-accent);
  font-size: 10px;
  cursor: pointer;
}
.sc-detail-btn:hover { text-decoration: underline; }
.sc-stage-detail-content {
  margin: 8px 0 0;
  max-height: 140px;
  overflow: auto;
  white-space: pre-wrap;
  color: var(--color-ink-3, var(--sc-ink-3));
  font-family: var(--font-mono);
  font-size: 10px;
  line-height: 1.6;
}

/* run strip */
.sc-run {
  flex: none;
  margin: 8px 12px 0;
  padding: 8px 12px;
  border: 1px solid var(--color-stroke-1, var(--sc-border-soft));
  border-radius: 8px;
  background: var(--color-surface-1, var(--sc-surface));
}
.sc-run header {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--color-ink-3, var(--sc-ink-3));
  font-size: 11px;
}
.sc-run header strong { color: var(--color-ink-1, var(--sc-ink)); font-size: 12px; }
.sc-run-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--color-ink-4, var(--sc-ink-4)); }
.sc-run-dot.is-running,
.sc-run-dot.is-queued { background: var(--sc-accent); }
.sc-run-dot.is-completed { background: var(--color-ok, #16a34a); }
.sc-run-dot.is-blocked,
.sc-run-dot.is-failed { background: var(--color-warn, #d97706); }
.sc-run-stage,
.sc-run-progress,
.sc-run-op,
.sc-run-updated { font-family: var(--font-mono); font-size: 10px; }
.sc-run-updated { margin-left: auto; color: var(--color-ink-4, var(--sc-ink-4)); }
.sc-run-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--color-ink-4, var(--sc-ink-4));
  font-size: 17px;
  line-height: 1;
  cursor: pointer;
}
.sc-run-close:hover { background: var(--color-surface-2, var(--sc-surface-2)); color: var(--color-ink-1, var(--sc-ink)); }
.sc-run-close:focus-visible { outline: 2px solid var(--sc-accent); outline-offset: 1px; }
.sc-run-error { margin: 6px 0 0; color: var(--color-warn, #d97706); font-size: 11px; line-height: 1.5; }
.sc-run-artifacts { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 6px; }
.sc-run-artifacts button {
  padding: 3px 7px;
  border: 1px solid var(--color-stroke-1, var(--sc-border));
  border-radius: 6px;
  background: var(--color-surface-2, var(--sc-surface-2));
  color: var(--color-ink-2, var(--sc-ink-2));
  font-family: var(--font-mono);
  font-size: 10px;
  cursor: pointer;
}
.sc-run-content {
  margin: 6px 0 0;
  max-height: 140px;
  overflow: auto;
  white-space: pre-wrap;
  color: var(--color-ink-3, var(--sc-ink-3));
  font-family: var(--font-mono);
  font-size: 10px;
  line-height: 1.6;
}

/* canvas void */
.sc-stage-wrap {
  min-width: 0;
  min-height: 0;
  flex: 1;
  overflow-x: hidden;
  overflow-y: auto;
  background: var(--color-bg-0, var(--sc-canvas));
  background-image: radial-gradient(var(--color-stroke-1, var(--sc-border-soft)) .8px, transparent .8px);
  background-size: 24px 24px;
  cursor: grab;
}
.sc-stage-wrap.is-zoomed { overflow-x: auto; }
.sc-stage-wrap:active { cursor: grabbing; }
.sc-stage-frame { position: relative; min-width: 0; min-height: 100%; }
.sc-stage-frame.is-canvas { overflow: hidden; }
.sc-stage { position: relative; min-height: 560px; transform-origin: 0 0; }
.sc-stage[data-timeline='1'] {
  width: 100%;
  min-height: 100%;
  height: auto;
  padding: 16px 18px 24px;
  background: transparent;
}
.sc-edges { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
.sc-edge { fill: none; stroke: var(--sc-connector); stroke-width: 1.5; }
.sc-edge-branch { stroke-dasharray: 5 4; }
.sc-edge-converge { stroke: var(--color-ink-4, var(--sc-ink-4)); }
.sc-edge-task { stroke-dasharray: 6 4; stroke: var(--color-ink-3, var(--sc-ink-3)); }
.sc-edge-message { stroke-width: 1; stroke: var(--color-ink-4, var(--sc-ink-4)); opacity: .7; }

/* synapse thread card */
.sc-thread-card {
  position: absolute;
  display: grid;
  width: 300px;
  min-height: 148px;
  grid-template-rows: auto auto minmax(0, 1fr) auto;
  border: 1px solid var(--color-stroke-1, var(--sc-border));
  border-radius: 7px;
  background: var(--color-surface-0, var(--sc-surface));
  box-shadow: var(--sc-shadow);
  cursor: grab;
  user-select: none;
  overflow: visible;
}
.sc-thread-card:hover {
  border-color: #9ca3af;
  box-shadow: var(--sc-shadow-strong);
}
.sc-thread-card.sc-node-selected {
  box-shadow: 0 0 0 2px rgba(17, 24, 39, .12), var(--sc-shadow-strong);
}
.sc-node-handle {
  position: absolute;
  top: -8px;
  left: 50%;
  display: grid;
  width: 28px;
  height: 15px;
  place-items: center;
  transform: translateX(-50%);
  border: 1px solid var(--color-stroke-1, var(--sc-border));
  border-radius: 4px;
  background: var(--color-surface-0, var(--sc-surface));
}
.sc-node-handle::after {
  content: '...';
  display: block;
  margin: -5px 0 0 2px;
  color: var(--color-ink-4, #94a3b8);
  font-size: 11px;
  letter-spacing: 1.5px;
  line-height: 1;
}
.sc-thread-head {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 8px;
  padding: 12px 12px 6px;
}
.sc-topic-dot {
  width: 8px;
  height: 8px;
  flex: none;
  border-radius: 50%;
  background: var(--sc-accent);
}
.sc-topic-dot.role-explorer { background: var(--color-accent, var(--sc-accent)); }
.sc-topic-dot.role-worker { background: var(--color-warm, #d97706); }
.sc-topic-dot.role-validator { background: var(--color-leaf, #16a34a); }
.sc-thread-title {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  color: var(--color-ink-1, var(--sc-ink));
  font-size: 13px;
  font-weight: 720;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sc-status-chip {
  display: inline-flex;
  flex: 0 0 auto;
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--color-surface-2, var(--sc-surface-2));
  color: var(--color-ink-2, var(--sc-ink-2));
  font-size: 10px;
  white-space: nowrap;
}
.sc-thread-meta {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 0 12px;
  color: var(--color-ink-4, #94a3b8);
  font-size: 10px;
}
.sc-thread-meta span + span::before { content: '·'; margin-right: 7px; color: #bdc7d2; }
.sc-meta-badge {
  display: inline-flex;
  min-height: 18px;
  margin-left: auto;
  align-items: center;
  border-radius: 9px;
  background: #eef4ff;
  padding: 0 6px;
  color: var(--sc-accent);
  font-size: 10px;
  font-weight: 650;
  white-space: nowrap;
}
.sc-meta-badge::before { content: none !important; }
.sc-thread-body {
  min-width: 0;
  min-height: 0;
  margin: 8px 12px;
  overflow: hidden;
  color: var(--color-ink-3, var(--sc-ink-3));
  font-size: 12px;
  line-height: 1.55;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
}
.sc-thread-foot {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 4px;
  padding: 6px 8px;
  border-top: 1px solid var(--color-stroke-1, #edf0f3);
}
.sc-thread-action {
  display: inline-flex;
  min-height: 26px;
  align-items: center;
  border: 0;
  border-radius: 6px;
  background: transparent;
  padding: 0 7px;
  color: var(--color-ink-3, var(--sc-ink-3));
  font-size: 11px;
  cursor: pointer;
}
.sc-thread-action:hover { background: #f3f4f6; color: var(--color-ink-1, var(--sc-ink)); }
.sc-graph-continue {
  position: absolute;
  top: 50%;
  right: -12px;
  z-index: 4;
  display: grid;
  width: 24px;
  height: 24px;
  place-items: center;
  transform: translateY(-50%);
  border: 1px solid #9ca3af;
  border-radius: 50%;
  background: var(--color-surface-0, var(--sc-surface));
  color: var(--color-ink-1, var(--sc-ink));
  font-weight: 600;
  cursor: pointer;
}
.sc-graph-continue:hover { border-color: var(--color-ink-1, var(--sc-ink)); background: #f3f4f6; }

/* status accents on cards */
.sc-thread-card.sc-node-running,
.sc-thread-card.sc-node-assigned,
.sc-thread-card.sc-node-awaiting_review,
.sc-thread-card.sc-node-needs_revision { border-color: color-mix(in srgb, var(--sc-accent) 55%, var(--sc-border)); }
.sc-thread-card.sc-node-approved { border-color: color-mix(in srgb, var(--color-ok, #16a34a) 50%, var(--sc-border)); }
.sc-thread-card.sc-node-invalidated { border-color: color-mix(in srgb, var(--color-danger, #b91c1c) 45%, var(--sc-border)); }
.sc-thread-card.sc-agent-card.is-working { border-color: var(--color-ok, #16a34a); }
.sc-thread-card.sc-agent-card.is-blocked { border-color: var(--color-danger, #b91c1c); }
.sc-thread-card.sc-agent-card.is-done { opacity: .75; }
.sc-agent-empty {
  position: absolute;
  top: 24px;
  left: 24px;
  color: var(--color-ink-4, var(--sc-ink-4));
}

/* timeline */
.sc-timeline-list {
  display: flex;
  max-width: 720px;
  flex-direction: column;
  gap: 8px;
  margin: 0 auto;
}
.sc-timeline-item {
  display: flex;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid var(--color-stroke-1, var(--sc-border));
  border-radius: 7px;
  background: var(--color-surface-0, var(--sc-surface));
  box-shadow: var(--sc-shadow);
}
.sc-timeline-main { min-width: 0; flex: 1; }
.sc-timeline-head { display: flex; align-items: center; gap: 8px; }
.sc-timeline-head strong { font-size: 12px; }
.sc-timeline-time {
  margin-left: auto;
  color: var(--color-ink-4, var(--sc-ink-4));
  font-family: var(--font-mono);
  font-size: 10px;
}
.sc-timeline-title { margin-top: 6px; color: var(--color-ink-1, var(--sc-ink)); font-size: 12px; }
.sc-timeline-result {
  margin-top: 4px;
  color: var(--color-ink-4, var(--sc-ink-4));
  font-size: 11px;
  line-height: 1.5;
}
.sc-timeline-events { margin-top: 8px; padding-top: 12px; border-top: 1px solid var(--color-stroke-1, var(--sc-border-soft)); }
.sc-event-row {
  display: grid;
  grid-template-columns: 16px 80px 120px minmax(0, 1fr);
  gap: 8px;
  padding: 6px 0;
  border-bottom: 1px solid var(--color-stroke-1, var(--sc-border-soft));
  color: var(--color-ink-3, var(--sc-ink-3));
  font-size: 10px;
}
.sc-event-row:last-child { border-bottom: 0; }
.sc-event-level.success { color: var(--color-ok, #16a34a); }
.sc-event-level.warn { color: var(--color-warn, #d97706); }
.sc-event-level.error { color: var(--color-danger, #b91c1c); }
.sc-event-time { color: var(--color-ink-4, var(--sc-ink-4)); font-family: var(--font-mono); }
.sc-event-agent { overflow: hidden; color: var(--sc-accent); text-overflow: ellipsis; white-space: nowrap; }
.sc-event-message { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* empty */
.sc-empty {
  display: flex;
  min-height: 100%;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 7px;
  padding: 30px;
  color: var(--color-ink-3, var(--sc-ink-3));
  text-align: center;
}
.sc-empty strong { color: var(--color-ink-1, var(--sc-ink)); font-size: 14px; }
.sc-empty span { font-size: 11px; }
.sc-empty-mark { display: inline-flex; color: var(--sc-accent); }
.sc-empty-actions { display: flex; align-items: center; gap: 8px; margin-top: 6px; }
.sc-empty-action {
  padding: 6px 10px;
  border: 1px solid var(--color-stroke-2, var(--sc-border));
  border-radius: 6px;
  background: var(--color-surface-0, var(--sc-surface));
  color: var(--sc-accent);
  font-size: 11px;
  cursor: pointer;
}
.sc-empty-action.primary { border-color: var(--sc-accent); background: var(--sc-accent); color: var(--color-on-accent, #fff); }
.sc-empty-action:disabled { cursor: wait; opacity: .55; }

/* inspector（synapse card-inspector） */
.sc-inspector {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;
  border-left: 1px solid var(--color-stroke-1, var(--sc-border));
  background: var(--color-surface-0, var(--sc-surface));
}
.sc-inspector-head { flex: none; padding: 14px 16px 10px; }
.sc-inspector-meta {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--color-ink-4, #8390a0);
  font-size: 11px;
}
.sc-inspector-meta span + span::before { content: '·'; margin-right: 7px; color: #bdc7d2; }
.sc-inspector-head > strong {
  display: block;
  margin-top: 6px;
  overflow: hidden;
  color: var(--color-ink-1, var(--sc-ink));
  font-size: 14px;
  font-weight: 680;
  line-height: 1.45;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sc-inspector-scroll {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  overflow-y: auto;
  padding: 4px 16px 20px;
  overscroll-behavior: contain;
}
.sc-inspector-block { margin-top: 12px; }
.sc-inspector-label { display: block; color: var(--color-ink-4, var(--sc-ink-4)); font-size: 10px; }
.sc-inspector-block p { margin: 5px 0 4px; color: var(--color-ink-1, var(--sc-ink)); font-size: 12px; line-height: 1.55; }
.sc-inspector-block code {
  color: var(--color-ink-4, var(--sc-ink-4));
  font-family: var(--font-mono);
  font-size: 10px;
}
.sc-inspector-experiment { display: block; margin-top: 4px; font-size: 12px; font-weight: 650; }
.sc-source-badge {
  display: inline-flex;
  margin-top: 4px;
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--color-surface-2, var(--sc-surface-2));
  color: var(--color-ink-3, var(--sc-ink-3));
  font-family: var(--font-mono);
  font-size: 10px;
}
.sc-source-badge.valid { color: var(--color-ok, #16a34a); }
.sc-source-badge.invalid { color: var(--color-danger, #b91c1c); }
.sc-inspector-result { color: var(--color-ink-2, var(--sc-ink-2)) !important; }
.sc-inspector-grid,
.sc-metric-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; margin-top: 10px; }
.sc-input-facts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; margin-top: 10px; }
.sc-input-facts > div,
.sc-inspector-grid > div,
.sc-metric-grid > div {
  padding: 7px;
  border: 1px solid var(--color-stroke-1, var(--sc-border-soft));
  border-radius: 6px;
  background: var(--color-surface-2, var(--sc-surface-2));
}
.sc-input-facts span,
.sc-inspector-grid span,
.sc-metric-grid span { display: block; color: var(--color-ink-4, var(--sc-ink-4)); font-size: 10px; }
.sc-input-facts strong,
.sc-inspector-grid strong,
.sc-metric-grid strong {
  display: block;
  margin-top: 3px;
  color: var(--color-ink-1, var(--sc-ink));
  font-family: var(--font-mono);
  font-size: 11px;
}
.sc-metric-grid strong { color: var(--sc-accent); }
.sc-inspector-divider { height: 1px; margin: 16px 0 4px; background: var(--color-stroke-1, var(--sc-border-soft)); }
.sc-file-row,
.sc-outcome-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 8px;
  color: var(--color-ink-3, var(--sc-ink-3));
  font-size: 10px;
}
.sc-file-row code { min-width: 0; overflow: hidden; font-family: var(--font-mono); text-overflow: ellipsis; white-space: nowrap; }
.sc-outcome-line { margin-top: 14px; padding-top: 10px; border-top: 1px solid var(--color-stroke-1, var(--sc-border-soft)); }
.sc-outcome-line strong { color: var(--color-ink-1, var(--sc-ink)); font-family: var(--font-mono); font-size: 10px; }
.sc-inspector-empty { margin-top: 12px; color: var(--color-ink-4, var(--sc-ink-4)); font-size: 11px; line-height: 1.55; }

/* legend */
.sc-legend {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 14px;
  min-height: 36px;
  padding: 6px 14px;
  border-top: 1px solid var(--color-stroke-1, var(--sc-border-soft));
  background: var(--color-surface-1, var(--sc-surface));
  color: var(--color-ink-3, var(--sc-ink-3));
  font-size: 10px;
}
.sc-legend > span { display: inline-flex; align-items: center; gap: 6px; }
.sc-legend-node {
  width: 12px;
  height: 12px;
  border-radius: 4px;
  background: var(--color-ink-4, var(--sc-ink-4));
}
.sc-legend-node.role-explorer { background: var(--color-accent, var(--sc-accent)); }
.sc-legend-node.role-worker { background: var(--color-warm, #d97706); }
.sc-legend-node.role-validator { background: var(--color-leaf, #16a34a); }
.sc-legend-line { width: 22px; border-top: 2px solid var(--sc-connector); }
.sc-legend-source { margin-left: auto; color: var(--color-ink-4, var(--sc-ink-4)); font-family: var(--font-mono); }

@container (max-width: 1100px) {
  .sc-body { grid-template-columns: 220px minmax(0, 1fr) 280px; }
  .sc-team-goal { max-width: 180px; }
}

@container (max-width: 860px) {
  .sc-topbar { flex-wrap: wrap; padding: 8px 10px; }
  .sc-team-context { width: 100%; order: 3; }
  .sc-view-switch { margin-left: 0; }
  .sc-body { display: flex; flex-direction: column; overflow: auto; }
  .sc-sidebar { flex: 0 0 auto; max-height: 170px; border-right: 0; border-bottom: 1px solid var(--color-stroke-1, var(--sc-border-soft)); }
  .sc-thread-tree { display: flex; gap: 6px; overflow-x: auto; overflow-y: hidden; }
  .sc-tree-row { min-width: 180px; }
  .sc-sidebar-code { display: none; }
  .sc-main-stage { min-height: 420px; flex: 1; }
  .sc-inspector { flex: 0 0 auto; max-height: none; border-top: 1px solid var(--color-stroke-1, var(--sc-border)); border-left: 0; }
  .sc-legend-source { width: 100%; margin-left: 0; }
  .sc-event-row { grid-template-columns: 16px 72px minmax(0, 1fr); }
  .sc-event-agent,
  .sc-event-message { grid-column: 3; }
  .sc-event-message { white-space: normal; line-height: 1.45; }
}
</style>
