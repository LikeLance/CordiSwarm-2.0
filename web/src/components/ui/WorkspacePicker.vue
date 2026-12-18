<script setup lang="ts">
/**
 * 工作区文件选择器：在运行时注册的工作区内浏览目录，选中文件或目录。
 * 数据来自真实 RPC（workspace.list 的注册表 + workspace.list_dir 的一层目录项）。
 */
import { computed, ref, watch } from 'vue'
import { useWorkspace } from '../../stores/workspace'
import { APP_ICONS, ICON_SIZE, ICON_STROKE_WIDTH } from '../../lib/icons'

const props = withDefaults(defineProps<{ mode?: 'file' | 'dir'; label?: string }>(), { mode: 'file', label: '选择' })
const emit = defineEmits<{ pick: [path: string, kind: 'file' | 'dir']; close: [] }>()

const ws = useWorkspace()
const rootPath = ref<string>('')
const cwd = ref<string>('')
const entries = ref<Array<{ name: string; kind: 'dir' | 'file' }>>([])
const busy = ref(false)
const error = ref('')
const selected = ref<{ path: string; kind: 'dir' | 'file' } | null>(null)

const relative = computed(() => (rootPath.value && cwd.value.startsWith(rootPath.value)
  ? cwd.value.slice(rootPath.value.length).replace(/^[\\/]/, '')
  : ''))

async function list(path: string): Promise<void> {
  busy.value = true
  const reply = await ws.listDirectory(path)
  busy.value = false
  if (!reply) {
    error.value = '目录不可读'
    entries.value = []
    return
  }
  error.value = ''
  cwd.value = path
  entries.value = reply
  selected.value = null
}

function join(base: string, name: string): string {
  return base.endsWith('/') || base.endsWith('\\') ? `${base}${name}` : `${base}/${name}`
}

async function chooseRoot(id: string): Promise<void> {
  const workspace = ws.runtimeWorkspaces.find((item) => item.id === id)
  if (!workspace) return
  rootPath.value = workspace.path
  await list(workspace.path)
}

function openEntry(entry: { name: string; kind: 'dir' | 'file' }): void {
  const path = join(cwd.value, entry.name)
  if (entry.kind === 'dir' && props.mode === 'dir') {
    selected.value = { path, kind: 'dir' }
    void path
    return
  }
  if (entry.kind === 'dir') {
    void list(path)
    return
  }
  selected.value = { path, kind: 'file' }
}

function up(): void {
  const parent = cwd.value.replace(/[\\/][^\\/]*$/, '')
  if (parent === cwd.value || parent.length < 2) return
  // 越过注册根时回到根目录；未选根（rootPath 为空）时按普通文件系统向上导航
  if (rootPath.value && parent.length < rootPath.value.length) {
    void list(rootPath.value)
    return
  }
  void list(parent)
}

function confirm(): void {
  if (!selected.value) return
  emit('pick', selected.value.path, selected.value.kind)
  emit('close')
}

watch(
  () => ws.runtimeWorkspaces.length,
  (length) => {
    if (length > 0 && !rootPath.value) void chooseRoot(ws.runtimeWorkspaces[0]!.id)
  },
  { immediate: true },
)
</script>

<template>
  <div class="wp-backdrop" @click.self="emit('close')">
    <div class="wp-panel" role="dialog" aria-label="选择工作区文件">
      <header class="wp-head">
        <strong>{{ props.mode === 'dir' ? '添加内容' : '添加附件' }}</strong>
        <span v-if="relative" class="wp-path">{{ relative }}</span>
        <button class="wp-icon" type="button" aria-label="关闭" title="关闭" @click="emit('close')">×</button>
      </header>
      <div class="wp-roots">
        <button
          v-for="workspace in ws.runtimeWorkspaces"
          :key="workspace.id"
          type="button"
          class="wp-root"
          :class="{ active: workspace.path === rootPath }"
          @click="chooseRoot(workspace.id)"
        >{{ workspace.name }}</button>
        <span v-if="!ws.runtimeWorkspaces.length" class="wp-empty">尚未注册工作区：请先在侧栏添加工作区目录</span>
      </div>
      <div class="wp-body">
        <button v-if="cwd && cwd !== rootPath" class="wp-entry" type="button" @click="up">
          <component :is="APP_ICONS.back" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />上级目录
        </button>
        <button
          v-for="entry in entries"
          :key="entry.name"
          class="wp-entry"
          :class="{ active: selected?.path === join(cwd, entry.name) }"
          type="button"
          @click="openEntry(entry)"
        >
          <component :is="entry.kind === 'dir' ? APP_ICONS.folder : APP_ICONS.book" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
          <span>{{ entry.name }}</span>
        </button>
        <div v-if="busy" class="wp-empty">读取中…</div>
        <div v-else-if="error" class="wp-empty" role="alert">{{ error }}</div>
        <div v-else-if="!entries.length" class="wp-empty">空目录</div>
      </div>
      <footer class="wp-foot">
        <span class="wp-selected">{{ selected?.path ?? '未选择' }}</span>
        <button class="wp-confirm" type="button" :disabled="!selected" @click="confirm">{{ props.label }}</button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.wp-backdrop { position: fixed; z-index: 40; inset: 0; display: grid; place-items: center; background: rgb(0 0 0 / 28%); }
.wp-panel { display: flex; width: min(620px, calc(100vw - 48px)); max-height: min(560px, calc(100vh - 80px)); flex-direction: column; overflow: hidden; border: 1px solid var(--color-stroke-1); border-radius: 16px; background: var(--color-surface-0); box-shadow: 0 18px 48px var(--color-shadow); }
.wp-head { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-bottom: 1px solid var(--color-stroke-1); }
.wp-head strong { font-size: 13px; }
.wp-path { min-width: 0; flex: 1; overflow: hidden; color: var(--color-ink-3); font-family: var(--font-mono); font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
.wp-icon { width: 26px; height: 26px; border: 0; border-radius: 50%; background: transparent; color: var(--color-ink-2); cursor: pointer; font-size: 16px; }
.wp-icon:hover { background: var(--color-surface-2); }
.wp-roots { display: flex; flex-wrap: wrap; gap: 6px; padding: 10px 14px 0; }
.wp-root { height: 26px; padding: 0 10px; border: 1px solid var(--color-stroke-1); border-radius: 13px; background: transparent; color: var(--color-ink-2); cursor: pointer; font-family: var(--font-sans); font-size: 12px; }
.wp-root.active { border-color: var(--color-accent); color: var(--color-accent-ink); }
.wp-body { display: flex; min-height: 0; flex: 1; flex-direction: column; gap: 2px; overflow-y: auto; padding: 10px 14px; }
.wp-entry { display: flex; align-items: center; gap: 8px; height: 30px; padding: 0 8px; border: 0; border-radius: 8px; background: transparent; color: var(--color-ink-1); cursor: pointer; font-family: var(--font-sans); font-size: 12.5px; text-align: left; }
.wp-entry:hover { background: var(--color-surface-2); }
.wp-entry.active { background: var(--color-accent-soft); }
.wp-empty { padding: 12px 8px; color: var(--color-ink-3); font-size: 12px; }
.wp-foot { display: flex; align-items: center; gap: 10px; justify-content: space-between; padding: 10px 14px; border-top: 1px solid var(--color-stroke-1); }
.wp-selected { min-width: 0; flex: 1; overflow: hidden; color: var(--color-ink-3); font-family: var(--font-mono); font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
.wp-confirm { height: 30px; padding: 0 14px; border: 0; border-radius: 15px; background: var(--color-accent); color: var(--color-on-accent); cursor: pointer; font-family: var(--font-sans); font-size: 12px; }
.wp-confirm:disabled { cursor: default; opacity: .4; }
</style>
