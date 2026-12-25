<script setup lang="ts">
/**
 * 会话视图：消息来自真实会话 RPC，按工作台会话规范呈现。
 *
 * - 思考行是独立的顶层行，不再塞进助手回答的折叠区；
 * - 工具行按 DSH 几何呈现：16px 图标 + 6px + 13px/24px 标题 + 8px + 状态点 + 8px + 13px/24px 摘要；
 * - 带 source 的消息单独成上下文注入行：16px 图标 + 6px + 13px/24px 名称 + 8px + 13px/24px 摘要；
 * - 内容宽度只有一条轴（--chat-w），转录、运行卡片与 composer 对齐同一条轴；
 * - 自动跟随只在读者已贴底时生效，否则显示回到底部按钮。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useWorkspace, type ChatMsg } from '../../stores/workspace'
import { useLlm } from '../../stores/llm'
import { useWorkbench } from '../../stores/workbench'

import { APP_ICONS, ICON_SIZE, ICON_STROKE_WIDTH } from '../../lib/icons'
import { parseMarkdown, type MarkdownBlock } from '../../lib/markdown'
import MarkdownFlowchart from './MarkdownFlowchart.vue'
import { sanitizeInternalText } from '../../lib/sanitize'
import LlmControls from './LlmControls.vue'
import ComposerControls from './ComposerControls.vue'
import ComposerAttachments from './ComposerAttachments.vue'
import ConversationStats from './ConversationStats.vue'
import ComposerModeBar from './ComposerModeBar.vue'
import ProjectInitPanel from '../ProjectInitPanel.vue'
import { useTeamCluster } from '../../stores/team-cluster'
import PlanReviewCard from './PlanReviewCard.vue'
import RunControlBar from './RunControlBar.vue'
import ClusterWorkspace from '../cluster/ClusterWorkspace.vue'
import SessionCanvas from '../workbench/SessionCanvas.vue'
import ResultsPanel from '../workbench/ResultsPanel.vue'
import MemorySystem from '../memory/MemorySystem.vue'
import { rpc } from '../../lib/rpc'

const props = defineProps<{ initActive?: boolean; init: Record<string, unknown> | null; initBusy?: boolean; initError?: string }>()
const emit = defineEmits<{ (event: 'confirm'): void; (event: 'draft'): void; (event: 'exit'): void; (event: 'new-session'): void }>()

const ws = useWorkspace()


const cluster = useTeamCluster()
const llm = useLlm()
const wb = useWorkbench()
/** 会话所属团队的真实子代理数量；没有成员时不显示。 */
const subagentCount = computed(() => {
  const counts = cluster.snapshot?.counts
  return counts && counts.subagents > 0 ? counts.subagents : 0
})
const draft = computed({ get: () => ws.draftText, set: value => { ws.draftText = value } })
const input = ref<HTMLTextAreaElement>()
const placeholder = computed(() => {
  if (ws.typing) return '继续输入，发送后排入下一轮'
  if (props.initActive && props.init?.phase === 'awaiting_approval') return '输入修改意见，或在上方确认项目纲领'
  if (props.initActive && props.init?.pending) return '直接回答上方问题，或选择卡片中的选项'
  return '继续对话，Shift + Enter 换行'
})
const activeTab = ref<'对话' | '轨迹' | '实验结果' | '上下文' | '集群协同' | '会话画布' | '记忆系统'>('对话')
defineExpose({ showTab: (key: '实验结果' | '会话画布' | '集群协同' | '对话') => { activeTab.value = key } })
watch(() => ws.sessionId, () => { activeTab.value = '对话' })
/** 非对话标签承载画布与看板，需要整幅宽度，不再受聊天可读轴约束。 */
const wideTab = computed(() => activeTab.value !== '对话')
/** 看板类标签占满可用高度：面板自带的内部滚动需要父级给出确定高度。 */
const fillTab = computed(() => ['集群协同', '会话画布', '记忆系统'].includes(activeTab.value))
const listEl = ref<HTMLElement | null>(null)
const columnEl = ref<HTMLElement | null>(null)
const pinned = ref(true)
const question = ref<HTMLElement>()
const pendingQuestion = computed(() => (props.init?.pending as { question?:string } | undefined)?.question)
const copiedId = ref<string | null>(null)

/** 工具行状态；Runtime 未报告状态时按已结束呈现。 */
type FlowState = 'running' | 'ok' | 'error' | 'stopped'

/** 一行渲染项：所有行共用同一形状，模板只按 kind 分流。 */
interface RenderRow {
  key: string
  children?: RenderRow[]
  kind: 'user' | 'reasoning' | 'assistant' | 'tool' | 'product' | 'status' | 'context' | 'process'
  message: ChatMsg
  /** 连续 assistant/工具组的时间戳只在组首显示。 */
  showTime?: boolean
  /** 该行是本轮流式输出的尾部。 */
  running: boolean
  state: FlowState
}

/** 轨迹记录（对标 DSH Trajectory 表，数据来自 CordiSwarm 会话消息与 run 事件）。 */
type TrajKind = 'user' | 'assistant' | 'reasoning' | 'tool' | 'product' | 'status' | 'context' | 'run'

interface TrajRow {
  id: string
  seq: number | null
  kind: TrajKind
  title: string
  summary: string
  detail: string
  time: string
  state: FlowState
  turn: number
}

const trajFilter = ref('')
const trajOpenId = ref<string | null>(null)
const ctxOpenIds = ref<Record<string, boolean>>({})
const contextBudget = ref<{ usedTokens: number; windowTokens: number; windowSource: string; percent: number; estimated: boolean; sections: Array<{ label: string; tokens: number; count: number }> } | null>(null)
const contextMemory = ref<{ enabled: boolean; automatic: boolean; entries: Array<{ id: string; text: string; source: string }> } | null>(null)
let contextLoadGeneration = 0
const contextSections = computed(() => contextBudget.value?.sections ?? [])
const contextAttachments = computed(() => ws.pendingAttachments ?? [])
const contextArtifacts = computed(() => ws.sessionArtifacts ?? [])
const contextMemoryEntries = computed(() => contextMemory.value?.entries ?? [])
const contextMemoryState = computed(() => {
  if (!contextMemory.value) return '未读取'
  if (!contextMemory.value.enabled) return '已关闭'
  return contextMemory.value.automatic ? '已启用 · 自动学习' : '已启用 · 手动维护'
})
const thinkingEffortLabels: Record<string, string> = {
  off: '关闭', minimal: '炼气（低）', low: '炼气（低）', medium: '筑基（中）', high: '金丹（高）', xhigh: '元婴（极高）', max: '元婴（极高）',
}

const messages = computed(() => ws.messages)

/** 工具行状态取运行时报告的字段；缺失视为已结束，不推断失败。 */
function flowState(message: ChatMsg): FlowState {
  const value = (message as { state?: unknown }).state
  return value === 'running' || value === 'error' || value === 'stopped' ? value : 'ok'
}

/** 消息流展开为顶层行：思考、正文与流程行各自成行。 */
const rows = computed<RenderRow[]>(() => {
  const source = messages.value
  const lastIndex = source.length - 1
  const out: RenderRow[] = []
  let groupFirst = true
  source.forEach((message, index) => {
    if (message.type === 'user') {
      out.push({ key: message.id, kind: 'user', message, running: false, state: 'ok' })
      groupFirst = true
      return
    }
    // 连续的 assistant/工具/状态行归为一组：时间戳只在组首显示一次
    const isGroupHead = groupFirst
    groupFirst = false
    if (message.type === 'context') {
      out.push({ key: message.id, kind: 'context', message, running: false, state: 'ok' })
      return
    }
    if (message.type === 'agent') {
      if (index === lastIndex && props.initActive && pendingQuestion.value && message.text === pendingQuestion.value && !ws.typing) return
      const running = ws.typing && index === lastIndex && !message.text
      if (message.reasoning && ws.viewOptions.showReasoning) {
        out.push({ key: message.id + ':reasoning', kind: 'reasoning', message, running, state: 'ok', showTime: isGroupHead })
      }
      if (message.text) {
        out.push({ key: message.id + ':text', kind: 'assistant', message, running: false, state: 'ok', showTime: isGroupHead })
      }
      return
    }
    if (!ws.viewOptions.showFlow) return
    out.push({ key: message.id, kind: message.type, message, running: false, state: flowState(message) })
  })
  return out
})

const displayRows = computed<RenderRow[]>(() => {
  const result: RenderRow[] = []
  let group: RenderRow[] = []
  const flush = () => {
    if (!group.length) return
    const lastAssistant = group.reduce((last, row, i) => row.kind === 'assistant' ? i : last, -1)
    const finalIndex = lastAssistant >= 0 && !group.slice(lastAssistant + 1).some(row => row.kind === 'tool') ? lastAssistant : -1
    const alert = group.slice().reverse().find(row => row.kind === 'status' && /失败|未接入|已停止|不可用|被拒绝|达到你设置的上限/.test(row.message.text))
    const process = group.filter((row, i) => i !== finalIndex && row !== alert)
    if (process.length) result.push({ ...process[0]!, key: process[0]!.key + ':process', kind: 'process', children: process, running: ws.typing && group.includes(rows.value.at(-1)!) })
    if (finalIndex >= 0) result.push(group[finalIndex]!)
    if (alert) result.push(alert)
    group = []
  }
  for (const row of rows.value) { if (row.kind === 'user') { flush(); result.push(row) } else group.push(row) }
  flush()
  return result
})

/** 纯文本行：去掉标记后取第一行作为摘要。 */
function summarize(text: string, max = 96): string {
  const flat = text.replace(/\s+/g, ' ').replace(/[*\x60#>]/g, '').trim()
  return flat.length > max ? flat.slice(0, max) + '…' : flat
}

function firstLine(text: string): string {
  const newline = text.indexOf('\n')
  return (newline === -1 ? text : text.slice(0, newline)).replaceAll('**', '')
}

/** 标题层级映射到真实标签，h4 以上不再降级。 */
function headingTag(level: number): string {
  return 'h' + Math.min(Math.max(level, 1), 6)
}

/** 解析结果按消息缓存：流式刷新整表重渲染时只重解析变化的那条。 */
const markdownCache = new Map<string, { text: string; blocks: MarkdownBlock[] }>()

function blocks(message: ChatMsg): MarkdownBlock[] {
  const cached = markdownCache.get(message.id)
  if (cached && cached.text === message.text) return cached.blocks
  const parsed = parseMarkdown(message.text)
  if (markdownCache.size > 512) markdownCache.clear()
  markdownCache.set(message.id, { text: message.text, blocks: parsed })
  return parsed
}

/** 当前会话的 agent 预设名；未创建会话时显示已选预设。 */
const presetName = computed(() => {
  const id = ws.sessionPresetId ?? ws.selectedPresetId
  return ws.agentPresets.find((preset) => preset.id === id)?.name ?? ''
})

/** 本轮开始时间：typing 翻起时锚定，用于运行状态行的耗时。 */
const turnStartedAt = ref<number | null>(null)
const clockNow = ref(Date.now())
let clockTimer: number | null = null

function syncClock(): void {
  if (ws.typing && turnStartedAt.value === null) turnStartedAt.value = Date.now()
  if (!ws.typing) turnStartedAt.value = null
  if (ws.typing && clockTimer === null) {
    clockTimer = window.setInterval(() => { clockNow.value = Date.now() }, 1000)
  } else if (!ws.typing && clockTimer !== null) {
    window.clearInterval(clockTimer)
    clockTimer = null
  }
}

const elapsedMs = computed(() => (ws.typing && turnStartedAt.value !== null ? Math.max(0, clockNow.value - turnStartedAt.value) : 0))
/** 短回合只显示文案，跑满 15 秒才追加耗时。 */
const showElapsed = computed(() => elapsedMs.value >= 15_000)
const elapsedLabel = computed(() => {
  const seconds = Math.round(elapsedMs.value / 1000)
  return seconds < 60 ? seconds + '秒' : Math.floor(seconds / 60) + '分' + (seconds % 60) + '秒'
})

/** 轨迹记录投影：会话消息 + 运行事件，按 sequence/时间保序。 */
const trajectoryRows = computed<TrajRow[]>(() => {
  const out: TrajRow[] = []
  let turn = 0
  for (const message of ws.messages) {
    if (message.type === 'user') turn += 1
    const base = {
      id: message.id,
      seq: message.sequence ?? null,
      time: message.time,
      state: flowState(message),
      turn,
    }
    if (message.type === 'user') {
      out.push({ ...base, kind: 'user', title: '用户输入', summary: summarize(message.text, 80), detail: message.text })
      continue
    }
    if (message.type === 'context') {
      out.push({
        ...base,
        kind: 'context',
        title: message.source?.name || '上下文注入',
        summary: message.source?.summary || message.source?.form || summarize(message.text, 60),
        detail: [message.source?.kind, message.source?.form, message.text].filter(Boolean).join('\n'),
      })
      continue
    }
    if (message.type === 'agent') {
      if (message.reasoning) {
        out.push({ ...base, id: message.id + ':r', kind: 'reasoning', title: '思考', summary: firstLine(message.reasoning), detail: message.reasoning })
      }
      if (message.text) {
        out.push({ ...base, id: message.id + ':a', kind: 'assistant', title: '助手回复', summary: firstLine(message.text), detail: message.text })
      }
      continue
    }
    if (message.type === 'tool') {
      out.push({
        ...base,
        kind: 'tool',
        title: message.method || 'tool',
        summary: summarize(message.params ?? '', 72),
        detail: message.params ?? '',
      })
      continue
    }
    if (message.type === 'product') {
      out.push({
        ...base,
        kind: 'product',
        title: '运行产物',
        summary: message.file || summarize(message.text, 72),
        detail: message.text || message.file || '',
      })
      continue
    }
    out.push({ ...base, kind: 'status', title: '状态', summary: summarize(message.text, 80), detail: message.text })
  }
  const RUN_EVENT_LABEL: Record<string, string> = {
    'run.status': '运行状态',
    'run.stage': '运行阶段',
    'run.error': '运行异常',
    artifact: '产物登记',
  }
  const RUN_STATE_LABEL: Record<string, string> = {
    running: '运行中', queued: '排队中', paused: '已暂停', blocked: '已阻塞',
    completed: '已完成', failed: '失败', stopped: '已停止', recovering: '恢复中',
  }
  for (const event of ws.runEvents) {
    const payload = (event.payload ?? {}) as Record<string, unknown>
    const typeLabel = RUN_EVENT_LABEL[event.type] ?? event.type
    const stateText = typeof payload.status === 'string' ? (RUN_STATE_LABEL[payload.status] ?? '') : ''
    const stageText = typeof payload.stage === 'string' ? `阶段 ${payload.stage}` : ''
    // 运行事件只呈现可读摘要；对象负载不外显
    const text = [typeLabel, stateText, stageText].filter(Boolean).join(' · ') || typeLabel
    out.push({
      id: `run-${event.sequence}`,
      seq: event.sequence,
      kind: 'run',
      title: typeLabel,
      summary: summarize(sanitizeInternalText(text), 80),
      detail: sanitizeInternalText(text),
      time: event.createdAt ? new Date(event.createdAt).toLocaleTimeString('zh-CN', { hour12: false }) : '',
      state: /error|fail/i.test(event.type) ? 'error' : 'ok',
      turn,
    })
  }
  return out
})

const trajectoryFiltered = computed(() => {
  const q = trajFilter.value.trim().toLowerCase()
  if (!q) return trajectoryRows.value
  return trajectoryRows.value.filter((row) =>
    [row.title, row.summary, row.detail, row.kind, row.seq == null ? '' : String(row.seq)]
      .join(' ')
      .toLowerCase()
      .includes(q),
  )
})

const trajectoryOpen = computed(() => trajectoryFiltered.value.find((row) => row.id === trajOpenId.value) ?? null)

const trajStats = computed(() => {
  const rows = trajectoryRows.value
  return {
    total: rows.length,
    tools: rows.filter((r) => r.kind === 'tool').length,
    products: rows.filter((r) => r.kind === 'product').length,
    runs: rows.filter((r) => r.kind === 'run').length,
    turns: ws.sessionStats?.turns ?? rows.filter((r) => r.kind === 'user').length,
  }
})

/** 轨迹时间线占比：按类型统计可见记录。 */
const trajTimeline = computed(() => {
  const map = new Map<TrajKind, number>()
  for (const row of trajectoryFiltered.value) map.set(row.kind, (map.get(row.kind) ?? 0) + 1)
  return [...map.entries()].map(([kind, count]) => ({ kind, count, pct: trajectoryFiltered.value.length ? (count / trajectoryFiltered.value.length) * 100 : 0 }))
})

const KIND_LABEL: Record<TrajKind, string> = {
  user: '用户',
  assistant: '助手',
  reasoning: '思考',
  tool: '工具',
  product: '产物',
  status: '状态',
  context: '上下文',
  run: '运行',
}

const KIND_CLASS: Record<TrajKind, string> = {
  user: 'is-user',
  assistant: 'is-assistant',
  reasoning: 'is-reasoning',
  tool: 'is-tool',
  product: 'is-product',
  status: 'is-status',
  context: 'is-context',
  run: 'is-run',
}

function statusCategory(text: string): string {
  if (/权限|沙箱|审批|read-only|workspace-write|full-access/i.test(text)) return '权限'
  if (/预设|preset|访问模式/i.test(text)) return '预设'
  if (/模型调用|fetch|LLM|供应商/i.test(text)) return '模型'
  if (/工具循环|上限|tool/i.test(text)) return '工具'
  return '状态'
}

/** 上下文页：对标 DSH 的思考折叠 + 状态清单 + 真实运行上下文。 */
const contextView = computed(() => {
  const reasoning = ws.messages
    .filter((m) => m.reasoning)
    .map((m) => ({ id: m.id, time: m.time, summary: firstLine(m.reasoning ?? ''), body: m.reasoning ?? '' }))
  const injections = ws.messages
    .filter((m) => m.type === 'context' && m.source)
    .map((m) => ({
      id: m.id,
      time: m.time,
      kind: m.source!.kind,
      name: m.source!.name,
      form: m.source!.form ?? '',
      summary: m.source!.summary ?? m.text,
      text: m.text,
    }))
  const statuses = ws.messages
    .filter((m) => m.type === 'status')
    .map((m) => ({ id: m.id, time: m.time, category: statusCategory(m.text), text: m.text }))
  return { reasoning, injections, statuses }
})

const contextRuntime = computed(() => {
  const status = llm.status
  const stats = ws.sessionStats
  return {
    provider: status?.providerName || '—',
    model: status?.model || '—',
    protocol: status?.protocol || '—',
    thinking: thinkingEffortLabels[status?.thinkingEffort || 'off'] || status?.thinkingEffort || '关闭',
    baseUrl: status?.baseUrl || '—',
    access: ws.sessionAccessMode || ws.selectedAccessMode,
    preset: presetName.value || '—',
    team: wb.currentTeam?.goal || cluster.snapshot?.goal || '—',
    turns: stats?.turns ?? 0,
    steps: stats?.steps ?? 0,
    promptTokens: stats?.promptTokens ?? 0,
    completionTokens: stats?.completionTokens ?? 0,
    knowledge: wb.kbStats.entryCount,
    usedTokens: contextBudget.value?.usedTokens ?? 0,
    windowTokens: contextBudget.value?.windowTokens ?? 0,
    contextPercent: contextBudget.value?.percent ?? 0,
  }
})

async function loadContextDetails(): Promise<void> {
  const sessionId = ws.sessionId
  const generation = ++contextLoadGeneration
  if (!sessionId) {
    contextBudget.value = null
    return
  }
  const [budgetReply, memoryReply] = await Promise.all([
    rpc.call('context.budget.snapshot', { sessionId }),
    rpc.call('user.memory.get'),
  ])
  if (generation !== contextLoadGeneration || ws.sessionId !== sessionId) return
  if (budgetReply.ok) {
    const raw = budgetReply.result as { budget?: { usedTokens?: number; windowTokens?: number; windowSource?: string; percent?: number; estimated?: boolean }; sections?: Array<{ key?: string; label?: string; tokens?: number; count?: number }> }
    contextBudget.value = {
      usedTokens: raw.budget?.usedTokens ?? 0,
      windowTokens: raw.budget?.windowTokens ?? 0,
      windowSource: raw.budget?.windowSource ?? '未提供',
      percent: raw.budget?.percent ?? 0,
      estimated: raw.budget?.estimated === true,
      sections: (raw.sections ?? []).map((item) => ({ label: item.label ?? item.key ?? '未命名', tokens: item.tokens ?? 0, count: item.count ?? 0 })),
    }
  } else contextBudget.value = null
  if (memoryReply.ok) contextMemory.value = memoryReply.result as typeof contextMemory.value
}

/** 运行中且草稿为空时发送键变停止键（与参考实现一致）。 */
/** 发送按钮三态：空闲=发送；轮次进行中+有草稿=排队发送；轮次进行中+空草稿=中断。 */
const stopMode = computed(() => ws.typing && draft.value.trim() === '')
const queueMode = computed(() => ws.typing && draft.value.trim() !== '')
/** 立即交给运行时的会话队列，等待回执期间切换会话也不会改投。 */
function send() {
  const value = draft.value.trim()
  if (!value) return
  draft.value = ''
  activeTab.value = '对话'
  input.value?.focus()
  void ws.sendMessage(value)
}

function openCodeFromCanvas(newResearch = false): void {
  if (newResearch) {
    ws.startNewSession()
    ws.setWorkMode('research')
  }
  activeTab.value = '对话'
}

function autoGrow() {
  const target = input.value
  if (!target) return
  target.style.height = 'auto'
  if (target.value) target.style.height = Math.min(target.scrollHeight, 200) + 'px'
}
watch(draft, autoGrow, {flush:'post'})

function onKey(event: KeyboardEvent) {
  // 输入法组合中的 Enter 属于候选确认，不发送消息
  if (event.isComposing) return
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    send()
  }
}

/** 贴底判定：距底部 24px 内视为跟随中。 */
function onScroll() {
  const el = listEl.value
  if (!el) return
  pinned.value = el.scrollHeight - el.scrollTop - el.clientHeight <= 24
}

/** 瞬时到底：不做平滑滚动。 */
function toBottom() {
  if (activeTab.value !== '对话' && activeTab.value !== '轨迹') return
  const el = listEl.value
  if (!el) return
  el.scrollTop = el.scrollHeight
  pinned.value = true
}

// 长提问卡从题干开始阅读，避免自动贴底只露出最后几项。
function followLatest() {
  const card = question.value
  const list = listEl.value
  if (card && list && pendingQuestion.value && !ws.typing && card.offsetHeight > list.clientHeight - 30) {
    pinned.value = false
    list.scrollTop += card.getBoundingClientRect().top - list.getBoundingClientRect().top - 10
  } else toBottom()
}
watch(pendingQuestion, question => { if (question) void nextTick(followLatest) }, { flush:'post' })

/** 加载更早一页：用翻页前后的高度差补偿滚动位置，读者视线不跳。 */
async function loadEarlierAnchored(): Promise<void> {
  const el = listEl.value
  const before = el ? el.scrollHeight : 0
  await ws.loadEarlier()
  await nextTick()
  if (el) el.scrollTop += el.scrollHeight - before
}

async function copyMessage(message: ChatMsg) {
  try {
    await navigator.clipboard.writeText(message.text)
    copiedId.value = message.id
    window.setTimeout(() => {
      if (copiedId.value === message.id) copiedId.value = null
    }, 1000)
  } catch {
    copiedId.value = null
  }
}

/** 内容增长（正文、流程行、附件）与视口变化都在贴底时跟随。 */
let resizeObserver: ResizeObserver | null = null

onMounted(() => {
  autoGrow()
  if (document.activeElement === document.body) input.value?.focus({preventScroll:true})
  if (typeof ResizeObserver === 'undefined') return
  resizeObserver = new ResizeObserver(() => {
    if (pinned.value) followLatest()
  })
  if (listEl.value) resizeObserver.observe(listEl.value)
  if (columnEl.value) resizeObserver.observe(columnEl.value)
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
  if (clockTimer !== null) {
    window.clearInterval(clockTimer)
    clockTimer = null
  }
  markdownCache.clear()
})

watch(
  () => [ws.messages.length, ws.messages.at(-1)?.text, ws.messages.at(-1)?.reasoning, ws.typing] as const,
  (current, previous) => {
    const appendedUser = ws.messages.at(-1)?.type === 'user'
    const startedRunning = current[3] === true && previous?.[3] !== true
    if (!pinned.value && !appendedUser && !startedRunning) return
    void nextTick(followLatest)
  },
  { flush: 'post' },
)

watch(() => ws.typing, syncClock, { immediate: true })
watch(() => [ws.sessionId, activeTab.value] as const, ([, tab]) => {
  if (tab === '上下文') void loadContextDetails()
}, { immediate: true })

/** 会话变化时读取该会话的团队集群；右栏任务管理在打开时按同一数据源刷新。 */
watch(
  () => ws.sessionId,
  (value) => {
    void cluster.load(value ?? null)
  },
  { immediate: true },
)

/** 切换会话或切换标签：直接落到最新内容。 */
watch(
  () => [ws.sessionId, activeTab.value] as const,
  () => {
    pinned.value = true
    void nextTick(() => {
      if (listEl.value) listEl.value.scrollTop = 0
      followLatest()
    })
  },
  { flush: 'post' },
)
</script>

<template>
  <div class="cs-conversation" :class="{ 'is-compact': ws.viewOptions.compact }">
    <header class="cs-conversation-header">
      <div class="cs-conversation-title">
        <strong>{{ ws.activeTaskTitle || '新会话' }}</strong>
        <span v-if="subagentCount" class="cs-conversation-lineage">{{ subagentCount }} 个子代理</span>
        <span v-if="presetName" class="cs-conversation-preset">{{ presetName }}</span>
      </div>
      <nav class="cs-conversation-tabs" aria-label="会话视图">
        <div class="cs-conversation-segments" role="tablist">
          <button v-for="tab in ['对话', '轨迹', '实验结果', '上下文', '集群协同', '会话画布', '记忆系统'] as const" :key="tab" type="button" role="tab" :aria-selected="activeTab === tab" :class="{ active: activeTab === tab }" @click="activeTab = tab">{{ tab }}</button>
        </div>
      </nav>
    </header>

    <main ref="listEl" class="cs-message-list" :class="{ 'is-wide': wideTab, 'is-fill': fillTab }" @scroll.passive="onScroll">
      <div ref="columnEl" class="cs-message-column">
        <template v-if="activeTab === '轨迹'">
          <section class="cs-traj" aria-label="轨迹记录表">
            <header class="cs-traj-toolbar">
              <div class="cs-traj-stats">
                <span>{{ trajStats.total }} 条记录</span>
                <span>轮 {{ trajStats.turns }}</span>
                <span>工具 {{ trajStats.tools }}</span>
                <span>产物 {{ trajStats.products }}</span>
                <span v-if="trajStats.runs">运行事件 {{ trajStats.runs }}</span>
              </div>
              <input v-model="trajFilter" class="cs-traj-search" type="search" placeholder="搜索工具 / 状态 / 参数" aria-label="搜索轨迹记录" />
            </header>
            <div v-if="trajTimeline.length" class="cs-traj-overview" aria-label="轨迹时间概览">
              <div
                v-for="seg in trajTimeline"
                :key="seg.kind"
                class="cs-traj-seg"
                :class="KIND_CLASS[seg.kind]"
                :style="{ width: `${Math.max(seg.pct, 6)}%` }"
                :title="`${KIND_LABEL[seg.kind]} ${seg.count}`"
              >
                <span>{{ KIND_LABEL[seg.kind] }} {{ seg.count }}</span>
              </div>
            </div>
            <div class="cs-traj-table" role="table" aria-label="轨迹">
              <div class="cs-traj-head" role="row">
                <span aria-label="序号">#</span><span>类型</span><span>轮</span><span>标题</span><span>摘要</span><span>时间</span>
              </div>
              <div v-if="!trajectoryFiltered.length" class="cs-traj-empty">暂无轨迹记录（真实会话产生工具/状态/产物后出现）</div>
              <div
                v-for="row in trajectoryFiltered"
                :key="row.id"
                tabindex="0"
                class="cs-traj-row"
                role="row"
                :class="[KIND_CLASS[row.kind], { open: trajOpenId === row.id, err: row.state === 'error' }]"
                @click="trajOpenId = trajOpenId === row.id ? null : row.id"
              >
                <span class="mono">{{ row.seq ?? '—' }}</span>
                <span class="cs-traj-kind">{{ KIND_LABEL[row.kind] }}</span>
                <span class="mono">{{ row.turn || '—' }}</span>
                <span class="cs-traj-title">{{ row.title }}</span>
                <span class="cs-traj-summary">{{ row.summary }}</span>
                <span class="mono">{{ row.time }}</span>
              </div>
            </div>
            <aside v-if="trajectoryOpen" class="cs-traj-inspector" aria-label="记录检查器">
              <header>
                <strong>{{ trajectoryOpen.title }}</strong>
                <button type="button" aria-label="关闭检查器" @click="trajOpenId = null">×</button>
              </header>
              <dl>
                <div><dt>类型</dt><dd>{{ KIND_LABEL[trajectoryOpen.kind] }}</dd></div>
                <div><dt>序号</dt><dd class="mono">{{ trajectoryOpen.seq ?? '—' }}</dd></div>
                <div><dt>轮次</dt><dd>{{ trajectoryOpen.turn }}</dd></div>
                <div><dt>状态</dt><dd>{{ trajectoryOpen.state }}</dd></div>
              </dl>
              <pre class="cs-traj-detail">{{ trajectoryOpen.detail || '（无正文）' }}</pre>
            </aside>
          </section>
        </template>

        <template v-else-if="activeTab === '实验结果'">
          <ResultsPanel v-if="ws.sessionId && ws.sessionRun" :key="ws.sessionRun.runId" :session-id="ws.sessionId" :run-id="ws.sessionRun.runId"/>
          <div v-else class="result-empty">暂无科研运行。计划获批并执行后，可在这里查看实验指标与原始证据。</div>
        </template>
        <template v-else-if="activeTab === '集群协同'">
          <section class="cs-tab-embed" aria-label="集群协同">
            <ClusterWorkspace />
          </section>
        </template>

        <template v-else-if="activeTab === '会话画布'">
          <section class="cs-tab-embed" aria-label="会话画布">
            <SessionCanvas @open-code="openCodeFromCanvas" />
          </section>
        </template>

        <template v-else-if="activeTab === '记忆系统'">
          <section class="cs-tab-embed" aria-label="记忆系统">
            <MemorySystem />
          </section>
        </template>

        <template v-else-if="activeTab === '上下文'">
          <section class="cs-ctx" aria-label="会话上下文">
            <div class="cs-ctx-runtime">
              <article><span>供应商</span><strong>{{ contextRuntime.provider }}</strong></article>
              <article><span>模型</span><strong>{{ contextRuntime.model }}</strong></article>
              <article><span>协议</span><strong>{{ contextRuntime.protocol }}</strong></article>
              <article><span>思考强度</span><strong>{{ contextRuntime.thinking }}</strong></article>
              <article><span>访问模式</span><strong>{{ contextRuntime.access }}</strong></article>
              <article><span>Agent 预设</span><strong>{{ contextRuntime.preset }}</strong></article>
              <article><span>团队目标</span><strong :title="contextRuntime.team">{{ contextRuntime.team }}</strong></article>
              <article><span>知识索引</span><strong>{{ contextRuntime.knowledge }}</strong></article>
              <article><span>轮 / 步</span><strong>{{ contextRuntime.turns }} / {{ contextRuntime.steps }}</strong></article>
              <article><span>token 入/出</span><strong class="mono">{{ contextRuntime.promptTokens }} / {{ contextRuntime.completionTokens }}</strong></article>
              <article><span>上下文用量</span><strong class="mono">{{ contextRuntime.usedTokens }} / {{ contextRuntime.windowTokens || '—' }} · {{ contextRuntime.contextPercent }}%</strong></article>
              <article><span>工作区路径</span><strong class="mono" :title="ws.activeWorkspacePath || '未设置'">{{ ws.activeWorkspacePath || '未设置' }}</strong></article>
              <article><span>Base URL</span><strong class="mono" :title="contextRuntime.baseUrl">{{ contextRuntime.baseUrl }}</strong></article>
            </div>

            <div class="cs-ctx-section">
              <h3>上下文预算分区</h3>
              <div v-if="!contextBudget" class="cs-ctx-empty">暂无可用预算快照，运行时连接后会显示真实估算。</div>
              <div v-else class="cs-ctx-budget">
                <div class="cs-ctx-budget-bar"><span :style="{ width: `${Math.min(100, Math.max(0, contextRuntime.contextPercent))}%` }" /></div>
              <small>{{ contextBudget.estimated ? '估算 token' : '运行时计量' }} · {{ contextRuntime.usedTokens }} / {{ contextRuntime.windowTokens || '未知窗口' }} · 窗口来源 {{ contextBudget.windowSource }}</small>
                <ul v-if="contextSections.length" class="cs-ctx-status">
                  <li v-for="section in contextSections" :key="section.label"><span class="cs-ctx-chip">{{ section.label }}</span><span>{{ section.count }} 项</span><span class="mono">{{ section.tokens }} token</span></li>
                </ul>
              </div>
            </div>

            <div class="cs-ctx-section">
              <h3>待发送附件</h3>
              <div v-if="!contextAttachments.length" class="cs-ctx-empty">当前草稿没有待发送附件</div>
              <ul v-else class="cs-ctx-status">
                <li v-for="item in contextAttachments" :key="item.path"><span class="cs-ctx-chip is-context">{{ item.kind || '文件' }}</span><span :title="item.path">{{ item.name }}</span><span class="mono">待发送</span></li>
              </ul>
            </div>

            <div class="cs-ctx-section">
              <h3>会话产物</h3>
              <div v-if="!contextArtifacts.length" class="cs-ctx-empty">本会话尚未登记产物</div>
              <ul v-else class="cs-ctx-status">
                <li v-for="item in contextArtifacts" :key="item.id"><span class="cs-ctx-chip is-run">{{ item.kind }}</span><span :title="item.relativePath">{{ item.relativePath }}</span><span class="mono">{{ item.bytes ? `${Math.ceil(item.bytes / 1024)} KB` : '文件' }}</span></li>
              </ul>
            </div>

            <div class="cs-ctx-section">
              <h3>用户记忆</h3>
              <div class="cs-ctx-memory-summary"><span class="cs-ctx-chip is-context">{{ contextMemoryState }}</span><strong>{{ contextMemoryEntries.length }} 条</strong><span>来自记忆系统的长期偏好会在后续会话中作为上下文使用。</span></div>
              <ul v-if="contextMemoryEntries.length" class="cs-ctx-status">
                <li v-for="entry in contextMemoryEntries.slice(0, 8)" :key="entry.id"><span class="cs-ctx-chip">{{ entry.source || '用户' }}</span><span>{{ entry.text }}</span><span class="mono">记忆</span></li>
              </ul>
            </div>

            <div class="cs-ctx-section">
              <h3>思考（reasoning）</h3>
              <div v-if="!contextView.reasoning.length" class="cs-ctx-empty">暂无思考记录</div>
              <details v-for="item in contextView.reasoning" :key="item.id" class="cs-ctx-item" :open="!!ctxOpenIds[item.id]" @toggle="ctxOpenIds[item.id] = ($event.target as HTMLDetailsElement).open">
                <summary>
                  <span class="cs-ctx-chip is-reasoning">思考</span>
                  <span class="cs-ctx-sum">{{ item.summary }}</span>
                  <span class="mono">{{ item.time }}</span>
                </summary>
                <p>{{ item.body }}</p>
              </details>
            </div>

            <div class="cs-ctx-section">
              <h3>上下文注入</h3>
              <div v-if="!contextView.injections.length" class="cs-ctx-empty">暂无上下文注入</div>
              <article v-for="item in contextView.injections" :key="item.id" class="cs-ctx-card">
                <header>
                  <span class="cs-ctx-chip is-context">{{ item.kind }}</span>
                  <strong>{{ item.name }}</strong>
                  <span v-if="item.form" class="mono">{{ item.form }}</span>
                  <span class="mono">{{ item.time }}</span>
                </header>
                <p>{{ item.summary }}</p>
                <pre v-if="item.text && item.text !== item.summary">{{ item.text }}</pre>
              </article>
            </div>

            <div class="cs-ctx-section">
              <h3>状态事件</h3>
              <div v-if="!contextView.statuses.length" class="cs-ctx-empty">暂无状态事件</div>
              <ul class="cs-ctx-status">
                <li v-for="item in contextView.statuses" :key="item.id">
                  <span class="cs-ctx-chip">{{ item.category }}</span>
                  <span>{{ item.text }}</span>
                  <span class="mono">{{ item.time }}</span>
                </li>
              </ul>
            </div>

            <div v-if="ws.runEvents.length" class="cs-ctx-section">
              <h3>运行事件（swarm.run）</h3>
              <ul class="cs-ctx-status">
                <li v-for="event in ws.runEvents.slice(-30).reverse()" :key="event.sequence">
                  <span class="cs-ctx-chip is-run">{{ event.type }}</span>
                  <span>{{ summarize(JSON.stringify(event.payload ?? {}), 100) }}</span>
                  <span class="mono">#{{ event.sequence }}</span>
                </li>
              </ul>
            </div>
          </section>
        </template>

        <template v-else>
          <div v-if="ws.hasEarlier" class="cs-load-earlier">
            <button type="button" :disabled="ws.loadingEarlier" @click="loadEarlierAnchored">{{ ws.loadingEarlier ? '加载中…' : '加载更早' }}</button>
          </div>
          <div v-if="!rows.length" class="cs-message-empty">等待会话输入</div>

          <!--
            长会话会累积上千条消息，逐轮增量 diff 会让流式输出掉帧，故对每行做 memo。
            ⚠️ 维护约束：任何"不随本行数据变化、而由外部状态驱动"的绑定（如全局开关、hover/选中态），
            都必须同时加进下面的 memo 依赖数组，否则该状态变化时这一行不会重渲染，界面显示为陈旧值。
            目前已有的外部依赖：ws.viewOptions.showTime（时间戳开关）、copiedId（复制反馈）、
            ws.approvalBusy（工具审批进行中）。
          -->
          <template
            v-for="row in displayRows"
            :key="row.key"
            v-memo="[
              row.kind, row.message, row.running, row.state,
              row.message.text, row.message.reasoning, row.message.time,
              ws.viewOptions.showTime, ws.approvalBusy, copiedId === row.message.id, row.children,
            ]"
          >
            <div v-if="row.kind === 'user'" class="cs-message-row is-user">
              <div class="cs-user-message">
                <div class="cs-user-stack">
                  <div class="cs-user-bubble">{{ row.message.text }}</div>
                  <div class="cs-message-actions is-user">
                    <time v-if="ws.viewOptions.showTime">{{ row.message.time }}</time>
                    <button type="button" :title="copiedId === row.message.id ? '已复制' : '复制'" :aria-label="copiedId === row.message.id ? '已复制' : '复制'" @click="copyMessage(row.message)">
                      <component :is="copiedId === row.message.id ? APP_ICONS.check : APP_ICONS.copy" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <details v-else-if="row.kind === 'process'" class="cs-message-row cs-process" :data-running="row.running || undefined">
              <summary><span>{{ row.running ? '正在思考与执行' : '思考与执行过程' }}</span><small>{{ row.children?.length }} 项</small><component :is="APP_ICONS.chevronDown" :size="14" /></summary>
              <div class="cs-process-body"><details v-for="item in row.children" :key="item.key" class="cs-process-step"><summary>{{ item.kind === 'reasoning' ? '思考' : item.kind === 'tool' ? (item.message.method || '工具执行') : item.kind === 'assistant' ? '执行说明' : item.kind === 'context' ? '上下文' : item.kind === 'product' ? '运行产物' : '状态' }}</summary><pre>{{ item.kind === 'reasoning' ? item.message.reasoning : item.kind === 'tool' ? item.message.params || item.message.text : item.message.text }}</pre></details></div>
            </details>

            <p v-else-if="row.kind === 'status'" class="cs-message-row cs-turn-notice" role="status">{{ row.message.text }}</p>

            <article v-else class="cs-message-row is-assistant cs-assistant-message" :data-streaming="row.running || undefined">
              <div class="cs-assistant-text">
                <template v-for="(block, index) in blocks(row.message)" :key="index">
                  <pre v-if="block.kind === 'code'" class="cs-code-block"><code>{{ block.text }}</code></pre>
                  <MarkdownFlowchart v-else-if="block.kind === 'flowchart'" :block="block" />
                  <component :is="headingTag(block.level)" v-else-if="block.kind === 'heading'" class="cs-heading">
                    <template v-for="(segment, segmentIndex) in block.inline" :key="segmentIndex"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
                  </component>
                  <ul v-else-if="block.kind === 'list' && !block.ordered" class="cs-list">
                    <li v-for="(item, itemIndex) in block.items" :key="itemIndex">
                      <template v-for="(segment, segmentIndex) in item" :key="segmentIndex"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
                    </li>
                  </ul>
                  <ol v-else-if="block.kind === 'list'" class="cs-list">
                    <li v-for="(item, itemIndex) in block.items" :key="itemIndex">
                      <template v-for="(segment, segmentIndex) in item" :key="segmentIndex"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
                    </li>
                  </ol>
                  <table v-else-if="block.kind === 'table'" class="cs-md-table">
                    <thead><tr>
                      <th v-for="(h, hi) in block.header" :key="hi">
                        <template v-for="(seg, si) in h" :key="si"><strong v-if="seg.kind === 'bold'">{{ seg.text }}</strong><code v-else-if="seg.kind === 'code'" class="cs-inline-code">{{ seg.text }}</code><em v-else-if="seg.kind === 'italic'">{{ seg.text }}</em><a v-else-if="seg.kind === 'link'" :href="seg.href" target="_blank" rel="noreferrer">{{ seg.text }}</a><span v-else>{{ seg.text }}</span></template>
                      </th>
                    </tr></thead>
                    <tbody>
                      <tr v-for="(row, ri) in block.rows" :key="ri">
                        <td v-for="(cell, ci) in row" :key="ci">
                          <template v-for="(seg, si) in cell" :key="si"><strong v-if="seg.kind === 'bold'">{{ seg.text }}</strong><code v-else-if="seg.kind === 'code'" class="cs-inline-code">{{ seg.text }}</code><em v-else-if="seg.kind === 'italic'">{{ seg.text }}</em><a v-else-if="seg.kind === 'link'" :href="seg.href" target="_blank" rel="noreferrer">{{ seg.text }}</a><span v-else>{{ seg.text }}</span></template>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                  <p v-else class="cs-paragraph">
                    <template v-for="(segment, segmentIndex) in block.inline" :key="segmentIndex"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
                  </p>
                </template>
              </div>
              <div v-if="row.message.text" class="cs-message-actions">
                <button type="button" :title="copiedId === row.message.id ? '已复制' : '复制'" :aria-label="copiedId === row.message.id ? '已复制' : '复制'" @click="copyMessage(row.message)">
                  <component :is="copiedId === row.message.id ? APP_ICONS.check : APP_ICONS.copy" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
                </button>
                <time v-if="ws.viewOptions.showTime && row.showTime !== false">{{ row.message.time }}</time>
              </div>
            </article>
          </template>

          <div v-if="initActive" ref="question" class="cs-init-inline-wrap">
            <ProjectInitPanel :key="(ws.sessionId ?? 'new') + ':' + (Array.isArray(init?.entries) ? init.entries.length : 0)" variant="inline" :init="init" :busy="initBusy || ws.typing" :error="initError"
              @confirm="emit('confirm')" @draft="emit('draft')" @answer="(text) => ws.sendMessage(text)" @exit="emit('exit')" />
          </div>
          <section v-if="ws.sessionApproval?.status === 'pending' && ws.sessionApproval.kind !== 'plan'" class="cs-tool-approval" aria-label="待确认操作"><strong>执行前需要确认</strong><pre>{{ ws.sessionApproval.summary }}</pre><div><button type="button" :disabled="ws.approvalBusy" @click="ws.resolveApproval('approve')">允许并继续</button><button type="button" :disabled="ws.approvalBusy" @click="ws.resolveApproval('reject')">拒绝</button></div><small>确认后自动执行原操作，无需重新发送命令。</small></section>
          <PlanReviewCard />
          <!-- 运行状态行：跟着整轮，位于消息列末，不随步骤闪烁 -->
          <p v-if="ws.typing && ws.sessionApproval?.status !== 'pending'" class="cs-turn-status cs-running-line" role="status" aria-live="polite">
          <span class="cs-turn-status-text">正在处理<span class="cs-typing-dots" aria-hidden="true"><i /><i /><i /></span></span>
          <span v-if="showElapsed" class="cs-turn-status-clock" aria-hidden="true">{{ elapsedLabel }}</span>
          </p>
        </template>
      </div>
      <div class="cs-scroll-slot">
        <button v-if="!pinned && (activeTab === '对话' || activeTab === '轨迹')" class="cs-scroll-button" type="button" aria-label="回到底部" title="回到底部" @click="toBottom">
          <component :is="APP_ICONS.arrowDown" :size="ICON_SIZE.sm" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
        </button>
      </div>
    </main>

    <footer v-if="activeTab === '对话'" class="cs-conversation-footer">
      <RunControlBar />
      <div class="cs-conversation-modebar"><ComposerModeBar /></div>
      <div class="cs-conversation-composer">
        <ComposerAttachments />
        <textarea ref="input" v-model="draft" rows="2" aria-label="发消息或创建任务" :placeholder="placeholder" @keydown="onKey" />
        <div class="cs-conversation-composer-row">
          <div class="cs-conversation-left">
            <ComposerControls @new-session="emit('new-session')" />
            <button type="button" class="cs-fresh-chat" aria-label="新建对话" title="新建对话（Ctrl / ⌘ + Shift + O）" @click="emit('new-session')">
              <component :is="APP_ICONS.newSession" :size="15" aria-hidden="true" />新对话
            </button>
          </div>
          <div class="cs-conversation-right">
            <LlmControls compact />
            <button
          v-if="stopMode"
          type="button"
          class="cs-conversation-send is-stop"
          aria-label="停止生成"
          title="停止生成"
          :disabled="ws.cancelBusy || !ws.sessionId"
          @click="ws.cancelTurn()"
        ><span class="cs-send-square" aria-hidden="true" /></button>
        <button
          v-else-if="queueMode"
          type="button"
          class="cs-conversation-send is-queue"
          aria-label="排队发送"
          title="当前回答进行中，点击把这条消息排入下一轮"
          @click="send"
        ><component :is="APP_ICONS.timer" :size="ICON_SIZE.md" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /></button>
        <button v-else type="button" class="cs-conversation-send" aria-label="发送消息" title="发送消息" :disabled="!draft.trim() || ws.typing" @click="send"><component :is="APP_ICONS.send" :size="ICON_SIZE.md" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" /></button>
          </div>
        </div>
      </div>
      <ConversationStats :stats="ws.sessionStats" />
    </footer>

  </div>
</template>

<style scoped>
.cs-turn-notice{font-size:13px;color:var(--color-ink-2);line-height:1.6;overflow-wrap:anywhere}.cs-process{margin:8px 0;color:var(--color-ink-3);font-size:12px;border:1px solid var(--color-stroke-1);border-radius:12px;background:var(--color-surface-0)}.cs-process>summary{display:flex;align-items:center;gap:10px;cursor:pointer;padding:10px 12px;list-style:none}.cs-process>summary::-webkit-details-marker{display:none}.cs-process>summary>small{color:var(--color-ink-4)}.cs-process>summary>svg{margin-left:auto;transition:transform .15s}.cs-process[open]>summary>svg{transform:rotate(180deg)}.cs-process-body{padding:0 12px 12px;max-height:50dvh;overflow:auto}.cs-process-step{padding:6px 0;border-top:1px solid var(--color-stroke-1)}.cs-process-step>summary{cursor:pointer;color:var(--color-ink-2)}.cs-process-step pre{white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.65 var(--font-mono);max-height:36dvh;overflow:auto}.cs-tool-approval{padding:14px;border:1px solid var(--color-accent);border-radius:12px;margin:10px 0;display:grid;gap:10px;font-size:13px}.cs-tool-approval pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:160px;overflow:auto;margin:0}.cs-tool-approval>div{display:flex;gap:8px}.cs-tool-approval button{padding:7px 12px;border:1px solid var(--color-stroke-2);border-radius:8px;color:var(--color-ink-1);background:var(--color-surface-2);cursor:pointer}.cs-tool-approval button:first-child{background:var(--color-accent);color:var(--color-on-accent)}.cs-tool-approval small{color:var(--color-ink-3)}

.cs-conversation { --chat-w: clamp(680px, 62%, 920px); --row-gap: 10px; --flow-gap: 6px; --cs-composer-clearance: 16px; position: relative; display: grid; height: 100%; min-height: 0; overflow: hidden; grid-template-rows: auto minmax(0, 1fr) auto; background: var(--color-surface-1); backdrop-filter: blur(22px) saturate(140%); -webkit-backdrop-filter: blur(22px) saturate(140%); color: var(--color-ink-1); }
.cs-conversation.is-compact { --row-gap: 8px; }
.cs-conversation { --font-sans:system-ui,"Segoe UI","PingFang SC","Microsoft YaHei","Noto Sans SC Variable",sans-serif; }
.cs-conversation .cs-conversation-title strong { min-width:0; white-space:nowrap; }
.cs-conversation .cs-conversation-header { border:0; border-bottom:1px solid var(--color-stroke-1); }
.cs-conversation .cs-assistant-text,.cs-conversation .cs-user-bubble { font-family:var(--font-sans); font-weight:400; font-size:14px; line-height:1.72; }
.cs-fresh-chat { display:inline-flex; align-items:center; gap:5px; padding:5px 9px; color:var(--color-accent-ink); background:var(--color-accent-soft); border:1px solid var(--color-accent-line); border-radius:9px; font-size:12px; white-space:nowrap; cursor:pointer; }
.cs-fresh-chat:hover { border-color:var(--color-accent); }
.cs-init-inline-wrap { margin-block:12px; min-width:0; overflow-wrap:anywhere; }
.cs-conversation .cs-conversation-segments { max-width:100%; flex-wrap:nowrap; overflow-x:auto; scrollbar-width:thin; }
.cs-conversation .cs-conversation-tabs { margin-top:4px; }
.cs-conversation .cs-conversation-composer textarea { max-height:min(200px,22dvh); }
.cs-conversation-composer:focus-within { border-color:var(--color-accent-line); box-shadow:0 0 0 3px var(--color-accent-soft); }
.cs-conversation .cs-conversation-right { flex:1 1 116px; justify-content:flex-end; }
@media (max-height:650px) {
  .cs-conversation .cs-conversation-footer { padding-block:4px; }
  .cs-conversation .cs-conversation-composer textarea { min-height:46px; padding-block:7px; }
  .cs-conversation .cs-conversation-header { padding-top:5px; }
}
/* 头部两行：30px 标题行 + 10px 间距 + 25px 标签行，min-height 76px 含 0.5px 分隔 */
.cs-conversation-header { position: sticky; top: 0; z-index: 6; box-sizing: border-box; display: flex; min-width: 0; min-height: 76px; flex-wrap: wrap; align-items: center; padding: 10px 28px 0 20px; border-bottom: .5px solid var(--color-stroke-1); background: var(--color-surface-0); backdrop-filter: blur(18px) saturate(140%); -webkit-backdrop-filter: blur(18px) saturate(140%); }
.cs-conversation-title { display: flex; min-width: 0; flex: 1 1 auto; align-items: baseline; gap: 10px; min-height: 30px; }
.cs-conversation-title strong { overflow: hidden; font-size: 14px; font-weight: 500; line-height: 20px; text-overflow: ellipsis; white-space: nowrap; }
.cs-conversation-lineage { flex: 0 0 auto; color: var(--color-ink-4); font-size: 12px; }
.cs-conversation-preset { flex: none; color: var(--color-ink-3); font-size: 12px; line-height: 18px; }
.cs-tab-embed { display: flex; flex-direction: column; gap: 10px; min-height: 0; }
.cs-tab-embed > :last-child { min-height: 420px; }

/* 六视图标签：玻璃胶囊分段控件，选中段浮起 + 琥珀光点 */
.cs-conversation-tabs { display: flex; flex: 0 0 100%; min-width: 0; align-items: center; gap: 10px; margin-top: 12px; padding: 0 4px 10px; }
.cs-conversation-segments { display: inline-flex; min-width: 0; flex-wrap: wrap; align-items: center; gap: 2px; padding: 3px; border: 1px solid var(--color-stroke-1); border-radius: 999px; background: color-mix(in srgb, var(--color-surface-2, var(--color-surface-1)) 60%, transparent); box-shadow: 0 1px 3px var(--color-shadow); }
.cs-conversation-segments button { position: relative; display: inline-flex; flex: none; align-items: center; padding: 5px 13px; border: 0; border-radius: 999px; background: transparent; color: var(--color-ink-3); cursor: pointer; font-family: var(--font-sans); font-size: 12.5px; font-weight: 500; line-height: 16px; transition: color .16s var(--ease-out), background .16s var(--ease-out), box-shadow .16s var(--ease-out); }
.cs-conversation-segments button:hover { color: var(--color-ink-1); background: color-mix(in srgb, var(--color-surface-0) 55%, transparent); }
.cs-conversation-segments button.active { background: var(--color-surface-1-solid); color: var(--color-accent-ink); box-shadow: 0 1px 4px var(--color-shadow), inset 0 0 0 1px color-mix(in srgb, var(--color-accent) 34%, var(--color-stroke-1)); }
.cs-conversation-segments button.active::before { width: 5px; height: 5px; margin-right: 6px; border-radius: 50%; background: var(--color-accent); box-shadow: 0 0 6px 1px color-mix(in srgb, var(--color-accent) 65%, transparent); content: ''; }
.cs-conversation-tools { display: inline-flex; flex: none; align-items: center; gap: 6px; margin-left: auto; padding-right: 2px; }
.cs-conversation-tools button { display: inline-flex; width: 26px; height: 26px; align-items: center; justify-content: center; padding: 0; border: 0; border-radius: 999px; background: transparent; color: var(--color-ink-3); cursor: pointer; transition: color .16s var(--ease-out), background .16s var(--ease-out), box-shadow .16s var(--ease-out); }
.cs-conversation-tools button:hover { color: var(--color-accent-ink); background: color-mix(in srgb, var(--color-accent) 12%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-accent) 30%, transparent); }
.cs-message-list { position: relative; display: flex; min-width: 0; min-height: 0; flex-direction: column; overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; padding: 16px max(16px, calc((100% - var(--chat-w)) / 2)); }
/* 画布与看板标签使用整幅宽度：去掉聊天轴的水平居中留白 */
.cs-message-list.is-wide { padding-inline: 16px; }
/* 看板类标签给列一个确定高度，让面板自带的 height:100% / overflow:auto 生效 */
.cs-message-list.is-fill .cs-message-column { height: 100%; min-height: 0; flex: 0 0 auto; }
.cs-message-list.is-fill .cs-tab-embed { flex: 1 1 auto; min-height: 0; }
.cs-message-list.is-fill .cs-tab-embed > :first-child { flex: none; }
.cs-message-list.is-fill .cs-tab-embed > :last-child { min-height: 0; flex: 1 1 auto; }
.cs-message-list::-webkit-scrollbar { width: 8px; }
.cs-message-column { display: flex; width: 100%; max-width: 100%; min-width: 0; flex: 1 0 auto; flex-direction: column; }
.cs-message-empty { display: grid; flex: 1; place-items: center; color: var(--color-ink-3); font-size: 13px; line-height: 18px; }
/* 加载更早：列首居中胶囊按钮 */
.cs-load-earlier { display: flex; justify-content: center; margin-bottom: var(--flow-gap); }
.cs-load-earlier button { padding: 4px 12px; border: 0; border-radius: 14px; background: var(--color-surface-2); color: var(--color-ink-2); cursor: pointer; font-family: var(--font-sans); font-size: 12px; line-height: 18px; }
.cs-load-earlier button:hover:not(:disabled) { background: var(--color-surface-3); color: var(--color-ink-1); }
.cs-load-earlier button:disabled { cursor: default; opacity: .6; }
/*
 * 长会话会累积上千条消息，布局代价远高于 diff（实测 1000 行一次强制重排约 50ms）。
 * content-visibility 让浏览器跳过屏外行的 layout/paint；contain-intrinsic-size 的 auto
 * 关键字会在行渲染过一次后记住真实高度，滚动来回时不会因估值偏差而抖动。
 * ⚠️ 这会带来绘制包含：任何依赖溢出到行外显示的元素都会被裁切，新增此类元素前务必重新确认。
 */
.cs-message-row {
  min-width: 0;
  content-visibility: auto;
  contain-intrinsic-size: auto 28px;
}
.cs-message-row.is-user { contain-intrinsic-size: auto 56px; }
.cs-message-row.is-assistant { contain-intrinsic-size: auto 96px; }
.cs-message-row + .cs-message-row { margin-top: var(--row-gap); }
/* 助手流内部（思考、工具、状态、产物与正文）收在 8px，跨消息保留 16px */
.cs-message-row:not(.is-user) + .cs-message-row:not(.is-user) { margin-top: var(--flow-gap); }
.cs-user-message { display: flex; justify-content: flex-end; }
.cs-user-stack { display: flex; max-width: min(calc(var(--chat-w) * 0.702), 82%); flex-direction: column; align-items: flex-end; gap: 6px; }
.cs-user-bubble { max-width: 100%; padding: 9px 14px; border: 1px solid color-mix(in srgb, var(--color-accent) 22%, var(--color-stroke-1)); border-radius: 18px; background: color-mix(in srgb, var(--color-accent) 10%, var(--color-bubble)); color: var(--color-ink-1); font-size: 14px; line-height: 22px; white-space: pre-wrap; word-break: break-word; }
/* 流程行 24px 单行：16px 图标盒（右邻 6px）+ 13px/24px 标题 + 2×2px 状态点（左右各 8px）+ 13px/24px 摘要 */
.cs-flow-row { position: relative; display: flex; min-width: 0; align-items: center; height: 24px; overflow: hidden; color: var(--color-ink-3); font-size: 13px; line-height: 24px; }
.cs-flow-lead, .cs-reasoning-lead { display: inline-flex; width: 16px; height: 16px; flex: 0 0 auto; align-items: center; justify-content: center; margin-right: 6px; color: var(--color-ink-3); }
.cs-flow-lead svg, .cs-reasoning-lead svg { width: 14px; height: 14px; }
.cs-flow-title { min-width: 0; flex: 0 1 auto; overflow: hidden; color: var(--color-ink-2); font-size: 13px; line-height: 24px; text-overflow: ellipsis; white-space: nowrap; }
.cs-flow-dot { position: relative; width: 10px; height: 10px; flex: 0 0 auto; color: var(--color-accent); }
.cs-flow-dot::before { position: absolute; inset: 0; border-radius: 50%; background: currentColor; content: ''; opacity: .1; }
.cs-flow-dot::after { position: absolute; inset: 20%; border-radius: 50%; background: currentColor; content: ''; }
.cs-flow-sep { width: 2px; height: 2px; flex: none; margin: 0 8px; border-radius: 1px; background: var(--color-ink-4); }
.cs-flow-summary { min-width: 0; flex: 1 1 auto; overflow: hidden; color: var(--color-ink-3); font-size: 13px; line-height: 24px; text-overflow: ellipsis; white-space: nowrap; }
.cs-flow-summary.is-mono { font-family: var(--font-mono); }
.cs-flow-row { cursor:pointer; list-style:none; }
.cs-flow-row::-webkit-details-marker { display:none; }
.cs-flow-row:hover .cs-flow-summary { color:var(--color-ink-1); }
.cs-flow-details[open] .cs-reasoning-caret { transform:rotate(180deg); }
.cs-flow-details pre { white-space:pre-wrap; overflow-wrap:anywhere; max-height:min(42dvh,360px); overflow:auto; margin:5px 0 5px 20px; padding:10px 12px; border:1px solid var(--color-stroke-1); border-radius:10px; background:var(--color-surface-1); color:var(--color-ink-2); font:12px/1.65 var(--font-mono); }
.cs-flow-approval { display:flex; align-items:center; flex-wrap:wrap; gap:6px; padding:4px 0 2px 18px; overflow-wrap:anywhere; }
.cs-flow-row[data-state='error'] .cs-flow-summary, .cs-flow-row[data-state='stopped'] .cs-flow-summary { color: var(--color-danger); }
.cs-approval-digest { color: var(--color-ink-4); font-family: var(--font-mono); font-size: 10px; margin-left: 4px; }
.cs-approval-actions { display: inline-flex; gap: 4px; margin-left: auto; flex-shrink: 0; }
.cs-approval-btn { padding: 2px 10px; border: none; border-radius: 6px; font-size: 11px; cursor: pointer; min-height: 24px; line-height: 1; }
.cs-approval-btn:disabled { opacity: .5; cursor: default; }
.cs-approval-btn.is-approve { background: var(--color-ok, #059669); color: #fff; }
.cs-approval-btn.is-reject { background: var(--color-danger, #dc2626); color: #fff; }
.cs-flow-row[data-state='running']::after { position: absolute; inset-block: 0; left: 0; width: 300px; background: linear-gradient(90deg, transparent 0%, var(--color-surface-1) 55%, transparent 100%); content: ''; opacity: .6; animation: cs-flow-sweep 2.6s ease-out infinite; pointer-events: none; }
@keyframes cs-flow-sweep { 0% { left: -300px; } 90%, 100% { left: 100%; } }
/* 上下文注入行 24px 单行：16px 图标槽（右邻 6px）+ 8px 间距 + 13px/24px 摘要 */
.cs-context-row { position: relative; display: flex; min-width: 0; align-items: center; height: 24px; overflow: hidden; color: var(--color-ink-3); font-size: 13px; line-height: 24px; }
.cs-context-title { min-width: 0; flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cs-context-summary { min-width: 0; flex: 1 1 auto; margin-left: 8px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cs-assistant-message { min-width: 0; max-width: 100%; }
/* 思考行：独立顶层行，收缩态 24px，展开体左缩进 22px */
.cs-reasoning { margin: 0; }
.cs-reasoning:not([open]) { height: 24px; }
.cs-reasoning summary { position: relative; display: flex; min-width: 0; height: 24px; align-items: center; overflow: hidden; cursor: pointer; list-style: none; }
.cs-reasoning summary::-webkit-details-marker { display: none; }
.cs-reasoning-title { flex: none; color: var(--color-ink-2); font-size: 13px; line-height: 24px; }
.cs-reasoning-summary { min-width: 0; flex: 1 1 auto; overflow: hidden; color: var(--color-ink-3); font-size: 13px; line-height: 20px; }
.cs-reasoning-text { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cs-reasoning-summary[data-follow-end] { display: flex; justify-content: flex-end; }
.cs-reasoning-summary[data-follow-end] .cs-reasoning-text { width: max-content; min-width: 100%; flex: 0 0 auto; overflow: visible; text-align: start; text-overflow: clip; }
.cs-reasoning-caret { flex: 0 0 auto; margin-left: 6px; color: var(--color-ink-4); transition: transform .15s var(--ease-out); }
.cs-reasoning[open] .cs-reasoning-caret { transform: rotate(180deg); }
.cs-reasoning p { margin: 0; padding: 4px 0 4px 22px; color: var(--color-ink-3); font-family: var(--font-sans); font-size: 13px; line-height: 20px; white-space: pre-wrap; word-break: break-word; }
.cs-reasoning.running .cs-reasoning-summary { background: linear-gradient(90deg, transparent, var(--color-surface-3), transparent); background-size: 300px 100%; background-repeat: no-repeat; animation: cs-shimmer 2.6s linear infinite; }
.cs-assistant-text { overflow-wrap: anywhere; color: var(--color-ink-1); font-size: 14px; line-height: 24px; }
.cs-assistant-text > :first-child { margin-top: 0; }
.cs-assistant-text > :last-child { margin-bottom: 0; }
.cs-paragraph { margin: 16px 0; white-space: pre-wrap; }
.cs-heading { font-weight: 700; }
h1.cs-heading { margin: 32px 0 16px; font-size: 21px; line-height: 30px; }
h2.cs-heading { margin: 32px 0 16px; font-size: 19px; line-height: 28px; }
h3.cs-heading { margin: 32px 0 16px; font-size: 18px; line-height: 26px; }
h4.cs-heading { margin: 16px 0; font-size: 14px; line-height: 24px; font-weight: 600; }
h5.cs-heading, h6.cs-heading { margin: 16px 0; font-size: 14px; line-height: 24px; font-weight: 600; }
.cs-list { margin: 16px 0; padding-left: 18px; }
.cs-list li { line-height: 24px; }
.cs-list li:not(:first-child) { margin-top: 6px; }
.cs-list li::marker { color: var(--color-ink-2); }
.cs-md-table { margin: 16px 0; width: 100%; border-collapse: collapse; font-size: 13px; line-height: 22px; overflow-x: auto; display: block; }
.cs-md-table th, .cs-md-table td { padding: 8px 12px; border: 1px solid var(--color-stroke-1); text-align: left; white-space: nowrap; }
.cs-md-table th { background: var(--color-surface-2); font-weight: 600; position: sticky; top: 0; }
.cs-md-table tr:hover td { background: var(--color-surface-1); }
.cs-inline-code { padding: 0 5px; border: .5px solid var(--color-stroke-1); border-radius: 6px; background: var(--color-surface-2); font-family: var(--font-mono); font-size: .875em; }
.cs-code-block { margin: 16px 0; overflow-x: auto; padding: 12px 14px; border: 1px solid var(--color-stroke-1); border-radius: 10px; background: var(--color-surface-2); font-family: var(--font-mono); font-size: 12px; line-height: 20px; white-space: pre-wrap; overflow-wrap: anywhere; }
.cs-assistant-text strong { font-weight: 600; }
.cs-assistant-text a { color: var(--color-accent-ink); font-weight: 500; }
.cs-assistant-text a:hover { text-decoration: underline dotted; text-underline-offset: 3px; }
/* 运行状态行：26px 高，跑满 15 秒才追加耗时 */
.cs-turn-status { display: flex; min-width: 0; flex: none; align-items: center; height: 26px; color: var(--color-ink-2); font-size: 14px; line-height: 22px; white-space: nowrap; }
.cs-turn-status-text { background: linear-gradient(90deg, var(--color-ink-2) 0%, var(--color-ink-1) 50%, var(--color-ink-2) 100%); background-size: 200% 100%; background-clip: text; -webkit-background-clip: text; color: transparent; animation: cs-turn-shimmer 1.8s linear infinite; }
@keyframes cs-turn-shimmer { from { background-position: 100% 0; } to { background-position: -100% 0; } }
.cs-turn-status-clock { margin-left: 8px; color: var(--color-ink-4); font-size: 13px; font-variant-numeric: tabular-nums; line-height: 20px; }
.cs-message-actions { display: flex; height: 28px; align-items: center; gap: 8px; margin: 16px 0 0 -7px; color: var(--color-ink-3); font-size: 13px; line-height: 24px; }
.cs-message-actions time { white-space: nowrap; }
.cs-message-actions.is-user { margin-top: 0; margin-left: 0; padding-right: 4px; }
.cs-message-actions button { display: grid; min-width: var(--btn-h-sm); min-height: var(--btn-h-sm); flex: none; place-items: center; border: 0; border-radius: 28px; background: transparent; color: var(--color-ink-3); cursor: pointer; }
.cs-message-actions button:hover { background: var(--color-surface-2); color: var(--color-ink-2); }
/* 回到底部：零高 sticky 槽，避让间距走 --cs-composer-clearance */
.cs-scroll-slot { position: sticky; bottom: var(--cs-composer-clearance); z-index: 8; display: flex; height: 0; justify-content: flex-end; pointer-events: none; }
.cs-scroll-button { display: grid; width: 34px; height: 34px; margin-top: -34px; place-items: center; border: 1px solid var(--color-stroke-1); border-radius: 100px; background: var(--color-surface-1); color: var(--color-ink-2); box-shadow: 0 4px 14px var(--color-shadow); cursor: pointer; pointer-events: auto; }
.cs-scroll-button:hover { color: var(--color-ink-1); }
.cs-conversation-footer { position: relative; padding: 10px max(16px, calc((100% - var(--chat-w)) / 2)) 12px; background: linear-gradient(to top, var(--color-surface-1) 78%, transparent); }
/* 模式条：贴着输入框左上角，留 6px 空隙 */
.cs-conversation-modebar { display: flex; min-width: 0; align-items: center; margin-bottom: 6px; }
.cs-conversation-composer { overflow: hidden; border: 1px solid var(--color-stroke-2); border-radius: 22px; background: var(--color-surface-1); backdrop-filter: blur(20px) saturate(140%); -webkit-backdrop-filter: blur(20px) saturate(140%); box-shadow: 0 5px 20px var(--color-shadow); }
.cs-conversation-composer textarea { display: block; width: 100%; min-height: 66px; height: auto; max-height: 336px; resize: none; padding: 12px 14px 6px; border: 0; outline: 0; background: transparent; color: var(--color-ink-1); font-family: var(--font-sans); font-size: 13px; line-height: 1.6; }
.cs-conversation-composer textarea::placeholder { color: var(--color-ink-4); }
.cs-conversation-composer-row { display: flex; min-width: 0; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 12px; padding: 2px 8px 6px; }
.cs-conversation-left, .cs-conversation-right { display: flex; min-width: 0; align-items: center; gap: 5px; }
.cs-conversation-left { flex: 1 1 auto; flex-wrap: wrap; row-gap: 4px; }
.cs-conversation-right { flex: none; margin-left: auto; }
.cs-composer-icon { display: grid; width: 28px; height: 28px; flex: none; place-items: center; border: 0; border-radius: 50%; background: var(--color-surface-2); color: var(--color-ink-3); cursor: pointer; }
.cs-composer-icon:hover { color: var(--color-ink-1); }
.cs-attachment-row { display: flex; flex-wrap: wrap; gap: 6px; padding: 10px 12px 0; }
.cs-attachment-chip { display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 6px 0 8px; border: 1px solid var(--color-stroke-1); border-radius: 12px; background: var(--color-surface-2); color: var(--color-ink-2); font-size: 11px; }
.cs-attachment-chip button { width: 16px; height: 16px; border: 0; border-radius: 50%; background: transparent; color: var(--color-ink-3); cursor: pointer; font-size: 12px; line-height: 1; }
.cs-attachment-chip button:hover { background: var(--color-surface-3); color: var(--color-ink-1); }
.is-compact .cs-assistant-text { font-size: 13px; line-height: 21px; }
.cs-conversation-send { display: grid; width: 34px; height: 34px; flex: none; place-items: center; border: 0; border-radius: 999px; background: var(--color-accent); color: var(--color-on-accent); cursor: pointer; box-shadow: 0 2px 8px color-mix(in srgb, var(--color-accent) 38%, transparent); transition: transform .16s var(--ease-out), box-shadow .16s var(--ease-out); }
.cs-conversation-send:hover:not(:disabled) { transform: translateY(-1px) scale(1.05); box-shadow: 0 4px 14px color-mix(in srgb, var(--color-accent) 48%, transparent); }
.cs-conversation-send:not(:disabled) { animation: cs-send-pulse 2.8s var(--ease-out) infinite; }
.cs-conversation-send:disabled { cursor: default; opacity: .4; }
@keyframes cs-send-pulse { 0% { box-shadow: 0 2px 8px color-mix(in srgb, var(--color-accent) 38%, transparent), 0 0 0 0 color-mix(in srgb, var(--color-accent) 42%, transparent); } 70% { box-shadow: 0 2px 8px color-mix(in srgb, var(--color-accent) 38%, transparent), 0 0 0 9px transparent; } 100% { box-shadow: 0 2px 8px color-mix(in srgb, var(--color-accent) 38%, transparent), 0 0 0 0 transparent; } }
@media (prefers-reduced-motion: reduce) { .cs-conversation-send:not(:disabled) { animation: none; } }
.cs-send-square { width: 12px; height: 12px; border-radius: 2px; background: currentColor; }
@keyframes cs-shimmer { 0% { background-position: -300px 0; } 100% { background-position: 300px 0; } }
/* 轨迹 / 上下文（对标 DSH Trajectory + Context，自有实现） */
.cs-traj, .cs-ctx { display: grid; gap: 10px; min-width: 0; }
.cs-traj-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.cs-traj-stats { display: flex; flex-wrap: wrap; gap: 8px; color: var(--color-ink-3); font-size: 12px; }
.cs-traj-search { height: 30px; min-width: 180px; padding: 0 10px; border: 1px solid var(--color-stroke-1); border-radius: 8px; background: var(--color-surface-1); color: var(--color-ink-1); font-size: 12px; outline: none; }
.cs-traj-search:focus { border-color: var(--color-accent); }
.cs-traj-overview { display: flex; height: 28px; overflow: hidden; border: 1px solid var(--color-stroke-1); border-radius: 8px; background: var(--color-surface-1); }
.cs-traj-seg { display: flex; min-width: 36px; align-items: center; justify-content: center; overflow: hidden; color: var(--color-ink-2); font-size: 10px; white-space: nowrap; }
.cs-traj-seg.is-user { background: color-mix(in srgb, var(--color-accent) 18%, var(--color-surface-1)); }
.cs-traj-seg.is-assistant { background: color-mix(in srgb, var(--color-leaf, #16a34a) 16%, var(--color-surface-1)); }
.cs-traj-seg.is-reasoning { background: color-mix(in srgb, var(--color-warm, #d97706) 16%, var(--color-surface-1)); }
.cs-traj-seg.is-tool { background: color-mix(in srgb, var(--color-cool, #2563eb) 16%, var(--color-surface-1)); }
.cs-traj-seg.is-product { background: color-mix(in srgb, var(--color-ink-3) 12%, var(--color-surface-1)); }
.cs-traj-seg.is-status { background: var(--color-surface-2); }
.cs-traj-seg.is-context { background: color-mix(in srgb, var(--color-accent) 10%, var(--color-surface-2)); }
.cs-traj-seg.is-run { background: color-mix(in srgb, var(--color-ink-4) 14%, var(--color-surface-2)); }
.cs-traj-table { display: grid; gap: 4px; border: 1px solid var(--color-stroke-1); border-radius: 10px; background: var(--color-surface-1); padding: 8px; }
.cs-traj-head, .cs-traj-row { display: grid; grid-template-columns: 48px 52px 36px minmax(90px, 1.1fr) minmax(120px, 2fr) 64px; gap: 8px; align-items: center; width: 100%; text-align: left; font-size: 12px; }
.cs-traj-head { padding: 4px 6px; color: var(--color-ink-4); font-size: 11px; }
.cs-traj-row { padding: 6px; border: 0; border-radius: 8px; background: transparent; color: var(--color-ink-2); cursor: pointer; }
.cs-traj-row:hover, .cs-traj-row.open { background: var(--color-surface-2); }
.cs-traj-row.err .cs-traj-kind { color: var(--color-danger, #b91c1c); }
.cs-traj-kind { font-weight: 600; }
.cs-traj-row.is-tool .cs-traj-kind { color: var(--color-cool, #2563eb); }
.cs-traj-row.is-product .cs-traj-kind { color: var(--color-leaf, #16a34a); }
.cs-traj-row.is-reasoning .cs-traj-kind { color: var(--color-warn, #d97706); }
.cs-traj-title, .cs-traj-summary { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cs-traj-summary { color: var(--color-ink-4); }
.cs-traj-empty, .cs-ctx-empty { padding: 14px; color: var(--color-ink-4); font-size: 12px; }
.cs-traj-inspector { border: 1px solid var(--color-stroke-1); border-radius: 10px; background: var(--color-surface-1); padding: 10px 12px; }
.cs-traj-inspector header { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.cs-traj-inspector header button { border: 0; background: transparent; color: var(--color-ink-3); font-size: 16px; cursor: pointer; }
.cs-traj-inspector dl { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; margin: 0 0 8px; }
.cs-traj-inspector dt { color: var(--color-ink-4); font-size: 11px; }
.cs-traj-inspector dd { margin: 0; font-size: 12px; }
.cs-traj-detail { max-height: 240px; overflow: auto; margin: 0; white-space: pre-wrap; word-break: break-word; color: var(--color-ink-2); font-family: var(--font-mono); font-size: 11px; line-height: 1.55; }
.cs-ctx { width: 100%; max-width: 100%; min-width: 0; overflow-x: hidden; }
.cs-ctx-runtime { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(180px, 100%), 1fr)); gap: 8px; }
.cs-ctx-runtime article { display: grid; min-width: 0; gap: 2px; padding: 8px 10px; border: 1px solid var(--color-stroke-1); border-radius: 10px; background: var(--color-surface-1); }
.cs-ctx-runtime span { color: var(--color-ink-4); font-size: 11px; }
.cs-ctx-runtime strong { min-width: 0; font-size: 12px; overflow-wrap: anywhere; word-break: break-word; }
.cs-ctx-budget { display: grid; gap: 7px; padding: 10px 12px; border: 1px solid var(--color-stroke-1); border-radius: 10px; background: var(--color-surface-1); }
.cs-ctx-budget-bar { height: 8px; overflow: hidden; border-radius: 999px; background: var(--color-surface-3); }
.cs-ctx-budget-bar span { display: block; height: 100%; border-radius: inherit; background: linear-gradient(90deg, var(--color-accent), #8b5cf6); transition: width .2s ease; }
.cs-ctx-budget small { color: var(--color-ink-3); font-size: 11px; }
.cs-ctx-memory-summary { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 10px 12px; border: 1px solid var(--color-stroke-1); border-radius: 10px; background: var(--color-surface-1); color: var(--color-ink-3); font-size: 12px; }
.cs-ctx-memory-summary strong { color: var(--color-ink-1); }
.cs-ctx-section { min-width: 0; }
.cs-ctx-section h3 { margin: 4px 0 6px; font-size: 13px; font-weight: 650; }
.cs-ctx-item, .cs-ctx-card { margin-bottom: 6px; border: 1px solid var(--color-stroke-1); border-radius: 10px; background: var(--color-surface-1); padding: 8px 10px; }
.cs-ctx-item summary, .cs-ctx-card header { display: flex; min-width: 0; flex-wrap: wrap; align-items: center; gap: 8px; cursor: pointer; list-style: none; }
.cs-ctx-card header > * { min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
.cs-ctx-item summary::-webkit-details-marker { display: none; }
.cs-ctx-sum { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-ink-2); font-size: 12px; }
.cs-ctx-item p, .cs-ctx-card p { margin: 8px 0 0; color: var(--color-ink-3); font-size: 12px; line-height: 1.55; white-space: pre-wrap; overflow-wrap:anywhere; }
.cs-ctx-card pre { margin: 8px 0 0; max-height: 180px; overflow: auto; white-space: pre-wrap; color: var(--color-ink-3); font-family: var(--font-mono); font-size: 11px; }
.cs-ctx-chip { display: inline-flex; padding: 1px 7px; border-radius: 999px; background: var(--color-surface-2); color: var(--color-ink-3); font-size: 11px; }
.cs-ctx-chip.is-reasoning { color: var(--color-warn, #d97706); }
.cs-ctx-chip.is-context, .cs-ctx-chip.is-run { color: var(--color-accent); }
.cs-ctx-status { margin: 0; padding: 0; list-style: none; display: grid; gap: 4px; }
.cs-ctx-status li { display: grid; grid-template-columns: auto minmax(0, 1fr) minmax(auto, max-content); gap: 8px; min-width: 0; align-items: start; padding: 6px 8px; border: 1px solid var(--color-stroke-1); border-radius: 8px; background: var(--color-surface-1); font-size: 12px; color: var(--color-ink-2); }
.cs-ctx-status li > span:nth-child(2) { min-width: 0; overflow-wrap: anywhere; word-break: break-word; }
.cs-ctx-status .mono { color: var(--color-ink-4); }
.mono { font-family: var(--font-mono); font-size: 11px; }
@media (max-width: 720px) {
  .cs-traj-head, .cs-traj-row { grid-template-columns: 36px 44px 28px minmax(70px, 1fr) minmax(90px, 1.2fr); }
  .cs-traj-head span:last-child, .cs-traj-row span:last-child { display: none; }
  .cs-traj-inspector dl { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (prefers-reduced-motion: reduce) { .cs-turn-status-text, .cs-reasoning.running .cs-reasoning-summary, .cs-flow-row[data-state='running']::after { animation: none; } }
@media (max-width: 720px) {
  .cs-conversation { --chat-w: calc(100% - 28px); }
  .cs-conversation-header { padding: 10px 14px 0; }
  .cs-conversation-tabs { gap: 8px; padding: 0 0 10px; }
  .cs-conversation-segments button { padding: 5px 10px; }
  .cs-message-list { padding: 12px 14px; }
  .cs-conversation-footer { padding: 10px 14px 12px; }
  .cs-conversation-title strong { max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
}
.result-empty{color:var(--color-ink-3);padding:44px 22px;text-align:center;font-size:13px}
.cs-conversation-tabs .cs-conversation-segments{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:thin;border-radius:10px}
.cs-conversation-tabs .cs-conversation-segments button{padding:5px 9px;border-radius:7px}
</style>
