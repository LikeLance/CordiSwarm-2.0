<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { Mic, Square, X } from '@lucide/vue'
import { useWorkspace } from '../../stores/workspace'
import { rpc } from '../../lib/rpc'
import { readableSpeechError } from '../../lib/speech'
interface RecognitionResult {
  isFinal: boolean
  0: { transcript: string }
}
interface Recognition {
  lang: string
  continuous: boolean
  interimResults: boolean
  onresult: ((e: { resultIndex: number; results: ArrayLike<RecognitionResult> }) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}
const ws = useWorkspace()
const recording = ref(false)
const busy = ref(false)
const message = ref('')
let recognition: Recognition | null = null
let recorder: MediaRecorder | null = null
let stream: MediaStream | null = null
let generation = 0
function cleanup() {
  stream?.getTracks().forEach((t) => t.stop())
  stream = null
  recording.value = false
}
function cancel() {
  generation++
  recognition?.abort()
  recognition = null
  if (recorder && recorder.state !== 'inactive') recorder.stop()
  recorder = null
  cleanup()
  busy.value = false
  message.value = ''
}
function append(text: string, origin: string | null, id: number) {
  if (id !== generation || origin !== ws.sessionId || !text.trim()) return
  ws.draftText += (ws.draftText && !/\s$/.test(ws.draftText) ? ' ' : '') + text.trim()
  message.value = '已转为草稿'
}
async function start() {
  if (recording.value) {
    recognition?.stop()
    if (recorder?.state === 'recording') {
      busy.value = true
      recorder.stop()
    }
    recording.value = false
    return
  }
  const id = ++generation
  const origin = ws.sessionId
  busy.value = true
  message.value = ''
  try {
    const reply = await rpc.call('store.read', { key: 'speech-input' })
    const settings = (reply.result as { value?: { mode?: string; language?: string } })?.value ?? {}
    if (id !== generation) return
    const win = window as unknown as {
      SpeechRecognition?: new () => Recognition
      webkitSpeechRecognition?: new () => Recognition
      chrome?: { webview?: unknown }
      webkit?: { messageHandlers?: unknown }
    }
    const Constructor = win.SpeechRecognition ?? win.webkitSpeechRecognition
    const desktop = Boolean(
      win.chrome?.webview ||
      win.webkit?.messageHandlers ||
      new URLSearchParams(location.search).has('desktop'),
    )
    if (settings.mode === 'browser' || (settings.mode !== 'provider' && !desktop && Constructor)) {
      if (!Constructor) throw new Error('当前浏览器不支持语音识别，请在设置中选择供应商语音转写')
      recognition = new Constructor()
      recognition.lang = settings.language === 'auto' ? navigator.language : settings.language === 'en' ? 'en-US' : 'zh-CN'
      recognition.continuous = true
      recognition.interimResults = true
      recognition.onresult = (event) => {
        if (id !== generation) return
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i]!
          if (result.isFinal) append(result[0].transcript, origin, id)
          else message.value = result[0].transcript
        }
      }
      recognition.onerror = (event) => {
        if (id !== generation) return
        message.value =
          event.error === 'not-allowed'
            ? '麦克风权限被拒绝，请在系统或浏览器设置中允许访问'
            : '语音识别失败（' + event.error + '），可在设置中切换供应商转写'
        cleanup()
      }
      recognition.onend = () => {
        if (id === generation) {
          cleanup()
          if (message.value === '正在聆听，点击停止') message.value = '未识别到文字，请重新录音'
        }
      }
      recognition.start()
      recording.value = true
      busy.value = false
      message.value = '正在聆听，点击停止'
      return
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined')
      throw new Error('当前环境无法录音，请使用桌面客户端或支持录音的浏览器')
    const acquired = await navigator.mediaDevices.getUserMedia({ audio: true })
    if (id !== generation) {
      acquired.getTracks().forEach((track) => track.stop())
      return
    }
    stream = acquired
    const mimeType = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find((t) =>
      MediaRecorder.isTypeSupported(t),
    )
    const chunks: Blob[] = []
    recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
    recorder.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data)
    }
    recorder.onstop = async () => {
      if (id !== generation) return
      cleanup()
      busy.value = true
      message.value = '正在转写录音…'
      try {
        const blob = new Blob(chunks, { type: recorder?.mimeType || chunks[0]?.type || 'audio/webm' })
        const audio = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
          reader.onerror = reject
          reader.readAsDataURL(blob)
        })
        if (id !== generation) return
        const result = await rpc.call('audio.transcribe', { audio, mime: blob.type }, { timeoutMs: 125000 })
        if (id !== generation) return
        if (!result.ok) throw new Error(result.error ?? '语音转写失败')
        const text = (result.result as { text: string }).text
        append(text, origin, id)
        if (!text.trim()) message.value = '未识别到文字，请重新录音'
      } catch (error) {
        if (id === generation) message.value = readableSpeechError(error)
      } finally {
        if (id === generation) {
          busy.value = false
          recorder = null
        }
      }
    }
    recorder.start()
    recording.value = true
    busy.value = false
    message.value = '录音中，点击停止'
  } catch (error) {
    if (id === generation) {
      cleanup()
      busy.value = false
      message.value =
        error instanceof DOMException && error.name === 'NotAllowedError'
          ? '麦克风权限被拒绝，请在系统设置中允许 CordiSwarm 使用麦克风'
          : readableSpeechError(error)
    }
  }
}
watch(() => ws.sessionId, cancel)
onBeforeUnmount(cancel)
</script>
<template>
  <div class="speech-input">
    <button
      class="mic-button"
      :class="{ recording }"
      type="button"
      :disabled="busy"
      :aria-label="recording ? '停止录音并转写' : '语音输入'"
      :title="recording ? '停止录音并转写' : '语音输入'"
      :aria-pressed="recording"
      @click="start"
    >
      <Square v-if="recording" :size="14" /><Mic v-else :size="16" /></button
    ><button
      v-if="recording || busy"
      class="mic-button"
      type="button"
      aria-label="取消语音输入"
      @click="cancel"
    >
      <X :size="14" /></button
    ><span v-if="message" class="speech-message" :class="{ 'is-error': /失败|不可用|没有找到|拒绝|权限/.test(message) }" role="status" :title="message">{{ message }}</span>
  </div>
</template>
<style scoped>
.speech-input {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: 4px;
  flex-wrap: wrap;
}
.mic-button {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: var(--color-surface-2);
  color: var(--color-ink-3);
  cursor: pointer;
}
.mic-button.recording {
  color: var(--color-danger);
  background: color-mix(in srgb, var(--color-danger) 12%, var(--color-surface-1));
}
.mic-button:disabled {
  opacity: 0.5;
}
.speech-message {
  flex: 1 1 180px;
  font-size: 11px;
  color: var(--color-ink-3);
  max-width: min(360px, 50vw);
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.speech-message.is-error {
  color: var(--color-danger);
}
@media (max-width: 720px) {
  .speech-message {
    max-width: min(360px, calc(100vw - 90px));
  }
}
</style>
