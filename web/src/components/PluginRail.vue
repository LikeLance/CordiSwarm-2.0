<script setup lang="ts">
/**
 * 右栏 dock 宿主：标签条列出已打开的 dock 面板，面板由插件贡献。
 *
 * 面板清单来自 capability.dock，已打开集合持久化在 web-ui 文档的 dockPanes 字段。
 * kind 决定面板本体：team 复用 TeamClusterPanel，agent-teams 用 AgentTeamsPanel（团队看板），
 * workflow-run 用 WorkflowRunPanel（运行阶段与计量，窄版），
 * context 用 DockContextPanel，
 * list 与 metrics 交给 PluginPanelDetail，graph 显示真实摘要并提供「在中间打开」。
 * 需要完整视图的面板通过 open-view 事件让外壳在中间区打开对应页面。
 * 本地 kind=custom 的 DSH 面板由 DshPluginHost 渲染 DSH 客户端插件。
 *
 * 标签条按 DSH dock 度量：28px 条高 + 10px 上边距、chip 56–150px × 28px、
 * radius 12px、12.5px 字号；每个 chip 带 20×20 关闭键，条尾带 28×28 新增键。
 * 标签多于可见宽度时横向滚动，并在切换后把当前标签滚入视野。
 */
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { usePlugins } from '../stores/plugins'
import type { DockPane } from '../stores/plugins'
import { useWorkspace } from '../stores/workspace'
import { useWorkbench } from '../stores/workbench'
import { resolveDshHome } from '../lib/dsh-host/seeds'
import TeamClusterPanel from './ui/TeamClusterPanel.vue'
import AgentTeamsPanel from './ui/AgentTeamsPanel.vue'
import WorkflowRunPanel from './ui/WorkflowRunPanel.vue'
import SessionPlanPanel from './ui/SessionPlanPanel.vue'
import DockContextPanel from './ui/DockContextPanel.vue'
import PluginPanelDetail from './ui/PluginPanelDetail.vue'
import PopoverMenu from './ui/PopoverMenu.vue'
import DshPluginHost from './DshPluginHost.vue'
import { APP_ICONS, ICON_SIZE, ICON_STROKE_WIDTH } from '../lib/icons'

const emit = defineEmits<{ openView: [name: string] }>()
const plugins = usePlugins()
const workspace = useWorkspace()
const wb = useWorkbench()
/** 折叠态存 workbench store：外壳按同一份几何渲染右栏列宽（44px rail）。 */
const collapsed = computed({
  get: () => wb.dockCollapsed,
  set: (value: boolean) => { wb.setDockCollapsed(value) },
})

/** 本地 dock 面板：不经 capability.dock，面板本体由 DshPluginHost 渲染 DSH 客户端插件。 */
const DSH_HOST_PANE = {
  id: 'dsh-plugins',
  title: 'DSH 插件',
  description: '在右栏渲染 DSH 检出里的真实客户端插件',
  kind: 'custom' as const,
  source: null,
} as const

/** 本地 dock 面板是否激活；激活时让位，不改变真实面板的打开集合。 */
const dshActive = ref(false)

/** 配置了 DSH 检出（window.__CS_DSH_HOME__ / VITE_DSH_HOME）时，新增菜单才提供 DSH 插件宿主。 */
const dshAvailable = computed(() => resolveDshHome() !== '')

/** 打开 DSH 插件宿主：与真实 dock 面板同为右栏标签，可关闭。 */
function openDshPane(): void {
  dshActive.value = true
}

/** 切到插件面板：本地 DSH 面板让位。 */
function openPluginPane(pane: DockPane): void {
  dshActive.value = false
  plugins.activatePane(pane.id)
}

/** 当前会话：dock 面板的 sessionId 参数。 */
const sessionId = computed(() => workspace.sessionId ?? null)

/** 标签条上的面板：打开集合按 capability.dock 的 order 排列。 */
const tabs = computed(() => plugins.openPaneIds.flatMap((id) => {
  const pane = plugins.panes.find((item) => item.id === id)
  return pane ? [pane] : []
}))

/** 全部面板：新增菜单的候选集合。 */
const catalog = computed(() => [...plugins.panes].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)))

/** 激活面板：没有激活标签时回落到第一个打开的标签。 */
const active = computed<DockPane | null>(() => {
  const id = plugins.activePaneId ?? tabs.value[0]?.id ?? null
  if (!id) return null
  return tabs.value.find((pane) => pane.id === id) ?? null
})

const activeData = computed(() => (active.value ? plugins.paneData[active.value.id] ?? null : null))
const activeBusy = computed(() => (active.value ? plugins.paneBusy[active.value.id] === true : false))
const activeError = computed(() => (active.value ? plugins.paneError[active.value.id] ?? '' : ''))

/** 面板本体需要的会话：params 含 $session 的面板没有会话时先提示选择会话。 */
function needsSession(pane: DockPane): boolean {
  return Object.values(pane.params ?? {}).some((value) => value === '$session')
}

/**
 * 读取当前面板的真实数据：已打开集合与当前会话变化时各读一次，
 * 没有会话时按 $session 面板的约定清空数据，切换会话不残留上一次内容。
 */
async function reloadPane(): Promise<void> {
  const pane = active.value
  if (!pane) return
  await plugins.loadPane(pane, sessionId.value)
}

onMounted(() => {
  void plugins.refresh()
  void plugins.restoreDockPanes()
})

watch(
  () => [active.value?.id ?? '', plugins.activePaneId, sessionId.value, plugins.openPaneIds.join(',')] as const,
  () => { void reloadPane() },
  { immediate: true },
)

/** 移除面板：标签关闭；被移除的是激活标签时切到剩余的第一个。 */
function closePane(pane: DockPane): void {
  plugins.closePane(pane.id)
}

/** 新增菜单：已在标签条上的面板再次点击回到它，未打开的面板加入标签条。 */
function choosePane(pane: DockPane): void {
  plugins.openPane(pane.id)
}

/** 重新读取当前面板的真实数据。 */
function reload(): void {
  void reloadPane()
}

/** 在中间区打开该面板要求的完整视图：沿用既有 open-view 事件，视图名即面板标识。 */
/** 标签条容器：切换后把当前标签滚入视野，避免窄栏下看不到已选视图。 */
const tabsEl = ref<HTMLElement | null>(null)

watch(
  [() => active.value?.id, () => tabs.value.length],
  async () => {
    await nextTick()
    const id = active.value?.id
    if (!id || !tabsEl.value) return
    const chip = tabsEl.value.querySelector<HTMLElement>(`[data-pane-id="${id}"]`)
    chip?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  },
  { immediate: true },
)

function emitOpenView(): void {
  const pane = active.value
  if (pane) emit('openView', pane.id)
}
</script>

<template>
  <aside class="plugin-rail" :class="{ collapsed }" aria-label="插件">
    <header class="plugin-rail-head">
      <div v-if="!collapsed" ref="tabsEl" class="plugin-rail-tabs" role="tablist" aria-label="右栏视图">
        <span v-for="pane in tabs" :key="pane.id" class="plugin-rail-tab-slot" :data-pane-id="pane.id">
          <button
            class="plugin-rail-tab"
            :class="{ active: !dshActive && active?.id === pane.id }"
            type="button"
            role="tab"
            :aria-label="pane.title"
            :aria-selected="!dshActive && active?.id === pane.id"
            :title="pane.description || pane.title"
            @click="openPluginPane(pane)"
          >
            <span class="plugin-rail-tab-title">{{ pane.title }}</span>
          </button>
          <button
            class="plugin-rail-tab-close"
            type="button"
            :aria-label="'关闭' + pane.title"
            :title="'关闭' + pane.title"
            @click="closePane(pane)"
          >×</button>
        </span>
        <span v-if="dshActive" class="plugin-rail-tab-slot">
          <button
            class="plugin-rail-tab active"
            type="button"
            role="tab"
            :aria-label="DSH_HOST_PANE.title"
            aria-selected="true"
            :title="DSH_HOST_PANE.description"
          >
            <span class="plugin-rail-tab-title">{{ DSH_HOST_PANE.title }}</span>
          </button>
          <button
            class="plugin-rail-tab-close"
            type="button"
            :aria-label="'关闭' + DSH_HOST_PANE.title"
            :title="'关闭' + DSH_HOST_PANE.title"
            @click="dshActive = false"
          >×</button>
        </span>
      </div>
      <div class="plugin-rail-actions">
        <span v-if="!collapsed" class="plugin-rail-add">
          <PopoverMenu label="新增 dock 面板" title="新增 dock 面板" align="right">
            <template #trigger>
              <component :is="APP_ICONS.add" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
            </template>
            <button
              v-for="pane in catalog"
              :key="pane.id"
              class="cs-menu-item plugin-row"
              :class="{ active: plugins.openPaneIds.includes(pane.id) }"
              type="button"
              @click="choosePane(pane)"
            >
              <strong>{{ pane.title }}</strong>
              <small>{{ plugins.openPaneIds.includes(pane.id) ? '已在右栏打开，点击切换' : (pane.description || '在右栏打开该面板') }}</small>
            </button>
            <button
              v-if="dshAvailable"
              class="cs-menu-item plugin-row"
              :class="{ active: dshActive }"
              type="button"
              @click="openDshPane"
            >
              <strong>{{ DSH_HOST_PANE.title }}</strong>
              <small>{{ dshActive ? '已在右栏打开，点击切换' : DSH_HOST_PANE.description }}</small>
            </button>
            <div v-if="plugins.dockBusy && !catalog.length" class="plugin-empty">读取 dock 面板…</div>
            <div v-else-if="plugins.dockError && !catalog.length" class="plugin-empty" role="alert">{{ plugins.dockError }}</div>
            <div v-else-if="!catalog.length && !dshAvailable" class="plugin-empty">暂无 dock 面板</div>
          </PopoverMenu>
        </span>
        <button v-if="collapsed" type="button" :aria-label="'展开插件侧栏'" :title="'展开插件侧栏'" @click="collapsed = false">
          <component :is="APP_ICONS.expand" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
        </button>
      </div>
    </header>
    <div v-if="dshActive" class="plugin-rail-body" role="tabpanel" :aria-label="DSH_HOST_PANE.title">
      <DshPluginHost />
    </div>

    <div v-else-if="!tabs.length" class="plugin-rail-body">
      <div v-if="plugins.dockBusy" class="plugin-empty">读取 dock 面板…</div>
      <div v-else-if="plugins.dockError" class="plugin-empty" role="alert">{{ plugins.dockError }}</div>
      <div v-else class="plugin-empty">右栏没有打开的面板，可用 + 从插件面板里加入</div>
    </div>

    <div
      v-else-if="active"
      class="plugin-rail-body"
      role="tabpanel"
      :aria-label="active.title"
    >
      <TeamClusterPanel v-if="active.kind === 'team'" :session-id="sessionId" />

      <WorkflowRunPanel v-else-if="active.kind === 'workflow-run'" :session-id="sessionId" variant="narrow" />

      <SessionPlanPanel v-else-if="active.kind === 'plan-full'" />

      <AgentTeamsPanel v-else-if="active.kind === 'agent-teams'" :session-id="sessionId" />

      <DockContextPanel v-else-if="active.kind === 'context'" :pane-id="active.id" :session-id="sessionId" />

      <section v-else class="plugin-panel" :aria-label="active.title">
        <p v-if="active.description" class="plugin-desc">{{ active.description }}</p>

        <div v-if="needsSession(active) && !sessionId" class="plugin-empty">先选择会话</div>
        <div v-else-if="activeBusy && !activeData" class="plugin-empty">读取面板数据…</div>
        <div v-else-if="activeError" class="plugin-empty" role="alert">{{ activeError }}</div>
        <template v-else-if="activeData">
          <PluginPanelDetail v-if="activeData.items?.items?.length" :summary="activeData.items" />
          <dl v-else-if="activeData.metrics.length" class="plugin-metrics">
            <div v-for="metric in activeData.metrics" :key="metric.label">
              <dt>{{ metric.label }}</dt>
              <dd>{{ metric.value }}</dd>
            </div>
          </dl>
          <div v-else class="plugin-metrics plugin-metrics-empty">该面板未提供摘要数据</div>
        </template>

        <div class="plugin-panel-foot">
          <button v-if="active.kind === 'graph'" type="button" @click="emitOpenView">在中间打开</button>
          <button type="button" @click="reload">刷新摘要</button>
        </div>
      </section>
    </div>
  </aside>
</template>

<style scoped>
/* 右栏玻璃舱：透明度在 --color-surface-0 变量里，此处只挂模糊层 */
.plugin-rail { display: flex; min-height: 0; flex-direction: column; border-left: 1px solid var(--color-stroke-1); background: var(--color-surface-0); backdrop-filter: blur(20px) saturate(140%); -webkit-backdrop-filter: blur(20px) saturate(140%); }
.plugin-rail-head { display: flex; box-sizing: border-box; height: 38px; align-items: center; gap: 8px; overflow: hidden; padding: 10px 6px 0 10px; border-bottom: 1px solid var(--color-stroke-1); }
/* 折叠态：44px rail 只留展开键，面板本体保留挂载（展开即恢复原状态） */
.plugin-rail.collapsed { width: 44px; min-width: 44px; max-width: 44px; }
.plugin-rail.collapsed .plugin-rail-head { justify-content: center; gap: 0; padding: 10px 0 0; }
.plugin-rail.collapsed .plugin-rail-actions { margin-left: 0; }
.plugin-rail.collapsed .plugin-rail-body { display: none; }
/* 标签条只占剩余宽度，标签压缩到 72px 后省略号截断，右侧动作键始终完整 */
.plugin-rail-tabs { display: flex; min-width: 0; flex: 1 1 auto; align-items: center; gap: 4px; overflow-x: auto; scrollbar-width: none; }
/* 悬停显示细滚动条：窄右栏下图标签溢出时仍有可发现的横向滚动入口 */
.plugin-rail-tabs:hover { scrollbar-width: thin; }
.plugin-rail-tabs::-webkit-scrollbar { height: 4px; }
.plugin-rail-tabs::-webkit-scrollbar-thumb { background: transparent; border-radius: 4px; }
.plugin-rail-tabs:hover::-webkit-scrollbar-thumb { background: var(--color-stroke-2); }
.plugin-rail-tab-slot { position: relative; display: flex; min-width: 56px; max-width: 150px; height: 28px; flex: 0 1 auto; }
.plugin-rail-tab { display: flex; width: 100%; min-width: 0; align-items: center; padding: 0 18px 0 8px; border: 0; border-radius: 12px; background: transparent; color: var(--color-ink-3); cursor: pointer; font-family: var(--font-sans); font-size: 12.5px; }
.plugin-rail-tab:hover { background: var(--color-surface-2); color: var(--color-ink-1); }
.plugin-rail-tab.active { background: var(--color-surface-1-solid); color: var(--color-ink-1); font-weight: 550; box-shadow: 0 1px 3px var(--color-shadow); }
.plugin-rail-tab-title { display: block; min-width: 0; flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.plugin-rail-tab-close { position: absolute; top: 4px; right: 4px; display: flex; width: 20px; height: 20px; align-items: center; justify-content: center; padding: 0; border: 0; border-radius: 20px; background: transparent; color: var(--color-ink-4); cursor: pointer; font-family: var(--font-sans); font-size: 12px; line-height: 1; opacity: 0; pointer-events: none; }
.plugin-rail-tab-slot:hover .plugin-rail-tab-close, .plugin-rail-tab-slot:focus-within .plugin-rail-tab-close, .plugin-rail-tab.active + .plugin-rail-tab-close { opacity: 1; pointer-events: auto; }
.plugin-rail-tab-close:hover { background: var(--color-surface-3); color: var(--color-ink-1); }
.plugin-rail-actions { display: flex; flex: 0 0 auto; align-items: center; gap: 2px; margin-left: auto; }
.plugin-rail-actions button { display: grid; width: var(--btn-h-sm); height: var(--btn-h-sm); place-items: center; border: 0; border-radius: 6px; background: transparent; color: var(--color-ink-3); cursor: pointer; }
.plugin-rail-actions button:hover { background: var(--color-surface-2); color: var(--color-ink-1); }
.plugin-rail-add { display: inline-flex; }
.plugin-rail-add :deep(.cs-menu-trigger) { display: inline-flex; width: 28px; height: 28px; justify-content: center; padding: 0; border: 0; border-radius: 12px; color: var(--color-ink-3); }
.plugin-rail-body { display: flex; min-height: 0; flex: 1; flex-direction: column; overflow-y: auto; padding: 6px; }
.plugin-rail :deep(.cs-menu-panel .plugin-row) { flex-direction: row; align-items: center; gap: 7px; padding: 7px 9px; }
.plugin-empty { padding: 10px 8px; color: var(--color-ink-3); font-size: 11px; }
.plugin-panel { margin: 0 0 8px; padding: 8px 9px; border: 1px solid var(--color-stroke-1); border-radius: 10px; background: var(--color-surface-1); }
.plugin-desc { margin: 0 0 8px; color: var(--color-ink-3); font-size: 11px; line-height: 1.5; }
.plugin-metrics { display: grid; margin: 0 0 8px; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
.plugin-metrics div { display: flex; flex-direction: column; gap: 2px; }
.plugin-metrics dt { color: var(--color-ink-4); font-size: 9.5px; }
.plugin-metrics dd { margin: 0; overflow: hidden; color: var(--color-ink-1); font-family: var(--font-mono); font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
.plugin-metrics-empty { display: block; color: var(--color-ink-4); font-size: 10px; }
.plugin-panel-foot { display: flex; align-items: center; gap: 6px; }
.plugin-panel-foot button { height: 24px; padding: 0 9px; border: 1px solid var(--color-stroke-1); border-radius: 12px; background: transparent; color: var(--color-ink-2); cursor: pointer; font-family: var(--font-sans); font-size: 11px; }
.plugin-panel-foot button:first-of-type { margin-left: auto; }
.plugin-panel-foot button:hover { background: var(--color-surface-2); }
</style>
