<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Download, FileText } from '@lucide/vue'
import { rpc } from '../../lib/rpc'
import { comparable, comparison, numberText, purposes, type Experiment } from '../../lib/results'
import { useActivity } from '../../stores/activity'
import { useWorkspace } from '../../stores/workspace'

const props = defineProps<{ sessionId: string; runId: string; compact?: boolean }>()
const hub = useActivity()
const ws = useWorkspace()
const items = ref<Experiment[]>([])
const error = ref('')
const busy = ref(true)
const opened = ref('')
const content = ref('')
const exportBusy = ref('')
const exportMessage = ref('')
const rows = computed(() => comparison(items.value))
const statuses: Record<string,string> = { pending:'等待', queued:'排队中', running:'执行中', succeeded:'已完成', failed:'失败', stopped:'已停止', paused:'已暂停', unknown:'待核实' }
let revision = 0
watch(() => [props.runId, props.sessionId, hub.byId.get(props.sessionId)?.runUpdatedAt, !!hub.error] as const, async (value, old) => {
  const req = ++revision
  if (value[0] !== old?.[0] || value[1] !== old?.[1]) {
    items.value = []
    opened.value = ''
    busy.value = true
  }
  const res = await rpc.call('swarm.run.results', { sessionId: props.sessionId, runId: props.runId })
  if (req !== revision) return
  busy.value = false
  error.value = res.ok ? '' : res.error ?? '读取结果失败'
  if (res.ok) items.value = (res.result as { experiments: Experiment[] }).experiments
}, { immediate:true })
async function show(id: string) {
  if (opened.value === id) { opened.value = ''; return }
  opened.value = id
  content.value = '正在读取…'
  const reply = await rpc.call('swarm.artifact.read', { sessionId: props.sessionId, artifactId:id, limit:65536 })
  if (id !== opened.value) return
  const data = reply.result as { content?: string; hasMore?: boolean }
  content.value = reply.ok ? (data.content ?? '') + (data.hasMore ? '\n… 仅预览前 64 KiB' : '') : reply.error ?? '读取失败'
}
async function download(format:'md'|'csv'|'pdf'|'docx') {
  exportBusy.value = format
  exportMessage.value = ''
  const reply = await rpc.call('swarm.run.export', { sessionId: props.sessionId, runId: props.runId, format })
  exportBusy.value = ''
  if (!reply.ok) {
    exportMessage.value = reply.error ?? '导出失败'
    return
  }
  const artifact = (reply.result as { artifact?: { relativePath?: string } } | undefined)?.artifact
  exportMessage.value = artifact?.relativePath ? `已导出到 ${artifact.relativePath}` : '已导出并登记为会话产物'
  await ws.refreshSession()
}
const bars = computed(() => rows.value.filter(r => r.delta !== undefined))
function range(metric: NonNullable<(typeof rows.value)[number]['metric']>) {
  return Math.max(1e-12, ...bars.value.filter(r => r.metric && comparable(r.metric, metric)).map(r => Math.abs(r.delta!)))
}
</script>
<template>
  <section class="evidence" :class="{ compact }" aria-label="实验结果">
    <header><strong>实验对比</strong>
      <button v-for="format in ['md','csv','pdf','docx'] as const" :key="format" :disabled="!items.length || !!exportBusy" @click="download(format)">
        <Download :size="13"/>{{ exportBusy === format ? '导出中…' : format === 'md' ? 'Markdown' : format === 'csv' ? 'CSV' : format.toUpperCase() }}
      </button>
    </header>
    <p v-if="exportMessage" role="status">{{ exportMessage }}</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-else-if="busy">读取实验记录…</p>
    <p v-else-if="!items.length">本次运行尚无实验记录</p>
    <template v-else>
      <p>差值为当前值减去同数据集、划分和单位的基线值。缺少单位、缺测或不可比时显示 —。</p>
      <div v-for="(r,i) in bars" :key="i" class="bars">
        <span>{{r.exp.title}} · {{r.name}}</span>
        <i><b :class="{ neg:r.delta! < 0 }" :style="{ width:Math.abs(r.delta!) / range(r.metric!) * 50 + '%' }" /></i>
        <code>{{numberText(r.delta)}}</code>
      </div>
      <article v-for="exp in items" :key="exp.id">
        <header><small>{{ purposes[exp.purpose] }}</small><strong>{{ exp.title }}</strong>{{ statuses[exp.status] ?? exp.status }}</header>
        <p v-if="exp.failureCount">尝试 {{exp.attempt}} 次 · 失败 {{exp.failureCount}} 次</p>
        <p v-if="exp.error">{{ exp.error }}</p>
        <div v-for="(r,i) in rows.filter(row => row.exp.id === exp.id)" :key="i" class="metric">
          <span>{{ r.name }} <small>{{ r.metric?.unit }}</small></span>
          <button :disabled="!r.metric?.artifactId" title="查看原始指标" @click="r.metric && show(r.metric.artifactId)">{{ numberText(r.metric?.value) }}</button>
          <code :title="r.base">Δ {{ numberText(r.delta) }}</code>
          <small v-if="r.metric">{{r.metric.datasetRef}} · {{r.metric.split}}</small>
        </div>
        <div class="links">
          <button v-for="a in exp.artifacts.filter(a => ['metrics','log','code'].includes(a.kind))" :key="a.id" :title="a.relativePath" @click="show(a.id)">
            <FileText :size="12"/>{{ a.kind === 'log' ? '日志' : a.kind === 'code' ? '代码' : '指标' }}
          </button>
        </div>
        <pre v-if="exp.artifacts.some(a => a.id === opened)">{{content}}</pre>
      </article>
    </template>
  </section>
</template>
<style scoped>
.evidence{font-size:13px;max-width:950px;margin:0 auto;padding:18px;overflow-wrap:anywhere;color:var(--color-ink-1)}
.compact{padding:4px 0;font-size:12px}
article{background:var(--color-surface-1);border:1px solid var(--color-stroke-1);border-radius:12px;padding:14px;margin:12px 0}
header,.links,button{display:flex;align-items:center;gap:7px;flex-wrap:wrap}
header strong{flex:1;font-weight:600}
button{color:var(--color-accent-ink);font:inherit;border:1px solid var(--color-stroke-2);padding:4px 7px;background:var(--color-surface-2);border-radius:6px;cursor:pointer}
button:disabled{opacity:.55}
p,small{color:var(--color-ink-3);font-size:12px;margin:10px 0}
.metric,.bars{display:grid;grid-template-columns:1fr auto minmax(70px,auto);gap:6px;align-items:center;padding:6px 0}
.metric{border-top:1px solid var(--color-stroke-1)}
.metric small{grid-column:1/-1;margin:0;font-size:11px}
.bars{grid-template-columns:1fr 1fr auto}
.bars i{position:relative;height:6px;background:var(--color-surface-3)}
.bars b{position:absolute;left:50%;height:100%;background:var(--color-accent);border-radius:3px}
.bars b.neg{left:auto;right:50%;background:#a88bff}
code{text-align:right}
pre{font-size:11px;white-space:pre-wrap;max-height:230px;overflow:auto;margin:10px 0 0}
</style>
