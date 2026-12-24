<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { rpc } from '../../lib/rpc'
interface Entry {
  id: string
  text: string
  source: string
  updatedAt: string
}
const state = ref<{ enabled: boolean; automatic: boolean; entries: Entry[] } | null>(null)
const text = ref('')
const editing = ref('')
const busy = ref(false)
const confirmClear = ref(false)
const message = ref('')
async function load() {
  const r = await rpc.call('user.memory.get')
  if (r.ok) state.value = r.result as typeof state.value
  else message.value = r.error ?? '读取失败'
}
async function update(patch: object) {
  busy.value = true
  message.value = ''
  try {
    const r = await rpc.call('user.memory.update', patch)
    if (!r.ok) throw new Error(r.error)
    state.value = r.result as typeof state.value
    message.value = '已保存'
  } catch (e) {
    message.value = String(e)
  } finally {
    busy.value = false
  }
}
async function save() {
  if (!text.value.trim()) return
  await update({ entry: { id: editing.value || undefined, text: text.value } })
  if (message.value === '已保存') {
    text.value = ''
    editing.value = ''
  }
}
function editEntry(entry?: Entry) {
  editing.value = entry?.id ?? ''
  text.value = entry?.text ?? ''
}
async function removeEntry(id?: string) {
  await update(id ? { removeId: id } : { clear: true })
  if (message.value !== '已保存') return
  if (!id || editing.value === id) editEntry()
  confirmClear.value = false
}
onMounted(load)
</script>
<template>
  <section class="memory-settings" aria-label="用户记忆">
    <h3>用户记忆</h3>
    <p>记忆保存在本机。开启后，回答时会将记忆作为上下文发送给所选模型。你可以随时编辑、删除或关闭。</p>
    <template v-if="state">
      <label
        ><input
          type="checkbox"
          :checked="state.enabled"
          :disabled="busy"
          @change="update({ enabled: ($event.target as HTMLInputElement).checked })"
        />在回答中使用记忆</label
      >
      <label
        ><input
          type="checkbox"
          :checked="state.automatic"
          :disabled="busy"
          @change="update({ automatic: ($event.target as HTMLInputElement).checked })"
        />从明确表达的姓名、习惯和偏好中学习</label
      >
      <p class="muted">
        例如“我叫小林”“我习惯用中文回答”“请记住我使用 Windows”。自动学习会跳过含密码或密钥的内容。
      </p>
      <form @submit.prevent="save">
        <textarea v-model="text" aria-label="记忆内容" placeholder="输入希望记住的信息或习惯" rows="3" />
        <div class="actions">
          <button type="submit" :disabled="busy || !text.trim()">
            {{ editing ? '保存修改' : '添加记忆' }}</button
          ><button
            v-if="editing"
            type="button"
            @click="editEntry()"
          >
            取消编辑
          </button>
        </div>
      </form>
      <div v-if="!state.entries.length" class="empty">
        尚未记住信息，你可以在这里添加，也可以在对话中明确告诉 Agent。
      </div>
      <article v-for="entry in state.entries" :key="entry.id">
        <p>{{ entry.text }}</p>
        <small
          >{{ entry.source === 'learned' ? '从对话学习' : '手动添加' }} ·
          {{ new Date(entry.updatedAt).toLocaleDateString() }}</small
        >
        <div class="actions">
          <button
            type="button"
            @click="editEntry(entry)"
          >
            编辑</button
          ><button
            type="button"
            :disabled="busy"
            @click="removeEntry(entry.id)"
          >
            删除
          </button>
        </div>
      </article>
      <div v-if="state.entries.length" class="actions">
        <button v-if="!confirmClear" type="button" :disabled="busy" @click="confirmClear = true">
          清空全部记忆
        </button>
        <template v-else
          ><button
            type="button"
            :disabled="busy"
            @click="removeEntry()"
          >
            确定清空</button
          ><button type="button" @click="confirmClear = false">取消</button></template
        >
      </div>
    </template>
    <p role="status">{{ message }}</p>
  </section>
</template>
<style scoped>
.memory-settings {
  padding: 18px;
  display: grid;
  gap: 14px;
  min-width: 0;
}
.memory-settings h3,
.memory-settings p {
  margin: 0;
}
.memory-settings h3 {
  font-size: 15px;
}
.memory-settings p {
  color: var(--color-ink-2);
  font-size: 13px;
  line-height: 1.7;
  overflow-wrap: anywhere;
}
.memory-settings label {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: 13px;
}
.memory-settings textarea {
  width: 100%;
  box-sizing: border-box;
  background: var(--color-surface-0);
  border: 1px solid var(--color-stroke-2);
  border-radius: 10px;
  padding: 10px;
  color: var(--color-ink-1);
  font: inherit;
  resize: vertical;
}
.actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 8px;
}
.memory-settings button {
  border: 1px solid var(--color-stroke-2);
  border-radius: 8px;
  background: var(--color-surface-2);
  color: var(--color-ink-1);
  padding: 6px 12px;
  cursor: pointer;
}
.memory-settings button:disabled {
  opacity: 0.5;
}
.memory-settings article {
  border: 1px solid var(--color-stroke-1);
  border-radius: 12px;
  padding: 12px;
}
.memory-settings small,
.memory-settings .muted,
.empty {
  color: var(--color-ink-3);
  font-size: 12px;
}
.clear {
  justify-self: start;
}
</style>
