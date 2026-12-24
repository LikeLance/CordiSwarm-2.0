<script setup lang="ts">
/**
 * 会话输入框上方的模式条：日常/科研切换 + Agent 预设 + 访问模式/权限。
 *
 * 会话页与新会话首页共用这一份实现；输入框内的底部控件在 ComposerControls。
 */
import { computed, ref } from 'vue'
import { useWorkspace, type PermissionApproval, type PermissionSandbox } from '../../stores/workspace'
import { APP_ICONS, ICON_SIZE, ICON_STROKE_WIDTH } from '../../lib/icons'
import PopoverMenu from './PopoverMenu.vue'

const ws = useWorkspace()

/** 会话工作模式：与侧栏 WorkModeSwitch / workspace.workMode 同源。 */
const workMode = computed<'daily' | 'research'>(() => ws.workMode)

/** 选日常/科研：对话中可切换；只改工作模式与列表过滤，不重置会话。 */
function chooseWorkMode(mode: 'daily' | 'research'): void {
  void ws.setWorkModeKeepConversation(mode)
}

/** 当前会话的 agent 预设名；未创建会话时显示已选预设。 */
const presetName = computed(() => {
  const id = ws.sessionPresetId ?? ws.selectedPresetId
  return ws.agentPresets.find((preset) => preset.id === id)?.name ?? ''
})

/** 沙箱档位文案：后端 presets 缺项时按契约取值显示。 */
const SANDBOX_LABELS: Record<PermissionSandbox, { label: string; description: string }> = {
  'read-only': { label: '只读', description: '只暴露读取与检索工具，不提供写入与命令' },
  'workspace-write': { label: '工作区内修改', description: '允许在会话工作区写入文件与执行命令，覆盖写与命令仍需批准' },
  'danger-full-access': { label: '完全访问', description: '不做会话工作区限制，直接读写主机文件与执行命令' },
}

/** 审批策略文案（approval 契约取值为 ask / never）。 */
const APPROVAL_LABELS: Record<PermissionApproval, { label: string; description: string }> = {
  ask: { label: '需要确认', description: '覆盖文件和执行命令前先确认' },
  never: { label: '不请求审批', description: '需要审批的操作会被拒绝，可切回需要确认后执行' },
}

/** 当前沙箱档位：真实权限优先；新会话态用本地选择。 */
const sandboxId = computed<PermissionSandbox>(() => ws.permission?.sandbox ?? ws.selectedSandbox)

/** 完全访问确认卡：选择后弹出权限警告，确认才生效。 */
const dangerConfirmOpen = ref(false)

/** 沙箱选项：后端 presets 优先；无权限数据时回退到访问模式两档。 */
const sandboxOptions = computed<Array<{ id: PermissionSandbox; label: string; description: string }>>(() => {
  const current = ws.permission
  if (!current) {
    const fallback: PermissionSandbox[] = ['read-only', 'workspace-write', 'danger-full-access']
    return fallback.map((id) => ({ id, ...SANDBOX_LABELS[id] }))
  }
  if (current.presets.length) return current.presets.map((preset) => ({ ...preset }))
  const contract: PermissionSandbox[] = ['read-only', 'workspace-write', 'danger-full-access']
  return contract.map((id) => ({ id, ...SANDBOX_LABELS[id] }))
})

/** 审批选项：只在 permission.get 返回审批策略时列出。 */
const approvalOptions = computed<Array<{ id: PermissionApproval; label: string; description: string }>>(() => {
  if (!ws.permission) return []
  const ids: PermissionApproval[] = ['ask', 'never']
  return ids.map((id) => ({ id, ...APPROVAL_LABELS[id] }))
})

const sandboxLabel = computed(() => sandboxOptions.value.find((option) => option.id === sandboxId.value)?.label ?? SANDBOX_LABELS[sandboxId.value].label)

function chooseSandbox(id: PermissionSandbox): void {
  if (id === 'danger-full-access' && sandboxId.value !== 'danger-full-access') {
    dangerConfirmOpen.value = true
    return
  }
  void ws.setPermission({ sandbox: id })
}

function confirmDanger(): void {
  dangerConfirmOpen.value = false
  void ws.setPermission({ sandbox: 'danger-full-access' })
}

function chooseApproval(id: PermissionApproval): void {
  void ws.setPermission({ approval: id })
}
</script>

<template>
  <div class="composer-mode-bar">
    <PopoverMenu label="执行模式" :title="ws.executionMode === 'plan' ? '计划模式' : '目标模式'" :panel-width="310">
      <template #trigger><span>{{ ws.executionMode === 'plan' ? '计划模式' : '目标模式' }}</span><component :is="APP_ICONS.chevronDown" :size="14" /></template>
      <button class="cs-menu-item" type="button" :disabled="ws.typing" :class="{ active: ws.executionMode === 'plan' }" @click="ws.setExecutionMode('plan')"><strong>计划模式</strong><small>读取与检索，制定方案，等待你切换后执行</small></button>
      <button class="cs-menu-item" type="button" :disabled="ws.typing" :class="{ active: ws.executionMode === 'goal' }" @click="ws.setExecutionMode('goal')"><strong>目标模式</strong><small>按目标持续推进，执行工具并检查产物，可随时停止</small></button>
      <small v-if="ws.typing" class="cs-menu-empty">停止当前轮次后可切换模式</small>
    </PopoverMenu>
    <div class="cs-workmode" role="group" aria-label="会话工作模式">
      <button
        class="cs-workmode-btn"
        :class="{ active: workMode === 'daily' }"
        type="button"
        :disabled="false"
        :aria-pressed="workMode === 'daily'"
        title="日常模式：上下文记忆 · 基础工具"
        @click="chooseWorkMode('daily')"
      >日常</button>
      <button
        class="cs-workmode-btn"
        :class="{ active: workMode === 'research' }"
        type="button"
        :disabled="false"
        :aria-pressed="workMode === 'research'"
        title="科研模式：目标设定 · 扩展工具 · 增强审查"
        @click="chooseWorkMode('research')"
      >科研</button>
    </div>

    <PopoverMenu label="Agent 预设" :panel-width="420" :title="ws.agentPresets.find((preset) => preset.id === (ws.sessionPresetId ?? ws.selectedPresetId))?.description ?? 'Agent 预设'">
      <template #trigger>
        <component :is="APP_ICONS.brand" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
        <span>{{ presetName || '预设' }}</span>
        <component :is="APP_ICONS.chevronDown" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
      </template>
      <button
        v-for="preset in ws.agentPresets"
        :key="preset.id"
        class="cs-menu-item"
        :class="{ active: preset.id === (ws.sessionPresetId ?? ws.selectedPresetId) }"
        type="button"
        @click="ws.choosePreset(preset.id)"
      >
        <strong>{{ preset.name }}</strong>
        <small>{{ preset.description }}</small>
      </button>
      <span v-if="!ws.agentPresets.length" class="cs-menu-empty">预设不可用：请检查运行时连接</span>
    </PopoverMenu>

    <span class="cs-access-chip">
      <PopoverMenu label="访问模式" :title="sandboxLabel" :panel-width="368">
        <template #trigger>
          <component :is="APP_ICONS.settings" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
          <span>{{ sandboxLabel }}</span>
          <component :is="APP_ICONS.chevronDown" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
        </template>
        <p class="cs-menu-section">沙箱模式</p>
        <button
          v-for="option in sandboxOptions"
          :key="option.id"
          class="cs-menu-item"
          :class="{ active: option.id === sandboxId }"
          type="button"
          @click="chooseSandbox(option.id)"
        >
          <strong>{{ option.label }}</strong>
          <small v-if="option.description">{{ option.description }}</small>
        </button>
        <template v-if="approvalOptions.length">
          <p class="cs-menu-section">审批策略</p>
          <button
            v-for="option in approvalOptions"
            :key="option.id"
            class="cs-menu-item"
            :class="{ active: option.id === ws.permission?.approval }"
            type="button"
            @click="chooseApproval(option.id)"
          >
            <strong>{{ option.label }}</strong>
            <small v-if="option.description">{{ option.description }}</small>
          </button>
        </template>
      </PopoverMenu>
    </span>
  </div>
  <div v-if="dangerConfirmOpen" class="danger-veil" role="dialog" aria-modal="true" aria-label="启用完全访问确认">
    <div class="danger-card">
      <p class="danger-title">⚠️ 启用「完全访问」？</p>
      <p class="danger-body">该档位不做会话工作区限制：会话可直接读写主机文件并执行命令，覆盖写不再需要确认。请确认当前目标确实需要此权限。</p>
      <div class="danger-actions">
        <button class="cs-menu-item danger-cancel" type="button" @click="dangerConfirmOpen = false">取消</button>
        <button class="cs-menu-item danger-ok" type="button" @click="confirmDanger">确认启用完全访问</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.composer-mode-bar { display: flex; min-width: 0; flex-wrap: wrap; align-items: center; justify-content: flex-start; gap: 12px; }
/* 窄屏：整条模式条水平居中，日常/科研与 chip 不再偏左 */
@media (max-width: 720px) {
  .composer-mode-bar { justify-content: center; }
}
/* 日常 / 科研：等宽居中胶囊，文字与图标同轴 */
.cs-workmode { display: inline-flex; flex: 0 0 auto; align-items: stretch; overflow: hidden; border: 1px solid var(--color-stroke-1); border-radius: 999px; background: var(--color-surface-2); }
.cs-workmode-btn {
  display: inline-flex;
  min-width: 56px;
  height: 28px;
  align-items: center;
  justify-content: center;
  padding: 0 14px;
  border: 0;
  background: transparent;
  color: var(--color-ink-3);
  cursor: pointer;
  font-family: var(--font-sans);
  font-size: 13px;
  font-weight: 500;
  line-height: 28px;
  text-align: center;
  white-space: nowrap;
}
.cs-workmode-btn.active { background: var(--color-surface-1-solid); color: var(--color-ink-1); box-shadow: 0 1px 4px var(--color-shadow); }
.cs-workmode-btn:hover:not(.active) { color: var(--color-ink-1); }
.cs-menu-empty { padding: 6px 9px; color: var(--color-ink-3); font-size: 11px; }
/* 权限菜单两段小标题：沙箱模式 / 审批策略 */
.cs-menu-section { margin: 4px 0 0; padding: 0 9px; color: var(--color-ink-4); font-size: 10px; line-height: 16px; }

/* 访问模式 chip：220px / 28px / padding 0 4px 0 8px / radius 24px，图标与 chevron 均为 14px。 */
.cs-access-chip { display: inline-flex; min-width: 0; }
.cs-access-chip :deep(.cs-menu) { min-width: 0; }
.cs-access-chip :deep(.cs-menu-trigger) { max-width: 220px; height: 28px; padding: 0 4px 0 8px; border: 0; border-radius: 24px; color: var(--color-ink-2); font-size: 13px; font-weight: 500; }
.cs-access-chip :deep(.cs-menu-trigger:hover), .cs-access-chip :deep(.cs-menu-trigger[aria-expanded="true"]) { border-color: transparent; background: var(--color-surface-2); color: var(--color-ink-1); }
.cs-access-chip :deep(.cs-menu-trigger > span) { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cs-access-chip :deep(.cs-menu-trigger svg) { width: 14px; height: 14px; }
.cs-access-chip :deep(.cs-menu-trigger svg:last-child) { color: var(--color-ink-4); }
.danger-veil { position: fixed; inset: 0; z-index: 90; display: grid; place-items: center; background: var(--color-veil, rgba(0, 0, 0, 0.35)); }
.danger-card { width: min(420px, calc(100vw - 48px)); padding: 18px 20px; border-radius: 14px; background: var(--color-surface-1-solid); border: 0.5px solid var(--color-stroke-2); box-shadow: 0 12px 40px var(--color-shadow); }
.danger-title { margin: 0 0 8px; color: var(--color-danger); font-size: 14px; font-weight: 600; }
.danger-body { margin: 0 0 14px; color: var(--color-ink-2); font-size: 12.5px; line-height: 19px; }
.danger-actions { display: flex; justify-content: flex-end; gap: 10px; }
.danger-actions .cs-menu-item { display: inline-flex; height: 30px; align-items: center; padding: 0 12px; border-radius: 8px; }
.danger-cancel { border: 0.5px solid var(--color-stroke-2); }
.danger-ok { background: var(--color-danger); color: #fff; }
</style>
