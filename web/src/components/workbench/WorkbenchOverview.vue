<script setup lang="ts">
/**
 * 运行时存档工作台。
 * 页面中的团队、任务、事件、知识和实验中间产物均来自 swarm.archive。
 * 可写操作只有通过 RPC 执行真实蜂群闭环和挂载运行时能力。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useWorkbench } from '../../stores/workbench';
import type { ArchiveTask, PanelId, Role } from '../../stores/workbench';

const wb = useWorkbench();
const active = computed(() => wb.activePanel);
const showRunModal = ref(false);
const goalInput = ref('');
const capabilityMounting = ref<string | null>(null);
const searchQuery = ref('');
const teamPage = ref(1);
const runModal = ref<HTMLElement | null>(null);
const runGoal = ref<HTMLTextAreaElement | null>(null);
let modalTrigger: HTMLElement | null = null;
const TEAMS_PER_PAGE = 8;

const menu = [
  { id: 'home', label: '存档总览', icon: '▣' },
  { id: 'agent', label: '角色任务', icon: '◉' },
  { id: 'task', label: '任务记录', icon: '▤' },
  { id: 'log', label: '执行事件', icon: '≣' },
  { id: 'kb', label: '知识索引', icon: '✦' },
  { id: 'settings', label: '运行时', icon: '⚙' },
] as const;

const pageTitles: Record<PanelId, string> = {
  home: '存档总览',
  agent: '角色任务',
  task: '任务记录',
  log: '执行事件',
  kb: '知识索引',
  settings: '运行时',
};

function selectPanel(panel: PanelId): void {
  wb.setPanel(panel);
}

function toggleTheme(): void {
  wb.setTheme(wb.theme === 'dark' ? 'light' : 'dark');
}

const pageTitle = computed(() => pageTitles[active.value]);
const searchTerm = computed(() => searchQuery.value.trim().toLocaleLowerCase('zh-CN'));
const archiveReady = computed(() => wb.archive !== null);
const archiveHasData = computed(() => {
  const counts = wb.archiveCounts;
  return counts.teams + counts.tasks + counts.attempts + counts.events + counts.outcomes
    + counts.experiences + counts.experiments + counts.knowledge > 0;
});
const recentTeams = computed(() => [...wb.teams].sort((a, b) => {
  const left = Date.parse(a.updatedAt || a.createdAt);
  const right = Date.parse(b.updatedAt || b.createdAt);
  return (Number.isFinite(right) ? right : 0) - (Number.isFinite(left) ? left : 0);
}));
function matchesSearch(...values: Array<string | number | undefined>): boolean {
  if (!searchTerm.value) return true;
  return values.some((value) => String(value ?? '').toLocaleLowerCase('zh-CN').includes(searchTerm.value));
}

const visibleTeams = computed(() => recentTeams.value.filter((team) => matchesSearch(team.goal, team.id, team.status)));
const teamPageCount = computed(() => Math.max(1, Math.ceil(visibleTeams.value.length / TEAMS_PER_PAGE)));
const pagedTeams = computed(() => visibleTeams.value.slice((teamPage.value - 1) * TEAMS_PER_PAGE, teamPage.value * TEAMS_PER_PAGE));
const visibleTasks = computed(() => wb.tasks.filter((task) => matchesSearch(task.title, task.id, task.teamId, task.role, task.status)));
const visibleAgents = computed(() => wb.agents.filter((agent) => matchesSearch(agent.name, agent.taskId, agent.duty, agent.role, agent.status)));
const visibleLogs = computed(() => wb.logs.filter((log) => matchesSearch(log.time, log.agent, log.message, log.eventType)));
const visibleKnowledge = computed(() => wb.knowledge.filter((entry) => matchesSearch(entry.id, entry.title, entry.type, entry.source, entry.status, entry.path)));
const filteredCount = computed(() => {
  if (active.value === 'agent') return visibleAgents.value.length;
  if (active.value === 'task') return visibleTasks.value.length;
  if (active.value === 'log') return visibleLogs.value.length;
  if (active.value === 'kb') return visibleKnowledge.value.length;
  return visibleTeams.value.length;
});
const integrityPreview = computed(() => wb.requiredFiles.slice(0, 8));
const integritySummary = computed(() => ({
  total: wb.requiredFiles.length,
  valid: wb.requiredFiles.filter((file) => file.valid).length,
  invalid: wb.invalidFiles.length,
  issues: wb.integrity?.issues.length ?? 0,
}));

const kpis = computed(() => [
  { label: '团队', value: wb.archiveCounts.teams, tone: 'accent' },
  { label: '任务', value: wb.archiveCounts.tasks, tone: 'cool' },
  { label: '最终结果', value: wb.archiveCounts.outcomes, tone: 'leaf' },
  { label: '实验存档', value: wb.archiveCounts.experiments, tone: 'warm' },
]);

function roleLabel(role: Role): string {
  if (role === 'explorer') return '探索者';
  if (role === 'worker') return '执行者';
  if (role === 'validator') return '验证者';
  return '未知角色';
}

function roleShort(role: Role): string {
  if (role === 'explorer') return '探';
  if (role === 'worker') return '工';
  if (role === 'validator') return '验';
  return '?';
}

function statusMeta(status: string): { cls: string; label: string } {
  const map: Record<string, { cls: string; label: string }> = {
    idle: { cls: 'chip-gray', label: '待开始' },
    assigned: { cls: 'chip-blue', label: '已分配' },
    running: { cls: 'chip-blue', label: '运行中' },
    awaiting_review: { cls: 'chip-warm', label: '等待复核' },
    approved: { cls: 'chip-green', label: '已通过' },
    needs_revision: { cls: 'chip-warn', label: '待修订' },
    invalidated: { cls: 'chip-red', label: '已失效' },
    created: { cls: 'chip-gray', label: '已创建' },
    converged: { cls: 'chip-green', label: '已收敛' },
    failed: { cls: 'chip-red', label: '失败' },
  };
  return map[status] ?? { cls: 'chip-gray', label: status || '未标识' };
}

function outcomeMeta(verdict: string): { cls: string; label: string } {
  if (verdict === 'approved') return { cls: 'chip-green', label: '通过' };
  if (verdict === 'invalidated') return { cls: 'chip-red', label: '失效' };
  if (verdict === 'partial') return { cls: 'chip-warn', label: '部分完成' };
  return { cls: 'chip-gray', label: '未识别' };
}

function gateMeta(gates: { pass: boolean; reasons: string[] } | null | undefined): { cls: string; label: string } {
  if (!gates) return { cls: 'chip-gray', label: '未返回' };
  return gates.pass ? { cls: 'chip-green', label: '通过' } : { cls: 'chip-red', label: '未通过' };
}

function formatTime(value: string): string {
  if (!value) return '未提供';
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return value;
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).format(parsed);
}

function formatMetric(value: number | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(4) : '未提供';
}

function compactPath(value: string): string {
  const parts = value.split(/[\\/]/).filter(Boolean);
  return parts.slice(-3).join('/');
}

function tasksForTeam(teamId: string): ArchiveTask[] {
  return wb.tasks.filter((task) => task.teamId === teamId);
}

function outcomeForTeam(teamId: string) {
  return wb.outcomes.find((outcome) => outcome.teamId === teamId) ?? null;
}

function teamTaskSummary(teamId: string): string {
  const tasks = tasksForTeam(teamId);
  const approved = tasks.filter((task) => task.status === 'approved').length;
  return `${approved}/${tasks.length} 个角色任务通过`;
}

function integrityState(): { cls: string; label: string; detail: string } {
  if (!archiveReady.value) return { cls: 'warn', label: '等待真实存档', detail: '运行时尚未返回 swarm.archive' };
  if (!archiveHasData.value) return { cls: 'warn', label: '空存档', detail: '运行时已连接，但当前目录没有可展示的存档记录。' };
  if (wb.integrity?.ok) return { cls: 'ok', label: '存档完整', detail: '核心文件、关系和实验中间产物已通过校验' };
  return {
    cls: 'danger',
    label: '存档需要处理',
    detail: `${integritySummary.value.invalid} 个必需文件未通过校验，共 ${integritySummary.value.issues} 条提示`,
  };
}

const archiveState = computed(integrityState);

watch(active, () => {
  searchQuery.value = '';
  teamPage.value = 1;
});
watch(searchQuery, () => { teamPage.value = 1; });

async function openRunModal(event: MouseEvent): Promise<void> {
  modalTrigger = event.currentTarget as HTMLElement;
  showRunModal.value = true;
  await nextTick();
  runGoal.value?.focus();
}

function closeRunModal(): void {
  showRunModal.value = false;
  nextTick(() => modalTrigger?.focus());
}

function handleModalKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeRunModal();
    return;
  }
  if (event.key !== 'Tab' || !runModal.value) return;
  const focusable = [...runModal.value.querySelectorAll<HTMLElement>('button:not([disabled]), textarea:not([disabled])')];
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
}

function openTeam(teamId: string): void {
  wb.selectTeam(teamId);
  wb.setView('canvas');
}

onBeforeUnmount(() => { modalTrigger = null; });

async function submitGoal(): Promise<void> {
  if (!goalInput.value.trim() || !wb.online || wb.actionRunning) return;
  const success = await wb.runGoal(goalInput.value);
  if (success) {
    goalInput.value = '';
    closeRunModal();
  }
}

async function mountCapability(name: string): Promise<void> {
  if (capabilityMounting.value || wb.actionRunning) return;
  capabilityMounting.value = name;
  try {
    await wb.mountCapability(name);
  } finally {
    capabilityMounting.value = null;
  }
}

async function unmountCapability(name: string): Promise<void> {
  if (capabilityMounting.value || wb.actionRunning) return;
  capabilityMounting.value = name;
  try {
    await wb.unmountCapability(name);
  } finally {
    capabilityMounting.value = null;
  }
}
</script>

<template>
  <div class="wb-shell">
    <aside class="wb-side">
      <div class="wb-brand">
        <span class="wb-logo">CS</span>
        <div>
          <div class="wb-brand-t">CordiSwarm</div>
          <div class="wb-brand-s">科研智能体运行台</div>
        </div>
      </div>
      <nav class="wb-menu" aria-label="工作台导航">
        <button
          v-for="item in menu"
          :key="item.id"
          class="wb-menu-item"
          :class="{ active: active === item.id }"
          :aria-current="active === item.id ? 'page' : undefined"
          @click="selectPanel(item.id)"
        >
          <span class="wb-menu-icon" aria-hidden="true">{{ item.icon }}</span>{{ item.label }}
        </button>
      </nav>
      <div class="wb-side-foot">
        <span class="wb-dot" :class="wb.online ? 'on' : 'off'" aria-hidden="true"></span>
        <span>{{ wb.online ? '运行时已连接' : '运行时不可达' }}</span>
        <span v-if="wb.version" class="td-mono">v{{ wb.version }}</span>
      </div>
    </aside>

    <main class="wb-main">
      <header class="wb-pageheader">
        <div class="wb-pagehead-left">
          <div>
            <div class="wb-page-title">{{ pageTitle }}</div>
            <div class="wb-page-subtitle">
              实时读取项目存档与实验中间产物
              <span v-if="wb.lastRefreshAt" class="wb-read-time">最近读取 {{ formatTime(wb.lastRefreshAt) }}</span>
            </div>
          </div>
          <div class="wb-status-stack">
            <div class="wb-page-tag" :class="wb.online ? 'ok' : 'warn'">
              {{ wb.online ? 'RPC 已连接' : 'RPC 未连接' }}
            </div>
            <div class="wb-page-tag" :class="archiveState.cls">{{ archiveState.label }}</div>
          </div>
          <label v-if="active !== 'settings'" class="wb-search" aria-label="搜索当前存档">
            <span aria-hidden="true">⌕</span>
            <input v-model="searchQuery" type="search" placeholder="搜索当前存档" />
            <span v-if="searchQuery" class="wb-search-count">{{ filteredCount }}</span>
          </label>
        </div>
        <div class="wb-pagehead-right">
          <button
            class="wb-btn wb-theme-btn"
            :aria-label="wb.theme === 'dark' ? '切换亮色主题' : '切换暗色主题'"
            :title="wb.theme === 'dark' ? '切换亮色主题' : '切换暗色主题'"
            @click="toggleTheme"
          >{{ wb.theme === 'dark' ? '☀' : '☾' }}</button>
          <button class="wb-btn" :disabled="wb.refreshing" title="重新读取运行时和存档" @click="wb.refresh()">
            <span aria-hidden="true">↻</span>{{ wb.refreshing ? '读取中' : '刷新' }}
          </button>
          <button class="wb-btn wb-btn-primary" :disabled="!wb.online || wb.actionRunning" @click="openRunModal">
            <span aria-hidden="true">▶</span>执行真实闭环
          </button>
        </div>
      </header>

      <div v-if="wb.error" class="wb-alert wb-alert-danger" role="alert">
        <span class="wb-alert-mark" aria-hidden="true">!</span>
        <span>{{ wb.error }}</span>
      </div>
      <div v-if="wb.lastAction" class="wb-alert wb-alert-success" role="status">
        <span class="wb-alert-mark" aria-hidden="true">✓</span>
        <span>{{ wb.lastAction }}</span>
      </div>

      <div v-if="wb.loading" class="wb-empty wb-empty-page">
        <div class="wb-empty-mark" aria-hidden="true">◌</div>
        <strong>正在读取真实运行时</strong>
        <span>等待 runtime.status、swarm.archive 和 capability.list 返回。</span>
      </div>

      <div v-else-if="(!archiveReady || !archiveHasData) && active === 'home'" class="wb-empty wb-empty-page">
        <div class="wb-empty-mark" aria-hidden="true">⌁</div>
        <strong>{{ archiveReady ? '当前存档为空' : '尚未读取到存档' }}</strong>
        <span>{{ archiveReady ? '运行时已返回空存档，执行一次真实闭环后再刷新。' : '启动 runtime 后刷新页面，空存档会保持为空状态。' }}</span>
      </div>

      <template v-else>
        <section v-if="active === 'home'" class="wb-panel">
          <div class="wb-kpi-row">
            <article v-for="kpi in kpis" :key="kpi.label" class="wb-kpi" :class="`tone-${kpi.tone}`">
              <div class="wb-kpi-value">{{ kpi.value }}</div>
              <div class="wb-kpi-label">{{ kpi.label }}</div>
            </article>
          </div>

          <div class="wb-home-grid">
            <article class="wb-card wb-goal-card">
              <div class="wb-card-head">
                <span>最近团队</span>
                <span v-if="wb.currentTeam" class="chip" :class="statusMeta(wb.currentTeam.status).cls">
                  {{ statusMeta(wb.currentTeam.status).label }}
                </span>
              </div>
              <div v-if="wb.currentTeam" class="wb-goal-content">
                <h1>{{ wb.currentTeam.goal }}</h1>
                <div class="wb-id-line"><span>team</span><code>{{ wb.currentTeam.id }}</code></div>
                <div class="wb-goal-meta">
                  <div><span>更新时间</span><strong>{{ formatTime(wb.currentTeam.updatedAt) }}</strong></div>
                  <div><span>角色任务</span><strong>{{ teamTaskSummary(wb.currentTeam.id) }}</strong></div>
                  <div v-if="wb.latestOutcome"><span>结果评分</span><strong>{{ formatMetric(wb.latestOutcome.score) }}</strong></div>
                </div>
                <p v-if="wb.latestOutcome" class="wb-outcome-note">{{ wb.latestOutcome.summary }}</p>
              </div>
              <div v-else class="wb-empty"><span>存档中暂无团队记录。</span></div>
            </article>

            <article class="wb-card wb-artifact-card">
              <div class="wb-card-head">
                <span>最新实验中间产物</span>
                <span v-if="wb.latestExperiment" class="td-mono">{{ wb.latestExperiment.id }}</span>
              </div>
              <div v-if="wb.latestExperiment && wb.latestExperiment.metrics" class="wb-artifact-content">
                <div class="wb-metric-grid">
                  <div><span>AUC</span><strong>{{ formatMetric(wb.latestExperiment.metrics.auc) }}</strong></div>
                  <div><span>Accuracy</span><strong>{{ formatMetric(wb.latestExperiment.metrics.accuracy) }}</strong></div>
                  <div><span>F1</span><strong>{{ formatMetric(wb.latestExperiment.metrics.f1) }}</strong></div>
                  <div><span>样本数</span><strong>{{ wb.latestExperiment.metrics.n }}</strong></div>
                </div>
                <div class="wb-artifact-gate">
                  <span>门禁</span>
                   <span class="chip" :class="gateMeta(wb.latestExperiment.gates).cls">
                     {{ gateMeta(wb.latestExperiment.gates).label }}
                  </span>
                  <span v-if="wb.latestExperiment.gates && wb.latestExperiment.gates.reasons.length" class="wb-gate-reasons">
                    {{ wb.latestExperiment.gates.reasons.join('；') }}
                  </span>
                </div>
                <div class="wb-file-list">
                  <div><span>输入文件</span><code :title="wb.latestExperiment.inputPath">{{ compactPath(wb.latestExperiment.inputPath) }}</code></div>
                  <div><span>指标文件</span><code :title="wb.latestExperiment.metricsPath">{{ compactPath(wb.latestExperiment.metricsPath) }}</code></div>
                  <div><span>预测文件</span><code :title="wb.latestExperiment.predictionsPath">{{ compactPath(wb.latestExperiment.predictionsPath) }}</code></div>
                </div>
                <div v-if="wb.latestExperiment.input" class="wb-input-facts">
                  <span>seed <code>{{ wb.latestExperiment.input.seed }}</code></span>
                  <span>迭代 <code>{{ wb.latestExperiment.input.iterations }}</code></span>
                  <span>AUC 阈值 <code>{{ wb.latestExperiment.input.aucMin.toFixed(2) }}</code></span>
                  <span>CI 下限 <code>{{ wb.latestExperiment.input.ciLowerMin.toFixed(2) }}</code></span>
                </div>
                <div class="wb-sample-title">预测样本 · {{ wb.latestExperiment.predictionCount }} 行</div>
                <div v-if="wb.latestExperiment.predictionSample.length" class="wb-sample-table-wrap">
                  <table class="wb-table wb-table-compact">
                    <thead><tr><th>样本</th><th>预测</th><th>真实</th></tr></thead>
                    <tbody>
                      <tr v-for="row in wb.latestExperiment.predictionSample.slice(0, 5)" :key="row.sampleId">
                        <td class="td-mono">{{ row.sampleId }}</td>
                        <td class="td-mono">{{ row.pred.toFixed(6) }}</td>
                        <td class="td-mono">{{ row.truth }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <div v-else class="wb-empty wb-empty-compact"><span>预测文件没有可展示的样本行。</span></div>
              </div>
              <div v-else class="wb-empty"><span>存档中暂无可校验的实验中间产物。</span></div>
            </article>
          </div>

          <div class="wb-grid2">
            <article class="wb-card">
              <div class="wb-card-head">
                <span>最近团队的角色任务</span>
                <button class="wb-link" @click="selectPanel('agent')">查看详情</button>
              </div>
              <div v-if="wb.currentTeamTasks.length" class="wb-role-list">
                <div v-for="task in wb.currentTeamTasks" :key="task.id" class="wb-role-row">
                  <span class="wb-avatar" :class="`role-${task.role}`">{{ roleShort(task.role) }}</span>
                  <div class="wb-role-info">
                    <strong>{{ roleLabel(task.role) }}</strong>
                    <span>{{ task.title }}</span>
                  </div>
                  <div class="wb-role-meta">
                    <span class="chip" :class="statusMeta(task.status).cls">{{ statusMeta(task.status).label }}</span>
                    <span class="td-mono">复核 {{ task.validationRounds }} 轮</span>
                  </div>
                </div>
              </div>
              <div v-else class="wb-empty"><span>该团队没有角色任务记录。</span></div>
            </article>

            <article class="wb-card">
              <div class="wb-card-head">
                <span>存档完整性</span>
                <span class="chip" :class="wb.integrity?.ok ? 'chip-green' : 'chip-red'">{{ archiveState.label }}</span>
              </div>
              <p class="wb-card-note">{{ archiveState.detail }}</p>
              <div class="wb-integrity-summary">
                <div><strong>{{ integritySummary.valid }}/{{ integritySummary.total }}</strong><span>文件有效</span></div>
                <div :class="{ attention: integritySummary.invalid > 0 }"><strong>{{ integritySummary.invalid }}</strong><span>文件需处理</span></div>
                <div :class="{ attention: integritySummary.issues > 0 }"><strong>{{ integritySummary.issues }}</strong><span>校验提示</span></div>
              </div>
              <div v-if="integrityPreview.length" class="wb-integrity-list">
                <div v-for="file in integrityPreview" :key="file.path" class="wb-integrity-row">
                  <span class="wb-file-state" :class="file.valid ? 'valid' : 'invalid'" aria-hidden="true">{{ file.valid ? '✓' : '!' }}</span>
                  <code :title="file.path">{{ compactPath(file.path) }}</code>
                  <span>{{ file.bytes.toLocaleString() }} B</span>
                </div>
              </div>
              <div v-else class="wb-empty wb-empty-compact"><span>尚未返回文件校验结果。</span></div>
              <div v-if="wb.integrity && !wb.integrity.ok" class="wb-issue-list">
                <div v-for="issue in wb.integrity.issues.slice(0, 4)" :key="issue">{{ issue }}</div>
              </div>
            </article>
          </div>

          <article class="wb-card">
            <div class="wb-card-head">
              <span>团队运行记录</span>
              <span class="td-mono">{{ visibleTeams.length }} / {{ wb.teams.length }} 个团队</span>
            </div>
            <div v-if="visibleTeams.length" class="wb-table-wrap">
              <table class="wb-table">
                <thead><tr><th>目标</th><th>团队</th><th>状态</th><th>任务</th><th>结果</th><th>更新时间</th><th>操作</th></tr></thead>
                <tbody>
                  <tr v-for="team in pagedTeams" :key="team.id">
                    <td class="wb-cell-primary">{{ team.goal }}</td>
                    <td class="td-mono">{{ team.id }}</td>
                    <td><span class="chip" :class="statusMeta(team.status).cls">{{ statusMeta(team.status).label }}</span></td>
                    <td>{{ teamTaskSummary(team.id) }}</td>
                    <td>
                      <template v-if="outcomeForTeam(team.id)">
                        <span class="chip" :class="outcomeMeta(outcomeForTeam(team.id)!.verdict).cls">{{ outcomeMeta(outcomeForTeam(team.id)!.verdict).label }}</span>
                        <span class="td-mono wb-score">{{ formatMetric(outcomeForTeam(team.id)!.score) }}</span>
                      </template>
                      <span v-else class="wb-muted">未记录</span>
                    </td>
                    <td class="td-mono">{{ formatTime(team.updatedAt) }}</td>
                    <td><button class="wb-link-btn" @click="openTeam(team.id)">查看</button></td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div v-if="teamPageCount > 1" class="wb-pagination" aria-label="团队记录分页">
              <button class="wb-btn" :disabled="teamPage === 1" @click="teamPage--">上一页</button>
              <span>{{ teamPage }} / {{ teamPageCount }}</span>
              <button class="wb-btn" :disabled="teamPage === teamPageCount" @click="teamPage++">下一页</button>
            </div>
            <div v-else class="wb-empty"><span>{{ searchQuery ? '没有匹配的团队记录。' : '存档中暂无团队记录。' }}</span></div>
          </article>
        </section>

        <section v-else-if="active === 'agent'" class="wb-panel">
          <article class="wb-card">
            <div class="wb-card-head">
              <div><span>角色任务</span><div class="wb-card-sub">{{ wb.currentTeam?.goal ?? '暂无最近团队' }}</div></div>
              <span v-if="wb.currentTeam" class="td-mono">{{ wb.currentTeam.id }}</span>
            </div>
            <div v-if="visibleAgents.length" class="wb-agent-grid">
              <article v-for="agent in visibleAgents" :key="agent.id" class="wb-agent-card" :class="`agent-${agent.role}`">
                <div class="wb-agent-head">
                  <span class="wb-avatar" :class="`role-${agent.role}`">{{ roleShort(agent.role) }}</span>
                  <div><strong>{{ roleLabel(agent.role) }}</strong><span class="td-mono">{{ agent.taskId }}</span></div>
                  <span class="chip" :class="statusMeta(agent.status).cls">{{ statusMeta(agent.status).label }}</span>
                </div>
                <div class="wb-agent-title">{{ agent.duty }}</div>
                <div class="wb-agent-meta"><span>行动 {{ agent.runs }} 次</span><span>更新 {{ formatTime(agent.lastActivity) }}</span></div>
              </article>
            </div>
            <div v-else class="wb-empty"><span>{{ searchQuery ? '没有匹配的角色任务。' : '最近团队暂无角色任务记录。' }}</span></div>
          </article>
        </section>

        <section v-else-if="active === 'task'" class="wb-panel">
          <article class="wb-card">
            <div class="wb-card-head"><span>全部任务记录</span><span class="td-mono">{{ visibleTasks.length }} / {{ wb.tasks.length }} 条</span></div>
            <div v-if="visibleTasks.length" class="wb-table-wrap">
              <table class="wb-table">
                <thead><tr><th>任务</th><th>团队</th><th>角色</th><th>状态</th><th>复核轮数</th><th>评分</th><th>更新时间</th></tr></thead>
                <tbody>
                  <tr v-for="task in visibleTasks" :key="task.id">
                    <td><div class="wb-cell-primary">{{ task.title }}</div><code>{{ task.id }}</code></td>
                    <td class="td-mono">{{ task.teamId }}</td>
                    <td><span class="wb-role-inline"><span class="wb-avatar" :class="`role-${task.role}`">{{ roleShort(task.role) }}</span>{{ roleLabel(task.role) }}</span></td>
                    <td><span class="chip" :class="statusMeta(task.status).cls">{{ statusMeta(task.status).label }}</span></td>
                    <td class="td-mono">{{ task.validationRounds }}</td>
                    <td class="td-mono">{{ formatMetric(task.score) }}</td>
                    <td class="td-mono">{{ formatTime(task.updatedAt) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div v-else class="wb-empty"><span>{{ searchQuery ? '没有匹配的任务记录。' : '存档中暂无任务记录。' }}</span></div>
          </article>
        </section>

        <section v-else-if="active === 'log'" class="wb-panel">
          <article class="wb-card">
            <div class="wb-card-head"><span>执行事件与行动</span><span class="td-mono">{{ visibleLogs.length }} / {{ wb.logs.length }} 条</span></div>
            <div v-if="visibleLogs.length" class="wb-log-full">
              <div v-for="log in visibleLogs" :key="log.id" class="wb-log-row">
                <span class="wb-log-lv" :class="log.level">{{ log.level === 'error' ? '✕' : log.level === 'warn' ? '!' : log.level === 'success' ? '✓' : '·' }}</span>
                <span class="wb-log-t">{{ formatTime(log.time) }}</span>
                <span class="wb-log-source">{{ log.source === 'event' ? '事件' : '行动' }}</span>
                <span class="wb-log-agent">{{ log.agent }}</span>
                <span class="wb-log-m">{{ log.message }}</span>
              </div>
            </div>
            <div v-else class="wb-empty"><span>{{ searchQuery ? '没有匹配的事件或行动。' : '存档中暂无事件或行动记录。' }}</span></div>
          </article>
        </section>

        <section v-else-if="active === 'kb'" class="wb-panel">
          <div class="wb-kpi-row wb-kpi-row-sm">
            <article class="wb-kpi tone-accent"><div class="wb-kpi-value">{{ wb.kbStats.entryCount }}</div><div class="wb-kpi-label">Graph 条目</div></article>
            <article class="wb-kpi tone-warm"><div class="wb-kpi-value">{{ wb.kbStats.recipes }}</div><div class="wb-kpi-label">配方</div></article>
            <article class="wb-kpi tone-leaf"><div class="wb-kpi-value">{{ wb.kbStats.principles }}</div><div class="wb-kpi-label">原则</div></article>
          </div>
          <article class="wb-card">
            <div class="wb-card-head"><span>知识索引</span><span class="td-mono">{{ visibleKnowledge.length }} / {{ wb.knowledge.length }} 条有效索引</span></div>
            <div v-if="visibleKnowledge.length" class="wb-table-wrap">
              <table class="wb-table">
                <thead><tr><th>标题</th><th>类型</th><th>状态</th><th>来源</th></tr></thead>
                <tbody>
                  <tr v-for="entry in visibleKnowledge" :key="entry.id + entry.path">
                    <td><div class="wb-cell-primary">{{ entry.title }}</div><code>{{ entry.id }}</code></td>
                    <td><span class="chip" :class="entry.type === '原则' ? 'chip-warm' : entry.type === '配方' ? 'chip-leaf' : 'chip-blue'">{{ entry.type }}</span></td>
                    <td><span class="chip chip-green">{{ entry.status }}</span></td>
                    <td><code :title="entry.path">{{ compactPath(entry.path) }}</code></td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div v-else class="wb-empty"><span>{{ searchQuery ? '没有匹配的知识索引。' : '知识目录中暂无有效索引。' }}</span></div>
          </article>
        </section>

        <section v-else-if="active === 'settings'" class="wb-panel">
          <article class="wb-card">
            <div class="wb-card-head"><span>运行时状态</span><span class="chip" :class="wb.online ? 'chip-green' : 'chip-red'">{{ wb.online ? '可达' : '不可达' }}</span></div>
            <div class="wb-runtime-grid">
              <div><span>版本</span><code>{{ wb.version || '未返回' }}</code></div>
              <div><span>RPC 端口</span><code>{{ wb.port ?? '未返回' }}</code></div>
              <div><span>蜂群就绪</span><strong>{{ wb.runtime?.swarmReady ? '是' : '未确认' }}</strong></div>
              <div><span>存档目录</span><code :title="wb.archive?.storeDir">{{ wb.archive?.storeDir ? compactPath(wb.archive.storeDir) : '未返回' }}</code></div>
            </div>
          </article>

          <article class="wb-card">
            <div class="wb-card-head"><span>能力注册与挂载</span><span class="td-mono">{{ wb.mountedCapabilities.length }}/{{ wb.registeredCapabilities.length }}</span></div>
            <div v-if="wb.registeredCapabilities.length" class="wb-capability-list">
              <div v-for="capability in wb.registeredCapabilities" :key="capability.name" class="wb-capability-row">
                <div><strong>{{ capability.name }}</strong><span>{{ capability.def.service }}</span></div>
                <code>{{ capability.def.methods.join(' · ') }}</code>
                <template v-if="wb.mountedCapabilities.includes(capability.name)">
                  <span class="chip chip-green">已挂载</span>
                  <button class="wb-link wb-link-danger" :disabled="capabilityMounting !== null || !wb.online" @click="unmountCapability(capability.name)">
                    {{ capabilityMounting === capability.name ? '卸载中' : '卸载' }}
                  </button>
                </template>
                <button v-else class="wb-link" :disabled="capabilityMounting !== null || !wb.online" @click="mountCapability(capability.name)">
                  {{ capabilityMounting === capability.name ? '挂载中' : '挂载' }}
                </button>
              </div>
            </div>
            <div v-else class="wb-empty"><span>运行时尚未返回能力注册表。</span></div>
          </article>

          <article class="wb-card">
            <div class="wb-card-head"><span>存档文件校验</span><span class="chip" :class="wb.integrity?.ok ? 'chip-green' : 'chip-red'">{{ archiveState.label }}</span></div>
            <div class="wb-table-wrap">
              <table class="wb-table">
                <thead><tr><th>文件</th><th>必需</th><th>存在</th><th>可读</th><th>有效</th><th>大小</th></tr></thead>
                <tbody>
                  <tr v-for="file in wb.requiredFiles" :key="file.path">
                    <td><code :title="file.path">{{ compactPath(file.path) }}</code></td>
                    <td>是</td><td>{{ file.exists ? '是' : '否' }}</td><td>{{ file.readable ? '是' : '否' }}</td><td>{{ file.valid ? '是' : '否' }}</td><td class="td-mono">{{ file.bytes.toLocaleString() }} B</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </article>
        </section>
      </template>
    </main>

    <div v-if="showRunModal" class="wb-modal-mask" @click.self="closeRunModal" @keydown="handleModalKeydown">
      <form ref="runModal" class="wb-modal" role="dialog" aria-modal="true" aria-labelledby="run-goal-title" @submit.prevent="submitGoal">
        <div id="run-goal-title" class="wb-modal-head">执行真实蜂群闭环</div>
        <div class="wb-modal-body">
          <p class="wb-modal-note">目标会写入运行时存档，并依次执行探索、实验和门禁验证。</p>
          <label class="wb-field-label" for="run-goal">研究目标</label>
          <textarea id="run-goal" ref="runGoal" v-model="goalInput" class="wb-input wb-textarea" rows="4" placeholder="输入本次要执行的研究目标"></textarea>
          <div v-if="wb.error" class="wb-form-error" role="alert">{{ wb.error }}</div>
        </div>
        <div class="wb-modal-foot">
          <button type="button" class="wb-btn" @click="closeRunModal">取消</button>
          <button type="submit" class="wb-btn wb-btn-primary" :disabled="!goalInput.trim() || wb.actionRunning || !wb.online">
            {{ wb.actionRunning ? '执行中' : '开始执行' }}
          </button>
        </div>
      </form>
    </div>
  </div>
</template>

<style scoped>
.wb-shell { display: flex; min-width: 0; height: 100%; background: var(--color-bg-0); color: var(--color-ink-1); }
.wb-side { width: 220px; flex-shrink: 0; background: var(--color-surface-1); border-right: 1px solid var(--color-stroke-1); display: flex; flex-direction: column; padding: 20px 12px 14px; }
.wb-brand { display: flex; gap: 10px; align-items: center; padding: 2px 8px 18px; border-bottom: 1px solid var(--color-stroke-1); margin-bottom: 14px; }
.wb-logo { width: 34px; height: 34px; border-radius: 8px; background: var(--color-ink-1); color: var(--color-surface-1-solid); display: flex; align-items: center; justify-content: center; font-family: var(--font-mono); font-size: 10px; font-weight: 750; letter-spacing: .02em; }
.wb-brand-t { font-size: 15px; font-weight: 750; letter-spacing: 0; }
.wb-brand-s { font-size: 11px; color: var(--color-ink-3); margin-top: 3px; }
.wb-menu { display: flex; flex-direction: column; gap: 3px; }
.wb-menu-item { display: flex; align-items: center; gap: 10px; min-height: 38px; padding: 8px 11px; border: 1px solid transparent; background: transparent; border-radius: 7px; font-size: 12px; color: var(--color-ink-2); cursor: pointer; text-align: left; transition: background-color .18s ease, border-color .18s ease, color .18s ease, transform .15s ease; }
.wb-menu-item:hover { background: var(--color-surface-2); border-color: var(--color-stroke-1); }
.wb-menu-item:active { transform: scale(.99); }
.wb-menu-item.active { background: color-mix(in srgb, var(--color-accent) 12%, var(--color-surface-1)); border-color: color-mix(in srgb, var(--color-accent) 25%, var(--color-stroke-1)); color: var(--color-accent); font-weight: 650; }
.wb-menu-icon { width: 18px; color: currentColor; font-size: 14px; }
.wb-side-foot { margin-top: auto; min-width: 0; font-size: 11px; color: var(--color-ink-3); display: flex; align-items: center; gap: 6px; padding: 10px 8px; border-top: 1px solid var(--color-stroke-1); }
.wb-side-foot .td-mono { margin-left: auto; }
.wb-dot { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto; }
.wb-dot.on { background: var(--color-ok); box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-ok) 16%, transparent); }
.wb-dot.off { background: var(--color-warn); }
.wb-main { flex: 1; min-width: 0; display: flex; flex-direction: column; padding: 22px 28px 30px; overflow-x: hidden; overflow-y: auto; gap: 15px; }
.wb-pageheader { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 16px; }
.wb-pagehead-left { display: flex; align-items: flex-end; gap: 16px; min-width: 0; flex: 1 1 auto; }
.wb-page-title { font-size: 23px; line-height: 1.2; font-weight: 760; letter-spacing: 0; }
.wb-page-subtitle { margin-top: 5px; color: var(--color-ink-3); font-size: 12px; }
.wb-read-time { margin-left: 8px; padding-left: 8px; border-left: 1px solid var(--color-stroke-2); color: var(--color-ink-4); font-family: var(--font-mono); font-size: 10px; }
.wb-status-stack { display: flex; flex-wrap: wrap; gap: 6px; padding-bottom: 1px; }
.wb-page-tag { font-size: 11px; line-height: 1; padding: 7px 9px; border-radius: 6px; display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.wb-page-tag::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.wb-page-tag.ok { background: color-mix(in srgb, var(--color-ok) 13%, transparent); color: var(--color-ok); }
.wb-page-tag.warn { background: color-mix(in srgb, var(--color-warn) 13%, transparent); color: var(--color-warn); }
.wb-page-tag.danger { background: color-mix(in srgb, var(--color-danger) 13%, transparent); color: var(--color-danger); }
.wb-search { display: flex; align-items: center; gap: 7px; min-width: min(240px, 100%); height: 34px; padding: 0 10px; border: 1px solid var(--color-stroke-2); border-radius: 7px; background: var(--color-surface-1); color: var(--color-ink-4); transition: border-color .15s ease, box-shadow .15s ease; }
.wb-search:focus-within { border-color: var(--color-accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-accent) 12%, transparent); }
.wb-search > span:first-child { font-size: 16px; line-height: 1; }
.wb-search input { min-width: 0; width: 100%; border: 0; outline: 0; background: transparent; color: var(--color-ink-1); font: inherit; font-size: 12px; }
.wb-search input::placeholder { color: var(--color-ink-4); }
.wb-search-count { min-width: 20px; color: var(--color-accent); font-family: var(--font-mono); font-size: 10px; text-align: right; }
.wb-pagehead-right { display: flex; gap: 8px; }
.wb-btn { min-height: 34px; padding: 7px 12px; border-radius: 7px; border: 1px solid var(--color-stroke-2); background: var(--color-surface-1); color: var(--color-ink-1); font-size: 12px; cursor: pointer; white-space: nowrap; transition: transform .15s ease, border-color .15s ease, color .15s ease, background-color .15s ease; }
.wb-btn span { margin-right: 6px; }
.wb-btn:hover { border-color: var(--color-accent); color: var(--color-accent); }
.wb-btn:active { transform: scale(.98); }
.wb-btn:disabled { cursor: not-allowed; opacity: .5; transform: none; }
.wb-theme-btn { width: 34px; flex: 0 0 34px; padding-inline: 0; font-size: 14px; }
.wb-btn-primary { background: var(--color-accent); color: var(--color-on-accent); border-color: var(--color-accent); }
.wb-btn-primary:hover { color: var(--color-on-accent); background: var(--color-accent-2); border-color: var(--color-accent-2); }
.wb-panel { display: flex; flex-direction: column; gap: 14px; }
.wb-alert { display: flex; align-items: flex-start; gap: 9px; padding: 10px 12px; border: 1px solid; border-radius: 7px; font-size: 12px; line-height: 1.5; }
.wb-alert-mark { width: 18px; height: 18px; display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto; border-radius: 50%; font-weight: 700; }
.wb-alert-danger { border-color: color-mix(in srgb, var(--color-danger) 30%, var(--color-stroke-1)); background: color-mix(in srgb, var(--color-danger) 7%, var(--color-surface-1)); color: var(--color-danger); }
.wb-alert-danger .wb-alert-mark { background: var(--color-danger); color: var(--color-on-accent); }
.wb-alert-success { border-color: color-mix(in srgb, var(--color-ok) 30%, var(--color-stroke-1)); background: color-mix(in srgb, var(--color-ok) 7%, var(--color-surface-1)); color: var(--color-ok); }
.wb-alert-success .wb-alert-mark { background: var(--color-ok); color: var(--color-on-accent); }
.wb-empty { min-height: 92px; display: flex; align-items: center; justify-content: center; flex-direction: column; gap: 5px; color: var(--color-ink-3); font-size: 12px; text-align: center; }
.wb-empty-page { flex: 1; min-height: 320px; border: 1px dashed var(--color-stroke-2); border-radius: 8px; background: var(--color-surface-1); }
.wb-empty-page strong { color: var(--color-ink-1); font-size: 14px; }
.wb-empty-mark { color: var(--color-accent); font-size: 28px; line-height: 1; }
.wb-empty-compact { min-height: 60px; }
.wb-kpi-row { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
.wb-kpi-row-sm { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.wb-kpi { min-width: 0; background: var(--color-surface-1); border: 1px solid var(--color-stroke-1); border-top: 3px solid var(--color-accent); border-radius: 8px; padding: 13px 14px; box-shadow: 0 4px 12px var(--color-shadow); }
.wb-kpi.tone-cool { border-top-color: var(--color-cool); }
.wb-kpi.tone-leaf { border-top-color: var(--color-leaf); }
.wb-kpi.tone-warm { border-top-color: var(--color-warm); }
.wb-kpi-value { font-size: 27px; line-height: 1.1; font-weight: 760; color: var(--color-accent); font-variant-numeric: tabular-nums; }
.tone-cool .wb-kpi-value { color: var(--color-cool); }
.tone-leaf .wb-kpi-value { color: var(--color-leaf); }
.tone-warm .wb-kpi-value { color: var(--color-warm); }
.wb-kpi-label { font-size: 12px; color: var(--color-ink-3); margin-top: 5px; }
.wb-home-grid { display: grid; grid-template-columns: minmax(0, 1.05fr) minmax(0, .95fr); gap: 14px; align-items: start; }
.wb-grid2 { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 14px; }
.wb-card { min-width: 0; background: var(--color-surface-1); border: 1px solid var(--color-stroke-1); border-radius: 8px; padding: 16px; box-shadow: 0 4px 14px var(--color-shadow); transition: border-color .18s ease, box-shadow .18s ease; }
.wb-card:hover { border-color: var(--color-stroke-2); box-shadow: 0 8px 22px var(--color-shadow); }
.wb-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; font-size: 13px; font-weight: 650; margin-bottom: 12px; }
.wb-card-sub { margin-top: 4px; color: var(--color-ink-3); font-size: 11px; font-weight: 400; max-width: 560px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-card-note { color: var(--color-ink-3); font-size: 12px; margin: -3px 0 12px; line-height: 1.5; }
.wb-link { background: none; border: none; color: var(--color-accent); font-size: 12px; cursor: pointer; padding: 0; white-space: nowrap; }
.wb-link:hover { text-decoration: underline; }
.wb-link:disabled { cursor: wait; opacity: .6; text-decoration: none; }
.wb-goal-content h1 { max-width: 760px; margin: 4px 0 16px; font-size: 24px; line-height: 1.28; font-weight: 720; letter-spacing: 0; }
.wb-id-line { display: flex; align-items: center; gap: 8px; color: var(--color-ink-3); font-size: 11px; }
.wb-id-line span { text-transform: uppercase; font-size: 10px; color: var(--color-accent); }
.wb-id-line code, code { font-family: var(--font-mono); font-size: 11px; color: var(--color-ink-2); }
.wb-goal-meta { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-top: 18px; padding-top: 13px; border-top: 1px solid var(--color-stroke-1); }
.wb-goal-meta div { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.wb-goal-meta span, .wb-metric-grid span, .wb-artifact-gate > span:first-child { color: var(--color-ink-3); font-size: 11px; }
.wb-goal-meta strong { font-size: 12px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-outcome-note { margin: 15px 0 0; padding: 9px 10px; border-left: 3px solid var(--color-leaf); background: var(--color-surface-2); color: var(--color-ink-2); font-size: 12px; line-height: 1.55; }
.wb-metric-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 7px; }
.wb-metric-grid > div { padding: 9px; background: var(--color-surface-2); border: 1px solid var(--color-stroke-1); border-radius: 6px; }
.wb-metric-grid strong { display: block; margin-top: 5px; font-family: var(--font-mono); font-size: 15px; color: var(--color-accent); font-variant-numeric: tabular-nums; }
.wb-artifact-gate { display: flex; align-items: center; gap: 8px; margin-top: 12px; font-size: 12px; }
.wb-gate-reasons { min-width: 0; color: var(--color-danger); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-file-list { display: flex; flex-direction: column; gap: 6px; margin-top: 12px; }
.wb-file-list > div, .wb-runtime-grid > div { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-width: 0; }
.wb-file-list span, .wb-runtime-grid span { flex: 0 0 auto; color: var(--color-ink-3); font-size: 11px; }
.wb-file-list code, .wb-runtime-grid code { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: right; }
.wb-input-facts { display: flex; flex-wrap: wrap; gap: 6px 12px; margin-top: 10px; color: var(--color-ink-3); font-family: var(--font-mono); font-size: 10px; }
.wb-input-facts code { color: var(--color-ink-2); font-size: 10px; }
.wb-sample-title { margin-top: 14px; color: var(--color-ink-3); font-size: 11px; }
.wb-sample-table-wrap { margin-top: 5px; border: 1px solid var(--color-stroke-1); border-radius: 6px; overflow: hidden; }
.wb-table-wrap { width: 100%; min-width: 0; overflow-x: auto; }
.wb-table { width: 100%; min-width: 640px; border-collapse: collapse; font-size: 12px; }
.wb-table-compact { min-width: 0; font-size: 11px; }
.wb-table th, .wb-table td { text-align: left; vertical-align: middle; padding: 9px 10px; border-bottom: 1px solid var(--color-stroke-1); }
.wb-table-compact th, .wb-table-compact td { padding: 7px 8px; }
.wb-table th { color: var(--color-ink-3); font-size: 11px; font-weight: 550; white-space: nowrap; }
.wb-table tbody tr:last-child td { border-bottom: 0; }
.wb-table tbody tr:hover { background: var(--color-surface-2); }
.wb-cell-primary { max-width: 360px; color: var(--color-ink-1); font-weight: 600; }
.wb-table td code { display: block; margin-top: 3px; color: var(--color-ink-3); }
.wb-score { margin-left: 7px; }
.wb-muted { color: var(--color-ink-3); }
.wb-link-btn { border: 0; background: transparent; color: var(--color-accent); font: inherit; font-weight: 650; cursor: pointer; }
.wb-link-btn:hover, .wb-link-btn:focus-visible { text-decoration: underline; text-underline-offset: 3px; }
.wb-pagination { display: flex; align-items: center; justify-content: flex-end; gap: 10px; padding-top: 12px; color: var(--color-ink-3); font-size: 11px; }
.td-mono { font-family: var(--font-mono); font-size: 11px; color: var(--color-ink-2); font-variant-numeric: tabular-nums; }
.chip { display: inline-flex; align-items: center; width: fit-content; font-size: 11px; line-height: 1; padding: 5px 7px; border-radius: 5px; white-space: nowrap; }
.chip-blue { background: color-mix(in srgb, var(--color-accent) 13%, transparent); color: var(--color-accent); }
.chip-green, .chip-leaf { background: color-mix(in srgb, var(--color-ok) 13%, transparent); color: var(--color-ok); }
.chip-gray { background: var(--color-surface-2); color: var(--color-ink-3); }
.chip-red { background: color-mix(in srgb, var(--color-danger) 13%, transparent); color: var(--color-danger); }
.chip-warn { background: color-mix(in srgb, var(--color-warn) 14%, transparent); color: var(--color-warn); }
.chip-warm { background: color-mix(in srgb, var(--color-warm) 13%, transparent); color: var(--color-warm); }
.wb-role-list { display: flex; flex-direction: column; }
.wb-role-row { display: flex; align-items: center; gap: 10px; min-width: 0; padding: 10px 0; border-bottom: 1px solid var(--color-stroke-1); }
.wb-role-row:last-child { border-bottom: 0; }
.wb-avatar { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; flex: 0 0 auto; border-radius: 7px; font-size: 12px; font-weight: 700; color: var(--color-on-accent); background: var(--color-ink-4); }
.role-explorer { background: var(--color-accent); }.role-worker { background: var(--color-leaf); }.role-validator { background: var(--color-warm); }
.wb-role-info { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1; }
.wb-role-info strong { font-size: 12px; }.wb-role-info span { color: var(--color-ink-3); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-role-meta { display: flex; align-items: flex-end; flex-direction: column; gap: 4px; flex: 0 0 auto; }
.wb-role-inline { display: inline-flex; align-items: center; gap: 7px; white-space: nowrap; }.wb-role-inline .wb-avatar { width: 22px; height: 22px; font-size: 10px; }
.wb-integrity-list { display: flex; flex-direction: column; gap: 7px; }
.wb-integrity-summary { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 7px; margin: 0 0 13px; }
.wb-integrity-summary > div { min-width: 0; padding: 8px 9px; border: 1px solid var(--color-stroke-1); border-radius: 6px; background: var(--color-surface-2); }
.wb-integrity-summary strong { display: block; color: var(--color-ok); font-family: var(--font-mono); font-size: 14px; font-variant-numeric: tabular-nums; }
.wb-integrity-summary span { display: block; margin-top: 3px; color: var(--color-ink-3); font-size: 10px; }
.wb-integrity-summary .attention strong { color: var(--color-danger); }
.wb-integrity-row { display: flex; align-items: center; gap: 7px; min-width: 0; font-size: 11px; }
.wb-integrity-row code { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-integrity-row > span:last-child { flex: 0 0 auto; color: var(--color-ink-3); }
.wb-file-state { width: 17px; height: 17px; display: inline-flex; align-items: center; justify-content: center; border-radius: 50%; font-weight: 700; }
.wb-file-state.valid { background: color-mix(in srgb, var(--color-ok) 14%, transparent); color: var(--color-ok); }.wb-file-state.invalid { background: color-mix(in srgb, var(--color-danger) 14%, transparent); color: var(--color-danger); }
.wb-issue-list { display: flex; flex-direction: column; gap: 5px; margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--color-stroke-1); color: var(--color-danger); font-size: 11px; line-height: 1.45; }
.wb-agent-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 9px; }
.wb-agent-card { min-width: 0; padding: 12px; background: var(--color-surface-2); border: 1px solid var(--color-stroke-1); border-left: 3px solid var(--color-accent); border-radius: 7px; }
.wb-agent-card.agent-worker { border-left-color: var(--color-leaf); }.wb-agent-card.agent-validator { border-left-color: var(--color-warm); }
.wb-agent-head { display: flex; align-items: center; gap: 8px; min-width: 0; }.wb-agent-head > div { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1; }.wb-agent-head strong { font-size: 12px; }.wb-agent-head .td-mono { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-agent-title { min-height: 42px; margin-top: 12px; font-size: 12px; line-height: 1.5; color: var(--color-ink-1); }.wb-agent-meta { display: flex; justify-content: space-between; gap: 8px; padding-top: 9px; border-top: 1px solid var(--color-stroke-1); color: var(--color-ink-3); font-size: 10px; }
.wb-log-full { display: flex; flex-direction: column; max-height: 600px; overflow-y: auto; }
.wb-log-row { display: grid; grid-template-columns: 18px 132px 38px minmax(120px, .35fr) minmax(0, 1fr); align-items: center; gap: 8px; min-width: 0; padding: 8px 0; border-bottom: 1px solid var(--color-stroke-1); font-size: 12px; }
.wb-log-row:last-child { border-bottom: 0; }.wb-log-lv { width: 16px; text-align: center; }.wb-log-lv.error { color: var(--color-danger); }.wb-log-lv.warn { color: var(--color-warn); }.wb-log-lv.success { color: var(--color-ok); }.wb-log-lv.info { color: var(--color-ink-3); }
.wb-log-t, .wb-log-source { color: var(--color-ink-3); font-family: var(--font-mono); font-size: 10px; }.wb-log-source { font-family: inherit; }.wb-log-agent { color: var(--color-accent); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }.wb-log-m { color: var(--color-ink-1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-runtime-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 24px; }.wb-runtime-grid > div { padding: 9px 0; border-bottom: 1px solid var(--color-stroke-1); }
.wb-capability-list { display: flex; flex-direction: column; }.wb-capability-row { display: grid; grid-template-columns: minmax(130px, .8fr) minmax(160px, 1.2fr) auto auto; align-items: center; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--color-stroke-1); }.wb-capability-row:last-child { border-bottom: 0; }.wb-capability-row > div { display: flex; flex-direction: column; gap: 3px; min-width: 0; }.wb-capability-row strong { font-size: 12px; }.wb-capability-row span { color: var(--color-ink-3); font-size: 11px; }.wb-capability-row code { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-link-danger { color: var(--color-danger); }
.wb-modal-mask { position: fixed; inset: 0; background: color-mix(in srgb, #000 48%, transparent); display: flex; align-items: center; justify-content: center; z-index: 100; padding: 16px; }
.wb-modal { display: flex; width: min(480px, 100%); max-height: calc(100dvh - 32px); flex-direction: column; background: var(--color-surface-1); border: 1px solid var(--color-stroke-2); border-radius: 8px; padding: 0; overflow: hidden; box-shadow: 0 24px 60px var(--color-shadow-strong); }
.wb-modal-body { min-height: 0; overflow-y: auto; }
.wb-modal-head { font-size: 15px; font-weight: 700; padding: 16px 18px; border-bottom: 1px solid var(--color-stroke-1); }.wb-modal-body { padding: 18px; display: flex; flex-direction: column; gap: 8px; }.wb-modal-note { margin: 0 0 6px; color: var(--color-ink-3); font-size: 12px; line-height: 1.5; }.wb-modal-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 13px 18px; border-top: 1px solid var(--color-stroke-1); }.wb-field-label { color: var(--color-ink-3); font-size: 12px; margin-top: 5px; }.wb-input { width: 100%; padding: 9px 10px; border: 1px solid var(--color-stroke-2); border-radius: 6px; background: var(--color-surface-2); color: var(--color-ink-1); font: inherit; font-size: 13px; resize: vertical; }.wb-input:focus { outline: none; border-color: var(--color-accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-accent) 15%, transparent); }.wb-form-error { color: var(--color-danger); font-size: 12px; line-height: 1.45; }

@media (min-width: 761px) and (max-width: 1050px) {
  .wb-side { width: 204px; }.wb-main { padding: 16px; }.wb-home-grid, .wb-grid2 { grid-template-columns: 1fr; }.wb-agent-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }.wb-search { min-width: 220px; }
}

@media (max-width: 760px) {
  .wb-shell { display: block; overflow-y: auto; }.wb-side { width: 100%; height: auto; min-height: 0; padding: 12px 12px 8px; border-right: 0; border-bottom: 1px solid var(--color-stroke-1); }.wb-brand { padding: 0 4px 10px; margin-bottom: 8px; }.wb-brand-s { display: none; }.wb-menu { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; overflow: visible; padding-bottom: 2px; }.wb-menu-item { min-width: 0; min-height: 36px; padding: 8px 7px; white-space: nowrap; }.wb-menu-icon { width: 14px; font-size: 12px; }.wb-side-foot { margin-top: 6px; padding: 6px 4px 0; }.wb-main { min-height: calc(100dvh - 190px); padding: 14px 12px 72px; overflow: visible; gap: 12px; }.wb-pagehead-left { width: 100%; align-items: flex-start; flex-direction: column; gap: 9px; }.wb-page-title { font-size: 19px; }.wb-page-subtitle { line-height: 1.5; }.wb-read-time { display: block; width: fit-content; margin: 5px 0 0; padding: 0; border-left: 0; }.wb-status-stack { padding-bottom: 0; }.wb-search { width: 100%; min-width: 0; }.wb-pagehead-right { width: 100%; align-items: center; }.wb-pagehead-right .wb-btn { flex: 1; }.wb-pagehead-right .wb-theme-btn { flex: 0 0 34px; height: 34px; min-height: 34px; }.wb-kpi-row, .wb-kpi-row-sm { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }.wb-kpi { padding: 12px; }.wb-kpi-value { font-size: 23px; }.wb-home-grid, .wb-grid2 { grid-template-columns: 1fr; gap: 12px; }.wb-card { padding: 12px; }.wb-card-head { gap: 7px; }.wb-goal-content h1 { font-size: 20px; }.wb-goal-meta { grid-template-columns: 1fr; gap: 9px; }.wb-metric-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }.wb-integrity-summary { gap: 6px; }.wb-integrity-summary > div { padding: 7px; }.wb-agent-grid { grid-template-columns: 1fr; }.wb-log-row { grid-template-columns: 18px 1fr auto; gap: 7px; }.wb-log-agent, .wb-log-m { grid-column: 2 / -1; }.wb-log-m { white-space: normal; line-height: 1.45; }.wb-runtime-grid { grid-template-columns: 1fr; gap: 0; }.wb-capability-row { grid-template-columns: minmax(0, 1fr) auto auto; gap: 7px; }.wb-capability-row code { grid-column: 1 / -1; grid-row: 2; }.wb-empty-page { min-height: 280px; }.wb-modal-foot { padding: 12px 16px; }.wb-modal-body { padding: 16px; }
}
</style>
