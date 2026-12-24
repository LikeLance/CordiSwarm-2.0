<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import {
  getDocument,
  GlobalWorkerOptions,
  type PDFDocumentProxy,
  type RenderTask,
} from 'pdfjs-dist/legacy/build/pdf.mjs'
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'

const props = defineProps<{ url: string }>()
GlobalWorkerOptions.workerSrc = workerUrl
const canvas = ref<HTMLCanvasElement>()
const pageNumber = ref(1)
const total = ref(0)
const busy = ref(true)
const error = ref('')
const loading = getDocument({ url: props.url, useSystemFonts: true })
let pdf: PDFDocumentProxy | undefined
let renderTask: RenderTask | undefined
let closed = false

async function draw(number: number) {
  if (!pdf || number < 1 || number > total.value) return
  busy.value = true
  try {
    const page = await pdf.getPage(number)
    const target = canvas.value
    if (closed || !target) return
    const scale = Math.min(2, 1800 / page.getViewport({ scale: 1 }).width)
    const viewport = page.getViewport({ scale })
    target.width = Math.ceil(viewport.width)
    target.height = Math.ceil(viewport.height)
    renderTask = page.render({ canvas: target, viewport })
    await renderTask.promise
    pageNumber.value = number
    target.parentElement?.parentElement?.scrollTo(0, 0)
  } catch {
    if (!closed) error.value = '页面渲染失败，请下载原文件查看。'
  } finally {
    busy.value = false
  }
}

onMounted(async () => {
  try {
    pdf = await loading.promise
    if (closed) return
    total.value = pdf.numPages
    await draw(1)
  } catch {
    if (!closed) error.value = '无法打开 PDF，请下载原文件查看。'
  }
})
onBeforeUnmount(() => {
  closed = true
  renderTask?.cancel()
  void loading.destroy()
})
</script>
<template>
  <div class="pdf-preview">
    <p v-if="error" role="alert">{{ error }}</p>
    <template v-else>
      <nav v-if="total > 1" aria-label="PDF 翻页">
        <button type="button" :disabled="busy || pageNumber <= 1" @click="draw(pageNumber - 1)">
          上一页
        </button>
        <span>{{ pageNumber }} / {{ total }}</span>
        <button type="button" :disabled="busy || pageNumber >= total" @click="draw(pageNumber + 1)">
          下一页
        </button>
      </nav>
      <p v-if="busy" role="status">正在渲染 PDF…</p>
      <canvas v-show="!busy" ref="canvas" :aria-label="'PDF 第 ' + pageNumber + ' 页'" />
    </template>
  </div>
</template>
<style scoped>
.pdf-preview {
  text-align: center;
  font-size: 13px;
}
canvas {
  width: min(100%, 810px);
  display: block;
  margin: auto;
  box-shadow: 0 2px 12px var(--color-shadow);
}
nav {
  position: sticky;
  top: -14px;
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 16px;
  background: var(--color-surface-1-solid);
  padding: 10px;
}
button {
  color: inherit;
  background: var(--color-surface-2);
  padding: 5px 12px;
  border: 1px solid var(--color-stroke-2);
  border-radius: 8px;
  cursor: pointer;
}
button:disabled {
  opacity: 0.45;
}
</style>
