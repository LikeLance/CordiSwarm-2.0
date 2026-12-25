<script setup lang="ts">
/**
 * 集群协同：确定性集群仿真 + 运行时 Agent Teams 真实数据。
 * - 仿真数据：cluster.status / topology / events / node_state
 * - 运行时团队：a2a.topology + swarm.archive（只读真实回包）
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useCluster } from '../../stores/cluster';
import { useWorkbench } from '../../stores/workbench';
import { useWorkspace } from '../../stores/workspace';
import { useTeamCluster } from '../../stores/team-cluster';
import { rpc } from '../../lib/rpc';
import { EVENT_KIND_LABEL, SUB_VIEW_META, TOP_METRIC_META, CLUSTER_ROLE_META, TEAM_STATUS_LABEL, STRATEGY_META } from '../../lib/labels';
import { APP_ICONS, ICON_SIZE, ICON_STROKE_WIDTH } from '../../lib/icons';
import type { ClusterSubView } from '../../lib/cluster-types';
import TopologyView from './TopologyView.vue';
import ConsensusView from './ConsensusView.vue';
import ScheduleView from './ScheduleView.vue';
import CompareView from './CompareView.vue';
import ChaosView from './ChaosView.vue';
import DiagnosticsView from './DiagnosticsView.vue';
import TeamTaskGraph from './TeamTaskGraph.vue';
import CollaborationView from './CollaborationView.vue';
import type { TaskGraphNode } from './TeamTaskGraph.vue';
import EvalView from './EvalView.vue';

const cluster = useCluster();
const workbench = useWorkbench();
const workspace = useWorkspace();
const teams = useTeamCluster();

const focusStep = ref<number | null>(null);
const eventListEl = ref<HTMLElement | null>(null);
const actionNote = ref('');
const refreshing = ref(false);

async function refreshAll(): Promise<void> {
  refreshing.value = true;
  try {
    await cluster.refresh();
    await teams.load(workspace.sessionId);
    await loadBoards();
    await workbench.refresh();
    actionNote.value = cluster.status
      ? `已刷新 · 逻辑步 ${cluster.status.step} · 存活 ${cluster.status.aliveCount}/${cluster.status.nodeCount}`
      : '已刷新 · RPC 未返回 cluster.status';
  } finally {
    refreshing.value = false;
  }
}

const VIEWS = Object.keys(SUB_VIEW_META) as ClusterSubView[];
const VIEW_COMPONENT = {
  collab: CollaborationView,
  topology: TopologyView,
  consensus: ConsensusView,
  schedule: ScheduleView,
  compare: CompareView,
  chaos: ChaosView,
  diagnostics: DiagnosticsView,
  eval: EvalView,
} as const;

const VIEW_ICONS = {
  collab: APP_ICONS.cluster,
  topology: APP_ICONS.topology,
  consensus: APP_ICONS.consensus,
  schedule: APP_ICONS.schedule,
  compare: APP_ICONS.compare,
  chaos: APP_ICONS.chaos,
  diagnostics: APP_ICONS.diagnostics,
  eval: APP_ICONS.eval,
} as const;

const status = computed(() => cluster.status);
const topology = computed(() => cluster.topology);
const events = computed(() => cluster.events.slice(-40).reverse());
const nodeRows = computed(() => cluster.nodeStates);
const hasSimMetrics = computed(() => TOP_METRIC_META.some((m) => Number.isFinite(cluster.metrics[m.key])));

const runtimeTeams = computed(() => workbench.teams);
const sessionId = computed(() => workspace.sessionId);
const a2aNodes = computed(() => teams.topology?.nodes ?? []);

function onFocusStep(step: number) {
  focusStep.value = step;
  void nextTickScroll(step);
}

async function nextTickScroll(step: number) {
  await Promise.resolve();
  const el = eventListEl.value?.querySelector(`[data-step="${step}"]`);
  el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

async function advanceStep(n: number) {
  actionNote.value = `推进 ${n} 步…`;
  await cluster.advance(n);
  actionNote.value = cluster.status ? `已推进到逻辑步 ${cluster.status.step}` : '推进失败或 RPC 不可达';
}

async function runConsensus() {
  actionNote.value = '共识运行…';
  await cluster.runConsensus({ engine: cluster.engine });
  actionNote.value = cluster.consensus
    ? `共识完成 · 引擎 ${STRATEGY_META[cluster.consensus.engine] ?? cluster.consensus.engine}`
    : '共识未返回结果';
}

async function runSchedule() {
  actionNote.value = '调度运行…';
  await cluster.runSchedule({ seed: cluster.seed });
  actionNote.value = cluster.schedule ? '调度报告已更新' : '调度未返回结果';
}

async function runChaos() {
  actionNote.value = '混沌注入…';
  await cluster.injectChaos();
  actionNote.value = cluster.chaos ? `混沌报告 cases=${cluster.chaos.cases?.length ?? 0}` : '混沌未返回结果';
}

function goSessionCanvas() {
  workbench.setView('canvas');
}

async function toggleFullscreen(): Promise<void> {
  const root = clusterRoot.value
  if (!root) return
  if (document.fullscreenElement === root) {
    await document.exitFullscreen().catch(() => {})
    fullscreen.value = false
    fullscreenFallback.value = false
    return
  }
  try {
    if (root.requestFullscreen) {
      await root.requestFullscreen()
      fullscreen.value = true
      fullscreenFallback.value = false
      return
    }
  } catch {
    // WebView 或浏览器策略阻止全屏时使用应用内最大化。
  }
  fullscreenFallback.value = !fullscreenFallback.value
}

function onFullscreenChange(): void {
  fullscreen.value = document.fullscreenElement === clusterRoot.value
  if (!fullscreen.value) fullscreenFallback.value = false
}

/** 团队任务图：团队看板真实快照（只读展示，不暴露内部标识与原文）。 */
interface TeamBoardView {
  teamId: string
  name: string
  captainSessionId: string
  tasks: TaskGraphNode[]
  progress: { done: number; total: number; blocked: number; running: number }
}
const boards = ref<TeamBoardView[]>([])
const boardError = ref('')
const selectedTaskId = ref('')
const clusterRoot = ref<HTMLElement | null>(null)
const fullscreen = ref(false)
const fullscreenFallback = ref(false)

const board = computed<TeamBoardView | null>(() => {
  if (!sessionId.value) return null
  return boards.value.find((item) => item.captainSessionId === sessionId.value) ?? null
})

async function loadBoards(): Promise<void> {
  try {
    if (!sessionId.value) {
      boards.value = []
      boardError.value = ''
      return
    }
    const reply = await rpc.call('agent.teams.snapshot', [{ captainSessionId: sessionId.value }])
    if (!reply.ok) {
      boards.value = []
      boardError.value = reply.error ?? '任务图数据不可用'
      return
    }
    const payload = (reply.result ?? {}) as { teams?: TeamBoardView[] }
    boards.value = Array.isArray(payload.teams) ? payload.teams : []
    boardError.value = ''
  } catch (cause) {
    boards.value = []
    boardError.value = cause instanceof Error ? cause.message : '任务图数据不可用'
  }
}

onMounted(() => {
  document.addEventListener('fullscreenchange', onFullscreenChange)
  void cluster.init();
  void teams.load(workspace.sessionId);
  void loadBoards();
  void workbench.refresh();
});

watch(sessionId, (id) => {
  void teams.load(id);
  void loadBoards();
});

onUnmounted(() => {
  document.removeEventListener('fullscreenchange', onFullscreenChange)
  cluster.stopPolling();
});
</script>

<template>
  <div ref="clusterRoot" class="cw-root" :class="{ 'cw-fullscreen-fallback': fullscreenFallback }">
    <header class="cw-head">
      <div class="cw-title">
        <component :is="APP_ICONS.cluster" :size="ICON_SIZE.md" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
        <div>
          <strong>集群协同</strong>
          <p>确定性集群仿真 · Runtime cluster.* · Agent Teams 来自真实存档/A2A</p>
        </div>
      </div>
      <div class="cw-head-actions">
        <span class="cw-pill" :class="cluster.rpcOk ? 'ok' : 'bad'">{{ cluster.rpcOk ? 'RPC 已连接' : 'RPC 未连接' }}</span>
        <button class="cw-btn" type="button" :disabled="refreshing || cluster.running" @click="refreshAll">刷新</button>
        <button class="cw-btn" type="button" @click="goSessionCanvas">会话画布</button>
        <button class="cw-btn" type="button" @click="toggleFullscreen">{{ fullscreen || fullscreenFallback ? '退出全屏' : '全屏拓扑' }}</button>
      </div>
    </header>

    <section class="cw-status" aria-label="真实集群状态">
      <article>
        <span>逻辑步</span>
        <strong>{{ status?.step ?? 0 }}</strong>
      </article>
      <article>
        <span>存活节点</span>
        <strong>{{ status?.aliveCount ?? 0 }} / {{ status?.nodeCount ?? (topology.length || cluster.nodeCount) }}</strong>
      </article>
      <article>
        <span>一致性</span>
        <strong :class="status?.consistent ? 'ok' : 'bad'">{{ status == null ? '—' : status.consistent ? '一致' : '不一致' }}</strong>
      </article>
      <article>
        <span>事务 / 违规</span>
        <strong>{{ status?.txCount ?? 0 }} / {{ status?.violations ?? 0 }}</strong>
      </article>
    </section>

    <div class="cw-toolbar">
      <div class="cw-tabs" role="tablist" aria-label="集群子视图">
        <button
          v-for="v in VIEWS"
          :key="v"
          class="cw-tab"
          :class="{ active: cluster.subView === v }"
          type="button"
          role="tab"
          :aria-selected="cluster.subView === v"
          :data-testid="`subview-tab-${v}`"
          :title="SUB_VIEW_META[v].desc"
          @click="cluster.setSubView(v)"
        >
          <component :is="VIEW_ICONS[v]" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
          {{ SUB_VIEW_META[v].label }}
        </button>
      </div>
      <div class="cw-run">
        <button class="cw-btn accent" type="button" :disabled="cluster.running || !cluster.rpcOk" @click="advanceStep(1)">+1 步</button>
        <button class="cw-btn accent" type="button" :disabled="cluster.running || !cluster.rpcOk" @click="advanceStep(10)">+10 步</button>
        <button class="cw-btn" type="button" :disabled="cluster.running || !cluster.rpcOk" @click="runConsensus">共识</button>
        <button class="cw-btn" type="button" :disabled="cluster.running || !cluster.rpcOk" @click="runSchedule">调度</button>
        <button class="cw-btn" type="button" :disabled="cluster.running || !cluster.rpcOk" @click="runChaos">混沌</button>
      </div>
    </div>

    <div v-if="actionNote" class="cw-note" role="status">{{ actionNote }}</div>

    <section class="cw-metrics" aria-label="仿真指标">
      <div v-for="m in TOP_METRIC_META" :key="m.key" class="cw-metric" :data-testid="`metric-${m.key}`" :title="m.hint">
        <span>{{ m.label }}</span>
        <strong :class="{ empty: !Number.isFinite(cluster.metrics[m.key]) }">{{ m.fmt(cluster.metrics[m.key]) }}</strong>
      </div>
      <div v-if="!hasSimMetrics" class="cw-metric hint">
        <span>指标说明</span>
        <strong class="empty">尚未跑仿真 · 点 +1 步 / 共识 / 调度</strong>
      </div>
    </section>

    <div class="cw-main" :class="{ 'is-wide': cluster.subView === 'collab' }">
      <div class="cw-view">
        <div class="cw-view-head">
          <strong>{{ SUB_VIEW_META[cluster.subView]?.label }}</strong>
          <span>{{ SUB_VIEW_META[cluster.subView]?.desc }}</span>
        </div>
        <div class="cw-view-body">
          <component :is="VIEW_COMPONENT[cluster.subView]" :session-id="sessionId" @focus-step="onFocusStep" />
        </div>
      </div>

      <aside v-if="cluster.subView !== 'collab'" class="cw-side">
        <section class="cw-panel">
          <header>
            <strong title="cluster.topology">仿真拓扑</strong>
            <span>{{ topology.length }} 节点</span>
          </header>
          <div v-if="!topology.length" class="cw-empty">Runtime 尚未返回拓扑</div>
          <ul v-else class="cw-list">
            <li v-for="node in topology" :key="node.id">
              <span class="dot" :class="`role-${node.role}`" />
              <strong>{{ node.id }}</strong>
              <span>{{ CLUSTER_ROLE_META[node.role]?.label ?? node.role }}</span>
              <small>邻居 {{ node.neighbors.length }}</small>
            </li>
          </ul>
        </section>

        <section class="cw-panel">
          <header>
            <strong title="cluster.node_state">节点状态</strong>
            <span>{{ nodeRows.length }}</span>
          </header>
          <div v-if="!nodeRows.length" class="cw-empty">尚未读取节点快照</div>
          <ul v-else class="cw-list">
            <li v-for="row in nodeRows" :key="row.id">
              <span class="dot" :class="row.alive ? 'ok' : 'bad'" />
              <strong>{{ row.id }}</strong>
              <span>{{ CLUSTER_ROLE_META[row.role]?.label ?? row.role }}</span>
              <small>{{ row.alive ? '在线' : '离线' }}</small>
            </li>
          </ul>
        </section>

        <section class="cw-panel">
          <header>
            <strong title="a2a.topology">运行时 Agent Teams</strong>
            <span>{{ a2aNodes.length }}</span>
          </header>
          <div v-if="!a2aNodes.length" class="cw-empty">当前无团队成员（真实空态）</div>
          <ul v-else class="cw-list">
            <li v-for="node in a2aNodes" :key="node.id">
              <span class="dot" :class="`st-${node.status}`" />
              <strong>{{ node.name }}</strong>
              <span>{{ node.kind === 'main' ? '主代理' : '子代理' }}</span>
              <small>{{ teams.statusLabel(node.status) }}</small>
            </li>
          </ul>
        </section>


        <section class="cw-panel" aria-label="团队任务图">
          <header>
            <strong title="agent.teams.snapshot">团队任务图</strong>
            <span>{{ board?.tasks.length ?? 0 }}</span>
          </header>
          <div v-if="boardError" class="cw-empty" role="alert">{{ boardError }}</div>
          <div v-else-if="!board" class="cw-empty">暂无团队看板（真实空态）</div>
          <template v-else>
            <p class="cw-board-line">
              {{ board.name }} · 完成 {{ board.progress.done }}/{{ board.progress.total }} ·
              在办 {{ board.progress.running }} · 等依赖 {{ board.progress.blocked }}
            </p>
            <TeamTaskGraph :tasks="board.tasks" :selected-id="selectedTaskId" @select="selectedTaskId = $event" />
          </template>
        </section>
        <section class="cw-panel">
          <header>
            <strong title="swarm.archive">存档团队</strong>
            <span>{{ runtimeTeams.length }}</span>
          </header>
          <div v-if="!runtimeTeams.length" class="cw-empty">生产存档暂无团队</div>
          <ul v-else class="cw-list">
            <li v-for="team in runtimeTeams.slice(0, 8)" :key="team.id">
              <strong :title="team.goal">{{ team.goal || team.id }}</strong>
              <small>{{ TEAM_STATUS_LABEL[team.status] ?? '状态未知' }}</small>
            </li>
          </ul>
        </section>
      </aside>
    </div>

    <section class="cw-events" aria-label="调度事件流">
      <header>
        <strong title="cluster.events">事件流</strong>
        <span class="mono">聚焦 步 {{ focusStep ?? '—' }}</span>
      </header>
      <div v-if="!events.length" class="cw-empty" ref="eventListEl">
        暂无调度事件（逻辑步 {{ status?.step ?? 0 }}）。点「+1 步」推进后会写入真实事件。
      </div>
      <div v-else ref="eventListEl" class="cw-event-list">
        <div
          v-for="e in events"
          :key="`${e.step}-${e.msgId}`"
          class="cw-event"
          :class="{ focus: e.step === focusStep }"
          :data-step="e.step"
          :data-testid="`event-${e.step}-${e.msgId}`"
          @click="focusStep = e.step"
        >
          <span class="mono">步 {{ e.step }}</span>
          <span class="kind" :class="e.kind">{{ EVENT_KIND_LABEL[e.kind] ?? e.kind }}</span>
          <span class="mono">{{ e.from }} → {{ e.to }}</span>
          <span class="reason">{{ e.reason || '—' }}</span>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.cw-root { display: grid; grid-template-rows: auto auto auto auto minmax(280px, 1fr) minmax(140px, 200px); gap: 10px; height: 100%; min-height: 0; padding: 12px 14px 16px; overflow: hidden; }
.cw-root.cw-fullscreen-fallback { position: fixed; z-index: 100; inset: 0; height: 100dvh; padding: 16px; background: var(--color-surface-0); }
.cw-root:fullscreen { width: 100vw; height: 100vh; padding: 16px; background: var(--color-surface-0); }
.cw-root:has(.cw-main.is-wide) { grid-template-rows: auto auto auto auto minmax(320px, 1fr); }
.cw-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
.cw-title { display: flex; min-width: 0; align-items: center; gap: 10px; }
.cw-title strong { display: block; font-size: 16px; font-weight: 700; }
.cw-title p { margin: 2px 0 0; color: var(--color-ink-3); font-size: 12px; }
.cw-head-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.cw-pill { padding: 2px 8px; border-radius: 999px; background: var(--color-surface-2); color: var(--color-ink-3); font-size: 11px; }
.cw-pill.ok { color: var(--color-ok, #16a34a); }
.cw-pill.bad { color: var(--color-danger, #b91c1c); }
.cw-btn { height: var(--btn-h); padding: 0 10px; border: 1px solid var(--color-stroke-1); border-radius: 8px; background: var(--color-surface-1); color: var(--color-ink-1); font-size: 12px; cursor: pointer; }
.cw-btn:hover:not(:disabled) { border-color: var(--color-accent); color: var(--color-accent-ink); }
.cw-btn.accent { border-color: var(--color-accent); color: var(--color-accent-ink); }
.cw-btn:disabled { cursor: not-allowed; opacity: .5; }
.cw-status { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 8px; }
.cw-status article { display: grid; gap: 2px; padding: 8px 10px; border: 1px solid var(--color-stroke-1); border-radius: 10px; background: var(--color-surface-1); }
.cw-status span { color: var(--color-ink-4); font-size: 11px; }
.cw-status strong { font-size: 13px; overflow-wrap: anywhere; }
.cw-status strong.ok { color: var(--color-ok, #16a34a); }
.cw-status strong.bad { color: var(--color-danger, #b91c1c); }
.mono { font-family: var(--font-mono); font-size: 11px; }
.cw-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.cw-tabs { display: flex; flex-wrap: wrap; gap: 6px; }
.cw-tab { display: inline-flex; height: var(--btn-h); align-items: center; gap: 5px; padding: 0 10px; border: 1px solid var(--color-stroke-1); border-radius: 999px; background: var(--color-surface-1); color: var(--color-ink-3); font-size: 12px; cursor: pointer; }
.cw-tab.active { border-color: var(--color-accent); background: color-mix(in srgb, var(--color-accent) 12%, var(--color-surface-1)); color: var(--color-accent); }
.cw-run { display: flex; flex-wrap: wrap; gap: 6px; }
.cw-note { padding: 6px 10px; border: 1px dashed var(--color-stroke-1); border-radius: 8px; color: var(--color-ink-3); font-family: var(--font-mono); font-size: 11px; }
.cw-metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 8px; }
.cw-metric { display: grid; gap: 2px; padding: 8px 10px; border: 1px solid var(--color-stroke-1); border-radius: 10px; background: var(--color-surface-1); }
.cw-metric span { color: var(--color-ink-4); font-size: 11px; }
.cw-metric strong { font-family: var(--font-mono); font-size: 14px; }
.cw-metric strong.empty { color: var(--color-ink-4); font-family: var(--font-sans); font-size: 12px; font-weight: 500; }
.cw-metric.hint { grid-column: 1 / -1; }
.cw-main { display: grid; grid-template-columns: minmax(0, 1fr) minmax(240px, 300px); gap: 10px; min-height: 0; }
.cw-main.is-wide { grid-template-columns: minmax(0, 1fr); }
.cw-main.is-wide .cw-view-body { min-height: min(720px, 70vh); }
.cw-view, .cw-panel, .cw-events { min-width: 0; min-height: 0; border: 1px solid var(--color-stroke-1); border-radius: 12px; background: var(--color-surface-1); overflow: hidden; }
.cw-view { display: flex; flex-direction: column; }
.cw-view-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--color-stroke-1); }
.cw-view-head strong { font-size: 13px; }
.cw-view-head span { color: var(--color-ink-4); font-size: 11px; }
.cw-view-body { min-height: 0; flex: 1; overflow: auto; }
.cw-side { display: flex; min-height: 0; flex-direction: column; gap: 8px; overflow: auto; }
.cw-panel { display: flex; flex-direction: column; }
.cw-panel header, .cw-events header { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; padding: 8px 10px; border-bottom: 1px solid var(--color-stroke-1); }
.cw-panel header strong, .cw-events header strong { font-size: 12px; }
.cw-panel header span, .cw-events header span { color: var(--color-ink-4); font-size: 11px; }
.cw-list { margin: 0; padding: 6px 8px 8px; list-style: none; display: grid; gap: 4px; overflow: auto; }
.cw-list li { display: grid; grid-template-columns: 10px auto 1fr auto; gap: 6px; align-items: center; padding: 4px 6px; border-radius: 8px; font-size: 12px; }
.cw-list li:hover { background: var(--color-surface-2); }
.cw-list strong { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cw-list small { color: var(--color-ink-4); font-size: 11px; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--color-ink-4); }
.dot.ok { background: var(--color-ok, #16a34a); }
.dot.bad { background: var(--color-danger, #b91c1c); }
.dot.role-aggregator { background: var(--color-accent); }
.dot.role-worker { background: var(--color-cool, #4176e6); }
.dot.role-validator { background: var(--color-leaf, #16a34a); }
.dot.role-explorer { background: var(--color-warm, #d97706); }
.dot.st-working { background: var(--color-ok, #16a34a); }
.dot.st-blocked { background: var(--color-danger, #b91c1c); }
.dot.st-done { background: var(--color-ink-4); }
.cw-board-line { margin: 0 0 4px; font-size: 11.5px; color: var(--color-text-secondary, #5f5e5a); }
.cw-empty { padding: 12px; color: var(--color-ink-4); font-size: 12px; line-height: 1.5; }
.cw-events { display: flex; flex-direction: column; }
.cw-event-list { min-height: 0; flex: 1; overflow: auto; padding: 6px 8px 8px; display: grid; gap: 4px; }
.cw-event { display: grid; grid-template-columns: 56px 48px 120px minmax(0, 1fr); gap: 8px; align-items: center; padding: 4px 6px; border-radius: 8px; font-family: var(--font-mono); font-size: 11px; cursor: pointer; color: var(--color-ink-3); }
.cw-event:hover, .cw-event.focus { background: var(--color-surface-2); color: var(--color-ink-1); outline: 1px solid color-mix(in srgb, var(--color-accent) 40%, transparent); }
.cw-event .kind.drop { color: var(--color-danger, #b91c1c); }
.cw-event .kind.delay { color: var(--color-warn, #d97706); }
.cw-event .reason { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-ink-4); }
.cw-main :deep(.glass-soft) { border-radius: 8px; }
@media (max-width: 960px) {
  .cw-root { grid-template-rows: auto; height: auto; overflow: auto; }
  .cw-main { grid-template-columns: 1fr; }
  .cw-view { min-height: 360px; }
  .cw-event { grid-template-columns: 48px 44px minmax(0, 1fr); }
  .cw-event .reason { grid-column: 1 / -1; }
}
</style>
