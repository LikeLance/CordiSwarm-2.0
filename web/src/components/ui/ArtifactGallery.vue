<script setup lang="ts">
import { defineAsyncComponent, computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { FileText, Image, Download, X, Copy, ExternalLink } from '@lucide/vue'
import { useWorkspace } from '../../stores/workspace'
import { rpc } from '../../lib/rpc'
const props = withDefaults(defineProps<{ embedded?: boolean }>(), { embedded: false })
const PdfPreview = defineAsyncComponent(() => import('./PdfPreview.vue'))
const ws = useWorkspace()
const expanded = ref(true)
const files = computed(() => {
  const unique = new Map<string, (typeof ws.sessionArtifacts)[number]>()
  for (const file of ws.sessionArtifacts) unique.set(file.relativePath, file)
  return [...unique.values()]
})
const selected = ref<(typeof ws.sessionArtifacts)[number] | null>(null)
const preview = ref<{
  content?: string
  contentType?: string
  downloadPath?: string
  absolutePath?: string
  previewText?: string
  hasMore?: boolean
  error?: string
} | null>(null)
const menu = ref<{ file: (typeof ws.sessionArtifacts)[number]; x: number; y: number } | null>(null)
const message = ref('')
const closeButton = ref<HTMLButtonElement>()
const sourceButton = ref<HTMLElement | null>(null)
const url = (id: string) =>
  '/artifact/' + encodeURIComponent(ws.sessionId ?? '') + '/' + encodeURIComponent(id)
const ext = (file: (typeof ws.sessionArtifacts)[number]) =>
  file.relativePath.split('.').pop()?.toLowerCase() ?? ''
const isImage = (file: (typeof ws.sessionArtifacts)[number]) =>
  ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext(file))
const name = (file: (typeof ws.sessionArtifacts)[number]) =>
  file.relativePath.split(/[\\/]/).pop() ?? file.relativePath
function close() {
  selected.value = null
  preview.value = null
  void nextTick(() => sourceButton.value?.focus())
}
async function open(file: (typeof ws.sessionArtifacts)[number], event?: Event) {
  sourceButton.value = event?.currentTarget as HTMLElement | null
  const origin = ws.sessionId
  message.value = ''
  selected.value = file
  preview.value = null
  menu.value = null
  void nextTick(() => closeButton.value?.focus())
  const result = await rpc.call('swarm.artifact.read', {
    sessionId: origin,
    artifactId: file.id,
    limit: 262144,
  })
  if (origin !== ws.sessionId || selected.value?.id !== file.id) return
  preview.value = result.ok
    ? (result.result as typeof preview.value)
    : { error: result.error ?? '读取文件失败' }
}
function context(event: MouseEvent, file: (typeof ws.sessionArtifacts)[number]) {
  menu.value = {
    file,
    x: Math.max(8, Math.min(event.clientX, window.innerWidth - 196)),
    y: Math.max(8, Math.min(event.clientY, window.innerHeight - 160)),
  }
}
async function copyAddress(file: (typeof ws.sessionArtifacts)[number], local = false) {
  let address = new URL(url(file.id), location.origin).href
  try {
    if (local) {
      const result = await rpc.call('swarm.artifact.read', {
        sessionId: ws.sessionId,
        artifactId: file.id,
        limit: 1,
      })
      if (!result.ok) throw new Error(result.error)
      address = (result.result as { absolutePath: string }).absolutePath
    }
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(address)
    else {
      const el = document.createElement('textarea')
      el.value = address
      document.body.append(el)
      el.select()
      const ok = document.execCommand('copy')
      el.remove()
      if (!ok) throw new Error('复制失败')
    }
    message.value = local ? '已复制本机文件路径' : '已复制文件地址'
  } catch {
    message.value = '复制失败，可右键文件链接复制地址'
  }
  menu.value = null
}
function key(event: KeyboardEvent) {
  if (event.key === 'Tab' && selected.value) {
    const dialog = document.querySelector('.artifact-preview')
    const controls = dialog?.querySelectorAll<HTMLElement>('button, a[href], iframe')
    if (controls?.length) {
      const first = controls[0]!
      const last = controls[controls.length - 1]!
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
  }
  if (event.key === 'Escape') {
    if (menu.value) menu.value = null
    else if (selected.value) {
      event.stopPropagation()
      close()
    }
  }
}
watch(
  () => ws.sessionId,
  () => {
    close()
    menu.value = null
    message.value = ''
  },
)
document.addEventListener('keydown', key)
onBeforeUnmount(() => document.removeEventListener('keydown', key))
</script>
<template>
  <section v-if="props.embedded || files.length" class="artifact-gallery" :class="{ 'is-embedded': props.embedded, 'is-collapsed': !expanded }" aria-label="生成的文件">
    <header class="artifact-gallery-head">
      <h3>生成的文件 <small>{{ files.length }}</small></h3>
      <button type="button" class="artifact-collapse" :aria-expanded="expanded" :title="expanded ? '收起产物区' : '展开产物区'" @click="expanded = !expanded">{{ expanded ? '收起' : '展开' }}</button>
    </header>
    <div v-if="expanded" class="artifact-gallery-body">
      <div v-if="!files.length" class="artifact-empty">当前会话还没有生成文件。执行导出、绘图或实验后，产物会出现在这里。</div>
      <div v-else class="artifact-cards">
      <a
        v-for="file in files"
        :key="file.id"
        class="artifact-card"
        :href="url(file.id)"
        @click.prevent="open(file, $event)"
        @contextmenu.prevent="context($event, file)"
        ><img v-if="isImage(file)" :src="url(file.id)" alt="" /><FileText v-else :size="28" /><span
          ><strong>{{ name(file) }}</strong
          ><small
            >{{ ext(file).toUpperCase() }} ·
            {{
              file.bytes === undefined
                ? '文件'
                : file.bytes < 1024
                  ? file.bytes + ' B'
                  : (file.bytes / 1024).toFixed(1) + ' KB'
            }}</small
          ></span
        ><ExternalLink :size="14"
      /></a>
      </div>
      <p v-if="message" role="status">{{ message }}</p>
    </div>
  </section>
  <Teleport to="body">
    <div v-if="menu" class="artifact-menu-mask" @click="menu = null" @contextmenu.prevent="menu = null">
      <div class="artifact-menu" role="menu" :style="{ left: menu.x + 'px', top: menu.y + 'px' }" @click.stop>
        <button role="menuitem" @click="open(menu.file)"><Image :size="15" />打开预览</button
        ><button role="menuitem" @click="copyAddress(menu.file)"><Copy :size="15" />复制文件地址</button
        ><button role="menuitem" @click="copyAddress(menu.file, true)"><Copy :size="15" />复制本机路径</button
        ><a role="menuitem" :href="url(menu.file.id) + '?download=1'" download @click="menu = null"
          ><Download :size="15" />下载文件</a
        >
      </div>
    </div>
    <div v-if="selected" class="artifact-veil" @click.self="close">
      <section
        class="artifact-preview"
        role="dialog"
        aria-modal="true"
        :aria-label="'文件预览 ' + name(selected)"
      >
        <header>
          <strong>{{ name(selected) }}</strong
          ><a :href="url(selected.id) + '?download=1'" download><Download :size="16" />下载</a
          ><button type="button" aria-label="复制文件地址" @click="copyAddress(selected)">
            <Copy :size="16" /></button
          ><button ref="closeButton" type="button" aria-label="关闭文件预览" @click="close">
            <X :size="19" />
          </button>
        </header>
        <div class="artifact-preview-content">
          <p v-if="!preview">正在读取文件…</p>
          <p v-else-if="preview.error" role="alert">{{ preview.error }}</p>
          <img v-else-if="isImage(selected)" :src="url(selected.id)" :alt="name(selected)" /><PdfPreview
            v-else-if="ext(selected) === 'pdf'"
            :key="selected.id"
            :url="url(selected.id)"
          /><iframe
            v-else-if="['html', 'htm'].includes(ext(selected))"
            :srcdoc="preview.content"
            sandbox=""
            title="HTML 文件预览"
          />
          <pre v-else-if="preview.content || preview.previewText">{{
            preview.previewText || preview.content
          }}</pre>
          <div v-else class="artifact-no-preview">
            <FileText :size="42" />
            <p>{{ ext(selected).toUpperCase() }} 文件已生成，可下载后使用对应程序打开。</p>
            <a :href="url(selected.id) + '?download=1'" download>下载 {{ name(selected) }}</a>
          </div>
          <p v-if="preview?.hasMore">预览显示部分内容，下载可查看完整文件。</p>
        </div>
        <footer v-if="message" role="status">{{ message }}</footer>
      </section>
    </div>
  </Teleport>
</template>
<style scoped>
.artifact-gallery {
  margin: 14px 0;
  min-width: 0;
}
.artifact-gallery.is-embedded {
  display: flex;
  height: 100%;
  min-height: 0;
  margin: 0;
  padding: 12px;
  flex-direction: column;
}
.artifact-gallery-head {
  display: flex;
  min-width: 0;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 9px;
}
.artifact-gallery h3 {
  font-size: 13px;
  font-weight: 500;
  color: var(--color-ink-2);
  min-width: 0;
  margin: 0;
}
.artifact-gallery h3 small {
  color: var(--color-ink-4);
  margin-left: 4px;
}
.artifact-collapse {
  flex: none;
  padding: 4px 8px;
  border: 1px solid var(--color-stroke-1);
  border-radius: 7px;
  background: var(--color-surface-2);
  color: var(--color-ink-3);
  font-size: 11px;
  cursor: pointer;
}
.artifact-collapse:hover { color: var(--color-ink-1); border-color: var(--color-accent); }
.artifact-gallery-body { min-height: 0; overflow: auto; }
.artifact-gallery.is-embedded .artifact-gallery-body { flex: 1 1 auto; }
.artifact-empty { padding: 24px 12px; color: var(--color-ink-3); font-size: 12px; line-height: 1.6; text-align: center; }
.artifact-cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(245px, 100%), 1fr));
  gap: 8px;
}
.artifact-card {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  padding: 12px;
  border: 1px solid var(--color-stroke-1);
  border-radius: 13px;
  background: var(--color-surface-0);
  color: var(--color-ink-2);
  text-decoration: none;
  cursor: pointer;
}
.artifact-card:hover {
  border-color: var(--color-accent);
  background: var(--color-surface-2);
}
.artifact-card > img {
  width: 44px;
  height: 44px;
  object-fit: cover;
  border-radius: 7px;
}
.artifact-card > svg {
  flex: none;
}
.artifact-card > span {
  flex: 1;
  min-width: 0;
  display: grid;
  gap: 5px;
}
.artifact-card strong {
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.artifact-card small,
.artifact-gallery p {
  font-size: 11px;
  color: var(--color-ink-3);
}
.artifact-menu-mask {
  position: fixed;
  inset: 0;
  z-index: 110;
}
.artifact-menu {
  position: fixed;
  width: 185px;
  padding: 5px;
  background: var(--color-surface-1-solid);
  border: 1px solid var(--color-stroke-2);
  border-radius: 12px;
  box-shadow: 0 10px 35px var(--color-shadow);
}
.artifact-menu button,
.artifact-menu a {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  box-sizing: border-box;
  border: 0;
  background: transparent;
  color: var(--color-ink-1);
  font: 12px var(--font-sans);
  padding: 9px;
  border-radius: 7px;
  cursor: pointer;
  text-decoration: none;
  text-align: left;
}
.artifact-menu button:hover,
.artifact-menu a:hover {
  background: var(--color-surface-2);
}
.artifact-veil {
  position: fixed;
  inset: 0;
  z-index: 100;
  background: var(--color-shadow-strong);
  display: grid;
  place-items: center;
  padding: 16px;
  backdrop-filter: blur(4px);
}
.artifact-preview {
  width: min(1000px, calc(100vw - 32px));
  height: min(850px, calc(100dvh - 32px));
  background: var(--color-surface-1-solid);
  color: var(--color-ink-1);
  border: 1px solid var(--color-stroke-2);
  border-radius: 18px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  box-shadow: 0 25px 75px var(--color-shadow-strong);
}
.artifact-preview header {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--color-stroke-1);
  min-width: 0;
}
.artifact-preview header strong {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
}
.artifact-preview header a,
.artifact-preview header button {
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--color-ink-2);
  background: var(--color-surface-2);
  border: 0;
  border-radius: 8px;
  padding: 8px;
  font-size: 12px;
  text-decoration: none;
  cursor: pointer;
}
.artifact-preview-content {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 14px;
}
.artifact-preview-content > img {
  display: block;
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  margin: auto;
}
.artifact-preview-content iframe {
  width: 100%;
  height: 100%;
  min-height: 300px;
  border: 0;
  background: white;
  border-radius: 6px;
}
.artifact-preview-content pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font: 13px/1.75 var(--font-mono);
  margin: 0;
}
.artifact-no-preview {
  display: grid;
  justify-items: center;
  align-content: center;
  gap: 15px;
  min-height: 250px;
  font-size: 13px;
  color: var(--color-ink-3);
}
.artifact-preview footer {
  padding: 9px 14px;
  color: var(--color-ink-3);
  font-size: 12px;
}
</style>
