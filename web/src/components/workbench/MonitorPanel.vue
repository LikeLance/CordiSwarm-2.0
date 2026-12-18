<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from 'vue'
import { Activity, ArrowUpRight, Radio, Layers, ChevronRight } from '@lucide/vue'
import { useActivity, stateOf, stages } from '../../stores/activity'
import { useWorkspace } from '../../stores/workspace'
import { rpc } from '../../lib/rpc'
import { startVisibleInterval } from '../../lib/visibility'
import CollaborationView from '../cluster/CollaborationView.vue'
import ResultsPanel from './ResultsPanel.vue'

defineEmits<{ open:[id:string] }>()
const hub = useActivity()
const ws = useWorkspace()
const focus = computed(() => hub.byId.get(hub.prefs.monitor || ws.sessionId || ''))
const count = (key:string) => hub.sessions.filter(a => !a.subagent && stateOf(a).key === key).length
const section = computed({ get: () => hub.section, set: value => { hub.section = value } })
const full = ref<HTMLDialogElement>()
const expanded = ref(false)
const updates = ref<{id:string; content:string; receivedAt:string; kind:string}[]>([])
const issue = ref('')
const kinds:Record<string,string> = {user:'用户',assistant:'回复',status:'状态',tool:'工具',product:'产物',context:'上下文'}
let request = 0
async function load() {
  const sessionId = focus.value?.id
  const ticket = ++request
  if (!sessionId) return
  const reply = await rpc.call('agent.session.get',{sessionId, tail:true, limit:10})
  if (ticket !== request || sessionId !== focus.value?.id) return
  issue.value = reply.ok ? '' : reply.error ?? '无法读取最新动态'
  if (reply.ok) {
    const data = reply.result as {messages: typeof updates.value}
    updates.value = data.messages.filter(m => m.kind !== 'reasoning').reverse().slice(0,5)
  }
}
watch(() => focus.value?.id, () => {
  updates.value = []
  issue.value = ''
  void load()
}, {immediate:true})
watch(section, value => { if (value === '概览') void load() })
const stop = startVisibleInterval(() => { if (section.value === '概览') void load() }, 1600)
onBeforeUnmount(() => { stop(); request++ })
</script>
<template>
  <div class="monitor">
    <div class="pick"><Radio :size="16"/><select v-model="hub.prefs.monitor" aria-label="选择监控会话">
      <option value="">跟随主会话</option>
      <option v-for="a in hub.sessions" :key="a.id" :value="a.id">{{ a.title }}</option>
    </select></div>
    <p v-if="hub.error" class="warn" role="alert">连接中断 · 最近同步 {{hub.sampled ? new Date(hub.sampled).toLocaleTimeString() : '—'}}</p>
    <template v-if="focus">
      <header><strong>{{focus.title}}</strong><span>{{ stateOf(focus).label }}</span></header>
      <div v-if="focus.id !== ws.sessionId" class="swap"><button @click="$emit('open',focus.id)">切换到主会话 <ArrowUpRight :size="14"/></button></div>
      <section v-if="focus.runId" class="progress">
        <header><span>{{stages[focus.stage ?? '']}}</span>
          <span v-if="focus.queuePosition">队列第 {{focus.queuePosition}} 位</span>
          <code v-if="focus.progress">{{focus.progress.completed}} / {{focus.progress.total}}</code>
        </header>
        <progress v-if="focus.progress?.total" :max="focus.progress.total" :value="focus.progress.completed" />
        <p>{{focus.activeOperation}}</p>
      </section>
      <p v-if="focus.error" class="warn">{{focus.error}}</p>
      <nav><button v-for="tab in ['概览','协作网络','实验结果']" :key="tab" :class="{on:section===tab}" @click="section=tab">{{tab}}</button></nav>
      <template v-if="section === '协作网络' || (section === '概览' && (focus.teamId || focus.runningSubagentCount))">
        <button class="expand" @click="expanded=true; full?.showModal()">展开网络 <ArrowUpRight :size="14"/></button>
        <dialog ref="full" @close="expanded=false">
          <button @click="full?.close()">关闭全图 ×</button>
          <CollaborationView v-if="expanded" :key="focus.id" :session-id="focus.id" :status-label="stateOf(focus).label" :poll-ms="1700"/>
        </dialog>
        <CollaborationView v-if="!expanded" compact :key="focus.id" :session-id="focus.id" :status-label="stateOf(focus).label" :poll-ms="1700"/>
      </template>
      <template v-if="section === '概览'">
        <h4><Activity :size="15"/>最新动态</h4>
        <p v-if="issue">{{issue}}</p>
        <p v-else-if="!updates.length">还没有消息</p>
        <details v-for="m in updates" :key="m.id">
          <summary>{{kinds[m.kind] ?? m.kind}} · {{new Date(m.receivedAt).toLocaleTimeString()}}</summary>
          <div>{{m.content}}</div>
          <p>{{m.content}}</p>
        </details>
      </template>
      <ResultsPanel v-else-if="section === '实验结果' && focus.runId" compact :session-id="focus.id" :run-id="focus.runId" />
      <p v-else-if="section === '实验结果'">这个会话还没有科研运行。</p>
    </template>
    <template v-else>
      <div class="scope">
        <svg viewBox="0 0 260 200" aria-hidden="true">
          <g transform="translate(130 100)" fill="none" stroke="currentColor">
            <circle v-for="r in [68,79,92]" :key="r" :r="r" opacity=".17" />
            <circle r="85" stroke-dasharray="1 5" opacity=".55" stroke-width="4"/>
            <path d="M-115 0H-70M70 0H115M0 -97V-72M0 72V97" opacity=".5"/>
            <g class="scan"><circle r="79" stroke-dasharray="78 418" stroke-width="2"/><circle cx="44" cy="66" r="3" fill="currentColor"/></g>
          </g>
        </svg>
        <div><b>{{count('running')}}</b>运行中</div>
      </div>
      <div class="counts">
        <div v-for="[key,name] in [['queued','等待执行'],['waiting','待处理'],['done','已完成']]" :key="key">
          <b>{{count(key)}}</b>{{name}}
        </div>
      </div>
      <h4><Layers :size="15"/>活动任务</h4>
      <button v-for="a in hub.active" :key="a.id" class="task" @click="hub.prefs.monitor=a.id">{{a.title}}<ChevronRight :size="15"/></button>
      <p v-if="!hub.active.length" class="empty">暂无活动任务<br/>选择会话后可在这里追踪执行进度</p>
    </template>
  </div>
</template>
<style scoped>
.monitor{min-height:0;flex:1;overflow:auto;padding:16px;color:var(--color-ink-2);font-size:13px;overflow-wrap:anywhere}
.pick,header,h4,button,nav,.counts{display:flex;align-items:center;gap:8px}
.pick,.progress{background:var(--color-surface-2);padding:10px 12px;border:1px solid var(--color-stroke-1);border-radius:10px}
.pick svg,h4 svg,code,header span{color:var(--color-accent-ink)}
select{min-width:0;flex:1;background:transparent;outline:none;font:inherit;color:var(--color-ink-1);cursor:pointer}
option{background:var(--color-surface-1-solid)}
header{justify-content:space-between;margin:18px 0 10px}
header strong,h4{color:var(--color-ink-1);font-size:14px;font-weight:600}
header span{white-space:nowrap;font-size:12px}
h4{margin:23px 0 12px}
p,.counts,.scope{font-size:12px;color:var(--color-ink-3);line-height:1.8}
.scope{position:relative;text-align:center;margin:30px auto 8px;max-width:265px;background:radial-gradient(circle,var(--color-accent-soft),transparent 65%)}
.scope svg{width:100%;color:var(--color-accent)}
.scope div{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%)}
.scan{animation:orbit 18s linear infinite}
@keyframes orbit{to{transform:rotate(360deg)}}
@media(prefers-reduced-motion:reduce){.scan{animation:none}}
b{display:block;color:var(--color-ink-1);font:500 20px/1.4 var(--font-mono)}
.scope b{font-size:36px}
.counts{justify-content:space-around;text-align:center;padding:10px 0 22px;border-bottom:1px solid var(--color-stroke-1)}
.empty{text-align:center;border:1px dashed var(--color-stroke-2);padding:24px 8px;border-radius:10px}
.progress{margin:14px 0}.progress header{margin:0}
progress{accent-color:var(--color-accent);width:100%;height:6px;margin:10px 0}
button{border:0;background:none;font:inherit;cursor:pointer;color:var(--color-ink-2);padding:7px;border-radius:6px}
.task{width:100%;justify-content:space-between;text-align:left}
button:hover,button.on,.swap button{color:var(--color-accent-ink);background:var(--color-accent-soft)}
nav{margin:15px 0;border-bottom:1px solid var(--color-stroke-1);padding-bottom:8px;gap:3px}
nav button{flex:1;justify-content:center;padding:7px 1px;font-size:12px}
details{padding:10px 0;border-bottom:1px solid var(--color-stroke-1)}
summary{cursor:pointer;color:var(--color-ink-3);font-size:11px}
details div{display:none;white-space:pre-wrap}
details p{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;color:var(--color-ink-2)}
details[open] div{display:block}details[open] p{display:none}
.warn{color:var(--color-danger-ink);margin:10px 0}
dialog{width:min(96vw,1360px);height:92vh;padding:16px;border-radius:16px;border:1px solid var(--color-stroke-2);background:var(--color-surface-1-solid);color:var(--color-ink-1);margin:auto}
dialog[open]{display:flex;flex-direction:column}
dialog::backdrop{background:#030711aa}
dialog>button,.expand{margin-left:auto;color:var(--color-accent-ink);font-size:12px}
.monitor :deep(.web-stage),.monitor :deep(.web-detail){background:var(--color-surface-1-solid);color:var(--color-ink-1);border-color:var(--color-stroke-1)}
.monitor :deep(.web-stage){min-height:0}
.monitor :deep(.web-chip){color:var(--color-accent-ink);white-space:nowrap}
.monitor :deep(.web-legend),.monitor :deep(.web-detail dt),.monitor :deep(.web-detail button){color:var(--color-ink-2)}
.monitor :deep(.web-title strong){overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.monitor :deep(.web-title){max-width:100%}
.monitor :deep(.web-legend){flex-wrap:wrap}
</style>