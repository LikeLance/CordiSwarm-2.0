<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { rpc } from '../../lib/rpc'

const loaded = ref(false)
const saving = ref(false)
const mode = ref('unlimited')
const limit = ref<number | string>(20)
const status = ref('')
const error = ref('')
const valid = computed(() => mode.value === 'unlimited' ||
  (typeof limit.value === 'number' && Number.isSafeInteger(limit.value) && limit.value > 0))

async function load() {
  error.value = ''
  const reply = await rpc.call('store.read', { key: 'agent-execution' })
  if (!reply.ok) { error.value = reply.error || '无法读取执行设置'; return }
  const value = (reply.result as { value?: { toolRoundLimit?: number } } | undefined)?.value?.toolRoundLimit ?? 0
  mode.value = value > 0 ? 'limited' : 'unlimited'
  if (value > 0) limit.value = value
  loaded.value = true
}

async function save() {
  if (!valid.value || saving.value) return
  saving.value = true
  error.value = ''
  status.value = ''
  const reply = await rpc.call('store.write', { key: 'agent-execution',
    value: { toolRoundLimit: mode.value === 'unlimited' ? 0 : limit.value } })
  saving.value = false
  if (!reply.ok) { error.value = reply.error || '执行设置保存失败'; return }
  status.value = '已保存，下一个工具轮次生效'
}
onMounted(load)
</script>

<template>
  <section class="execution-settings" aria-labelledby="execution-heading">
    <h3 id="execution-heading">Agent 执行</h3>
    <div class="controls">
      <label for="tool-round-mode">工具循环轮次</label>
      <select id="tool-round-mode" v-model="mode" :disabled="!loaded || saving" @change="status = ''">
        <option value="unlimited">不限制（默认）</option>
        <option value="limited">自定义上限</option>
      </select>
      <label v-if="mode === 'limited'" class="limit">最多
        <input v-model.number="limit" type="number" min="1" step="1" aria-label="工具轮次上限" :disabled="saving" @input="status = ''">
        轮
      </label>
      <button type="button" :disabled="!loaded || saving || !valid" @click="save">{{ saving ? '保存中…' : '保存执行设置' }}</button>
    </div>
    <p>每轮可包含多个工具调用。默认持续执行，直至任务完成或你点击输入框旁的停止按钮。此设置应用于所有通用 Agent 会话。</p>
    <p v-if="!valid" role="alert">请输入大于 0 的整数。</p>
    <p v-if="error" role="alert">{{ error }} <button v-if="!loaded" type="button" @click="load">重试</button></p>
    <p v-else-if="status" role="status">{{ status }}</p>
  </section>
</template>

<style scoped>
.execution-settings { padding:16px; border-bottom:1px solid var(--color-stroke-1); font-size:12px; color:var(--color-ink-2); }
h3 { margin:0 0 12px; font-size:14px; color:var(--color-ink-1); }
.controls, .limit { display:flex; align-items:center; flex-wrap:wrap; gap:8px; }
.controls > label:first-child { margin-right:auto; }
select, input, button { border:1px solid var(--color-stroke-2); border-radius:8px; background:var(--color-surface-1-solid); color:var(--color-ink-1); padding:7px 9px; font:inherit; }
input { width:82px; }
button { cursor:pointer; color:var(--color-accent-ink); }
button:disabled { opacity:.5; cursor:default; }
p { margin:10px 0 0; line-height:1.7; }
[role="alert"] { color:var(--color-danger, #e55e72); }
</style>
