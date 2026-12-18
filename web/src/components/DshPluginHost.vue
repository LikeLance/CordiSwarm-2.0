<script setup lang="ts">
/**
 * DSH 客户端插件宿主：在 Vue 里挂一个 React 岛，渲染 DSH 检出里的真实 UI 插件。
 *
 * 挂载时按运行时配置装载（window.__CS_DSH_HOME__ → VITE_DSH_HOME）；未配置时只显示
 * 诚实空态，不发请求。卸载时先 root.unmount() 释放 React 根，再释放宿主插件图
 * （effect 反向级联注销 slot 登记）。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { DSH_HOME_HINT, DSH_UNCONFIGURED_MESSAGE, loadDshPluginHost } from '../lib/dsh-host'
import type { DshPluginHostHandle } from '../lib/dsh-host'
import { useDshPlugins } from '../stores/dsh-plugins'
import { useWorkspace } from '../stores/workspace'

const container = ref<HTMLElement | null>(null)
const plugins = useDshPlugins()
const workspace = useWorkspace()
let handle: DshPluginHostHandle | null = null
let stop: (() => void) | null = null
let disposed = false

/** 把宿主的真实快照写进 store。 */
function publish(): void {
  if (handle !== null) plugins.apply(handle.snapshot())
}

onMounted(async () => {
  const target = container.value
  if (target === null) return
  plugins.startLoad()
  const loaded = await loadDshPluginHost()
  if (disposed) {
    if (loaded.phase === 'ready') loaded.handle.unmount()
    return
  }
  plugins.settle(loaded.phase, loaded.home, loaded.error ?? '')
  if (loaded.phase !== 'ready') return
  handle = loaded.handle
  stop = handle.subscribe(publish)
  handle.setSession(workspace.sessionId ?? null)
  handle.mount(target)
  publish()
})

watch(
  () => workspace.sessionId,
  (id) => { handle?.setSession(id ?? null) },
)

onBeforeUnmount(() => {
  disposed = true
  stop?.()
  stop = null
  handle?.unmount()
  handle = null
  plugins.clear()
})
</script>

<template>
  <div class="dsh-plugin-host">
    <template v-if="plugins.phase === 'unconfigured'">
      <p class="dsh-plugin-host-empty" role="status">{{ DSH_UNCONFIGURED_MESSAGE }}</p>
      <p class="dsh-plugin-host-hint">{{ DSH_HOME_HINT }}</p>
    </template>
    <p v-else-if="plugins.error" class="dsh-plugin-host-error" role="alert">{{ plugins.error }}</p>
    <div ref="container" class="dsh-plugin-host-island" />
  </div>
</template>

<style scoped>
.dsh-plugin-host { display: flex; height: 100%; min-height: 0; flex-direction: column; }
.dsh-plugin-host-empty { margin: 0; padding: 8px; border: 1px dashed var(--color-border, rgba(15, 18, 24, 0.18)); border-radius: 8px; color: var(--color-text-secondary, #4a4f57); font-size: 11px; }
.dsh-plugin-host-hint { margin: 6px 0 0; color: var(--color-text-tertiary, #8a9099); font-size: 10.5px; line-height: 1.5; }
.dsh-plugin-host-error { margin: 0 0 6px; padding: 6px 8px; border: 1px solid var(--color-danger, #d64545); border-radius: 8px; color: var(--color-danger, #d64545); font-size: 10.5px; }
.dsh-plugin-host-island { display: flex; min-height: 0; flex: 1 1 auto; flex-direction: column; }
</style>
