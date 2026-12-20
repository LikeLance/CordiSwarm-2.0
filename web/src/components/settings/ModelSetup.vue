<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { ArrowRight, Check, ChevronDown, Cpu, KeyRound, LoaderCircle, X } from '@lucide/vue'
import { rpc } from '../../lib/rpc'
import { macDesktop } from '../../lib/desktop'
import { useLlm } from '../../stores/llm'

const emit = defineEmits<{ close: [] }>()
const llm = useLlm()
const dialog = ref<HTMLDialogElement>()
const options = [
  { id: 'openai', name: 'OpenAI', base: 'https://api.openai.com/v1' },
  { id: 'deepseek', name: 'DeepSeek', base: 'https://api.deepseek.com' },
  { id: 'compatible', name: '兼容服务', base: '' },
  { id: 'ollama', name: 'Ollama', base: 'http://127.0.0.1:11434/v1' },
]
const choice = ref(options[0]!)
const custom = computed(() => choice.value.id === 'compatible')
const local = computed(() => choice.value.id === 'ollama')
const token = ref('')
const base = ref('')
const protocol = ref('openai-chat')
const model = ref('')
const models = ref<string[]>([])
const picker = ref<HTMLDetailsElement>()
const query = ref('')
const available = computed(() => models.value.filter(id => id.toLowerCase().includes(query.value.trim().toLowerCase())))
function pick(id: string) {
  model.value = id
  query.value = ''
  if (picker.value) {
    picker.value.open = false
    picker.value.querySelector('summary')?.focus()
  }
}
const busy = ref('')
const error = ref('')
const hint = ref('')
const needsKey = computed(() => !local.value && !custom.value)
const ready = computed(() => base.value.trim() && (!needsKey.value || token.value.trim()))

function clearResults() {
  error.value = hint.value = ''
  query.value = ''
  models.value = []
}
function choose(option: typeof options[number]) {
  choice.value = option
  clearResults()
  const provider = llm.providers.find(p => p.id === option.id)
  base.value = custom.value ? (provider?.baseUrl || '') : option.base
  protocol.value = 'openai-chat'
  token.value = ''
  model.value = provider?.baseUrl === base.value ? provider.defaultModel : ''
}
function fields() {
  return {
    id: choice.value.id, name: choice.value.name,
    baseUrl: base.value.trim().replace(/\/+$/, ''), protocol: protocol.value,
    kind: local.value ? 'local' : 'remote', requiresKey: !!token.value.trim(),
    apiKey: token.value.trim(), defaultModel: model.value.trim(),
  }
}
async function discover() {
  busy.value = 'discover'
  clearResults()
  try {
    const result = await rpc.call('llm.provider.preview', fields())
    const data = result.result as { models?: string[], error?: string } | undefined
    if (!result.ok || data?.error) {
      error.value = data?.error || result.error || '连接失败'
      return
    }
    models.value = data?.models || []
    if (models.value.length === 1) model.value = models.value[0]!
    if (models.value.length > 1) {
      await nextTick()
      picker.value?.scrollIntoView({block:'nearest'})
    }
    hint.value = models.value.length ? `已连接 · 读取到 ${models.value.length} 个模型，请选择可对话的模型` : '模型列表为空，可手动填写模型 ID'
  } finally { busy.value = '' }
}
async function save() {
  busy.value = 'save'
  error.value = ''
  try {
    const config = fields()
    const list = [...new Set([config.defaultModel, ...models.value])]
    if (!await llm.upsertProvider({ ...config, models: list }) ||
        !await llm.select(config.id, config.defaultModel, undefined, config.protocol)) {
      error.value = llm.error || '配置保存失败'
      return
    }
    token.value = ''
    await llm.load()
    dialog.value?.close()
  } finally { busy.value = '' }
}
onMounted(() => {
  choose(options.find(p => p.id === llm.status?.provider) || options[0]!)
  dialog.value?.showModal()
})
</script>

<template>
  <dialog ref="dialog" aria-labelledby="setup-title" @close="emit('close')" @cancel="busy && $event.preventDefault()">
    <form @submit.prevent="save">
      <header>
        <svg width="38" height="38" viewBox="0 0 40 40" fill="none" aria-hidden="true">
          <rect width="40" height="40" rx="11" fill="#0b1630"/>
          <path d="M30 14 20 8 9 14v12l11 6 10-6M9 14l11 6m0 12V20l10-6" stroke="#55dcf8" stroke-width="2.3" stroke-linejoin="round"/>
          <circle cx="20" cy="20" r="4" fill="#a99bff"/><circle cx="30" cy="14" r="3" fill="#65e7fc"/><circle cx="30" cy="26" r="3" fill="#a99bff"/>
        </svg>
        <strong>CordiSwarm <small>2.0</small></strong>
        <button class="close" type="button" aria-label="稍后配置" :disabled="!!busy" @click="dialog?.close()"><X :size="18" /></button>
      </header>
      <h2 id="setup-title">连接你的 AI 模型</h2>
      <p>选择模型服务，用自己的账号开始对话和科研任务。</p>
      <fieldset :disabled="!!busy">
        <div class="choices">
          <button v-for="item in options" :key="item.id" type="button" :aria-pressed="choice.id === item.id" @click="choose(item)">{{ item.name }}</button>
        </div>
        <label v-if="custom">服务地址（Base URL）
          <input v-model="base" type="url" placeholder="https://…/v1 或 http://127.0.0.1:端口/v1" required @input="clearResults">
        </label>
        <p v-else class="endpoint">{{ local ? '请先启动本机 Ollama 服务' : '服务地址' }} · {{ base }}</p>
        <label v-if="custom || choice.id === 'openai'">接口协议
          <select v-model="protocol" @change="clearResults">
            <option value="openai-chat">Chat Completions</option>
            <option value="openai-responses">Responses</option>
          </select>
        </label>
        <label v-if="!local"><span><KeyRound :size="15"/> API Key {{ custom ? '（可选）' : '' }}</span>
          <input v-model="token" autofocus autocomplete="off" spellcheck="false" type="password" :required="needsKey" placeholder="粘贴该服务的 API 密钥" @input="clearResults">
        </label>
        <div class="model-row">
          <label><span><Cpu :size="15"/> 模型 ID</span>
            <input v-model="model" required placeholder="手动输入或读取模型" autocomplete="off">
          </label>
          <button type="button" :disabled="!ready" @click="discover"><LoaderCircle v-if="busy === 'discover'" class="spin" :size="15"/>读取模型</button>
        </div>
        <details v-if="models.length > 1" ref="picker" class="select-model" open>
          <summary>可用模型 · {{ models.length }}<ChevronDown :size="14"/></summary>
          <input v-if="models.length > 6" v-model="query" type="search" placeholder="搜索模型" aria-label="搜索可用模型"
            @keydown.enter.prevent="!$event.isComposing && available.length === 1 && pick(available[0]!)">
          <div class="model-options">
            <button v-for="id in available" :key="id" type="button" :aria-pressed="id === model" @click="pick(id)">
              <span>{{ id }}</span><Check v-if="id === model" :size="15"/>
            </button>
            <p v-if="!available.length" role="status">没有匹配的模型，可在上方手动填写 ID。</p>
          </div>
        </details>
        <p v-if="error" role="alert">{{ error }}</p>
        <p v-else-if="hint" class="success" role="status"><Check :size="14"/> {{ hint }}</p>
        <p class="note" v-if="local">模型由本机 Ollama 提供，请先在本机准备所需模型。</p>
        <p class="note" v-else>{{ macDesktop ? '密钥将保存在 Mac 钥匙串中。' : 'Windows 会为当前账户加密保存密钥。' }}所选服务可能按用量收费。</p>
        <footer>
          <button type="button" class="later" @click="dialog?.close()">稍后配置</button>
          <button class="start" type="submit" :disabled="!ready || !model.trim()">{{ busy === 'save' ? '正在保存…' : '保存并进入工作台' }}<ArrowRight :size="16"/></button>
        </footer>
      </fieldset>
    </form>
  </dialog>
</template>

<style scoped>
dialog { margin:auto; padding:0; width:min(490px, 94vw); max-height:94dvh; overflow:auto; border-radius:22px; background:var(--color-surface-1-solid); color:var(--color-ink-1); border:1px solid var(--color-stroke-2); box-shadow:0 30px 100px #01071566; }
dialog::backdrop { background:#030a1b85; backdrop-filter:blur(6px); }
form { padding:26px 30px; background:radial-gradient(ellipse 370px 160px at 85% 0%, #5486fa18, transparent); }
header, footer, button, label span, .success, .model-row { display:flex; align-items:center; gap:8px; }
header strong { font-size:17px; letter-spacing:-.4px; } small { font-weight:500; color:var(--color-ink-3); }
h2 { font-size:24px; font-weight:650; margin:19px 0 3px; letter-spacing:-.6px; }
p { color:var(--color-ink-2); font-size:13px; line-height:1.65; overflow-wrap:anywhere; }
fieldset { margin:0; padding:0; min-width:0; border:0; }
.choices { display:grid; grid-template-columns:repeat(4,1fr); margin:20px 0 9px; gap:6px; }
button, input, select { font:inherit; font-size:13px; padding:0 12px; min-height:39px; min-width:0; border-radius:10px; border:1px solid var(--color-stroke-2); background:var(--color-surface-1-solid); color:inherit; }
button { cursor:pointer; justify-content:center; white-space:nowrap; font-weight:550; }
.choices button { padding:0 3px; }
button:hover, button[aria-pressed="true"] { border-color:var(--color-accent); background:var(--color-accent-soft); color:var(--color-accent-ink); }
button:disabled, fieldset:disabled button { opacity:.5; cursor:default; }
.close, .later { background:transparent; border-color:transparent; color:var(--color-ink-2); }
.close { margin-left:auto; padding:0; width:32px; min-height:32px; }
label { display:grid; gap:6px; min-width:0; margin-top:13px; font-size:13px; font-weight:520; }
input, select { width:100%; outline-offset:1px; font-weight:400; }
input:focus, select:focus { outline:2px solid var(--color-accent); }
.model-row { align-items:flex-end; } .model-row label { flex:1; }
.select-model { margin-top:10px; border-radius:12px; border:1px solid var(--color-stroke-2); background:var(--color-surface-0); padding:6px; }
.select-model summary { display:flex; align-items:center; justify-content:space-between; padding:5px 7px; cursor:pointer; font-size:13px; }
.select-model summary::-webkit-details-marker { display:none; }
.select-model[open] summary svg { transform:rotate(180deg); }
.model-options { max-height:min(25dvh,192px); overflow:auto; margin-top:5px; }
.model-options button { justify-content:space-between; text-align:left; line-height:1.5; padding:7px 9px; width:100%; height:auto; border-color:transparent; }
.model-options button span { min-width:0; overflow-wrap:anywhere; white-space:normal; }
.model-options svg { flex:none; }
.endpoint,.note,.success,p[role="alert"] { font-size:12px; margin-top:10px; }
.success { color:var(--color-ok); } p[role="alert"] { color:var(--color-danger); }
.note { margin:16px 0; color:var(--color-ink-3); }
footer { justify-content:space-between; border-top:1px solid var(--color-stroke-1); padding-top:17px; }
.start,.start:hover { color:var(--color-on-accent); background:var(--color-accent); border-color:transparent; padding:0 17px; }
.spin { animation:turn 1s linear infinite; } @keyframes turn { to { transform:rotate(360deg); } }
@media (max-width:450px) { form { padding:18px; } .choices { grid-template-columns:1fr 1fr; } }
@media (max-width:360px) { footer {flex-wrap:wrap} .start {flex:1;white-space:nowrap} .model-row {align-items:stretch;flex-direction:column} }
</style>
