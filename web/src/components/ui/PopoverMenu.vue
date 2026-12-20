<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue'
import { placePopover, type PopoverPlacement } from '../../lib/popover'

const props = withDefaults(defineProps<{
  label: string; title?: string; align?: 'left' | 'right'; panelWidth?: number
}>(), { align: 'left', panelWidth: 288 })
const emit = defineEmits<{ open: [] }>()
const id = useId()
const open = ref(false)
const trigger = ref<HTMLButtonElement>()
const panel = ref<HTMLElement>()
const scroll = ref<HTMLElement>()
const content = ref<HTMLElement>()
const position = ref<PopoverPlacement>()
const above = ref(false)
const below = ref(false)
let byKeyboard = false

const style = computed(() => {
  const p = position.value
  if (!p) return { visibility: 'hidden' as const, width: props.panelWidth + 'px' }
  return { left: p.left + 'px', top: p.top + 'px', width: p.width + 'px', '--menu-height': p.maxHeight + 'px' }
})

function updateEdges() {
  const box = scroll.value
  if (!box) return
  above.value = box.scrollTop > 2
  below.value = box.scrollHeight - box.clientHeight - box.scrollTop > 2
}

function place() {
  if (!trigger.value || !content.value) return
  const rect = trigger.value.getBoundingClientRect()
  const viewport = window.visualViewport
  const x = viewport?.offsetLeft ?? 0
  const y = viewport?.offsetTop ?? 0
  const next = placePopover({
    trigger: { left: rect.left - x, right: rect.right - x, top: rect.top - y, bottom: rect.bottom - y },
    viewport: { width: viewport?.width || window.innerWidth, height: viewport?.height || window.innerHeight },
    panel: { width: props.panelWidth, height: content.value.scrollHeight + 16 },
    align: props.align,
  })
  position.value = { ...next, left: next.left + x, top: next.top + y }
  void nextTick(updateEdges)
}

function toggle(event: MouseEvent) {
  byKeyboard = event.detail === 0
  open.value = !open.value
}
function close() { open.value = false }
function outside(event: Event) {
  const target = event.target as Node
  if (!trigger.value?.contains(target) && !panel.value?.contains(target)) close()
}
function onKey(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    close()
    trigger.value?.focus({ preventScroll: true })
    return
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) ||
      (event.target instanceof HTMLElement && event.target.matches('input,select,textarea'))) return
  const buttons = [...panel.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []]
    .filter(item => item.getClientRects().length)
  if (!buttons.length) return
  event.preventDefault()
  const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
    event.key === 'ArrowDown' ? (current + 1) % buttons.length : (current <= 0 ? buttons.length : current) - 1
  buttons[next]?.focus()
}

// 仅活动菜单订阅滚动与尺寸。内容和触发器分别测量，避免用截断后的面板高度反推位置。
watch(open, async (visible, _, cleanup) => {
  if (!visible) { position.value = undefined; return }
  emit('open')
  const events = new AbortController()
  const { signal } = events
  let frame = 0
  function schedule(event?: Event) {
    if (frame || (event?.target instanceof Node && panel.value?.contains(event.target))) return
    frame = requestAnimationFrame(() => { frame = 0; place() })
  }
  const observer = new ResizeObserver(() => schedule())
  cleanup(() => {
    events.abort()
    observer.disconnect()
    cancelAnimationFrame(frame)
  })
  document.addEventListener('pointerdown', outside, { signal, capture: true })
  document.addEventListener('focusin', outside, { signal })
  document.addEventListener('keydown', onKey, { signal, capture: true })
  window.addEventListener('resize', schedule, { signal })
  window.addEventListener('scroll', schedule, { signal, capture: true })
  window.visualViewport?.addEventListener('resize', schedule, { signal })
  window.visualViewport?.addEventListener('scroll', schedule, { signal })
  await nextTick()
  if (!trigger.value || !content.value || !open.value) return
  place()
  observer.observe(trigger.value)
  observer.observe(content.value)
  await nextTick()
  if (byKeyboard) panel.value?.focus({ preventScroll: true })
})
</script>

<template>
  <div class="cs-menu">
    <button ref="trigger" type="button" class="cs-menu-trigger" :aria-label="label" :title="title ?? label"
      aria-haspopup="menu" :aria-expanded="open" :aria-controls="open ? id : undefined" @click="toggle">
      <slot name="trigger" :open="open" />
    </button>
    <Teleport to="body">
      <div v-if="open" :id="id" ref="panel" class="cs-menu-panel" role="menu" tabindex="-1"
        :aria-label="label" :style="style" :class="{ 'is-up': position?.up, above, below }">
        <div ref="scroll" class="cs-menu-scroll" @scroll.passive="updateEdges">
          <div ref="content" class="cs-menu-content" @click="close">
            <slot :close="close" />
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.cs-menu { position: relative; display: inline-flex; min-width: 0; max-width: 100%; }
.cs-menu-trigger { display:inline-flex; min-width:0; align-items:center; height:30px; gap:6px; padding:0 9px; border:1px solid transparent; border-radius:9px; background:transparent; color:var(--color-ink-2); cursor:pointer; font: 500 13px var(--font-sans); }
.cs-menu-trigger :deep(svg) { flex:none; }
.cs-menu-trigger :deep(span) { min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.cs-menu-trigger:hover { border-color:var(--color-stroke-1); background:var(--color-surface-2); color:var(--color-ink-1); }
.cs-menu-trigger[aria-expanded=true] { border-color:var(--color-accent-line); background:var(--color-accent-soft); color:var(--color-accent-ink); }
.cs-menu-panel { position:fixed; z-index:100; box-sizing:border-box; max-width:calc(100vw - 16px); overflow:hidden; border-radius:15px; background:var(--color-surface-1-solid); border:1px solid var(--color-stroke-2); color:var(--color-ink-1); box-shadow:0 16px 44px #010a202b, 0 3px 9px #010a2017; outline:none; }
.cs-menu-panel.is-up { transform:translateY(-100%); }
.cs-menu-scroll { max-height:calc(var(--menu-height, 100dvh) - 2px); overflow:auto; overscroll-behavior:contain; padding:7px; scroll-padding:14px; }
.cs-menu-panel::before,.cs-menu-panel::after { position:absolute; left:0; right:0; height:19px; content:""; pointer-events:none; opacity:0; z-index:2; background:linear-gradient(var(--color-surface-1-solid),transparent); }
.cs-menu-panel::before { top:0; }
.cs-menu-panel::after { bottom:0; transform:rotate(180deg); }
.cs-menu-panel.above::before,.cs-menu-panel.below::after { opacity:1; }
.cs-menu-content { display:grid; gap:3px; grid-template-columns:minmax(0,1fr); overflow-wrap:anywhere; }
.cs-menu-content :deep(.cs-menu-item) { position:relative; display:grid; grid-template-columns:minmax(0,1fr); align-content:center; gap:3px; width:100%; padding:9px 12px; min-height:36px; border:0; border-radius:9px; background:transparent; color:var(--color-ink-1); cursor:pointer; text-align:left; white-space:normal; overflow-wrap:anywhere; }
.cs-menu-content :deep(.cs-menu-item:hover) { background:var(--color-surface-2); }
.cs-menu-content :deep(.cs-menu-item.active) { background:var(--color-accent-soft); color:var(--color-accent-ink); padding-right:29px; }
.cs-menu-content :deep(.cs-menu-item.active::after) { content:""; position:absolute; width:6px; height:11px; top:13px; right:15px; border:solid currentColor; border-width:0 1.8px 1.8px 0; transform:rotate(45deg); }
.cs-menu-content :deep(.cs-menu-item strong) { font:550 13px/1.5 var(--font-sans); }
.cs-menu-content :deep(.cs-menu-item small) { font:400 12px/1.5 var(--font-sans); color:var(--color-ink-3); }
.cs-menu-content :deep(.cs-menu-item:disabled) { cursor:default; opacity:.55; }
.cs-menu-content :deep(button:focus-visible) { outline:2px solid var(--color-accent); outline-offset:-2px; }
.cs-menu-content :deep(:is(.cs-menu-section,.cs-menu-label)) { display:block; color:var(--color-ink-3); font:500 12px/1.5 var(--font-sans); margin:0; padding:6px 10px 3px; }
.cs-menu-content :deep(:is(.cs-menu-section,.cs-menu-label):not(:first-child)) { padding-top:10px; margin-top:4px; border-top:1px solid var(--color-stroke-1); }
</style>
