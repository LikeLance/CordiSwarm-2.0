<script setup lang="ts">
import { computed, ref, nextTick, onMounted, onBeforeUnmount, watch } from 'vue'
import { Bell, Search, Activity, Radio, Command, X, ArrowUpRight, MessagesSquare } from '@lucide/vue'
import { useActivity, stateOf } from '../../stores/activity'
import { useWorkspace } from '../../stores/workspace'
import { rpc } from '../../lib/rpc'

const emit = defineEmits<{open:[id:string]; monitor:[id:string]; action:[key:string]}>()
const hub = useActivity()
const ws = useWorkspace()
const mode = ref('')
const query = ref('')
const cursor = ref(0)
const field = ref<HTMLInputElement>()
const modal = ref<HTMLDialogElement>()
const matches = ref<{ sessionId:string;title:string;snippet:string }[]>([])
const actions = computed(() => [
  ['新建日常会话','daily'],['创建科研任务','research'],['打开实时监控','monitor'],['管理插件','plugins'],
  ['切换深浅主题','theme'],['设置模型供应商','settings'],
  ...(ws.sessionId ? [['查看实验结果','results'],['查看会话画布','canvas'],['查看协作网络','network']] : []),
])
let timer: number | undefined
watch(query, q => {
  cursor.value = 0
  matches.value = []
  window.clearTimeout(timer)
  if (mode.value !== '全局搜索' || !q.trim()) return
  timer = window.setTimeout(async () => {
    const res = await rpc.call('session.ops.search',{query:q.trim(),limit:50})
    if (query.value === q && res.ok) matches.value = (res.result as {items:typeof matches.value}).items ?? []
  }, 250)
})
const entries = computed(() => {
  const key = query.value.toLowerCase().trim()
  const global = mode.value === '全局搜索'
  const source = global ? hub.sessions : mode.value === '任务通知' ? hub.notifications : hub.active
  const list = source.filter(a => [a.title,a.id,a.teamId,stateOf(a).label].join(' ').toLowerCase().includes(key))
    .map(a => ({ id:a.id,title:a.title,note:mode.value === '任务通知' ? hub.notice(a) : stateOf(a).label,cmd:'',unread:hub.notifications.includes(a) && hub.unread(a) }))
  if (global) {
    for (const m of matches.value) if (!list.some(x=>x.id===m.sessionId)) list.push({ id:m.sessionId,title:m.title,note:m.snippet,cmd:'',unread:false })
    list.unshift(...actions.value.filter(([name]) => name.includes(key)).map(([title,cmd]) => ({ id:'', title,cmd,note:'快捷操作',unread:false })))
  }
  return list
})
function display(title:string) {
  mode.value = title
  query.value = ''
  cursor.value = 0
  if (!modal.value?.open) modal.value?.showModal()
  void nextTick(() => field.value?.focus())
}
function choose(i:number, monitor = false) {
  const row = entries.value[i]
  if (!row) return
  modal.value?.close()
  if (row.cmd) emit('action',row.cmd)
  else if (monitor) emit('monitor',row.id)
  else emit('open',row.id)
}
function move(d:number) {
  const n = entries.value.length
  if (!n) return
  cursor.value = (cursor.value+d+n)%n
  void nextTick(()=> modal.value?.querySelector('.chosen')?.scrollIntoView({block:'nearest'}))
}
function shortcuts(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    if (modal.value?.open) modal.value.close()
    else display('全局搜索')
  }
}
onMounted(()=>window.addEventListener('keydown',shortcuts))
onBeforeUnmount(()=>{window.removeEventListener('keydown',shortcuts);window.clearTimeout(timer)})
</script>
<template>
  <div class="bar">
    <button class="find" aria-label="全局搜索" @click="display('全局搜索')"><Search :size="15"/><span>搜索会话与指令</span><kbd>Ctrl K</kbd></button>
    <button aria-label="活动任务" title="活动任务" @click="display('活动任务')"><Activity :size="16"/>{{hub.active.length}}</button>
    <button aria-label="任务通知" title="任务通知" @click="display('任务通知')"><Bell :size="16"/><b v-if="hub.unseen">{{hub.unseen}}</b></button>
    <button aria-label="实时监控" title="实时监控" @click="emit('action','monitor')"><Radio :size="17"/></button>
  </div>
  <Teleport to="body">
    <dialog ref="modal" :aria-label="mode" @click.self="modal?.close()" @keydown.esc.stop>
      <section>
        <header><Command :size="17"/>{{mode}}<button aria-label="关闭" @click="modal?.close()"><X :size="17"/></button></header>
        <input ref="field" v-model="query" :placeholder="mode==='全局搜索' ? '搜索目标、消息、团队或指令' : '按会话或状态筛选'"
          @keydown.down.prevent="move(1)" @keydown.up.prevent="move(-1)" @keydown.enter.prevent="!$event.isComposing && choose(cursor)" />
        <div class="entries">
          <p v-if="hub.error">连接中断，正在重连</p>
          <p v-if="!entries.length">{{mode==='任务通知' ? '暂无任务通知' : mode==='活动任务' ? '暂无活动任务' : '没有找到相关结果'}}</p>
          <div v-for="(e,i) in entries" :key="e.id || e.cmd" :class="{chosen:i===cursor}" @mousemove="cursor=i">
            <button @click="choose(i)">
              <component :is="e.cmd ? ArrowUpRight : MessagesSquare" :size="15" :class="{unread:e.unread}"/>
              <span>{{e.title}}</span><small>{{e.note}}</small>
            </button>
            <button v-if="e.id" title="在右栏监控" :aria-label="'监控 '+e.title" @click="choose(i,true)"><Radio :size="15"/></button>
          </div>
        </div>
      </section>
    </dialog>
  </Teleport>
</template>
<style scoped>
.bar,header,button,.entries>div{display:flex;align-items:center;gap:7px}
.bar{flex:1;min-width:0;container-type:inline-size}
button{color:var(--color-ink-2);padding:7px 9px;min-height:32px;cursor:pointer;background:transparent;border:0;border-radius:8px;font:inherit;font-size:13px}
button:hover,.chosen{background:var(--color-accent-soft);color:var(--color-accent-ink)}
.find{flex:1;max-width:420px;border:1px solid var(--color-stroke-1);background:var(--color-surface-2);margin-right:auto;color:var(--color-ink-3)}
kbd{margin-left:auto;border:1px solid var(--color-stroke-2);border-radius:4px;padding:1px 5px;font:11px var(--font-mono)}
b,.unread{color:var(--color-accent-ink)}
dialog{position:fixed;top:12vh;margin:0 auto;width:min(540px,92vw);background:var(--color-surface-1-solid);color:var(--color-ink-1);border:1px solid var(--color-stroke-2);padding:0;border-radius:18px;box-shadow:0 20px 90px #01092366}
dialog::backdrop{background:#0309188c;backdrop-filter:blur(5px)}
section{padding:16px}
header{font-size:14px}
header button{margin-left:auto}
input{width:100%;margin:8px 0;padding:10px;border:1px solid var(--color-stroke-1);border-radius:8px;background:var(--color-surface-2);color:inherit;font:inherit}
.entries{max-height:50vh;overflow:auto}
.entries>div{border-radius:8px}
.entries button:first-child{flex:1;min-width:0;padding:11px 10px}
span,small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
svg{flex:none}
small{margin-left:auto;max-width:40%;color:var(--color-ink-3)}
p{font-size:13px;text-align:center;color:var(--color-ink-3);padding:18px}
@container(max-width:350px){.find span,kbd{display:none}.find{flex:none}.bar button{padding-inline:5px}}
</style>