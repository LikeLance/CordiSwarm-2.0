<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { rpc } from '../../lib/rpc'
const state = ref({ mode: 'auto', provider: '', model: 'whisper-1', language: 'zh', endpointPath: '' })
const providers = ref<Array<{ id: string; name: string }>>([])
const message = ref('')
onMounted(async () => {
  const [s, p] = await Promise.all([
    rpc.call('store.read', { key: 'speech-input' }),
    rpc.call('llm.providers'),
  ])
  if (s.ok && (s.result as { value?: object })?.value)
    Object.assign(state.value, (s.result as { value: object }).value)
  if (p.ok) providers.value = (p.result as { providers: typeof providers.value }).providers ?? []
})
async function save() {
  const r = await rpc.call('store.write', { key: 'speech-input', value: state.value })
  message.value = r.ok ? '语音设置已保存' : (r.error ?? '保存失败')
}
</script>
<template>
  <section class="speech-settings" aria-label="语音输入设置">
    <h3>语音输入</h3>
    <p>录音只在点击麦克风后开始，转写文本可编辑后发送。桌面客户端使用所选供应商的语音转写接口。</p>
    <label
      >识别方式<select v-model="state.mode">
        <option value="auto">自动选择</option>
        <option value="browser">浏览器语音识别</option>
        <option value="provider">供应商语音转写</option>
      </select></label
    ><label
      >转写供应商<select v-model="state.provider">
        <option value="">当前对话供应商</option>
        <option v-for="provider in providers" :key="provider.id" :value="provider.id">
          {{ provider.name }}
        </option>
      </select></label
    ><label>转写模型<input v-model="state.model" placeholder="whisper-1" /></label
    ><label>接口路径（可选）<input v-model="state.endpointPath" placeholder="留空自动尝试 /audio/transcriptions 与 /v1/audio/transcriptions" /></label
    ><label
      >识别语言<select v-model="state.language">
        <option value="zh">中文</option>
        <option value="en">English</option>
        <option value="auto">自动（浏览器使用系统语言）</option>
      </select></label
    >
    <p>
      供应商须支持
      OpenAI 风格音频转写接口。可在上方填写相对 Base URL 的自定义接口路径。录音会发送给该供应商，可能产生用量费用。浏览器识别服务的可用性由浏览器决定。
    </p>
    <button type="button" @click="save">保存语音设置</button>
    <p role="status">{{ message }}</p>
  </section>
</template>
<style scoped>
.speech-settings {
  padding: 16px;
  display: grid;
  gap: 12px;
  min-width: 0;
}
.speech-settings h3,
.speech-settings p {
  margin: 0;
}
.speech-settings h3 {
  font-size: 14px;
}
.speech-settings p {
  font-size: 12px;
  color: var(--color-ink-3);
  line-height: 1.6;
}
.speech-settings label {
  font-size: 13px;
  display: grid;
  gap: 5px;
}
.speech-settings input,
.speech-settings select {
  min-width: 0;
  width: 100%;
  box-sizing: border-box;
  padding: 7px;
  border: 1px solid var(--color-stroke-2);
  border-radius: 8px;
  color: var(--color-ink-1);
  background: var(--color-surface-0);
}
.speech-settings button {
  justify-self: start;
  padding: 7px 12px;
  border: 1px solid var(--color-stroke-2);
  border-radius: 8px;
  color: var(--color-ink-1);
  background: var(--color-surface-2);
  cursor: pointer;
}
</style>
