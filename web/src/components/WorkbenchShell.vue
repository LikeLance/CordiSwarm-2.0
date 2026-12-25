<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Component } from 'vue'
import { Archive, ArchiveRestore, GitFork, Pencil, Trash2, Pin, Star, Radio, PanelRightClose, PanelRightOpen, Blocks, Network, Sparkles, ArrowUpRight, Cpu, Ellipsis, FolderPlus, X, FileOutput } from '@lucide/vue'
import { DOCK_RAIL_WIDTH, DOCK_WIDTH_DEFAULT, SIDEBAR_WIDTH_DEFAULT, useWorkbench } from '../stores/workbench'
import { useWorkspace } from '../stores/workspace'
import { usePlugins } from '../stores/plugins'
import { desktop } from '../lib/desktop'
import { rpc } from '../lib/rpc'
import DesktopUpdateSettings from './settings/DesktopUpdateSettings.vue'
import UserMemorySettings from './settings/UserMemorySettings.vue'
import SpeechInputSettings from './settings/SpeechInputSettings.vue'
import AgentExecutionSettings from './settings/AgentExecutionSettings.vue'
import { useLlm } from '../stores/llm'
import type { HistorySession } from '../stores/workspace'
import { APP_ICONS, ICON_SIZE, ICON_STROKE_WIDTH } from '../lib/icons'
import { formatRelativeTime } from '../lib/presentation'
import { useActivity, stateOf } from '../stores/activity'
import CommandBar from './workbench/CommandBar.vue'
import MonitorPanel from './workbench/MonitorPanel.vue'
import ConversationView from './ui/ConversationView.vue'
import PlanReviewCard from './ui/PlanReviewCard.vue'
import RunControlBar from './ui/RunControlBar.vue'
import PopoverMenu from './ui/PopoverMenu.vue'
import LlmControls from './ui/LlmControls.vue'
import ComposerAttachments from './ui/ComposerAttachments.vue'
import ComposerControls from './ui/ComposerControls.vue'
import ComposerModeBar from './ui/ComposerModeBar.vue'
import SessionCanvas from './workbench/SessionCanvas.vue'
import ClusterWorkspace from './cluster/ClusterWorkspace.vue'
import PluginRail from './PluginRail.vue'
import WorkModeCards from './WorkModeCards.vue'
import WorkModeSwitch from './WorkModeSwitch.vue'
import ProviderConfigPanel from './settings/ProviderConfigPanel.vue'
import MemorySystem from './memory/MemorySystem.vue'
import ArtifactGallery from './ui/ArtifactGallery.vue'

/** 中间区视图：会话是主视图，其余是入口页与插件要求的完整视图。 */
type MainView = 'conversation' | 'canvas' | 'cluster' | 'memory'

const wb = useWorkbench()
const ws = useWorkspace()
const plugins = usePlugins()
/** 本地视图（会话首页/记忆/设置）；画布与集群由 wb.view 驱动，便于插件与画布组件互相跳转 */
const localView = ref<MainView>('conversation')
const view = computed<MainView>(() =>
  wb.view === 'canvas' ? 'canvas' : wb.view === 'cluster' ? 'cluster' : localView.value,
)
const hub = useActivity()
const conversation = ref<InstanceType<typeof ConversationView>>()
watch(() => hub.error, (error, previous) => {
  if (!error && previous) refreshActivePane()
})
watch(() => ws.sessionId && hub.byId.get(ws.sessionId)?.runUpdatedAt, (timestamp) => {
  if (ws.sessionId && timestamp && timestamp !== ws.sessionRun?.updatedAt) void ws.refreshSession()
})
const goal = computed({get:() => ws.draftText, set:value => { ws.draftText = value }})
let stopActivity: (() => void) | undefined
function monitor(id: string) {
  hub.prefs.monitor = id
  hub.dock = 'monitor'
  setDockHidden(false)
  if (narrow.value) sidebarOpen.value = false
}
async function command(key:string) {
  if (key === 'daily' || key === 'research') {
    resetConversation()
    ws.setWorkMode(key)
  } else if (key === 'monitor') monitor(hub.prefs.monitor)
  else if (key === 'plugins') { hub.dock = 'plugins'; setDockHidden(false) }
  else if (key === 'theme') wb.setTheme(wb.theme === 'dark' ? 'light' : 'dark')
  else if (key === 'settings') { settingsSection.value = 'providers'; openSettings() }
  else {
    openConversation()
    await nextTick()
    if (key === 'network') {
      monitor(ws.sessionId ?? '')
      hub.section = '协作网络'
    }
    else conversation.value?.showTab(key === 'results' ? '实验结果' : '会话画布')
  }
}
const filters = [
  ['all','全部'], ['pins','置顶'], ['stars','收藏'], ['recent','最近访问'], ['running','运行中'],
  ['queued','等待执行'],['waiting','待处理'],['paused','已暂停'],['done','已完成'],['stopped','已停止'],
]
const visible = computed(() => {
  const f = hub.filter
  const all = ws.visibleSessions.filter(s => {
    if (f === 'all') return true
    if (f === 'pins' || f === 'stars' || f === 'recent') return hub.prefs[f].includes(s.id)
    return stateOf(hub.byId.get(s.id) ?? s).key === f
  })
  if (f === 'recent') return all.sort((a,b) => hub.prefs.recent.indexOf(a.id)-hub.prefs.recent.indexOf(b.id))
  return all.sort((a,b) => Number(hub.prefs.pins.includes(b.id))-Number(hub.prefs.pins.includes(a.id))
    || Number(!!hub.byId.get(a.id)?.subagent) - Number(!!hub.byId.get(b.id)?.subagent))
})
const condensed = computed(() => groupBy.value === 'flat' || hub.filter !== 'all')
watch(() => ws.sessionId, id => { if (id && ws.initialized) hub.visit(id) })

const conversationMode = ref(false)

/** 首屏示例研究目标：点击一键填入输入框，降低冷启动成本。 */
const goalExamples = computed(() => ws.workMode === 'daily' ? [
  '帮我梳理今天的工作计划', '总结材料中的主要观点', '检查代码并提出改进建议',
] : [
  '医学影像二分类统计报告验证',
  '对比三种路径规划算法在栅格地图上的成功率与耗时',
  '验证滑动窗口滤波对轮式里程计噪声的抑制效果',
])

/** 外壳度量：宽度与折叠态持久化在 workbench store（web-ui 文档），<1024 断点折叠为 56px rail。 */
const RAIL_WIDTH = 56
/** 中栏保底宽度：与 .cs-shell 栅格里的 minmax(400px, 1fr) 一致。 */
const MAIN_MIN_WIDTH = 400
const SIDEBAR_BREAKPOINT = 1024
/** 窄屏遮罩断点：与 @media (max-width: 720px) 里 .cs-dock-scrim 的 display:block 保持一致。 */
const DOCK_OVERLAY_BREAKPOINT = 721
const viewportWidth = ref(window.innerWidth || document.documentElement.clientWidth || SIDEBAR_BREAKPOINT)
const narrow = computed(() => viewportWidth.value < SIDEBAR_BREAKPOINT)
const dockOverlay = computed(() => viewportWidth.value < DOCK_OVERLAY_BREAKPOINT)
const drawerOpen = ref(dockOverlay.value && !wb.dockCollapsed)
const dockHidden = computed(() => dockOverlay.value ? !drawerOpen.value : wb.dockCollapsed)
watch(() => wb.dockCollapsed, hidden => {
  if (dockOverlay.value) drawerOpen.value = !hidden
}, { flush: 'sync' })
function setDockHidden(hidden: boolean) {
  drawerOpen.value = !hidden
  if (!dockOverlay.value || hidden) wb.setDockCollapsed(hidden)
  if (dockOverlay.value && !hidden) sidebarOpen.value = false
}
const sidebarOpen = ref(viewportWidth.value >= SIDEBAR_BREAKPOINT && !wb.sidebarCollapsed)
const resizing = ref(false)
const shellStyle = computed(() => {
  const dock = dockHidden.value ? 0 : wb.dockWidth
  return `--cs-sidebar-width: ${wb.sidebarWidth}px; --cs-sidebar-rail: ${RAIL_WIDTH}px; --cs-dock-width: ${dock}px; --cs-dock-rail: ${DOCK_RAIL_WIDTH}px`
})

// 持久化的折叠偏好到达后同步一次（宽屏生效；窄屏保留自动折叠）
watch(() => wb.sidebarCollapsed, (collapsed) => {
  if (narrow.value) return
  sidebarOpen.value = !collapsed
})

function onViewportResize(): void {
  const wasNarrow = narrow.value
  viewportWidth.value = window.innerWidth || document.documentElement.clientWidth || SIDEBAR_BREAKPOINT
  if (wasNarrow !== narrow.value) sidebarOpen.value = !narrow.value && !wb.sidebarCollapsed
}

/** 展开/折叠侧栏：宽屏写回持久化偏好，窄屏浮层只改本地状态。 */
function setSidebarOpen(open: boolean): void {
  sidebarOpen.value = open
  if (!narrow.value) wb.setSidebarCollapsed(!open)
}

/** 首页 pill 与窄屏浮层入口：只展开，不改持久化偏好。 */
/** 首页「选择工作区」：展开该分组并滚动定位（复用侧栏树，不重复造列表）。 */
function pickWorkspaceGroup(groupId: string): void {
  if (!expandedWorkspaces.value.includes(groupId)) expandedWorkspaces.value = [...expandedWorkspaces.value, groupId]
  ws.selectSessionWorkspace(workspaceIdOf(groupId))
  if (narrow.value) { sidebarOpen.value = false; return }
  showSidebar()
  void nextTick(() => {
    document.querySelector(`[data-workspace-id="${groupId}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  })
}

function showSidebar(): void {
  if (dockOverlay.value) drawerOpen.value = false
  sidebarOpen.value = true
}

/** 侧栏宽度拖拽：指针 x 即宽度，夹取由 store 承担（264–420）；拖拽期关闭轨道过渡避免跟手延迟。 */
function startSidebarResize(event: PointerEvent): void {
  event.preventDefault()
  resizing.value = true
  const onMove = (move: PointerEvent): void => {
    wb.setSidebarWidth(move.clientX)
  }
  const onUp = (): void => {
    resizing.value = false
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
}

/** 右栏宽度拖拽：指针到视口右边的距离即宽度；中栏保底 400px，超出部分不给右栏。 */
function startDockResize(event: PointerEvent): void {
  event.preventDefault()
  resizing.value = true
  const onMove = (move: PointerEvent): void => {
    const room = Math.min(viewportWidth.value, window.innerWidth || viewportWidth.value) - wb.sidebarWidth - MAIN_MIN_WIDTH - 24
    wb.setDockWidth(Math.min(window.innerWidth - move.clientX, room))
  }
  const onUp = (): void => {
    resizing.value = false
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
}

/** 新会话所属工作区（运行时注册表）：侧栏选择，会话按它分组。 */
const selectedWorkspaceName = computed(() => {
  const id = ws.sessionWorkspaceId
  if (!id) return '未归属工作区'
  return ws.runtimeWorkspaces.find((workspace) => workspace.id === id)?.name ?? '选择工作区'
})
/** 刷新右栏当前激活面板的数据。 */
function refreshActivePane(): void {
  void hub.refresh()
  void wb.refresh()
  void ws.loadHistory()
  if (ws.sessionId) void ws.refreshSession()
  if (hub.dock === 'monitor') return
  const pane = plugins.panes.find((item) => item.id === plugins.activePaneId)
  if (pane) void plugins.loadPane(pane, ws.sessionId)
}

/** 会话已开始：中间区渲染会话界面，否则渲染新会话首页。 */
const conversationActive = computed(() => view.value === 'conversation' && conversationMode.value)

/** 提问和确认卡随会话状态更新，自由输入始终保留。 */
const initActive = computed(() => {
  if (!ws.sessionInit) return false
  return (ws.sessionInit as { phase?: string }).phase !== 'created'
})

const conversationVisible = computed(() => conversationActive.value)

/** 列表视图：分组模式、排序模式与展开集合持久化在 web-ui 文档（store），刷新后恢复。 */
type GroupBy = 'workspace' | 'flat'
type OrderBy = 'updated' | 'manual'
const UNASSIGNED = '__unassigned__'
const groupBy = computed<GroupBy>({ get: () => ws.groupBy, set: (value) => { ws.groupBy = value } })
const orderBy = computed<OrderBy>({ get: () => ws.orderBy, set: (value) => { ws.orderBy = value } })
const expandedWorkspaces = computed<string[]>({ get: () => ws.groupExpansion, set: (value) => { ws.groupExpansion = value } })
const historySearchOpen = ref(false)
const searchInput = ref<HTMLInputElement | null>(null)
const searchRoot = ref<HTMLElement | null>(null)
let searchTimer: number | undefined

function sessionsOf(workspaceId: string | null) {
  return visible.value.filter((session) => (session.workspaceId ?? null) === workspaceId)
}

/** 会话状态点：有真实运行/交互字段时按字段映射，字段缺失时沿用既有 mode 映射。 */
type SessionState = ReturnType<typeof stateOf>

interface SessionRowView {
  id: string
  title: string
  updatedAt: string
  snippet: string
  preview: string
  state: SessionState
}

function sessionRowView(session: HistorySession): SessionRowView {
  return {
    id: session.id,
    title: session.title,
    updatedAt: session.updatedAt,
    snippet: '',
    preview: ws.viewOptions.showPreview && session.lastMessage ? session.lastMessage.preview : '',
    state: stateOf(hub.byId.get(session.id) ?? session),
  }
}

/** 每个工作区折叠时只渲染前 5 条会话，其余由溢出按钮切换。 */
const SESSION_PAGE = 5
const overflowExpanded = ref<string[]>([])

/** 归档视图与内容搜索：视图选项的「显示已归档」与段头搜索各自的数据源。 */
const showArchived = ref(false)
const searchActive = computed(() => ws.historyQuery.trim() !== '')
const searchRows = computed<SessionRowView[]>(() => ws.searchResults.map((hit) => ({
  id: hit.sessionId,
  title: hit.title,
  updatedAt: hit.updatedAt,
  snippet: hit.snippet,
  preview: '',
  state: stateOf(hub.byId.get(hit.sessionId)),
})))
const archivedRows = computed<SessionRowView[]>(() => ws.archivedSessions.map((session) => sessionRowView(session)))

/** 侧栏提示：行操作与视图状态保存的真实错误文案。 */
const sidebarNotice = computed(() => ws.opsError || ws.sidebarViewError)

/** 分组视图：最近更新排序以组内最新会话时间为准，手动排序保持运行时返回顺序。 */
const orderedWorkspaces = computed(() => {
  const groups = [...ws.historyWorkspaces]
  if (orderBy.value === 'manual') return groups
  const latest = (id: string): number =>
    sessionsOf(id).reduce((max, session) => Math.max(max, Date.parse(session.updatedAt) || 0), 0)
  return groups.sort((a, b) => latest(b.id) - latest(a.id))
})

/** 单列表视图：同一份会话档案的平铺投影。 */
const flatSessions = computed(() => {
  return visible.value
})

const flatRows = computed<SessionRowView[]>(() => flatSessions.value.map((session) => sessionRowView(session)))

/** 分组视图的工作区行：注册工作区在前，未归属工作区殿后；未归属行没有工作区级操作。 */
interface WorkspaceGroup { id: string; name: string; sessions: number; managed: boolean }

const workspaceGroups = computed<WorkspaceGroup[]>(() => {
  const unassigned = sessionsOf(null).length
  return [
    ...orderedWorkspaces.value.map((group) => ({ id: group.id, name: group.name, sessions: sessionsOf(group.id).length, managed: true })),
    ...(unassigned > 0
      ? [{ id: UNASSIGNED, name: '未归属工作区', sessions: unassigned, managed: false }]
      : []),
  ]
})

/** 未归属工作区没有注册标识，选中态按「新会话归属为空」判定。 */
function isSelectedGroup(group: WorkspaceGroup): boolean {
  return group.managed ? ws.sessionWorkspaceId === group.id : ws.sessionWorkspaceId === null
}

/** 分组标识 → 会话归属：未归属分组用 UNASSIGNED 作 key，会话归属为 null。 */
function workspaceIdOf(groupId: string): string | null {
  return groupId === UNASSIGNED ? null : groupId
}

/** 组内会话行：折叠时只取前 5 条。 */
function groupRows(groupId: string): SessionRowView[] {
  const rows = sessionsOf(workspaceIdOf(groupId))
  const visible = overflowExpanded.value.includes(groupId) ? rows : rows.slice(0, SESSION_PAGE)
  return visible.map((session) => sessionRowView(session))
}

function overflowCount(groupId: string): number {
  return Math.max(0, sessionsOf(workspaceIdOf(groupId)).length - SESSION_PAGE)
}

/** 显示更多 / 收起：文案带剩余条数。 */
function toggleOverflow(groupId: string): void {
  overflowExpanded.value = overflowExpanded.value.includes(groupId)
    ? overflowExpanded.value.filter((item) => item !== groupId)
    : [...overflowExpanded.value, groupId]
}

/** 首次拿到真实档案时展开有会话的工作区分组；已有持久化展开态时以持久化值为准。 */
const groupsInitialized = ref(false)
watch(
  () => [
    ws.sidebarViewLoaded,
    ws.sidebarViewRestored,
    ws.historyWorkspaces.map((group) => `${group.id}:${group.sessions}`).join(','),
    ws.historyUnassigned,
  ] as const,
  () => {
    if (groupsInitialized.value || !ws.sidebarViewLoaded) return
    if (ws.sidebarViewRestored) {
      groupsInitialized.value = true
      return
    }
    const withSessions = ws.historyWorkspaces.filter((group) => group.sessions > 0).map((group) => group.id)
    if (withSessions.length === 0 && ws.historyUnassigned === 0) return
    groupsInitialized.value = true
    expandedWorkspaces.value = [...withSessions, ...(ws.historyUnassigned > 0 ? [UNASSIGNED] : [])]
  },
  { immediate: true },
)

/** 当前会话所属分组保持展开；刷新恢复出来的会话不改写展开态，以持久化值为准。 */
watch(
  () => ws.sessionId,
  (id) => {
    if (!id || !ws.initialized) return
    const group = ws.historySessions.find((session) => session.id === id)?.workspaceId ?? null
    const key = group ?? UNASSIGNED
    if (!expandedWorkspaces.value.includes(key)) expandedWorkspaces.value = [...expandedWorkspaces.value, key]
  },
)

/** 展开/折叠工作区，并把它设为新会话的归属工作区。 */
function toggleWorkspace(id: string): void {
  const workspaceId = id === UNASSIGNED ? null : id
  ws.selectSessionWorkspace(workspaceId)
  expandedWorkspaces.value = expandedWorkspaces.value.includes(id)
    ? expandedWorkspaces.value.filter((item) => item !== id)
    : [...expandedWorkspaces.value, id]
}

function expandAllWorkspaces(): void {
  expandedWorkspaces.value = [
    ...orderedWorkspaces.value.map((group) => group.id),
    ...(ws.historyUnassigned > 0 ? [UNASSIGNED] : []),
  ]
}

function collapseAllWorkspaces(): void {
  expandedWorkspaces.value = []
}

/** 内联搜索：点开展开输入，250ms 去抖查真实档案，Esc/点外部收起。 */
function toggleHistorySearch(): void {
  if (historySearchOpen.value) {
    closeHistorySearch()
    return
  }
  historySearchOpen.value = true
  void nextTick(() => searchInput.value?.focus())
}

/** rail 搜索：先展开侧栏，再由输入框挂载后接管焦点。 */
function openHistorySearch(): void {
  setSidebarOpen(true)
  historySearchOpen.value = true
  void nextTick(() => searchInput.value?.focus())
}

function closeHistorySearch(): void {
  historySearchOpen.value = false
  ws.historyQuery = ''
  void ws.loadHistory('')
}

function onSearchInput(): void {
  if (searchTimer !== undefined) window.clearTimeout(searchTimer)
  const query = ws.historyQuery
  searchTimer = window.setTimeout(() => { void runHistorySearch(query) }, 250)
}

/** 段头搜索：非空走 session.ops.search（标题命中与内容命中同源），空查询回退完整历史列表。 */
async function runHistorySearch(query: string): Promise<void> {
  if (!query.trim()) {
    await ws.loadHistory('')
    return
  }
  await ws.searchSessions(query)
}

/** 行操作后的列表刷新：搜索态重跑搜索，归档态重取归档，其余回到完整历史。 */
async function refreshSessionList(): Promise<void> {
  if (searchActive.value) {
    await ws.searchSessions(ws.historyQuery)
    return
  }
  if (showArchived.value) {
    await ws.loadArchived()
    return
  }
  await ws.loadHistory()
}

function onDocumentPointer(event: MouseEvent): void {
  const target = event.target
  if (rowPopover.value && target instanceof Node && !rowPopoverEl.value?.contains(target)) rowPopover.value = null
  if (!historySearchOpen.value) return
  if (target instanceof Node && searchRoot.value?.contains(target)) return
  if (ws.historyQuery.trim() !== '') return
  historySearchOpen.value = false
}

/** 每次切换设置分区时回到新分区的首项。 */
const settingsOptions = ref<HTMLElement>()
type SettingsSection = 'runtime' | 'providers' | 'appearance' | 'plugins' | 'memory'
const settingsOpen = ref(false)
const settingsSection = ref<SettingsSection>('runtime')
const settingsTrigger = ref<HTMLButtonElement | null>(null)
const settingsClose = ref<HTMLButtonElement | null>(null)
const settingsSections: Array<{ id: SettingsSection; label: string; icon: Component }> = [
  { id: 'runtime', label: '运行时', icon: APP_ICONS.dashboard },
  { id: 'providers', label: '供应商', icon: APP_ICONS.settings },
  { id: 'appearance', label: '外观', icon: APP_ICONS.brand },
  { id: 'plugins', label: '插件', icon: APP_ICONS.options },
  { id: 'memory', label: '记忆', icon: APP_ICONS.memory },
]
const themeChoices: Array<{ id: 'light' | 'dark' | 'system'; label: string }> = [
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' },
  { id: 'system', label: '跟随系统' },
]

/** 外观分区的显示项开关：与侧栏「视图选项」共用 ws.viewOptions 的真实状态。 */
const displayToggles: Array<{ key: 'showReasoning' | 'showFlow' | 'showTime' | 'showPreview' | 'compact'; label: string }> = [
  { key: 'showReasoning', label: '思考区域' },
  { key: 'showFlow', label: '工具与状态行' },
  { key: 'showTime', label: '时间戳' },
  { key: 'showPreview', label: '会话摘要' },
  { key: 'compact', label: '紧凑模式' },
]

/** 设置·供应商分区：完整可编辑面板由 ProviderConfigPanel 承担。 */
const llm = useLlm()

function loadLlm(): void {
  void (llm.loaded ? llm.refresh() : llm.load())
}


function openSettings(): void {
  settingsOpen.value = true
  if (settingsSection.value === 'runtime' || settingsSection.value === 'providers') loadLlm()
  void nextTick(() => settingsClose.value?.focus())
}

/** 设置分区切换：进入插件分区时读取能力注册表里的真实面板。 */
function selectSettingsSection(id: SettingsSection): void {
  settingsSection.value = id
  if (settingsOptions.value) settingsOptions.value.scrollTop = 0
  if (id === 'plugins') void plugins.refresh()
  if (id === 'runtime' || id === 'providers') loadLlm()
}

/** 在中间区打开插件面板视图：沿用右栏 open-view 的既有路径，并关闭设置弹层。 */
function openPluginPanel(name: string): void {
  openPluginView(name)
  closeSettings()
}

function closeSettings(): void {
  if (!settingsOpen.value) return
  settingsOpen.value = false
  void nextTick(() => settingsTrigger.value?.focus())
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.code === 'KeyO' && !document.querySelector('dialog[open]') && !settingsOpen.value && !browseOpen.value) {
    event.preventDefault()
    resetConversation()
    return
  }
  if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return
  if (rowPopover.value) {
    rowPopover.value = null
    return
  }
  if (browseOpen.value) {
    browseOpen.value = false
    return
  }
  if (settingsOpen.value) {
    closeSettings()
    return
  }
  if (dockOverlay.value && drawerOpen.value) setDockHidden(true)
  else if (narrow.value && sidebarOpen.value) setSidebarOpen(false)
}

onMounted(() => {
  stopActivity = hub.start()
  window.addEventListener('resize', onViewportResize)
  document.addEventListener('mousedown', onDocumentPointer)
  document.addEventListener('keydown', onDocumentKeydown)
})

onBeforeUnmount(() => {
  stopActivity?.()
  window.removeEventListener('resize', onViewportResize)
  document.removeEventListener('mousedown', onDocumentPointer)
  document.removeEventListener('keydown', onDocumentKeydown)
  if (searchTimer !== undefined) window.clearTimeout(searchTimer)
})

/** 回到会话主视图：已有会话继续同一会话，没有会话则回到新会话首页。 */
function openConversation(newResearch = false): void {
  if (newResearch) {
    resetConversation()
    ws.setWorkMode('research')
    return
  }
  localView.value = 'conversation'
  wb.setView('workbench')
}

function openConversationFromButton(): void {
  openConversation(false)
}

const homeInput = ref<HTMLTextAreaElement>()
/** 新建对话只切换当前视图，之前的任务继续由后台处理。 */
function resetConversation(): void {
  localView.value = 'conversation'
  wb.setView('workbench')
  conversationMode.value = false
  if (narrow.value) sidebarOpen.value = false
  if (dockOverlay.value) drawerOpen.value = false
  showArchived.value = false
  hub.filter = 'all'
  if (historySearchOpen.value || ws.historyQuery) closeHistorySearch()
  ws.startNewSession()
  void nextTick(() => homeInput.value?.focus())
}

/** 退出提问：停止当前轮次并回到首页（会话保留在侧栏，可随时重新进入），不新建会话。 */
async function exitProjectInit(): Promise<void> {
  const id = ws.sessionId
  await ws.cancelTurn().catch(() => {})
  if (id === ws.sessionId) resetConversation()
}

/** 主页卡片 / 侧栏：日常与科研。会话进行中只切换模式，不打断当前对话。 */
function enterWorkMode(mode: 'daily' | 'research'): void {
  ws.setWorkMode(mode)
  if (!conversationMode.value && !ws.sessionId) {
    resetConversation()
    return
  }
  if (!conversationMode.value && view.value === 'conversation') {
    localView.value = 'conversation'
  }
}

/** 右侧插件侧栏要求打开完整视图：画布与集群有对应视图，其余保持当前视图。 */
function openPluginView(name: string): void {
  if (name === 'canvas' || name === 'cluster') {
    localView.value = 'conversation'
    wb.setView(name)
  }
}

// 恢复或打开会话时进入会话视图：刷新后直接回到上次的对话
watch(() => ws.sessionId, (id) => {
  if (!id) {
    wb.selectTeam('')
    conversationMode.value = false
    return
  }
  if (ws.sessionTeamId) wb.selectTeam(ws.sessionTeamId)
  localView.value = 'conversation'
  wb.setView('workbench')
  conversationMode.value = true
})

/** 添加工作区：目录浏览走 workspace.ops.browse，选中的目录经 workspace.add 注册。 */
const browseOpen = ref(false)
const browseBusy = ref(false)
const browsePath = ref('')
const browseParent = ref<string | null>(null)
const browseEntries = ref<Array<{ name: string; path: string }>>([])
const browseRoots = ref<Array<{ name: string; path: string }>>([])
const browsePathInput = ref('')
const browseError = ref('')
const browseNewOpen = ref(false)
const browseNewName = ref('')
const browseWorkspaceName = ref('')

async function loadBrowse(target?: string): Promise<void> {
  browseBusy.value = true
  const payload = await ws.browseDirectories(target)
  browseBusy.value = false
  if (!payload) {
    browseError.value = ws.opsError || '目录浏览失败'
    return
  }
  browseError.value = ''
  browsePath.value = payload.path
  browsePathInput.value = payload.path
  browseParent.value = payload.parent
  browseRoots.value = payload.roots ?? []
  browseEntries.value = payload.entries.map((entry) => ({ name: entry.name, path: entry.path }))
}

async function goBrowsePath(): Promise<void> {
  const target = browsePathInput.value.trim()
  if (!target || browseBusy.value) return
  await loadBrowse(target)
}

/** 在当前目录下新建文件夹并进入。 */
async function createBrowseFolder(): Promise<void> {
  const name = browseNewName.value.trim()
  if (!name || !browsePath.value || browseBusy.value) return
  browseBusy.value = true
  const created = await ws.createDirectory(browsePath.value, name)
  browseBusy.value = false
  if (!created) {
    browseError.value = ws.opsError || '新建文件夹失败'
    return
  }
  browseNewName.value = ''
  browseNewOpen.value = false
  await loadBrowse(created)
}

/** 返回上一级目录。 */
async function browseUp(): Promise<void> {
  if (browseParent.value) await loadBrowse(browseParent.value)
}

async function addWorkspace(): Promise<void> {
  browseOpen.value = true
  browseWorkspaceName.value = ''
  await loadBrowse()
}

async function confirmAddWorkspace(): Promise<void> {
  if (!browsePath.value || browseBusy.value) return
  browseBusy.value = true
  const ok = browseWorkspaceName.value.trim()
    ? await ws.createRuntimeWorkspace(browseWorkspaceName.value, browsePath.value)
    : await ws.addRuntimeWorkspace(browsePath.value)
  browseBusy.value = false
  if (!ok) {
    browseError.value = ws.historyError || '工作区注册失败'
    return
  }
  browseOpen.value = false
  browseWorkspaceName.value = ''
}

/** 打开历史会话：载入真实消息并继续对话 */
async function openHistorySession(id: string): Promise<void> {
  const opened = await ws.openSession(id)
  if (!opened) return
  hub.visit(id)
  if (narrow.value) { sidebarOpen.value = false; setDockHidden(true) }
  conversation.value?.showTab('对话')
  localView.value = 'conversation'
  wb.setView('workbench')
  conversationMode.value = true
}

/** 行操作弹层：定位取触发按钮的视口矩形，空间不足时向上展开。 */
type RowPopoverKind = 'rename-session' | 'rename-workspace' | 'remove-workspace'
interface RowPopoverState {
  kind: RowPopoverKind
  id: string
  name: string
  value: string
  left: number
  top: number
  up: boolean
}

const ROW_POPOVER_WIDTH = 264
const ROW_POPOVER_HEIGHT = 176
const rowPopover = ref<RowPopoverState | null>(null)
const rowPopoverEl = ref<HTMLElement | null>(null)
const rowPopoverInput = ref<HTMLInputElement | null>(null)
const rowPopoverBusy = ref(false)
const rowPopoverTitle = computed(() => (
  rowPopover.value?.kind === 'rename-session' ? '重命名会话'
    : rowPopover.value?.kind === 'rename-workspace' ? '重命名工作区'
      : '移除工作区'
))
const rowPopoverHint = computed(() => {
  const pop = rowPopover.value
  if (!pop || pop.kind !== 'remove-workspace') return ''
  return `移除「${pop.name}」后仅从注册表注销，磁盘目录与该目录下的会话保留。`
})

const rowPopoverConfirm = computed(() => (rowPopover.value?.kind === 'remove-workspace' ? '移除' : '确定'))

function openRowPopover(kind: RowPopoverKind, id: string, name: string, event: MouseEvent): void {
  const rect = (event.currentTarget as HTMLElement | null)?.getBoundingClientRect()
  const right = rect?.right ?? window.innerWidth - 12
  const up = (rect?.bottom ?? 0) + ROW_POPOVER_HEIGHT > window.innerHeight
  rowPopover.value = {
    kind,
    id,
    name,
    value: kind === 'remove-workspace' ? '' : name,
    left: Math.max(8, Math.min(right - ROW_POPOVER_WIDTH, window.innerWidth - ROW_POPOVER_WIDTH - 8)),
    top: up ? (rect?.top ?? 0) - 6 : (rect?.bottom ?? 0) + 6,
    up,
  }
  void nextTick(() => {
    rowPopoverInput.value?.focus()
    rowPopoverInput.value?.select()
  })
}

function closeRowPopover(): void {
  rowPopover.value = null
}

/** 提交重命名或移除：成功关闭弹层并刷新列表，失败保留弹层并给出真实错误文案。 */
async function submitRowPopover(): Promise<void> {
  const pop = rowPopover.value
  if (!pop || rowPopoverBusy.value) return
  const value = pop.value.trim()
  if (pop.kind !== 'remove-workspace' && !value) return
  rowPopoverBusy.value = true
  const ok = pop.kind === 'rename-session'
    ? await ws.renameSession(pop.id, value)
    : pop.kind === 'rename-workspace'
      ? await ws.renameRuntimeWorkspace(pop.id, value)
      : await ws.removeRuntimeWorkspace(pop.id)
  rowPopoverBusy.value = false
  if (!ok) return
  rowPopover.value = null
  await refreshSessionList()
}

/** 分叉会话：成功后打开新会话。 */
async function forkRowSession(id: string): Promise<void> {
  const forked = await ws.forkSession(id)
  if (!forked) return
  await refreshSessionList()
  await openHistorySession(forked)
}

/** 归档会话：成功后该行从列表消失。 */
async function archiveRowSession(id: string): Promise<void> {
  if (!(await ws.archiveSession(id))) return
  await refreshSessionList()
}

/** 恢复归档会话：行回到历史列表。 */
async function restoreRowSession(id: string): Promise<void> {
  if (!(await ws.restoreSession(id))) return
  await ws.loadArchived()
  await ws.loadHistory()
}

/** 归档视图开关：打开时取真实归档列表。 */
async function toggleArchivedView(): Promise<void> {
  showArchived.value = !showArchived.value
  if (!showArchived.value) return
  await ws.loadArchived()
}

/** 在该工作区新建会话：复用现有新建会话动作并带上 workspaceId。 */
function startSessionIn(workspaceId: string): void {
  ws.selectSessionWorkspace(workspaceId)
  resetConversation()
}

const deleteDialog = ref<HTMLDialogElement>()
const deleting = ref<SessionRowView>()
const deleteBusy = ref(false)
const deleteError = ref('')
async function askDelete(row: SessionRowView) {
  deleting.value = row
  deleteError.value = ''
  await nextTick()
  deleteDialog.value?.showModal()
}
async function confirmDelete() {
  const target = deleting.value
  if (!target || deleteBusy.value) return
  deleteBusy.value = true
  try {
    const current = ws.sessionId === target.id
    deleteError.value = await ws.deleteSession(target.id)
    if (deleteError.value) return
    hub.forget(target.id)
    deleteDialog.value?.close()
    if (current && !ws.sessionId) resetConversation()
    await Promise.all([refreshSessionList(), hub.refresh()])
  } finally {
    deleteBusy.value = false
  }
}

interface SessionRowAction { id: string; label: string; icon: Component; run: (row: SessionRowView, event: MouseEvent) => void }
interface WorkspaceRowAction { id: string; label: string; icon: Component; run: (row: WorkspaceGroup, event: MouseEvent) => void }

function sessionRowActions(id: string): SessionRowAction[] {
  return [
  { id:'pin', label:hub.prefs.pins.includes(id) ? '取消置顶' : '置顶',icon:Pin,run:()=>hub.toggle('pins',id) },
  { id:'star', label:hub.prefs.stars.includes(id) ? '取消收藏' : '收藏',icon:Star,run:()=>hub.toggle('stars',id) },
  { id:'monitor',label:'监控',icon:Radio,run:()=>monitor(id) },
  { id: 'rename', label: '重命名会话', icon: Pencil, run: (row, event) => openRowPopover('rename-session', row.id, row.title, event) },
  { id: 'fork', label: '分叉会话', icon: GitFork, run: (row) => { void forkRowSession(row.id) } },
  { id: 'archive', label: '归档会话', icon: Archive, run: (row) => { void archiveRowSession(row.id) } },
  { id: 'delete', label: '删除会话', icon: Trash2, run: (row) => { void askDelete(row) } },
]
}

const workspaceRowActions: WorkspaceRowAction[] = [
  { id: 'rename', label: '重命名工作区', icon: Pencil, run: (row, event) => openRowPopover('rename-workspace', row.id, row.name, event) },
  { id: 'remove', label: '移除工作区', icon: Trash2, run: (row, event) => openRowPopover('remove-workspace', row.id, row.name, event) },
]

const goalHint = computed(() => {
  const t = goal.value.trim()
  if (!t || ws.workMode === 'daily') return ''
  if (t.length < 6) return '目标过短：请写清研究对象与验证方式'
  if (/^(你好|您好|hello|hi|test|测试|在吗)[\s!！?？。.]*$/i.test(t)) return '这不是科研目标：请描述实验/对比/验证任务'
  if (t.length < 16) return '建议补充对比对象、指标或验收标准'
  return ''
})

const sendDisabled = computed(() => !goal.value.trim() || (ws.typing && !ws.sessionId) || wb.actionRunning || !wb.online)
/** 运行中且草稿为空时发送键变停止键（与参考实现一致）。 */
const heroStopMode = computed(() => ws.typing && goal.value.trim() === '')

interface DroppedFile { relativePath: string; file: File }
interface DroppedRoot { name: string; kind: 'file' | 'dir'; files: DroppedFile[] }
interface BrowserDropEntry {
  name: string
  isFile: boolean
  isDirectory: boolean
  file?: (success: (file: File) => void, failure?: (error: DOMException) => void) => void
  createReader?: () => { readEntries: (success: (entries: BrowserDropEntry[]) => void, failure?: (error: DOMException) => void) => void }
}
const dragDepth = ref(0)
const dragActive = computed(() => dragDepth.value > 0)
const attachmentDropBusy = ref(false)
const attachmentDropMessage = ref('')

function carriesFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files')
}

function onShellDragEnter(event: DragEvent): void {
  if (carriesFiles(event)) dragDepth.value += 1
}

function onShellDragOver(event: DragEvent): void {
  if (!carriesFiles(event)) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
}

function onShellDragLeave(event: DragEvent): void {
  if (!carriesFiles(event)) return
  dragDepth.value = Math.max(0, dragDepth.value - 1)
}

function entryFile(entry: BrowserDropEntry): Promise<File> {
  return new Promise((resolve, reject) => {
    if (!entry.file) return reject(new Error(`无法读取文件：${entry.name}`))
    entry.file(resolve, reject)
  })
}

function directoryEntries(entry: BrowserDropEntry): Promise<BrowserDropEntry[]> {
  return new Promise((resolve, reject) => {
    if (!entry.createReader) return resolve([])
    const reader = entry.createReader()
    const entries: BrowserDropEntry[] = []
    const readNext = () => reader.readEntries((batch) => {
      if (!batch.length) return resolve(entries)
      entries.push(...batch)
      readNext()
    }, reject)
    readNext()
  })
}

async function collectDropEntry(entry: BrowserDropEntry, prefix = ''): Promise<DroppedFile[]> {
  if (entry.isFile) {
    const file = await entryFile(entry)
    return [{ relativePath: `${prefix}${entry.name}`, file }]
  }
  if (!entry.isDirectory) return []
  const nextPrefix = `${prefix}${entry.name}/`
  const children = await directoryEntries(entry)
  const nested = await Promise.all(children.map((child) => collectDropEntry(child, nextPrefix)))
  return nested.flat()
}

async function readDroppedRoots(transfer: DataTransfer): Promise<DroppedRoot[]> {
  const roots: DroppedRoot[] = []
  const fallback: File[] = []
  for (const item of Array.from(transfer.items)) {
    if (item.kind !== 'file') continue
    const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => BrowserDropEntry | null }).webkitGetAsEntry?.()
    if (!entry) {
      const file = item.getAsFile()
      if (file) fallback.push(file)
      continue
    }
    roots.push({ name: entry.name, kind: entry.isDirectory ? 'dir' : 'file', files: await collectDropEntry(entry) })
  }
  if (!roots.length) {
    for (const file of fallback.length ? fallback : Array.from(transfer.files)) {
      const relativePath = file.webkitRelativePath || file.name
      roots.push({ name: relativePath.split(/[\\/]/)[0] || file.name, kind: file.webkitRelativePath ? 'dir' : 'file', files: [{ relativePath, file }] })
    }
  }
  return roots
}

function encodeFile(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

async function onShellDrop(event: DragEvent): Promise<void> {
  dragDepth.value = 0
  attachmentDropMessage.value = ''
  const transfer = event.dataTransfer
  if (!transfer) return
  attachmentDropBusy.value = true
  try {
    const roots = await readDroppedRoots(transfer)
    if (!roots.length) return
    const workspaceId = ws.sessionWorkspaceId ?? ws.runtimeWorkspaces[0]?.id
    if (!workspaceId) throw new Error('请先添加工作区，再拖入附件。')
    const files = [] as Array<{ relativePath: string; contentBase64: string }>
    for (const root of roots) {
      for (const item of root.files) {
        if (item.file.size > 8 * 1024 * 1024) throw new Error(`文件“${item.file.name}”超过 8 MiB，请先压缩或拆分。`)
        files.push({ relativePath: item.relativePath, contentBase64: encodeFile(await item.file.arrayBuffer()) })
      }
    }
    const reply = await rpc.call('workspace.attachment.import', {
      workspaceId,
      roots: roots.map(({ name, kind }) => ({ name, kind })),
      files,
    })
    if (!reply.ok) throw new Error(reply.error ?? '附件导入失败')
    const attachments = (reply.result as { attachments?: Array<{ path: string; kind: 'file' | 'dir' }> } | undefined)?.attachments ?? []
    for (const item of attachments) ws.attachPath(item.path, item.kind)
    openConversation()
    attachmentDropMessage.value = `已添加 ${attachments.length} 个附件`
  } catch (error) {
    attachmentDropMessage.value = error instanceof Error ? error.message : String(error)
  } finally {
    attachmentDropBusy.value = false
    window.setTimeout(() => { attachmentDropMessage.value = '' }, 5000)
  }
}

async function submitGoal(): Promise<void> {
  const value = goal.value.trim()
  if (sendDisabled.value) return
  conversationMode.value = true
  goal.value = ''
  ws.clearMessages()
  await ws.sendMessage(value)
  await Promise.all([wb.refresh(),hub.refresh()])
}

</script>

<template>
  <div
    class="cs-shell"
    :class="{
      'cs-sidebar-collapsed': !sidebarOpen,
      'cs-dock-collapsed': dockHidden,
      'cs-resizing': resizing,
    }"
    :style="shellStyle"
    @dragenter="onShellDragEnter"
    @dragover="onShellDragOver"
    @dragleave="onShellDragLeave"
    @drop.prevent.stop="onShellDrop"
  >
    <div v-if="dragActive" class="cs-drop-overlay" aria-live="polite">拖放文件或文件夹以添加到当前会话</div>
    <div v-if="attachmentDropBusy || attachmentDropMessage" class="cs-drop-toast" :class="{ error: attachmentDropMessage && !attachmentDropMessage.startsWith('已添加') }" role="status">
      {{ attachmentDropBusy ? '正在导入附件…' : attachmentDropMessage }}
    </div>
    <aside
      v-if="sidebarOpen || !narrow"
      class="cs-sidebar"
      :class="{ 'cs-rail': !sidebarOpen, 'cs-overlay': narrow && sidebarOpen }"
      aria-label="主导航"
    >
      <div class="cs-sidebar-top">
        <div class="cs-brand-row">
          <button v-if="sidebarOpen" class="cs-brand" type="button" aria-label="CordiSwarm home" title="CordiSwarm" @click="resetConversation">
            <span class="cs-brand-mark"><Network :size="19"/></span>
            <span class="cs-brand-copy"><strong>CordiSwarm</strong><small>科研蜂群 · 2.0</small></span>
          </button>
          <button v-if="sidebarOpen" class="cs-icon-button cs-collapse" type="button" aria-label="收起侧边栏" title="收起侧边栏" @click="setSidebarOpen(false)"><component :is="APP_ICONS.collapse" :size="ICON_SIZE.sm" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /></button>
          <button v-else class="cs-expand-button" type="button" aria-label="展开侧边栏" title="展开侧边栏" @click="setSidebarOpen(true)"><component :is="APP_ICONS.expand" :size="ICON_SIZE.sm" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /></button>
        </div>

        <button class="cs-new-session" type="button" aria-label="新会话" title="新会话（Ctrl / ⌘ + Shift + O）" @click="resetConversation"><component :is="APP_ICONS.newSession" :size="ICON_SIZE.sm" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /><span v-if="sidebarOpen" class="cs-side-label">新会话</span></button>


        <div v-if="!sidebarOpen" class="cs-rail-actions">
          <button class="cs-icon-button" type="button" aria-label="搜索会话" title="搜索会话" @click="openHistorySearch"><component :is="APP_ICONS.search" :size="ICON_SIZE.sm" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /></button>
          <button class="cs-icon-button" type="button" aria-label="添加工作区" title="添加工作区" @click="addWorkspace"><component :is="APP_ICONS.add" :size="ICON_SIZE.sm" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /></button>
        </div>
      </div>

      <div v-if="sidebarOpen" class="cs-sidebar-middle">
        <WorkModeSwitch v-if="conversationActive" :mode="ws.workMode" :in-conversation="conversationActive || Boolean(ws.sessionId)" @switch="enterWorkMode" />
        <div class="cs-section-head">
          <span class="cs-section-label" :class="{ 'cs-hidden': historySearchOpen }">历史会话</span>
          <div class="cs-section-actions">
            <input
              v-show="historySearchOpen"
              ref="searchInput"
              v-model="ws.historyQuery"
              class="cs-history-search"
              type="search"
              aria-label="搜索历史会话"
              placeholder="搜索标题、团队或消息"
              @input="onSearchInput"
              @keydown.esc="closeHistorySearch"
            />
            <button class="cs-icon-button" type="button" aria-label="搜索会话" title="搜索会话" :aria-expanded="historySearchOpen" @click="toggleHistorySearch"><component :is="APP_ICONS.search" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /></button>
            <PopoverMenu label="视图选项" title="视图选项" align="right" :panel-width="296">
              <template #trigger><component :is="APP_ICONS.options" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /></template>
              <div class="view-options" @click.stop>
                <strong>会话视图</strong>
                <div class="view-pair" role="group" aria-label="分组方式">
                  <button type="button" :aria-pressed="groupBy === 'workspace'" @click="groupBy = 'workspace'">按工作区</button>
                  <button type="button" :aria-pressed="groupBy === 'flat'" @click="groupBy = 'flat'">单列表</button>
                </div>
                <div class="view-pair" role="group" aria-label="排序方式">
                  <button type="button" :aria-pressed="orderBy === 'updated'" @click="orderBy = 'updated'">最近更新</button>
                  <button type="button" :aria-pressed="orderBy === 'manual'" @click="orderBy = 'manual'">手动排序</button>
                </div>
                <div v-if="!condensed" class="view-tree">
                  <button type="button" @click="expandAllWorkspaces">展开全部</button>
                  <button type="button" @click="collapseAllWorkspaces">收起全部</button>
                </div>
                <div class="view-display">
                  <button type="button" role="switch" :aria-checked="showArchived" @click="toggleArchivedView">显示已归档<i/></button>
                  <button v-for="t in displayToggles" :key="t.key" type="button" role="switch"
                    :aria-checked="ws.viewOptions[t.key]" @click="ws.viewOptions[t.key] = !ws.viewOptions[t.key]">{{ t.label }}<i/></button>
                </div>
              </div>
            </PopoverMenu>
            <button class="cs-icon-button" type="button" aria-label="添加工作区" title="添加工作区" @click="addWorkspace"><component :is="APP_ICONS.add" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /></button>
          </div>
        </div>

        <div class="v2-filters">
          <button v-for="[k,label] in filters.slice(0,4)" :key="k" type="button" :class="{on:hub.filter===k}" @click="hub.filter=k; showArchived=false">{{label}}</button>
          <select :value="filters.slice(4).some(f=>f[0]===hub.filter) ? hub.filter : 'all'" aria-label="按状态筛选" @change="hub.filter=($event.target as HTMLSelectElement).value; showArchived=false">
            <option value="all">状态</option>
            <option v-for="[k,label] in filters.slice(4)" :key="k" :value="k">{{label}}</option>
          </select>
        </div>
        <div v-if="sidebarNotice" class="cs-row-error" role="alert">{{ sidebarNotice }}</div>

        <div class="cs-tree-body">
          <div class="cs-workspace-tree" :class="!searchActive && !showArchived && condensed ? 'cs-tree-list' : 'cs-tree-seat'" role="tree" aria-label="会话">
            <template v-if="!searchActive && !showArchived && condensed">
              <div
                v-for="row in flatRows"
                :key="row.id"
                class="cs-session-row"
                :class="{ selected: ws.sessionId === row.id }"
                role="treeitem"
                tabindex="0"
                :aria-selected="ws.sessionId === row.id"
                :title="row.preview || undefined"
                @click="openHistorySession(row.id)"
                @keydown.enter.prevent="openHistorySession(row.id)"
                @keydown.space.prevent="openHistorySession(row.id)"
              >
                <span class="cs-session-slot"><span class="cs-session-dot" :class="row.state.key" :title="row.state.label"><span class="sr-only">{{ row.state.label }}</span></span></span>
                <span class="cs-session-copy">
                  <span class="cs-session-line"><strong><Pin v-if="hub.prefs.pins.includes(row.id)" :size="11"/><Star v-if="hub.prefs.stars.includes(row.id)" fill="currentColor" :size="11"/>{{ row.title }}</strong><small class="cs-session-time">{{ formatRelativeTime(row.updatedAt) }}</small></span>
                  <span v-if="row.snippet" class="cs-session-snippet">{{ row.snippet }}</span>
                </span>
                <span class="cs-row-actions" @click.stop @keydown.stop>
                    <PopoverMenu :label="'会话操作 · '+row.title" align="right" :panel-width="164">
                      <template #trigger><Ellipsis :size="16"/></template>
                      <button v-for="action in sessionRowActions(row.id)" :key="action.id" class="v2-action" type="button" :data-action="action.id" @click="action.run(row,$event)">
                        <component :is="action.icon" :size="15"/>{{action.label}}
                      </button>
                    </PopoverMenu>
                  </span>
              </div>
              <div v-if="ws.historyBusy" class="cs-empty-tree">正在读取会话日志…</div>
              <div v-else-if="ws.historyError" class="cs-empty-tree" role="alert">{{ ws.historyError }}</div>
              <div v-else-if="!flatRows.length" class="cs-empty-tree">暂无会话</div>
            </template>
            <div v-else-if="!searchActive && !showArchived && !ws.historySessions.length" class="cs-empty-tree">暂无会话</div>
          </div>
          <div class="cs-workspace-tree" :class="searchActive || showArchived || !condensed ? 'cs-tree-list' : 'cs-tree-seat'" role="tree" aria-label="历史会话">
            <!-- 搜索态：标题命中与内容命中同源结果，内容命中在行下方显示片段 -->
            <template v-if="searchActive">
              <div
                v-for="row in searchRows"
                :key="row.id"
                class="cs-session-row"
                :class="{ selected: ws.sessionId === row.id }"
                role="treeitem"
                tabindex="0"
                :aria-selected="ws.sessionId === row.id"
                @click="openHistorySession(row.id)"
                @keydown.enter.prevent="openHistorySession(row.id)"
                @keydown.space.prevent="openHistorySession(row.id)"
              >
                <span class="cs-session-slot"><span class="cs-session-dot" :class="row.state.key" :title="row.state.label"><span class="sr-only">{{ row.state.label }}</span></span></span>
                <span class="cs-session-copy">
                  <span class="cs-session-line"><strong><Pin v-if="hub.prefs.pins.includes(row.id)" :size="11"/><Star v-if="hub.prefs.stars.includes(row.id)" fill="currentColor" :size="11"/>{{ row.title }}</strong><small class="cs-session-time">{{ formatRelativeTime(row.updatedAt) }}</small></span>
                  <span v-if="row.snippet" class="cs-session-snippet">{{ row.snippet }}</span>
                </span>
                <span class="cs-row-actions" @click.stop @keydown.stop>
                    <PopoverMenu :label="'会话操作 · '+row.title" align="right" :panel-width="164">
                      <template #trigger><Ellipsis :size="16"/></template>
                      <button v-for="action in sessionRowActions(row.id)" :key="action.id" class="v2-action" type="button" :data-action="action.id" @click="action.run(row,$event)">
                        <component :is="action.icon" :size="15"/>{{action.label}}
                      </button>
                    </PopoverMenu>
                  </span>
              </div>
            </template>
            <!-- 归档视图：行上提供恢复 -->
            <template v-else-if="showArchived">
              <div v-for="row in archivedRows" :key="row.id" class="cs-session-row" role="treeitem" :title="row.state.label">
                <span class="cs-session-slot"><span class="cs-session-dot" :class="row.state.key" :title="row.state.label"><span class="sr-only">{{ row.state.label }}</span></span></span>
                <span class="cs-session-copy">
                  <span class="cs-session-line"><strong><Pin v-if="hub.prefs.pins.includes(row.id)" :size="11"/><Star v-if="hub.prefs.stars.includes(row.id)" fill="currentColor" :size="11"/>{{ row.title }}</strong><small class="cs-session-time">{{ formatRelativeTime(row.updatedAt) }}</small></span>
                </span>
                <span class="cs-row-actions is-static">
                  <button class="cs-row-action" type="button" :aria-label="`恢复会话：${row.title}`" title="恢复会话" @click.stop="restoreRowSession(row.id)"><component :is="ArchiveRestore" :size="16" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /></button>
                  <button class="cs-row-action" type="button" :aria-label="`删除会话：${row.title}`" title="删除会话" @click.stop="askDelete(row)"><Trash2 :size="15"/></button>
                </span>
              </div>
            </template>
            <template v-else-if="!condensed">
              <template v-for="group in workspaceGroups" :key="group.id">

                <div
                  class="cs-workspace-row"
                  :data-workspace-id="group.id"
                  :class="{ selected: isSelectedGroup(group) }"
                  role="treeitem"
                  tabindex="0"
                  :aria-selected="isSelectedGroup(group)"
                  :aria-expanded="expandedWorkspaces.includes(group.id)"
                  @click="toggleWorkspace(group.id)"
                  @keydown.enter.prevent="toggleWorkspace(group.id)"
                  @keydown.space.prevent="toggleWorkspace(group.id)"
                >
                  <component :is="APP_ICONS.folder" class="cs-folder" :size="16" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
                  <span class="cs-workspace-name">{{ group.name }}</span>
                  <small class="cs-workspace-count">{{ group.sessions }}</small>
                  <span v-if="group.managed" class="cs-row-actions">
                    <button v-for="action in workspaceRowActions" :key="action.id" class="cs-row-action" type="button" :data-action="action.id" :aria-label="`${action.label}：${group.name}`" :title="action.label" @click.stop="action.run(group, $event)" @keydown.stop><component :is="action.icon" :size="16" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /></button>
                  </span>
                  <button v-if="group.managed" class="cs-row-add" type="button" :aria-label="`在 ${group.name} 新建会话`" title="新建会话" @click.stop="startSessionIn(group.id)"><component :is="APP_ICONS.add" :size="16" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /></button>
                </div>
                <div
                  v-for="row in groupRows(group.id)"
                  v-show="expandedWorkspaces.includes(group.id)"
                  :key="row.id"
                  class="cs-session-row"
                  :class="{ selected: ws.sessionId === row.id }"
                  role="treeitem"
                  tabindex="0"
                  :aria-selected="ws.sessionId === row.id"
                  :title="row.preview || undefined"
                  @click="openHistorySession(row.id)"
                  @keydown.enter.prevent="openHistorySession(row.id)"
                  @keydown.space.prevent="openHistorySession(row.id)"
                >
                  <span class="cs-session-slot"><span class="cs-session-dot" :class="row.state.key" :title="row.state.label"><span class="sr-only">{{ row.state.label }}</span></span></span>
                  <span class="cs-session-copy">
                    <span class="cs-session-line"><strong><Pin v-if="hub.prefs.pins.includes(row.id)" :size="11"/><Star v-if="hub.prefs.stars.includes(row.id)" fill="currentColor" :size="11"/>{{ row.title }}</strong><small class="cs-session-time">{{ formatRelativeTime(row.updatedAt) }}</small></span>
                    <span v-if="row.snippet" class="cs-session-snippet">{{ row.snippet }}</span>
                  </span>
                  <span class="cs-row-actions" @click.stop @keydown.stop>
                    <PopoverMenu :label="'会话操作 · '+row.title" align="right" :panel-width="164">
                      <template #trigger><Ellipsis :size="16"/></template>
                      <button v-for="action in sessionRowActions(row.id)" :key="action.id" class="v2-action" type="button" :data-action="action.id" @click="action.run(row,$event)">
                        <component :is="action.icon" :size="15"/>{{action.label}}
                      </button>
                    </PopoverMenu>
                  </span>
              </div>
              <button v-if="expandedWorkspaces.includes(group.id) && overflowCount(group.id) > 0" class="cs-session-overflow" type="button" :aria-expanded="overflowExpanded.includes(group.id)" @click="toggleOverflow(group.id)">
                  {{ overflowExpanded.includes(group.id) ? '收起' : `显示更多（剩余 ${overflowCount(group.id)} 条）` }}
                </button>
              </template>
            </template>
            <div v-if="ws.historyBusy" class="cs-empty-tree">正在读取会话日志…</div>
            <div v-else-if="ws.historyError" class="cs-empty-tree" role="alert">{{ ws.historyError }}</div>
            <div v-else-if="searchActive && !searchRows.length" class="cs-empty-tree">没有匹配的会话</div>
            <div v-else-if="showArchived && !archivedRows.length" class="cs-empty-tree">暂无已归档会话</div>
            <div v-else-if="!searchActive && !showArchived && !ws.historyWorkspaces.length && ws.historyUnassigned === 0" class="cs-empty-tree">暂无工作区</div>
          </div>

          <span class="cs-tree-fade" aria-hidden="true" />
        </div>
      </div>

      <button ref="settingsTrigger" class="cs-settings" type="button" :aria-label="sidebarOpen ? undefined : '设置'" title="设置" aria-haspopup="dialog" :aria-expanded="settingsOpen" @click="openSettings"><component :is="APP_ICONS.settings" :size="ICON_SIZE.sm" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /><span v-if="sidebarOpen" class="cs-side-label">设置</span></button>
    </aside>

    <button v-if="narrow && sidebarOpen" class="cs-sidebar-shade" type="button" aria-label="关闭侧边栏" @click="setSidebarOpen(false)" />
    <button v-if="narrow && !sidebarOpen" class="cs-expand-button cs-expand-floating" type="button" aria-label="展开侧边栏" title="展开侧边栏" @click="showSidebar()"><component :is="APP_ICONS.expand" :size="ICON_SIZE.sm" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /></button>

    <div v-if="sidebarOpen && !narrow" class="cs-sidebar-resize" aria-hidden="true" @pointerdown="startSidebarResize" />

    <div v-if="!narrow && !wb.dockCollapsed" class="cs-dock-resize" aria-hidden="true" @pointerdown="startDockResize" />

    <main class="cs-main" :class="{ 'cs-main-conversation': conversationActive }">
      <header class="cs-topbar" aria-label="主工具栏">
        <button v-if="view !== 'conversation'" class="cs-back-button" type="button" @click="openConversationFromButton"><component :is="APP_ICONS.back" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />返回会话</button>
        <CommandBar @open="openHistorySession" @monitor="monitor" @action="command" />
        <div class="cs-top-actions">
          <button
            class="cs-icon-button"
            type="button"
            aria-label="刷新面板"
            title="刷新面板"
            @click="refreshActivePane"
          ><component :is="APP_ICONS.refresh" :size="ICON_SIZE.sm" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /></button>
          <button
            class="cs-icon-button"
            type="button"
            :aria-label="wb.theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'"
            :title="wb.theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'"
            @click="wb.setTheme(wb.theme === 'dark' ? 'light' : 'dark')"
          ><component :is="wb.theme === 'dark' ? APP_ICONS.sun : APP_ICONS.moon" :size="ICON_SIZE.sm" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /></button>
          <button
            class="cs-icon-button"
            type="button"
            :aria-label="dockHidden ? '展开右侧栏' : '收起右侧栏'"
            :title="dockHidden ? '展开右侧栏' : '收起右侧栏'"
            @click="setDockHidden(!dockHidden)"
          ><component :is="dockHidden ? PanelRightOpen : PanelRightClose" :size="ICON_SIZE.sm" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /></button>
          <span class="cs-online-dot" :class="{ offline: !wb.online }" :title="wb.online ? '运行时已连接' : '运行时不可达'" />
        </div>
      </header>

      <ConversationView ref="conversation"
        v-if="conversationVisible"
        @new-session="resetConversation"
        :init-active="initActive"
        :init="ws.sessionInit"
        :init-busy="ws.initBusy"
        :init-error="ws.initError"
        @confirm="ws.confirmCharter()"
        @draft="ws.requestCharterDraft()"
        @exit="exitProjectInit"
      />

      <div v-else class="cs-view">
        <section v-if="view === 'conversation'" class="cs-home">
          <div class="cs-home-inner">
            <header class="cs-welcome">
              <div class="v2-emblem" aria-hidden="true"><svg viewBox="0 0 96 84" fill="none">
                <g stroke="currentColor" stroke-width="1.6">
                  <path d="M48 4 80 23 80 61 48 80 16 61 16 23Z M16 23 48 42 80 23 M48 42V80 M48 4V42L16 61 M48 42 80 61"/>
                  <path d="M48 4 16 61H80Z" stroke="#9c8cff" opacity=".8"/>
                </g>
                <circle v-for="(p,i) in [[48,4],[80,23],[80,61],[48,80],[16,61],[16,23],[48,42]]" :key="i" :cx="p[0]" :cy="p[1]" :r="i===6?6:3.6" :fill="i%2?'currentColor':'#ad95ff'"/>
              </svg></div>
              <span class="cs-welcome-eyebrow">CORDISWARM <i/> 2.0</span>
              <h1 class="cs-welcome-title">{{ws.workMode === 'research' ? '从一个研究问题开始' : '今天想探索什么？'}}</h1>
              <p class="cs-welcome-sub">{{ws.workMode === 'research' ? '描述目标，审阅实验计划，实时追踪蜂群协作。' : '和智能体一起整理思路、分析材料，或启动一项研究。'}}</p>
            </header>

            <div class="cs-context-row">
              <PopoverMenu label="选择工作区" title="选择新会话所属工作区" align="left">
                <template #trigger><component :is="APP_ICONS.folder" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /><span>{{ selectedWorkspaceName }}</span><component :is="APP_ICONS.chevronDown" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /></template>
                <span class="cs-menu-label">新会话工作区</span>
                <button v-for="group in ws.runtimeWorkspaces" :key="group.id" type="button"
                  class="cs-menu-item" :class="{ active: ws.sessionWorkspaceId === group.id }" @click="pickWorkspaceGroup(group.id)">
                  <strong>{{ group.name }}</strong><small>{{ group.path }}</small>
                </button>
                <p v-if="!ws.runtimeWorkspaces.length" class="workspace-empty">暂无工作区，选择一个本机目录开始。</p>
                <button v-else type="button" class="cs-menu-item" :class="{active: !ws.sessionWorkspaceId}" @click="pickWorkspaceGroup(UNASSIGNED)">
                  <strong>未归属工作区</strong>
                </button>
                <button type="button" class="workspace-add" @click="addWorkspace"><FolderPlus :size="15"/> 添加工作区</button>
              </PopoverMenu>
            </div>

            <WorkModeCards :mode="ws.workMode" @select="enterWorkMode" />

            <PlanReviewCard />
            <RunControlBar />

            <div class="cs-composer-modebar"><ComposerModeBar /></div>

            <form class="cs-composer" @submit.prevent="submitGoal">
              <ComposerAttachments />
              <textarea
                ref="homeInput"
                v-model="goal"
                @keydown.enter.exact="!$event.isComposing && ($event.preventDefault(), submitGoal())"
                rows="3"
                aria-label="研究目标"
                :placeholder="ws.workMode === 'research' ? '描述项目目标、要求与想法' : '描述你想要构建的内容，调用指令，@ 文件或对话'"
              />
              <div class="cs-composer-footer">
                <div class="cs-composer-left">
                  <ComposerControls @new-session="resetConversation" />
                </div>
                <div class="cs-composer-right">
                  <LlmControls />
                  <button
                    v-if="heroStopMode"
                    class="cs-send-button is-stop"
                    type="button"
                    aria-label="停止生成"
                    title="停止生成"
                    :disabled="ws.cancelBusy"
                    @click="ws.cancelTurn()"
                  ><span class="cs-send-square" aria-hidden="true" /></button>
                  <button v-else class="cs-send-button" type="submit" aria-label="发送消息" title="发送消息" :disabled="sendDisabled"><component :is="APP_ICONS.send" :size="ICON_SIZE.md" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /></button>
                </div>
              </div>
              <p v-if="goalHint" class="cs-goal-hint" role="status">{{ goalHint }}</p>
            </form>

            <div v-if="!wb.currentTeamActive && !goal.trim()" class="cs-examples">
              <span class="cs-examples-label"><Sparkles :size="14"/> 试试这些任务</span>
              <button v-for="ex in goalExamples" :key="ex" type="button" class="cs-example-chip" @click="goal = ex">{{ ex }} <ArrowUpRight :size="14"/></button>
            </div>

            <div v-if="wb.error" class="cs-feedback cs-feedback-error" role="alert">{{ wb.error }}</div>
            <div v-else-if="wb.lastAction" class="cs-feedback" role="status">{{ wb.lastAction }}</div>

          </div>
        </section>

        <SessionCanvas v-else-if="view === 'canvas'" @open-code="openConversation" />
        <ClusterWorkspace v-else-if="view === 'cluster'" />

        <MemorySystem v-else />
      </div>
      <footer class="v2-foot">
        <span :class="{bad:hub.error || !wb.online}">{{hub.error || !wb.online ? '连接中断' : '运行时已连接'}}</span>
        <span><Cpu :size="13"/>{{llm.status?.model || '未选择模型'}}
          <button v-if="llm.current?.requiresKey && !llm.status?.apiKeySet" class="key-link" @click="command('settings')">配置密钥</button>
        </span>
        <span v-if="ws.sessionStats">{{ws.sessionStats.promptTokens + ws.sessionStats.completionTokens}} tokens</span>
        <span>{{hub.active.length}} 活动任务</span>
      </footer>
    </main>

    <button
      v-if="dockOverlay && !dockHidden"
      class="cs-dock-scrim"
      type="button"
      aria-label="关闭插件侧栏"
      @click="setDockHidden(true)"
    />
    <aside v-if="!dockHidden" class="plugin-rail v2-dock" aria-label="工作台侧栏">
      <nav class="dock-nav">
        <button :class="{on:hub.dock==='monitor'}" @click="hub.dock='monitor'"><Radio :size="15"/>实时监控</button>
         <button :class="{on:hub.dock==='plugins'}" @click="hub.dock='plugins'"><Blocks :size="15"/>插件</button>
         <button :class="{on:hub.dock==='artifacts'}" @click="hub.dock='artifacts'"><FileOutput :size="15"/>产物</button>
        <button aria-label="收起监控栏" @click="setDockHidden(true)"><PanelRightClose :size="16"/></button>
      </nav>
       <MonitorPanel v-if="hub.dock==='monitor'" @open="openHistorySession" />
       <PluginRail v-else-if="hub.dock==='plugins'" embedded @open-view="openPluginView"/>
       <ArtifactGallery v-else embedded />
    </aside>

    <Teleport to="body">
      <dialog ref="deleteDialog" class="delete-dialog" aria-labelledby="delete-heading" @cancel="deleteBusy && $event.preventDefault()" @close="deleting = undefined">
        <h2 id="delete-heading">删除这段会话？</h2>
        <strong>{{ deleting?.title }}</strong>
        <p>会话消息、事件记录和草稿将永久删除，无法恢复。工作区文件和实验产物会保留。</p>
        <p v-if="deleteError" role="alert">{{ deleteError }}</p>
        <footer>
          <button type="button" autofocus :disabled="deleteBusy" @click="deleteDialog?.close()">取消</button>
          <button type="button" class="delete-confirm" :disabled="deleteBusy" @click="confirmDelete">{{ deleteBusy ? '正在删除…' : '永久删除' }}</button>
        </footer>
      </dialog>
      <div
        v-if="rowPopover"
        ref="rowPopoverEl"
        class="cs-row-popover"
        :class="{ 'is-up': rowPopover.up }"
        :style="{ left: `${rowPopover.left}px`, top: `${rowPopover.top}px`, width: `${ROW_POPOVER_WIDTH}px` }"
        role="dialog"
        :aria-label="rowPopoverTitle"
      >
        <p class="cs-row-popover-title">{{ rowPopoverTitle }}</p>
        <input
          v-if="rowPopover.kind !== 'remove-workspace'"
          ref="rowPopoverInput"
          v-model="rowPopover.value"
          class="cs-row-popover-input"
          type="text"
          :aria-label="rowPopoverTitle"
          :placeholder="rowPopover.kind === 'rename-session' ? '会话标题' : '工作区名称'"
          @keydown.enter.prevent="submitRowPopover"
          @keydown.esc.prevent="closeRowPopover"
        />
        <p v-else class="cs-row-popover-text">{{ rowPopoverHint }}</p>
        <div class="cs-row-popover-actions">
          <button class="cs-row-popover-button" type="button" @click="closeRowPopover">取消</button>
          <button class="cs-row-popover-button cs-row-popover-confirm" :class="{ danger: rowPopover.kind === 'remove-workspace' }" type="button" :disabled="rowPopoverBusy" @click="submitRowPopover">{{ rowPopoverConfirm }}</button>
        </div>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="browseOpen" class="cs-browse-backdrop" @click.self="browseOpen = false">
        <div class="cs-browse-panel" role="dialog" aria-label="添加工作区">
          <header class="cs-browse-head">
            <strong>添加工作区</strong>
            <span class="cs-browse-cwd">{{ browsePath || '—' }}</span>
            <button class="cs-browse-close" type="button" aria-label="关闭" title="关闭" @click="browseOpen = false">×</button>
          </header>
          <div class="cs-browse-tools">
            <button class="cs-browse-tool" type="button" :disabled="!browseParent || browseBusy" :title="browseParent ? '返回上一级目录' : '已到达文件系统顶层'" @click="browseUp">
              <component :is="APP_ICONS.back" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />返回上一级
            </button>
            <button class="cs-browse-tool" type="button" :disabled="browseBusy" @click="browseNewOpen = !browseNewOpen">
              <component :is="APP_ICONS.add" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />新建文件夹
            </button>
          </div>
          <form class="cs-browse-location" @submit.prevent="goBrowsePath">
            <input v-model="browsePathInput" type="text" aria-label="输入工作区存储位置" placeholder="输入任意磁盘路径，例如 D:\\Research" />
            <button class="cs-browse-tool" type="submit" :disabled="browseBusy || !browsePathInput.trim()">转到</button>
          </form>
          <div v-if="browseRoots.length > 1" class="cs-browse-roots" aria-label="磁盘位置">
            <button v-for="root in browseRoots" :key="root.path" type="button" class="cs-browse-root" :aria-current="browsePath.toLowerCase().startsWith(root.path.toLowerCase()) ? 'location' : undefined" @click="loadBrowse(root.path)">{{ root.name }}</button>
          </div>
          <div v-if="browseNewOpen" class="cs-browse-new">
            <input
              v-model="browseNewName"
              class="cs-browse-new-input"
              type="text"
              aria-label="新文件夹名称"
              placeholder="文件夹名称"
              @keydown.enter.prevent="createBrowseFolder"
            />
            <button class="cs-browse-new-confirm" type="button" :disabled="!browseNewName.trim() || browseBusy" @click="createBrowseFolder">创建</button>
            <button class="cs-browse-new-cancel" type="button" @click="browseNewOpen = false; browseNewName = ''">取消</button>
          </div>
          <div class="cs-browse-body">
            <button v-for="entry in browseEntries" :key="entry.path" class="cs-browse-entry" type="button" @click="loadBrowse(entry.path)">
              <component :is="APP_ICONS.folder" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
              <span>{{ entry.name }}</span>
            </button>
            <div v-if="browseBusy" class="cs-browse-empty">读取中…</div>
            <div v-else-if="browseError" class="cs-browse-empty" role="alert">{{ browseError }}</div>
            <div v-else-if="!browseEntries.length" class="cs-browse-empty">该目录下没有子目录</div>
          </div>
          <footer class="cs-browse-foot">
            <div class="cs-browse-foot-main">
              <span class="cs-browse-selected">{{ browsePath || '未选择目录' }}</span>
              <input v-model="browseWorkspaceName" class="cs-browse-name" type="text" placeholder="可选：新建子文件夹名称" aria-label="新工作区文件夹名称" />
            </div>
            <button class="cs-browse-confirm" type="button" :disabled="!browsePath || browseBusy" @click="confirmAddWorkspace">{{ browseWorkspaceName.trim() ? '创建工作区' : '注册该目录' }}</button>
          </footer>
        </div>
      </div>
    </Teleport>

    <div v-if="settingsOpen" class="cs-settings-overlay" role="presentation">
      <div class="cs-settings-mask" aria-hidden="true" @click="closeSettings" />
      <div class="cs-settings-modal" role="dialog" aria-modal="true" aria-labelledby="cs-settings-title">
        <nav class="cs-settings-nav" aria-label="设置分区">
          <h2 id="cs-settings-title" class="cs-settings-nav-title">设置</h2>
          <div class="cs-settings-nav-list">
            <button
              v-for="section in settingsSections"
              :key="section.id"
              class="cs-settings-nav-cell"
              :class="{ active: settingsSection === section.id }"
              type="button"
              :aria-current="settingsSection === section.id ? 'true' : undefined"
              @click="selectSettingsSection(section.id)"
            >
              <component :is="section.icon" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
              <span>{{ section.label }}</span>
            </button>
          </div>
        </nav>

        <div class="cs-settings-content">
          <div class="cs-settings-header">
            <strong>{{ settingsSections.find(s => s.id === settingsSection)?.label }}</strong>
            <button ref="settingsClose" class="cs-settings-close" type="button" aria-label="关闭设置" title="关闭" @click="closeSettings"><X :size="18"/></button>
          </div>

          <div class="cs-settings-options" ref="settingsOptions">
            <div v-if="settingsSection === 'runtime'" class="cs-settings-panel">
              <DesktopUpdateSettings v-if="desktop" />
              <SpeechInputSettings />
              <AgentExecutionSettings />
              <div class="cs-setting-row"><span>运行时连接</span><strong :class="{ danger: !wb.online }">{{ wb.online ? 'Connected' : 'Offline' }}</strong></div>
              <div class="cs-setting-row"><span>Runtime 版本</span><strong>{{ wb.version || '—' }}</strong></div>
              <div class="cs-setting-row"><span>服务地址</span><strong>127.0.0.1:{{ wb.port || '8123' }}</strong></div>
              <div class="cs-setting-row"><span>当前团队</span><strong>{{ wb.teams.length }}</strong></div>
              <div class="cs-setting-row"><span>会话存档</span><strong>{{ ws.historySessions.length }} 个会话 · {{ wb.tasks.length }} 个任务</strong></div>
              <div class="cs-setting-row"><span>最近刷新</span><strong>{{ wb.lastRefreshAt ? formatRelativeTime(wb.lastRefreshAt) : '—' }}</strong></div>
            </div>

            <div v-else-if="settingsSection === 'memory'" class="cs-settings-panel"><UserMemorySettings /></div>
            <div v-else-if="settingsSection === 'providers'" class="cs-settings-panel">
              <ProviderConfigPanel />
            </div>

            <div v-else-if="settingsSection === 'appearance'" class="cs-settings-panel">
              <div class="cs-setting-row">
                <span>主题</span>
                <div class="cs-theme-row">
                  <button
                    v-for="choice in themeChoices"
                    :key="choice.id"
                    class="cs-theme-choice"
                    :class="{ active: wb.themePreference === choice.id }"
                    type="button"
                    :aria-pressed="wb.themePreference === choice.id"
                    @click="wb.setTheme(choice.id)"
                  >{{ choice.label }}</button>
                </div>
              </div>
              <div class="cs-setting-row"><span>生效主题</span><strong>{{ wb.theme === 'dark' ? '深色' : '浅色' }}</strong></div>
              <div class="cs-setting-row"><span>侧栏宽度</span><strong>{{ wb.sidebarWidth }}px</strong></div>
              <div class="cs-setting-row"><span>侧栏折叠</span><strong>{{ wb.sidebarCollapsed ? '已折叠' : '展开' }}</strong></div>
              <div class="cs-setting-row"><span>右栏宽度</span><strong>{{ wb.dockCollapsed ? '已折叠' : `${wb.dockWidth}px` }}</strong></div>
              <div class="cs-setting-row">
                <span>列宽重置</span>
                <div class="cs-theme-row">
                  <button class="cs-theme-choice" type="button" @click="wb.setSidebarWidth(SIDEBAR_WIDTH_DEFAULT)">侧栏 {{ SIDEBAR_WIDTH_DEFAULT }}</button>
                  <button class="cs-theme-choice" type="button" @click="wb.setDockWidth(DOCK_WIDTH_DEFAULT)">右栏 {{ DOCK_WIDTH_DEFAULT }}</button>
                </div>
              </div>
              <div class="cs-setting-row">
                <span>显示项</span>
                <div class="cs-choice-row" role="group" aria-label="显示项">
                  <button
                    v-for="toggle in displayToggles"
                    :key="toggle.key"
                    class="cs-theme-choice"
                    :class="{ active: ws.viewOptions[toggle.key] }"
                    type="button"
                    :aria-pressed="ws.viewOptions[toggle.key]"
                    @click="ws.viewOptions[toggle.key] = !ws.viewOptions[toggle.key]"
                  >{{ toggle.label }}</button>
                </div>
              </div>
            </div>

            <div v-else class="cs-settings-panel">
              <div class="cs-setting-row"><span>已挂载能力</span><strong>{{ wb.mountedCapabilities.length }}</strong></div>
              <div class="cs-setting-row"><span>已注册能力</span><strong>{{ wb.registeredCapabilities.length }}</strong></div>
              <div class="cs-setting-row"><span>插件面板</span><strong>{{ plugins.panels.length }}</strong></div>
              <div v-for="panel in plugins.panels" :key="panel.name" class="cs-list-row">
                <component :is="APP_ICONS.options" class="cs-list-mark" :size="ICON_SIZE.sm" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
                <span class="cs-plugin-copy">
                  <strong>{{ panel.title }}</strong>
                  <small>{{ panel.service }} · {{ panel.source || '未提供数据源' }} · {{ panel.mounted ? '已挂载' : '未挂载' }}</small>
                </span>
                <button
                  v-if="panel.kind === 'graph'"
                  class="cs-plugin-open"
                  type="button"
                  :aria-label="`在中间打开：${panel.title}`"
                  @click="openPluginPanel(panel.name)"
                >在中间打开</button>
              </div>
              <div v-if="plugins.busy && !plugins.panels.length" class="cs-list-row cs-plugin-note" role="status">读取插件…</div>
              <div v-else-if="plugins.error && !plugins.panels.length" class="cs-list-row cs-plugin-note" role="alert">{{ plugins.error }}</div>
              <div v-else-if="!plugins.panels.length" class="cs-list-row cs-plugin-note">暂无插件</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.delete-dialog { margin:auto; width:min(406px,92vw); padding:22px; border:1px solid var(--color-stroke-2); border-radius:16px; background:var(--color-surface-1-solid); color:var(--color-ink-1); }
.delete-dialog::backdrop { background:#03091991; backdrop-filter:blur(5px); }
.delete-dialog h2 { font-size:18px; font-weight:600; margin:0 0 14px; }
.delete-dialog strong,.delete-dialog p { display:block; font-size:14px; overflow-wrap:anywhere; }
.delete-dialog p { margin:9px 0; color:var(--color-ink-2); line-height:1.7; font-size:13px; }
.delete-dialog footer { display:flex; gap:10px; justify-content:flex-end; margin-top:18px; }
.delete-dialog button { border:1px solid var(--color-stroke-2); background:var(--color-surface-2); border-radius:9px; padding:8px 15px; cursor:pointer; font-size:13px; }
.delete-dialog .delete-confirm { background:#c52e43; color:white; border-color:transparent; }
.delete-dialog [role=alert],.v2-action[data-action=delete] { color:var(--color-danger); }
.v2-action[data-action=delete] { border-top:1px solid var(--color-stroke-1); }
/* 三栏外壳：侧栏 280（可拖 264–420）| 中栏保底 400 | 右栏插件（可拖 260–640，折叠 0） */
.cs-shell {
  /* 右栏列宽按视口夹取：扣掉侧栏与中栏 400px 保底后剩余多少就用多少，窗口变窄时不再把右栏裁出视口 */
  --cs-dock-fit: clamp(180px, calc(100vw - var(--cs-sidebar-width, 280px) - 400px), var(--cs-dock-width, 320px));
  position: relative; display: grid; grid-template-columns: var(--cs-sidebar-width, 280px) minmax(400px, 1fr) var(--cs-dock-fit); height: 100dvh; overflow: hidden; background: transparent; color: var(--color-ink-1); font-family: var(--font-sans); transition: background-color 0.3s var(--ease-out), color 0.3s var(--ease-out), grid-template-columns 0.3s var(--ease-out);
}
.cs-drop-overlay { position: absolute; z-index: 100; inset: 14px; display: grid; place-items: center; border: 2px dashed var(--color-accent); border-radius: 18px; background: color-mix(in srgb, var(--color-surface-0) 88%, transparent); color: var(--color-accent-ink); font-size: 16px; font-weight: 650; pointer-events: none; }
.cs-drop-toast { position: absolute; z-index: 101; top: 14px; left: 50%; max-width: min(560px, calc(100vw - 32px)); padding: 9px 14px; transform: translateX(-50%); border: 1px solid var(--color-stroke-1); border-radius: 10px; background: var(--color-surface-0); color: var(--color-ink-1); box-shadow: 0 8px 24px var(--color-shadow); font-size: 12px; text-align: center; }
.cs-drop-toast.error { border-color: color-mix(in srgb, #ef4444 45%, var(--color-stroke-1)); color: #dc2626; }
/* 拖拽期不做轨道过渡：缓动会把列边缘和指针拉开 */
.cs-shell.cs-resizing { transition: none; }
.cs-shell.cs-sidebar-collapsed {
  --cs-dock-fit: clamp(180px, calc(100vw - var(--cs-sidebar-rail, 56px) - 400px), var(--cs-dock-width, 320px));
  grid-template-columns: var(--cs-sidebar-rail, 56px) minmax(400px, 1fr) var(--cs-dock-fit);
}
/* 右栏折叠：不占第三列，展开键与主题键同层并列于右上角 */
.cs-shell.cs-dock-collapsed {
  --cs-dock-fit: 0px;
  grid-template-columns: var(--cs-sidebar-width, 280px) minmax(400px, 1fr) 0px;
}
.cs-shell.cs-sidebar-collapsed.cs-dock-collapsed {
  grid-template-columns: var(--cs-sidebar-rail, 56px) minmax(400px, 1fr) 0px;
}
/* 两条列边界把手：8px 命中区，悬停与拖拽期显示高亮条 */
.cs-sidebar-resize, .cs-dock-resize { position: absolute; top: 0; bottom: 0; z-index: 12; width: 8px; cursor: col-resize; touch-action: none; }
.cs-sidebar-resize { left: calc(var(--cs-sidebar-width, 280px) - 4px); }
.cs-dock-resize { right: calc(var(--cs-dock-fit, 320px) - 4px); }
.cs-sidebar-resize::after, .cs-dock-resize::after { position: absolute; top: 0; bottom: 0; width: 2px; background: transparent; content: ''; transition: background-color .15s var(--ease-out); }
.cs-sidebar-resize::after { left: 3px; }
.cs-dock-resize::after { right: 3px; }
.cs-sidebar-resize:hover::after, .cs-dock-resize:hover::after,
.cs-resizing .cs-sidebar-resize::after, .cs-resizing .cs-dock-resize::after { background: var(--color-accent); }
/* 侧栏玻璃舱：透明度在 --color-sidebar-fill 变量里，此处只挂模糊层 */
.cs-sidebar { display: flex; height: 100dvh; min-height: 0; flex-direction: column; padding: 6px 12px; border-right: 0.5px solid var(--color-border-l3); background: var(--color-sidebar-fill); backdrop-filter: blur(20px) saturate(140%); -webkit-backdrop-filter: blur(20px) saturate(140%); }
.cs-sidebar.cs-rail { align-items: center; padding: 18px 10px 6px; }
.cs-sidebar-top { flex: 0 0 auto; }

/* 上段：logoRow 60px + 新会话 38px + 页面入口 */
.cs-brand-row { display: flex; height: 60px; align-items: center; gap: 8px; padding: 8px 0 8px 4px; margin-bottom: 8px; box-sizing: border-box; }
.cs-brand { display: flex; min-width: 0; flex: 1; align-items: center; gap: 8px; height: 24px; padding: 0; border: 0; background: transparent; color: var(--color-ink-1); cursor: pointer; text-align: left; }
.cs-brand-mark { display: grid; width: 24px; height: 24px; flex: 0 0 auto; place-items: center; border-radius: 6px; background: var(--color-ink-1); color: var(--color-on-accent); font-size: 10px; font-weight: 700; letter-spacing: .03em; }
.cs-brand-copy { display: flex; min-width: 0; flex-direction: column; gap: 1px; }
.cs-brand-copy strong { overflow: hidden; font-size: 18px; font-weight: 600; line-height: 24px; letter-spacing: .04em; text-overflow: ellipsis; white-space: nowrap; }
.cs-brand-copy small { overflow: hidden; color: var(--color-ink-3); font-size: 12px; line-height: 13px; text-overflow: ellipsis; white-space: nowrap; }
.cs-icon-button { min-width: var(--btn-h); min-height: var(--btn-h); flex: 0 0 auto; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--color-ink-2); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.cs-icon-button:hover { background: var(--color-interactive-hover); color: var(--color-ink-1); }
.cs-expand-button { display: grid; place-items: center; width: 36px; height: 36px; flex: 0 0 auto; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--color-ink-1); cursor: pointer; }
.cs-expand-button:hover { background: var(--color-interactive-hover); }
.cs-new-session { display: flex; width: calc(100% - 4px); height: 38px; align-items: center; justify-content: center; gap: 6px; margin: 0 2px 8px; padding: 8px 16px; box-sizing: border-box; border: 0; border-radius: 12px; background: var(--color-ink-1); color: var(--color-surface-1-solid); font-family: var(--font-sans); font-size: 14px; font-weight: 600; line-height: 22px; cursor: pointer; box-shadow: 0 1px 2px var(--color-shadow), 0 6px 16px var(--color-shadow); transition: transform .16s var(--ease-out), box-shadow .16s var(--ease-out), opacity .16s var(--ease-out); }
.cs-new-session:hover { transform: translateY(-1px); box-shadow: 0 2px 4px var(--color-shadow), 0 10px 24px var(--color-shadow-strong); }
.cs-new-session:active { transform: translateY(0); opacity: 0.92; }
.cs-side-action { display: flex; width: 100%; height: 36px; align-items: center; gap: 8px; padding: 0 8px; border: 0; border-radius: 8px; background: transparent; color: var(--color-ink-2); font-family: var(--font-sans); font-size: 14px; line-height: 22px; cursor: pointer; text-align: left; box-sizing: border-box; }
.cs-side-action:hover { background: var(--color-interactive-hover); color: var(--color-ink-1); }
.cs-side-action.active { background: var(--color-accent-soft); color: var(--color-accent-ink); font-weight: 600; box-shadow: inset 3px 0 0 var(--color-accent); }
.cs-side-action svg, .cs-settings svg, .cs-new-session svg { width: 16px; flex: 0 0 auto; }
.cs-rail-actions { display: flex; flex-direction: column; gap: 12px; }

/* 中段：段头 36px（搜索/视图选项/添加）+ 唯一滚动区 */
.cs-sidebar-middle { display: flex; flex: 1; min-height: 0; flex-direction: column; overflow: hidden; }
.cs-section-head { display: flex; flex: none; height: 36px; align-items: center; gap: 4px; padding-left: 4px; margin: 2px 0 4px; box-sizing: border-box; color: var(--color-ink-3); }
.cs-section-label { flex: none; max-width: 45%; margin-right: auto; overflow: hidden; white-space: nowrap; font-size: 12px; line-height: 20px; opacity: 1; transition: max-width 180ms var(--ease-out), opacity 120ms var(--ease-out); }
.cs-section-label.cs-hidden { max-width: 0; opacity: 0; }
.cs-section-actions { display: flex; flex: 1; min-width: 0; align-items: center; justify-content: flex-end; gap: 4px; }
.cs-history-search { flex: 1; min-width: 0; height: 30px; padding: 0 8px; border: 0.5px solid var(--color-border-l4); border-radius: 10px; background: transparent; color: var(--color-ink-1); font-family: var(--font-sans); font-size: 13px; line-height: 18px; }
.cs-history-search::placeholder { color: var(--color-ink-3); }
.cs-history-search:focus { outline: none; border-color: var(--color-accent); }
.cs-menu-label { padding: 6px 9px 2px; color: var(--color-ink-4); font-size: 11px; }
.cs-tree-body { position: relative; display: flex; flex: 1; min-height: 0; flex-direction: column; }
.cs-workspace-tree { padding: 2px 0; }
.cs-tree-list { display: flex; flex: 1; min-height: 0; flex-direction: column; gap: 3px; overflow-y: auto; padding-bottom: 16px; scrollbar-gutter: stable; }
.cs-tree-seat { flex: none; }
/* 底部渐隐用实色侧栏色：sidebar-fill 已半透明，渐到它会遮不住行内容 */
.cs-tree-fade { position: absolute; right: 0; bottom: 0; left: 0; height: 24px; background: linear-gradient(to bottom, transparent, var(--color-sidebar-fill-solid)); pointer-events: none; }

/* 工作区行 / 会话行：组间 7px、会话行间 3px（flex gap），行内 min-height 34px 起排 */
.cs-workspace-row, .cs-session-row { display: flex; width: 100%; align-items: center; border: 0; border-radius: 8px; background: transparent; color: var(--color-ink-1); cursor: pointer; text-align: left; box-sizing: border-box; }
.cs-workspace-row { gap: 6px; min-height: 34px; height: auto; padding: 4px 8px; margin-top: 4px; }
.cs-tree-list > .cs-workspace-row:first-child { margin-top: 0; }
.cs-workspace-row:hover, .cs-session-row:hover, .cs-workspace-row.selected, .cs-session-row.selected { background: var(--color-interactive-hover); }
.cs-workspace-row.selected .cs-folder { color: var(--color-business); }
/* hover 让位：操作浮层出现时，常驻计数与「新建会话」暂时隐藏，避免同位覆盖 */
.cs-workspace-row .cs-workspace-count { transition: opacity 0.15s ease; }
.cs-workspace-row:hover .cs-workspace-count, .cs-workspace-row:focus-within .cs-workspace-count { opacity: 0; pointer-events: none; }
.cs-folder { display: block; color: var(--color-accent); }
.cs-workspace-name { min-width: 0; flex: 1 1 auto; overflow: hidden; font-size: 14px; line-height: 20px; text-overflow: ellipsis; white-space: nowrap; }
.cs-workspace-count { flex: 0 0 auto; color: var(--color-ink-4); font-family: var(--font-mono); font-size: 12px; }
/* 历史会话列表同样无上限，屏外行跳过布局与绘制；auto 关键字记住已渲染行的真实高度 */
.cs-session-row { position: relative; gap: 0; min-height: 34px; height: auto; padding: 4px 8px 4px 40px; content-visibility: auto; contain-intrinsic-size: auto 42px; }
.cs-session-slot { display: inline-flex; width: 16px; height: 20px; flex: 0 0 auto; align-items: center; justify-content: center; }
.cs-session-dot { width: 6px; height: 6px; flex: 0 0 auto; border-radius: 50%; background: var(--color-ink-4); }
/* 状态点：运行中 / 待交互 / 已完成 / 空闲 */
.cs-session-dot.running { background: var(--color-business); }
.cs-session-dot.waiting { background: var(--color-warn); }
.cs-session-dot.done { background: var(--color-ok); }
.cs-session-dot.idle { background: var(--color-ink-4); }
.cs-session-dot.converged, .cs-session-dot.approved { background: var(--color-ok); }
.cs-session-dot.failed, .cs-session-dot.invalidated { background: var(--color-danger); }
.cs-session-copy { display: flex; min-width: 0; flex: 1; flex-direction: column; justify-content: center; gap: 2px; margin-left: 4px; padding: 2px 0; }
.cs-session-line { display: flex; min-width: 0; align-items: center; gap: 6px; }
.cs-session-copy strong { min-width: 0; flex: 1; overflow: hidden; font-size: 14px; font-weight: 500; line-height: 20px; text-overflow: ellipsis; white-space: nowrap; }
.cs-session-time { flex: none; color: var(--color-ink-3); font-size: 12px; line-height: 20px; transition: opacity 0.15s ease; }
.cs-session-row:hover .cs-session-time { opacity: 0; }
.cs-session-snippet { display: block; overflow: hidden; color: var(--color-ink-3); font-size: 11px; line-height: 16px; text-overflow: ellipsis; white-space: nowrap; }
.cs-empty-tree { padding: 10px 12px; color: var(--color-ink-3); font-size: 13px; }
.cs-row-error { flex: none; margin: 0 0 4px; padding: 6px 8px; border-radius: 8px; background: var(--color-accent-soft); color: var(--color-danger); font-size: 12px; line-height: 16px; overflow-wrap: anywhere; }

/* 行级操作：实色药丸浮于行尾（会话行/工作区行统一），垂直居中；
   实色底避免文字透过，绝对定位避免把计数/加号挤出侧栏被裁切 */
.cs-row-actions { display: none; flex: 0 0 auto; align-items: center; gap: 6px; margin-left: 6px; }
.cs-workspace-row { position: relative; min-height: 38px; margin-top: 8px; background: var(--color-surface-2, rgba(0, 0, 0, 0.055)); border-radius: 10px; }
.cs-folder { color: var(--color-business); flex: 0 0 auto; }
.cs-session-row .cs-row-actions, .cs-workspace-row .cs-row-actions {
  position: absolute; top: 50%; right: 4px; height: 30px; transform: translateY(-50%);
  align-items: center; gap: 4px; margin-left: 0; padding: 0 6px;
  background: var(--color-surface-1-solid); border: 0.5px solid var(--color-stroke-2);
  border-radius: 10px; box-shadow: 0 2px 10px var(--color-shadow);
  opacity: 0; transition: opacity 0.15s ease;
}
.cs-workspace-row .cs-row-actions { right: 38px; }
.cs-session-row:hover .cs-row-actions, .cs-workspace-row:hover .cs-row-actions,
.cs-session-row:focus-within .cs-row-actions, .cs-workspace-row:focus-within .cs-row-actions,
.cs-row-actions.is-static { display: inline-flex; }
.cs-session-row:hover .cs-row-actions, .cs-session-row:focus-within .cs-row-actions { opacity: 1; }
/* 归档行的恢复按钮常显：同时让时间让位，避免与药丸重叠 */
.cs-row-actions.is-static { opacity: 1; }
.cs-session-row:has(.cs-row-actions.is-static) .cs-session-time { opacity: 0; }
.cs-row-action, .cs-row-add { display: grid; width: 28px; height: 28px; flex: 0 0 auto; place-items: center; border: 0; border-radius: 6px; background: transparent; color: var(--color-ink-3); cursor: pointer; }
.cs-row-action:hover, .cs-row-add:hover { color: var(--color-ink-1); }
.cs-row-action svg, .cs-row-add svg { width: 14px; height: 14px; }
/* 药丸内的动作钮：28px 真实热区 + 动作分色，防止重命名/分叉/归档挤在一起误触 */
.cs-row-actions .cs-row-action { width: 28px; height: 28px; padding: 0; margin: 0; border-radius: 8px; }
.cs-row-actions .cs-row-action svg { width: 15px; height: 15px; }
.cs-row-action[data-action='fork'] { color: var(--role-explorer); }
.cs-row-action[data-action='archive'] { color: var(--role-worker); }
.cs-row-action[data-action='remove'] { color: var(--color-danger); }
.cs-row-action[data-action='rename']:hover { color: var(--color-accent-ink); background: var(--color-accent-soft); }
.cs-row-action[data-action='fork']:hover { color: var(--role-explorer); background: color-mix(in srgb, var(--role-explorer) 14%, transparent); }
.cs-row-action[data-action='archive']:hover { color: var(--role-worker); background: color-mix(in srgb, var(--role-worker) 16%, transparent); }
.cs-row-action[data-action='remove']:hover { color: var(--color-danger); background: var(--color-danger-soft); }
.cs-row-action:hover, .cs-row-add:hover { color: var(--color-accent-ink); background: var(--color-accent-soft); }
.cs-row-action svg, .cs-row-add svg { width: 16px; height: 16px; }
.cs-session-overflow { display: block; width: 100%; height: 28px; padding: 0 12px 0 44px; border: 0; border-radius: 8px; background: transparent; color: var(--color-ink-3); font-family: var(--font-sans); font-size: 12px; line-height: 28px; cursor: pointer; text-align: left; }
.cs-session-overflow:hover { background: var(--color-interactive-hover); color: var(--color-ink-1); }
.sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

/* 行操作弹层：改标题的输入框与移除确认 */
.cs-row-popover { position: fixed; z-index: 60; display: flex; flex-direction: column; gap: 8px; padding: 10px; border: 1px solid var(--color-stroke-1); border-radius: 12px; background: var(--color-surface-0); box-shadow: 0 12px 32px var(--color-shadow); }
.cs-row-popover.is-up { transform: translateY(-100%); }
.cs-row-popover-title { margin: 0; color: var(--color-ink-1); font-size: 12px; font-weight: 550; }
.cs-row-popover-text { margin: 0; color: var(--color-ink-2); font-size: 12px; line-height: 17px; }
.cs-row-popover-input { height: 30px; padding: 0 8px; border: 0.5px solid var(--color-border-l4); border-radius: 8px; background: transparent; color: var(--color-ink-1); font-family: var(--font-sans); font-size: 13px; }
.cs-row-popover-input:focus { outline: none; border-color: var(--color-accent); }
.cs-row-popover-actions { display: flex; justify-content: flex-end; gap: 8px; }
.cs-row-popover-button { height: 28px; padding: 0 10px; border: 0; border-radius: 8px; background: var(--color-surface-2); color: var(--color-ink-1); font-family: var(--font-sans); font-size: 12px; cursor: pointer; }
.cs-row-popover-button:hover { background: var(--color-interactive-hover); }
.cs-row-popover-button:disabled { cursor: default; opacity: .55; }
.cs-row-popover-confirm { background: var(--color-accent); color: var(--color-on-accent); }
.cs-row-popover-confirm.danger { background: var(--color-danger); }

/* 下段：设置行 42px，rail 态 36×36 */
.cs-settings { display: flex; width: 100%; height: 42px; align-items: center; gap: 8px; margin-top: 4px; padding: 0 10px 0 8px; border: 0; border-radius: 12px; background: transparent; color: var(--color-ink-2); font-family: var(--font-sans); font-size: 14px; line-height: 22px; cursor: pointer; text-align: left; box-sizing: border-box; }
.cs-settings:hover, .cs-settings.active { background: var(--color-interactive-hover); color: var(--color-ink-1); }
.cs-sidebar.cs-rail .cs-brand-row { justify-content: center; padding: 0; margin-bottom: 12px; }
.cs-sidebar.cs-rail .cs-new-session { width: 36px; margin: 0 0 12px; padding: 0; gap: 0; border-color: transparent; background: transparent; }
.cs-sidebar.cs-rail .cs-new-session:hover { background: var(--color-interactive-hover); }
.cs-sidebar.cs-rail .cs-side-action { width: 36px; height: 36px; justify-content: center; gap: 0; padding: 0; }
.cs-sidebar.cs-rail .cs-icon-button, .cs-sidebar.cs-rail .cs-settings { width: 36px; height: 36px; justify-content: center; gap: 0; padding: 0; border-radius: 50%; }
.cs-sidebar.cs-rail .cs-icon-button { color: var(--color-ink-1); }
.cs-sidebar.cs-rail .cs-settings { margin-top: auto; }

/* 中栏透明：粒子层与 ::before 网格/辉光叠出科技底纹，会话面板的表面由 .cs-conversation 自带 */
.cs-main { position: relative; display: flex; min-width: 0; min-height: 0; flex-direction: column; height: 100dvh; overflow: hidden; background: transparent; }
.cs-main::before { position: absolute; inset: 0; content: ''; pointer-events: none; background-image: linear-gradient(color-mix(in srgb, var(--color-stroke-1) 34%, transparent) 1px, transparent 1px), linear-gradient(90deg, color-mix(in srgb, var(--color-stroke-1) 34%, transparent) 1px, transparent 1px), radial-gradient(circle at 50% 6%, color-mix(in srgb, var(--color-accent) 11%, transparent), transparent 34%); background-size: 40px 40px, 40px 40px, auto; opacity: .58; }
.cs-main > * { position: relative; z-index: 1; }
.cs-main-conversation { height: 100dvh; min-height: 0; overflow: hidden; }
/* 项目初始化进行中：提问卡独占中间区，自身滚动 */
.cs-main-init { height: 100dvh; min-height: 0; overflow: hidden; }
.cs-main-init :deep(.cs-init) { flex: 1; min-height: 0; margin: 12px auto; overflow-y: auto; justify-content: flex-start; padding-top: 12px; padding-bottom: 24px; }
.cs-view { min-height: 0; flex: 1; overflow-y: auto; }
.cs-shell > .plugin-rail { height: 100dvh; }
.cs-dock-scrim { display: none; }
.cs-topbar { display: flex; height: 48px; align-items: center; justify-content: space-between; padding: 7px 14px; }
.cs-topbar-spacer { flex: 1; }
.cs-top-actions { display: flex; align-items: center; gap: 4px; }
.cs-top-actions .cs-icon-button { border-radius: 5px; }
/* 会话视图无顶栏时：右上角同层并列的主题/展开键簇 */
.cs-online-dot { width: 7px; height: 7px; margin-right: 7px; border-radius: 50%; background: var(--color-ok); }
.cs-online-dot.offline { background: var(--color-danger); }
/* left: -6px 视觉对齐：补偿侧栏 padding-left:6px 造成的视觉重心偏移，使首页内容与侧栏内容对齐 */
.cs-home { display: flex; min-height: 100%; padding: 0 40px; }
.cs-home-inner { margin: auto 0; width: 100%; padding: 56px 0 72px; }
.cs-welcome { margin: 0 0 22px; }
.cs-welcome-eyebrow { display: inline-flex; align-items: center; gap: 8px; color: var(--color-accent-ink); font-size: 12px; font-weight: 600; letter-spacing: 0.05em; }
.cs-welcome-dots { display: inline-flex; gap: 5px; }
.cs-welcome-dots i { width: 8px; height: 8px; border-radius: 50%; }
.cs-welcome-dots .d-explorer { background: var(--role-explorer); }
.cs-welcome-dots .d-worker { background: var(--role-worker); }
.cs-welcome-dots .d-validator { background: var(--role-validator); }
.cs-welcome-title { margin: 14px 0 0; color: var(--color-ink-1); font-size: 31px; font-weight: 700; letter-spacing: -0.01em; line-height: 1.3; }
.cs-welcome-sub { margin: 12px 0 0; max-width: 600px; color: var(--color-ink-2); font-size: 14px; line-height: 1.8; }
.cs-examples { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 14px; }
.cs-examples-label { color: var(--color-ink-3); font-size: 12px; }
.cs-example-chip { padding: 7px 14px; border: 1px solid var(--color-stroke-1); border-radius: 999px; background: var(--color-surface-1); color: var(--color-ink-2); font-size: 12.5px; cursor: pointer; transition: border-color .16s var(--ease-out), background .16s var(--ease-out), color .16s var(--ease-out), transform .16s var(--ease-out); }
.cs-example-chip:hover { border-color: color-mix(in srgb, var(--color-accent) 45%, var(--color-stroke-1)); background: var(--color-accent-soft); color: var(--color-accent-ink); transform: translateY(-1px); }
.cs-context-row { display: flex; align-items: center; gap: 5px; margin-top: 4px; }
.cs-context-pill { display: inline-flex; height: 28px; align-items: center; gap: 6px; border: 0; border-radius: 16px; background: transparent; color: var(--color-ink-2); cursor: pointer; font-size: 13px; }
.cs-context-pill { padding: 0 9px; font-weight: 500; }
.cs-context-pill:first-child { gap: 5px; }
.cs-context-pill span { color: var(--color-ink-2); }
/* 模式条：贴着输入框左上角，留 6px 空隙 */
.cs-composer-modebar { display: flex; min-width: 0; align-items: center; margin: 16px 0 6px; }
.cs-composer { margin-top: 0; overflow: hidden; border: 1px solid var(--color-stroke-2); border-radius: 16px; background: var(--color-surface-1); backdrop-filter: blur(20px) saturate(140%); -webkit-backdrop-filter: blur(20px) saturate(140%); box-shadow: 0 1px 2px var(--color-shadow), 0 16px 44px var(--color-shadow); transition: border-color .2s var(--ease-out), box-shadow .2s var(--ease-out), transform .2s var(--ease-out); }
.cs-composer:hover, .cs-composer:focus-within { border-color: color-mix(in srgb, var(--color-accent) 52%, var(--color-stroke-2)); box-shadow: 0 2px 4px var(--color-shadow), 0 20px 56px var(--color-shadow-strong), 0 0 0 3px color-mix(in srgb, var(--color-accent) 14%, transparent); transform: translateY(-1px); }
.cs-composer textarea { display: block; width: 100%; min-height: 92px; resize: none; padding: 14px 12px 8px; border: 0; outline: 0; background: transparent; color: var(--color-ink-1); font: inherit; font-size: 15px; line-height: 1.7; }
.cs-composer textarea::placeholder { color: var(--color-ink-4); }
.cs-composer-footer { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 0 8px 8px; }
.cs-goal-hint { margin: 0; padding: 0 12px 10px; color: var(--color-warn); font-size: 11px; }
.cs-composer-left, .cs-composer-right { display: flex; align-items: center; gap: 5px; min-width: 0; }
.cs-send-button { display: grid; width: 34px; height: 34px; place-items: center; border: 0; border-radius: 999px; background: var(--color-accent); color: var(--color-on-accent); cursor: pointer; font-size: 19px; line-height: 1; box-shadow: 0 2px 8px color-mix(in srgb, var(--color-accent) 38%, transparent); transition: transform .16s var(--ease-out), box-shadow .16s var(--ease-out); }
.cs-send-button:hover:not(:disabled) { transform: translateY(-1px) scale(1.04); box-shadow: 0 4px 14px color-mix(in srgb, var(--color-accent) 46%, transparent); }
.cs-send-square { width: 12px; height: 12px; border-radius: 2px; background: currentColor; }
.cs-send-button:disabled { cursor: default; opacity: .35; }
.cs-send-button svg, .cs-context-pill svg { flex: 0 0 auto; }
.cs-feedback { margin-top: 12px; color: var(--color-ok); font-size: 11px; text-align: center; }
.cs-feedback-error { color: var(--color-danger); }
.cs-current-run { margin-top: 18px; padding: 18px 20px; border: 1px solid var(--color-stroke-1); border-radius: 14px; background: var(--color-surface-1); backdrop-filter: blur(18px) saturate(135%); -webkit-backdrop-filter: blur(18px) saturate(135%); box-shadow: 0 1px 2px var(--color-shadow), 0 12px 32px var(--color-shadow); transition: border-color .2s var(--ease-out), box-shadow .2s var(--ease-out), transform .2s var(--ease-out); }
.cs-current-run:hover { border-color: var(--color-stroke-2); box-shadow: 0 2px 4px var(--color-shadow), 0 18px 44px var(--color-shadow-strong); transform: translateY(-2px); }
@supports not (background: color-mix(in srgb, red, transparent)) {
  .cs-composer, .cs-current-run { background: var(--color-surface-1); }
  .cs-composer:hover, .cs-composer:focus-within { border-color: var(--color-stroke-2); box-shadow: 0 16px 48px var(--color-shadow); }
}
.cs-run-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.cs-run-heading > div { display: flex; min-width: 0; flex-direction: column; gap: 4px; }
.cs-run-heading strong { overflow: hidden; font-size: 15px; font-weight: 650; text-overflow: ellipsis; white-space: nowrap; }
.cs-muted-label { color: var(--color-ink-3); font-size: 10px; }
.cs-run-status { display: inline-flex; flex: 0 0 auto; align-items: center; gap: 5px; padding: 2px 10px; border-radius: 999px; background: var(--role-validator-soft); color: var(--role-validator-ink); font-size: 11px; font-weight: 600; line-height: 18px; }
.cs-run-status::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.cs-run-progress { height: 4px; margin-top: 12px; overflow: hidden; border-radius: 3px; background: var(--color-surface-3); }
.cs-run-progress span { display: block; height: 100%; border-radius: inherit; background: var(--color-accent); transition: width .25s ease; }
.cs-role-strip { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin-top: 14px; }
.cs-role-item { display: flex; min-width: 0; align-items: center; gap: 8px; padding: 9px 10px; border: 1px solid var(--color-stroke-1); border-radius: 10px; background: var(--color-surface-1); transition: border-color .18s var(--ease-out), box-shadow .18s var(--ease-out); }
.cs-role-item.role-explorer { background: var(--role-explorer-soft); border-color: color-mix(in srgb, var(--role-explorer) 22%, transparent); }
.cs-role-item.role-worker { background: var(--role-worker-soft); border-color: color-mix(in srgb, var(--role-worker) 26%, transparent); }
.cs-role-item.role-validator { background: var(--role-validator-soft); border-color: color-mix(in srgb, var(--role-validator) 24%, transparent); }
.cs-role-icon { display: grid; width: 24px; height: 24px; flex: 0 0 auto; place-items: center; border-radius: 7px; color: #fff; font-size: 11px; font-weight: 700; }
.cs-role-icon.role-icon-explorer { background: var(--role-explorer); }
.cs-role-icon.role-icon-worker { background: var(--role-worker); }
.cs-role-icon.role-icon-validator { background: var(--role-validator); }
.cs-role-item > span:last-child { display: flex; min-width: 0; flex-direction: column; gap: 2px; }
.cs-role-item strong { font-size: 11px; font-weight: 600; }
.cs-role-item small { color: var(--color-ink-3); font-size: 10px; }
.cs-back-button { display: inline-flex; height: 32px; align-items: center; gap: 6px; padding: 0 12px; border: 1px solid var(--color-stroke-1); border-radius: 8px; background: var(--color-surface-1); color: var(--color-ink-2); cursor: pointer; }
.cs-list-panel, .cs-settings-panel { overflow: hidden; border: 1px solid var(--color-stroke-1); border-radius: 12px; background: var(--color-surface-1); }
.cs-list-head, .cs-setting-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 16px; border-bottom: 1px solid var(--color-stroke-1); }
.cs-list-head span { color: var(--color-ink-3); font-size: 11px; }
.cs-list-row { display: flex; width: 100%; align-items: center; gap: 10px; padding: 12px 16px; border: 0; border-bottom: 1px solid var(--color-stroke-1); background: transparent; color: var(--color-ink-1); text-align: left; }
.cs-list-row:last-child { border-bottom: 0; }
.cs-list-row:hover { background: var(--color-surface-2); }
.cs-list-row > span:last-child { display: flex; min-width: 0; flex-direction: column; gap: 3px; }
.cs-list-row strong { overflow: hidden; font-size: 12px; font-weight: 550; text-overflow: ellipsis; white-space: nowrap; }
.cs-list-row small { color: var(--color-ink-3); font-size: 10px; }
.cs-list-mark { display: block; flex: 0 0 auto; color: var(--color-accent); }
.cs-list-button { cursor: pointer; }
.cs-setting-row:last-child { border-bottom: 0; }
.cs-setting-row span { color: var(--color-ink-3); font-size: 12px; }
.cs-setting-row strong { font-size: 12px; font-weight: 550; }
.cs-setting-row strong.danger { color: var(--color-danger); }

/* 设置·插件分区：能力注册表里的真实面板行 */
.cs-plugin-copy { display: flex; min-width: 0; flex-direction: column; gap: 3px; }
.cs-list-row > .cs-plugin-copy { flex: 1; }
.cs-plugin-copy small { overflow-wrap: anywhere; }
.cs-plugin-note { color: var(--color-ink-3); font-size: 12px; }
.cs-plugin-open { height: 26px; flex: 0 0 auto; padding: 0 10px; border: 1px solid var(--color-stroke-1); border-radius: 13px; background: transparent; color: var(--color-ink-2); font-family: var(--font-sans); font-size: 11px; cursor: pointer; }
.cs-plugin-open:hover { background: var(--color-surface-2); color: var(--color-ink-1); }

/* 添加工作区：目录浏览弹层（workspace.ops.browse 一层一层下钻） */
.cs-browse-backdrop { position: fixed; z-index: 50; inset: 0; display: grid; place-items: center; background: var(--color-shadow-strong); }
.cs-browse-panel { display: flex; width: min(560px, calc(100vw - 48px)); max-height: min(520px, calc(100vh - 80px)); flex-direction: column; overflow: hidden; border: 1px solid var(--color-stroke-1); border-radius: 16px; background: var(--color-surface-0); box-shadow: 0 18px 48px var(--color-shadow); }
.cs-browse-head { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-bottom: 1px solid var(--color-stroke-1); }
.cs-browse-head strong { font-size: 13px; }
.cs-browse-cwd { min-width: 0; flex: 1; overflow: hidden; color: var(--color-ink-3); font-family: var(--font-mono); font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
.cs-browse-close { width: 26px; height: 26px; border: 0; border-radius: 50%; background: transparent; color: var(--color-ink-2); cursor: pointer; font-size: 16px; }
.cs-browse-close:hover { background: var(--color-interactive-hover); }
.cs-browse-tools { display: flex; gap: 8px; padding: 8px 12px; border-bottom: 0.5px solid var(--color-stroke-1); }
.cs-browse-location { display: flex; gap: 8px; padding: 8px 12px; border-bottom: 0.5px solid var(--color-stroke-1); }
.cs-browse-location input { min-width: 0; height: 28px; flex: 1; padding: 0 9px; border: 1px solid var(--color-stroke-2); border-radius: 8px; background: var(--color-surface-1); color: var(--color-ink-1); font-size: 12px; }
.cs-browse-roots { display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 12px 0; }
.cs-browse-root { height: 24px; padding: 0 9px; border: 1px solid var(--color-stroke-1); border-radius: 12px; background: var(--color-surface-1); color: var(--color-ink-2); font-size: 11px; cursor: pointer; }
.cs-browse-root[aria-current="location"] { border-color: var(--color-accent); color: var(--color-accent-ink); }
.cs-browse-tool { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px; border: 1px solid var(--color-stroke-2); border-radius: 8px; background: var(--color-surface-1); color: var(--color-ink-2); font-size: 12px; cursor: pointer; }
.cs-browse-tool:hover:not(:disabled) { border-color: var(--color-accent); color: var(--color-accent); }
.cs-browse-tool:disabled { opacity: .5; cursor: not-allowed; }
.cs-browse-new { display: flex; gap: 6px; padding: 8px 12px; border-bottom: 0.5px solid var(--color-stroke-1); background: var(--color-surface-2, rgba(0,0,0,0.03)); }
.cs-browse-new-input { flex: 1; min-width: 0; height: 28px; padding: 0 8px; border: 1px solid var(--color-stroke-2); border-radius: 8px; background: var(--color-surface-1); color: var(--color-ink-1); font-size: 12px; }
.cs-browse-new-confirm, .cs-browse-new-cancel { height: 28px; padding: 0 12px; border-radius: 8px; font-size: 12px; cursor: pointer; }
.cs-browse-new-confirm { border: 1px solid transparent; background: var(--color-accent); color: var(--color-on-accent); }
.cs-browse-new-confirm:disabled { opacity: .5; cursor: not-allowed; }
.cs-browse-new-cancel { border: 1px solid var(--color-stroke-2); background: var(--color-surface-1); color: var(--color-ink-2); }
.cs-browse-body { display: flex; min-height: 0; flex: 1; flex-direction: column; gap: 2px; overflow-y: auto; padding: 10px 14px; }
.cs-browse-entry { display: flex; align-items: center; gap: 8px; height: 30px; padding: 0 8px; border: 0; border-radius: 8px; background: transparent; color: var(--color-ink-1); cursor: pointer; font-family: var(--font-sans); font-size: 12.5px; text-align: left; }
.cs-browse-entry:hover { background: var(--color-interactive-hover); }
.cs-browse-empty { padding: 12px 8px; color: var(--color-ink-3); font-size: 12px; }
.cs-browse-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 14px; border-top: 1px solid var(--color-stroke-1); }
.cs-browse-foot-main { display: grid; min-width: 0; flex: 1; gap: 6px; }
.cs-browse-name { width: min(260px, 100%); height: 28px; box-sizing: border-box; padding: 0 8px; border: 1px solid var(--color-stroke-2); border-radius: 7px; background: var(--color-surface-1); color: var(--color-ink-1); font-size: 12px; }
.cs-browse-selected { min-width: 0; flex: 1; overflow: hidden; color: var(--color-ink-3); font-family: var(--font-mono); font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
.cs-browse-confirm { height: 30px; padding: 0 14px; border: 0; border-radius: 15px; background: var(--color-accent); color: var(--color-on-accent); cursor: pointer; font-family: var(--font-sans); font-size: 12px; }
.cs-browse-confirm:disabled { cursor: default; opacity: .4; }

/* 设置模态：面板 800×min(800px,100vh-48)、radius 32、导航 188、头部 54 */
.cs-settings-overlay { position: fixed; inset: 0; z-index: 40; display: flex; align-items: center; justify-content: center; }
.cs-settings-mask { position: absolute; inset: 0; background: var(--color-shadow-strong); backdrop-filter: blur(2px); }
.cs-settings-modal { position: relative; z-index: 1; display: flex; width: 800px; height: min(800px, calc(100vh - 48px)); max-width: calc(100vw - 48px); overflow: hidden; border: 1px solid var(--color-stroke-1); border-radius: 32px; background: var(--color-surface-0); box-shadow: 0 24px 64px var(--color-shadow-strong); }
.cs-settings-nav { display: flex; flex: none; width: 188px; flex-direction: column; gap: 18px; padding: 22px 12px 0; box-sizing: border-box; }
.cs-settings-nav-title { margin: 0; padding: 0 12px; font-size: 16px; font-weight: 500; line-height: 24px; }
.cs-settings-nav-list { display: flex; flex-direction: column; gap: 4px; }
.cs-settings-nav-cell { display: flex; align-items: center; gap: 8px; height: 40px; padding: 9px 16px 9px 12px; border: 0; border-radius: 12px; background: transparent; color: var(--color-ink-1); font-family: var(--font-sans); font-size: 14px; line-height: 22px; cursor: pointer; text-align: left; box-sizing: border-box; }
.cs-settings-nav-cell:hover { background: var(--color-interactive-hover); }
.cs-settings-nav-cell.active { background: var(--color-interactive-active); font-weight: 500; }
.cs-settings-content { display: flex; flex: 1; min-width: 0; flex-direction: column; }
.cs-settings-header { display: flex; flex: none; height: 54px; align-items: flex-start; justify-content: flex-end; padding: 20px 14px 8px 10px; box-sizing: border-box; }
.cs-settings-close { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 28px; background: transparent; color: var(--color-ink-1); cursor: pointer; }
.cs-settings-close:hover { background: var(--color-interactive-hover); }
.cs-settings-options { flex: 1; min-height: 0; overflow-y: auto; padding: 0 24px 24px; }
.cs-theme-row { display: flex; align-items: center; gap: 8px; }
.cs-theme-choice { height: 32px; padding: 0 12px; border: 1px solid var(--color-stroke-1); border-radius: 16px; background: transparent; color: var(--color-ink-2); font-family: var(--font-sans); font-size: 13px; cursor: pointer; }
.cs-theme-choice:hover { background: var(--color-interactive-hover); color: var(--color-ink-1); }
.cs-theme-choice.active { border-color: var(--color-accent); background: var(--color-accent-soft); color: var(--color-ink-1); font-weight: 500; }

/* 设置·供应商：OpenCode 式表单（输入框 / 下拉 / 模型列表行） */
.cs-provider-block { display: flex; flex-direction: column; min-width: 0; }
.cs-provider { font-family: var(--font-sans); }
.cs-provider:disabled { cursor: wait; opacity: .55; }
.cs-provider.active { background: var(--color-interactive-active); }
.cs-provider-state { flex: 0 0 auto; color: var(--color-ink-3); font-size: 11px; }
.cs-provider-panel {
  display: grid;
  gap: 12px;
  margin: 0 0 10px;
  padding: 12px 12px 14px;
  border: 1px solid var(--color-stroke-1);
  border-top: 0;
  border-radius: 0 0 12px 12px;
  background: var(--color-surface-2);
}
.cs-form-field { display: grid; gap: 6px; min-width: 0; }
.cs-form-label-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.cs-form-label { color: var(--color-ink-3); font-size: 12px; }
.cs-form-hint { color: var(--color-ink-4); font-family: var(--font-mono); font-size: 11px; }
.cs-form-control { display: flex; min-width: 0; align-items: center; gap: 8px; }
.cs-form-input,
.cs-form-select {
  min-width: 0;
  flex: 1;
  height: 34px;
  padding: 0 10px;
  border: 1px solid var(--color-stroke-1);
  border-radius: 8px;
  background: var(--color-surface-1);
  color: var(--color-ink-1);
  font-family: var(--font-mono);
  font-size: 12px;
  outline: none;
}
.cs-form-select { font-family: var(--font-sans); appearance: auto; }
.cs-form-input:focus,
.cs-form-select:focus { border-color: var(--color-accent); }
.cs-form-input:disabled,
.cs-form-select:disabled { opacity: .6; cursor: wait; }
.cs-icon-choice {
  height: 32px;
  padding: 0 8px;
  border: 1px solid var(--color-stroke-1);
  border-radius: 8px;
  background: var(--color-surface-1);
  color: var(--color-ink-2);
  font-size: 11px;
  cursor: pointer;
}
.cs-model-list {
  display: grid;
  gap: 6px;
  max-height: 280px;
  overflow-y: auto;
  padding: 2px;
}
.cs-model-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 8px;
  min-height: 36px;
  padding: 0 10px;
  border: 1px solid var(--color-stroke-1);
  border-radius: 8px;
  background: var(--color-surface-1);
  color: var(--color-ink-1);
  text-align: left;
  cursor: pointer;
}
.cs-model-row:hover { border-color: var(--color-accent); }
.cs-model-row.active { border-color: var(--color-accent); background: color-mix(in srgb, var(--color-accent) 8%, var(--color-surface-1)); }
.cs-model-row:disabled { cursor: wait; opacity: .6; }
.cs-model-name {
  min-width: 0;
  overflow: hidden;
  font-family: var(--font-mono);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cs-model-badges { display: flex; gap: 4px; }
.cs-model-badge {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--color-surface-2);
  color: var(--color-ink-3);
  font-size: 10px;
  white-space: nowrap;
}
.cs-model-switch {
  position: relative;
  width: 28px;
  height: 16px;
  border-radius: 999px;
  background: var(--color-stroke-2);
}
.cs-model-switch::after {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: #fff;
  content: '';
  transition: transform .15s ease;
}
.cs-model-switch.on { background: var(--color-accent); }
.cs-model-switch.on::after { transform: translateX(12px); }
.cs-form-meta {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px 10px;
  padding: 8px 10px;
  border: 1px dashed var(--color-stroke-1);
  border-radius: 8px;
  background: var(--color-surface-1);
}
.cs-form-meta > div { display: flex; min-width: 0; align-items: baseline; justify-content: space-between; gap: 8px; font-size: 11px; }
.cs-form-meta span { color: var(--color-ink-4); }
.cs-form-meta strong { min-width: 0; overflow: hidden; color: var(--color-ink-1); font-family: var(--font-mono); font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
.cs-form-details { border: 1px solid var(--color-stroke-1); border-radius: 8px; background: var(--color-surface-1); padding: 8px 10px; }
.cs-form-details summary { cursor: pointer; color: var(--color-ink-2); font-size: 12px; }
.cs-form-details .cs-form-meta { margin-top: 8px; border: 0; background: transparent; padding: 0; }
.cs-choice-row { display: flex; flex: 1; flex-wrap: wrap; align-items: center; gap: 8px; }
.cs-provider-url { font-family: var(--font-mono); font-size: 11px; word-break: break-all; }
.cs-key-row { display: flex; flex: 1; min-width: 0; align-items: center; gap: 8px; }
.cs-key-input { min-width: 0; flex: 1; height: 30px; padding: 0 10px; border: 1px solid var(--color-stroke-1); border-radius: 8px; background: var(--color-surface-1); color: var(--color-ink-1); font-family: var(--font-mono); font-size: 12px; outline: none; }

/* 1024 断点：侧栏退出栅格；展开态是浮层，折叠态只留图标展开键 */
@media (max-width: 1023px) {
  /* 窄屏：右栏折叠时不占 dock 宽度；展开键在右上角与主题键并列 */
  .cs-shell,
  .cs-shell.cs-sidebar-collapsed,
  .cs-shell.cs-dock-collapsed,
  .cs-shell.cs-sidebar-collapsed.cs-dock-collapsed { grid-template-columns: minmax(0, 1fr); }
  .cs-shell:not(.cs-dock-collapsed) { grid-template-columns: minmax(0, 1fr) minmax(0, min(var(--cs-dock-width, 320px), 320px)); }
  .cs-sidebar.cs-overlay { position: fixed; z-index: 20; top: 0; bottom: 0; left: 0; width: min(280px, 86vw); height: auto; box-shadow: 8px 0 24px var(--color-shadow-strong); }
  .cs-sidebar-resize, .cs-dock-resize { display: none; }
  .cs-expand-floating { position: fixed; top: 12px; left: 12px; z-index: 20; width: 36px; height: 36px; padding: 0; gap: 0; border: 1px solid var(--color-stroke-1); background: var(--color-surface-1); box-shadow: 0 4px 12px var(--color-shadow); }
  .cs-main { width: 100%; min-width: 0; min-height: 100dvh; }
  .cs-view { width: 100%; min-width: 0; }
  .cs-home { left: 0; width: min(708px, calc(100% - 32px)); margin: 88px auto 24px; }
  .cs-hero { justify-content: center; }
  .cs-hero h1 { font-size: 22px; letter-spacing: normal; white-space: normal; text-align: center; }
  .cs-context-row { margin-top: 20px; justify-content: center; flex-wrap: wrap; }
  .cs-work-modes { max-width: 100%; }
  /* 手机端：composer 圆钮沉底，不浮在消息与附件层之上 */
  .composer-controls,
  .composer-controls .cs-composer-icon,
  .composer-controls :deep(.cs-menu-trigger),
  .cs-conversation-left,
  .cs-composer-left { position: relative; z-index: 0; }
  .cs-conversation-footer .cs-conversation-composer,
  .cs-composer { position: relative; z-index: 1; }
}
@media (max-width: 720px) {
  /* 移动端右栏改为浮层，避免把会话主栏压缩到不可用的窄列。 */
  .cs-shell:not(.cs-dock-collapsed) { grid-template-columns: minmax(0, 1fr); }
  .cs-shell:not(.cs-dock-collapsed) > .plugin-rail { position: fixed; z-index: 30; top: 0; right: 0; width: min(320px, calc(100vw - 54px)); height: 100dvh; box-shadow: -12px 0 32px var(--color-shadow-strong); }
  .cs-shell.cs-dock-collapsed > .plugin-rail { position: fixed; z-index: 30; top: 0; right: 0; height: 100dvh; }
  .cs-dock-scrim { position: fixed; inset: 0; z-index: 29; display: block; border: 0; background: var(--color-shadow-strong); cursor: pointer; }
  .cs-hero h1 { font-size: 24px; }
  .cs-composer-left { flex:none; }
  .cs-composer-right { justify-content:flex-end; }
  .cs-role-strip { grid-template-columns: 1fr; }
  .cs-conversation-header { padding: 8px 12px 0; }
  .cs-conversation-composer-row { flex-direction: column; align-items: stretch; }
  .cs-conversation-left, .cs-conversation-right { justify-content: center; }
  .cs-conversation-right { margin-top: 4px; }
}
.view-options { padding:8px; font-size:13px; }
.view-options strong { display:block; padding:0 2px 4px; font-size:14px; }
.view-options button,.workspace-add { color:inherit; border:0; background:none; cursor:pointer; border-radius:8px; min-height:34px; }
.view-options button:hover { background:var(--color-interactive-hover); }
.view-pair,.view-tree { display:grid; grid-template-columns:1fr 1fr; margin-top:7px; text-align:center; color:var(--color-ink-2); }
.view-pair { background:var(--color-surface-0); border:1px solid var(--color-stroke-1); padding:3px; border-radius:11px; }
.view-pair [aria-pressed=true],.workspace-add { background:var(--color-accent-soft); color:var(--color-accent-ink); }
.view-display { padding-top:7px; margin-top:8px; border-top:1px solid var(--color-stroke-1); }
.view-display button { display:flex; align-items:center; justify-content:space-between; padding:0 5px; width:100%; }
.view-display i { width:28px; padding:3px; background:var(--color-stroke-2); border-radius:16px; }
.view-display i::before { content:""; display:block; width:12px; height:12px; border-radius:50%; background:var(--color-ink-3); transition:transform .15s; }
.view-display [aria-checked=true] i { background:var(--color-accent); }
.view-display [aria-checked=true] i::before { transform:translateX(10px); background:var(--color-on-accent); }
.workspace-empty { padding:4px 10px 10px; font-size:12px; color:var(--color-ink-3); }
.workspace-add { display:flex; gap:8px; align-items:center; justify-content:center; font-size:13px; }
.workspace-add:hover { box-shadow:inset 0 0 0 1px var(--color-accent-line); }
.cs-sidebar-shade { position:fixed; inset:0; z-index:19; background:var(--color-shadow-strong); border:0; }
.cs-settings-modal { width:min(890px,calc(100vw - 40px)); height:min(790px,calc(100dvh - 40px)); border-radius:22px; background:var(--color-surface-1-solid); }
.cs-settings-nav { border-right:1px solid var(--color-stroke-1); background:var(--color-surface-0); overflow-y:auto; }
.cs-settings-nav-cell.active { color:var(--color-accent-ink); background:var(--color-accent-soft); }
.cs-settings-content { min-height:0; }
.cs-settings-header { align-items:center; justify-content:space-between; padding:0 18px 0 24px; height:64px; }
.cs-settings-header strong { font-size:17px; font-weight:600; }
.cs-settings-close { width:32px; height:32px; color:var(--color-ink-2); }
.cs-settings-options { min-width:0; overscroll-behavior:contain; scroll-padding:6px 0 20px; scrollbar-gutter:stable; }
.cs-settings-options .cs-settings-panel:has(.pcp-root) { border:0; background:transparent; overflow:visible; }
.cs-settings-panel { min-width:0; overflow-wrap:anywhere; }
.cs-settings-panel .cs-setting-row { flex-wrap:wrap; }
.cs-setting-row>strong { min-width:0; }
.cs-theme-row { flex-wrap:wrap; }
@media(max-width:760px) {
  .cs-settings-modal { flex-direction:column; width:calc(100vw - 20px); max-width:none; height:calc(100dvh - 24px); border-radius:17px; }
  .cs-settings-nav { width:100%; padding:12px; gap:10px; border:0; border-bottom:1px solid var(--color-stroke-1); }
  .cs-settings-nav-title { padding:2px 4px; }
  .cs-settings-nav-list { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:3px; }
  .cs-settings-nav-cell { height:35px; font-size:13px; border-radius:9px; justify-content:center; gap:5px; padding:0; }
  .cs-settings-header { position:absolute; right:12px; top:10px; height:auto; padding:0; }
  .cs-settings-header strong { display:none; }
  .cs-settings-options { padding:14px 12px 20px; scroll-padding-top:12px; scrollbar-gutter:auto; }
  .cs-settings-panel .cs-setting-row { padding:12px; gap:8px; }
  .cs-setting-row > .cs-choice-row { flex-basis:100%; }
  .cs-theme-choice { padding-inline:9px; }
}
@media(max-width:380px) {
  .cs-settings-nav-cell svg { display:none; }
}
</style>
