<script setup lang="ts">
/**
 * 输入框底部左侧控件：指令菜单与上传附件两枚圆形按钮。
 *
 * 指令菜单列出客户端真实支持的会话动作与上下文入口；附件键直接打开工作区文件选择器。
 * 预设与权限移到输入框上方的 ComposerModeBar，模型选择位于输入框右下角。
 */
import { ref } from 'vue'
import { useWorkspace } from '../../stores/workspace'
import { APP_ICONS, ICON_SIZE, ICON_STROKE_WIDTH } from '../../lib/icons'
import PopoverMenu from './PopoverMenu.vue'
import SpeechInput from './SpeechInput.vue'
import WorkspacePicker from './WorkspacePicker.vue'

const ws = useWorkspace()
const emit = defineEmits<{ 'new-session': [] }>()

/** 附件与内容选择器：文件进附件，目录进内容。 */
const pickerMode = ref<'file' | 'dir' | null>(null)

function onPicked(path: string, kind: 'file' | 'dir'): void {
  ws.attachPath(path, kind)
}
</script>

<template>
  <div class="composer-controls">
    <PopoverMenu label="选择指令" title="选择指令" align="left">
      <template #trigger>
        <component :is="APP_ICONS.command" :size="ICON_SIZE.sm" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
      </template>
      <p class="cs-menu-section">会话</p>
      <button class="cs-menu-item" type="button" @click="emit('new-session')">
        <strong>新建会话</strong>
        <small>保留当前对话和草稿，打开新的输入框</small>
      </button>
      <button class="cs-menu-item" type="button" :disabled="!ws.typing" @click="ws.cancelTurn()">
        <strong>停止生成</strong>
        <small>中断当前轮次的模型输出</small>
      </button>
      <p class="cs-menu-section">上下文</p>
      <button class="cs-menu-item" type="button" @click="pickerMode = 'dir'">
        <strong>添加内容</strong>
        <small>把工作区目录作为上下文</small>
      </button>
      <button class="cs-menu-item" type="button" @click="pickerMode = 'file'">
        <strong>添加附件</strong>
        <small>把工作区文件随消息提交</small>
      </button>
    </PopoverMenu>

    <button class="cs-composer-icon" type="button" aria-label="上传附件" title="上传附件：把工作区文件随消息提交" @click="pickerMode = 'file'">
      <component :is="APP_ICONS.attachment" :size="ICON_SIZE.sm" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
    </button>

    <SpeechInput />

    <WorkspacePicker
      v-if="pickerMode"
      :mode="pickerMode"
      :label="pickerMode === 'dir' ? '添加内容' : '添加附件'"
      @pick="onPicked"
      @close="pickerMode = null"
    />
  </div>
</template>

<style scoped>
.composer-controls { display: flex; min-width: 0; align-items: center; gap: 8px; }
.cs-menu-section { margin: 4px 0 0; padding: 0 9px; color: var(--color-ink-4); font-size: 10px; line-height: 16px; }
/* 两枚圆形按钮：指令菜单触发键与附件键同形 */
.composer-controls :deep(.cs-menu-trigger),
.composer-controls .cs-composer-icon { display: grid; width: 28px; height: 28px; place-items: center; padding: 0; border: 0; border-radius: 999px; background: var(--color-surface-2); color: var(--color-ink-3); cursor: pointer; }
.composer-controls :deep(.cs-menu-trigger:hover),
.composer-controls .cs-composer-icon:hover { color: var(--color-ink-1); }
</style>
