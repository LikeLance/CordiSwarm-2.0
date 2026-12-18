<script setup lang="ts">
/**
 * 下拉菜单：点击展开、点击外部或 Esc 收起。
 *
 * 面板用 Teleport 挂到 body 上做浮层，避免被 composer 的 overflow 裁剪；
 * 位置按触发按钮的视口矩形计算，空间不足时向上展开。
 *
 * 键盘操作：键盘激活（Enter/Space，click 事件的 detail 为 0）时焦点进入面板，
 * Esc 收起并把焦点交还触发按钮。
 */
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { placePopover } from '../../lib/popover'

const props = withDefaults(defineProps<{ label: string; title?: string; align?: 'left' | 'right'; panelWidth?: number }>(), { align: 'left', panelWidth: 0 })

const emit = defineEmits<{ open: [] }>()

const open = ref(false)
const openedByKeyboard = ref(false)
const root = ref<HTMLElement | null>(null)
const trigger = ref<HTMLButtonElement | null>(null)
const panel = ref<HTMLElement | null>(null)
const placement = ref({ left: 0, top: 0, up: false, maxHeight: 0, width: 0 })

function updatePosition(): void {
  if (!trigger.value) return
  const rect = trigger.value.getBoundingClientRect()
  // 用内容高度（scrollHeight）测量自然尺寸：面板被 maxHeight 截断后不会来回翻转。
  const height = panel.value?.scrollHeight ?? 260
  const width = props.panelWidth > 0 ? props.panelWidth : panel.value?.offsetWidth ?? 240
  placement.value = placePopover({
    trigger: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
    panel: { width, height },
    viewport: { width: window.innerWidth, height: window.innerHeight },
    align: props.align,
  })
}

function toggle(event: MouseEvent): void {
  if (open.value) {
    close()
    return
  }
  // detail 为 0 表示 click 由键盘激活产生，此时把焦点移入面板。
  openedByKeyboard.value = event.detail === 0
  open.value = true
}

function close(): void {
  open.value = false
}

function onDocumentPointer(event: MouseEvent): void {
  if (!open.value) return
  const target = event.target as Node
  if (root.value?.contains(target) || panel.value?.contains(target)) return
  close()
}

function onKey(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !open.value) return
  close()
  trigger.value?.focus()
}

function onViewportChange(): void {
  if (open.value) updatePosition()
}

watch(open, async (value) => {
  if (!value) return
  emit('open')
  await nextTick()
  updatePosition()
  if (openedByKeyboard.value) panel.value?.focus()
})

onMounted(() => {
  document.addEventListener('mousedown', onDocumentPointer)
  document.addEventListener('keydown', onKey)
  window.addEventListener('resize', onViewportChange)
  window.addEventListener('scroll', onViewportChange, true)
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocumentPointer)
  document.removeEventListener('keydown', onKey)
  window.removeEventListener('resize', onViewportChange)
  window.removeEventListener('scroll', onViewportChange, true)
})
</script>

<template>
  <div ref="root" class="cs-menu">
    <button
      ref="trigger"
      class="cs-menu-trigger"
      type="button"
      :aria-label="label"
      aria-haspopup="menu"
      :aria-expanded="open"
      :title="title ?? label"
      @click="toggle"
    >
      <slot name="trigger" :open="open" />
    </button>
    <Teleport to="body">
      <div
        v-if="open"
        ref="panel"
        class="cs-menu-panel"
        tabindex="-1"
        :class="{ 'is-up': placement.up }"
        :style="{ left: `${placement.left}px`, top: `${placement.top}px`, maxHeight: `${placement.maxHeight}px`, width: placement.width ? `${placement.width}px` : undefined, maxWidth: placement.width ? `${placement.width}px` : undefined }"
        role="menu"
        @click="close"
      >
        <slot :close="close" />
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.cs-menu { position: relative; display: inline-flex; }
.cs-menu-trigger { display: inline-flex; height: 28px; align-items: center; gap: 6px; padding: 0 8px; border: 1px solid transparent; border-radius: 8px; background: transparent; color: var(--color-ink-2); cursor: pointer; font-family: var(--font-sans); font-size: 12px; }
.cs-menu-trigger:hover, .cs-menu-trigger[aria-expanded="true"] { border-color: var(--color-stroke-1); background: var(--color-surface-2); color: var(--color-ink-1); }
.cs-menu-panel { position: fixed; z-index: 60; display: flex; min-width: 240px; max-width: 320px; flex-direction: column; gap: 2px; padding: 6px; border: 1px solid var(--color-stroke-1); border-radius: 12px; background: var(--color-surface-0); box-shadow: 0 12px 32px var(--color-shadow); overflow-y: auto; overscroll-behavior: contain; }
.cs-menu-panel.is-up { transform: translateY(-100%); }
.cs-menu-panel :deep(.cs-menu-item) { display: flex; width: 100%; flex-direction: column; gap: 2px; padding: 7px 9px; border: 0; border-radius: 8px; background: transparent; color: var(--color-ink-1); cursor: pointer; text-align: left; }
.cs-menu-panel :deep(.cs-menu-item:hover) { background: var(--color-surface-2); }
.cs-menu-panel :deep(.cs-menu-item.active) { background: var(--color-accent-soft); }
.cs-menu-panel :deep(.cs-menu-item strong) { font-family: var(--font-sans); font-size: 12px; font-weight: 550; }
.cs-menu-panel :deep(.cs-menu-item small) { color: var(--color-ink-3); font-family: var(--font-sans); font-size: 10px; line-height: 1.4; }
.cs-menu-panel :deep(.cs-menu-item:disabled) { cursor: default; opacity: .55; }
</style>
