<script setup lang="ts">
import { computed, ref } from 'vue';
import { parseMarkdown, type InlineSegment, type MarkdownBlock } from '../lib/markdown';

/** 段落与标题的行内片段：其余块类型没有行内片段。 */
function inlineOf(block: MarkdownBlock): InlineSegment[] {
  return block.kind === 'paragraph' || block.kind === 'heading' ? block.inline : [];
}

import MarkdownFlowchart from './ui/MarkdownFlowchart.vue';

/** 初始化会话视图：状态条 + 提问卡（含检索来源与候选选项）+ 纲领确认卡。 */
const props = withDefaults(defineProps<{ init: Record<string, unknown> | null; busy?: boolean; error?: string; variant?: 'panel' | 'inline' }>(), { variant: 'panel' });
const emit = defineEmits<{
  (event: 'confirm'): void;
  (event: 'draft'): void;
  (event: 'answer', answer: string): void;
  (event: 'exit'): void;
}>();

interface InitOption {
  key: string;
  label: string;
  detail?: string;
}

/** 标题层级映射到真实标签，h4 以上不再降级。 */
function headingTag(level: number): string {
  return 'h' + Math.min(Math.max(level, 1), 6);
}

/** 提问正文与纲领按 Markdown 解析，渲染方式与 ConversationView 保持一致。 */
const questionBlocks = computed<MarkdownBlock[]>(() => parseMarkdown(pending.value?.question ?? ''));
const charterBlocks = computed<MarkdownBlock[]>(() => parseMarkdown(charter.value?.markdown ?? ''));

const options = computed<InitOption[]>(() =>
  Array.isArray(pending.value?.options) ? (pending.value?.options as InitOption[]) : [],
);
/** 多选题勾选任意多项；单选题只保留一项。缺省按单选。 */
const multi = computed(() => pending.value?.multi === true);
const picked = ref<string[]>([]);
/** 「其他看法」固定为末项，选中后可填写自由文本。 */
const OTHER_KEY = 'OTHER';
const otherText = ref('');

/** 单选：再次点击同一个选项不取消，保持「必选其一」的语义。 */
function pickOne(key: string): void {
  picked.value = [key];
}
/** 多选：同一项可反复切换，顺序按点击先后保留。 */
function pickMulti(key: string): void {
  picked.value = picked.value.includes(key)
    ? picked.value.filter((item) => item !== key)
    : [...picked.value, key];
}
/** 选项答复只拼选项键；「其他看法」按其填写内容拼入。 */
const answerText = computed(() => {
  const parts = picked.value.filter((key) => key !== OTHER_KEY);
  if (picked.value.includes(OTHER_KEY) && otherText.value.trim() !== '') parts.push(otherText.value.trim());
  return parts.join('、');
});
function submitAnswer(): void {
  if (!answerText.value) return;
  emit('answer', answerText.value);
  picked.value = [];
  otherText.value = '';
}

const PHASE_LABELS: Record<string, string> = {
  collecting: '收集想法',
  questioning: '提问中',
  drafting_charter: '生成纲领',
  awaiting_approval: '待确认纲领',
  created: '项目已创建',
};

const phase = computed(() => String(props.init?.phase ?? 'collecting'));
const label = computed(() => PHASE_LABELS[phase.value] ?? phase.value);
const answered = computed(() => (Array.isArray(props.init?.entries) ? (props.init?.entries as unknown[]).length : 0));
const pending = computed(
  () =>
    (props.init?.pending ?? null) as {
      dimension?: string;
      question?: string;
      options?: InitOption[];
      multi?: boolean;
    } | null,
);
/** 原生 radio 同名分组才能互斥；name 按维度隔离。 */
const radioName = computed(() => `cs-init-${pending.value?.dimension ?? 'q'}`);

const WAITING_LABELS: Record<string, string> = {
  collecting: '正在检索知识库与工作区，准备第一维提问…',
  drafting_charter: '正在起草项目纲领…',
  awaiting_approval: '正在准备纲领确认卡…',
};
/** 提问卡未就绪（检索中/起草中）时的进行中反馈。 */
const waitingText = computed(() => WAITING_LABELS[phase.value] ?? '正在准备提问…');
/** 后端最近一次提问/起草失败原因：显示在卡片上并给出重试入口。 */
const failure = computed(() => {
  const value = props.init?.failure;
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : '';
});
const charter = computed(() => (props.init?.charter ?? null) as { markdown?: string } | null);
const charterOpen = ref(false);
</script>

<template>
  <!-- inline：嵌入会话消息流尾部的紧凑状态条（提问正文已作为 assistant 消息在消息流里） -->
  <!-- 提问和选项在同一张卡片内，下方可随时自由输入。 -->
  <section v-if="init && variant === 'inline' && phase === 'questioning' && pending" class="cs-init is-card" aria-label="回答当前问题">
    <header class="cs-init-card-head">
      <span class="cs-init-card-index">第 {{ answered + 1 }} / 6 题 · {{ multi ? '可多选' : '单选' }}</span>
      <button class="cs-init-card-skip" type="button" :disabled="busy" @click="emit('answer', '跳过这一维')">跳过</button>
    </header>
    <p v-if="busy" class="cs-init-status" role="status">正在处理…</p>
    <p v-else-if="error" class="cs-init-status is-error" role="alert">{{ error }}</p>
    <p v-else-if="failure" class="cs-init-status is-error" role="alert">生成失败：{{ failure }}</p>
    <template v-else>
      <strong class="cs-init-question">{{ pending.question }}</strong>
      <div class="cs-init-options">
        <label
          v-for="option in options"
          :key="option.key"
          class="cs-init-option"
          :class="{ 'is-on': picked.includes(option.key) }"
        >
          <input
            class="cs-init-pick"
            :type="multi ? 'checkbox' : 'radio'"
            :name="multi ? undefined : radioName"
            :value="option.key"
            :checked="picked.includes(option.key)"
            @change="multi ? pickMulti(option.key) : pickOne(option.key)"
          />
          <span class="cs-init-option-key">{{ option.key }}</span>
          <span class="cs-init-option-body">
            <span class="cs-init-option-label">{{ option.label }}</span>
            <span v-if="option.detail" class="cs-init-option-detail">{{ option.detail }}</span>
          </span>
        </label>
        <label class="cs-init-option" :class="{ 'is-on': picked.includes(OTHER_KEY) }">
          <input
            class="cs-init-pick"
            :type="multi ? 'checkbox' : 'radio'"
            :name="multi ? undefined : radioName"
            :value="OTHER_KEY"
            :checked="picked.includes(OTHER_KEY)"
            @change="multi ? pickMulti(OTHER_KEY) : pickOne(OTHER_KEY)"
          />
          <span class="cs-init-option-key">＋</span>
          <span class="cs-init-option-body">
            <span class="cs-init-option-label">其他补充…</span>
            <input
              v-if="picked.includes(OTHER_KEY)"
              v-model="otherText"
              class="cs-init-other-input"
              type="text"
              placeholder="填写你的看法，提交时一并作为答复"
              :disabled="!picked.includes(OTHER_KEY)"
              @keydown.enter.prevent="!$event.isComposing && submitAnswer()"
            />
          </span>
        </label>
      </div>
      <div class="cs-init-answer">
        <button class="cs-init-submit" type="button" :disabled="busy || !answerText" @click="submitAnswer">
          {{ multi ? `提交所选（${picked.filter((key) => key !== OTHER_KEY || otherText.trim() !== '').length} 项）` : '确认选择' }}
        </button>
      </div>
    </template>
  </section>

  <!-- 非 questioning 阶段：保留紧凑状态条（确认/重试/进度） -->
  <section v-else-if="init && variant === 'inline'" class="cs-init is-inline" aria-label="项目初始化进度">
    <div class="cs-init-inline-bar">
      <span class="cs-init-phase">{{ label }}</span>
      <span class="cs-init-progress">已答 {{ answered }} / 6 维</span>
      <button class="cs-init-exit" type="button" :disabled="busy" @click="emit('exit')">退出提问</button>
    </div>
    <p v-if="busy" class="cs-init-status" role="status">正在处理…</p>
    <p v-else-if="error" class="cs-init-status is-error" role="alert">{{ error }}</p>
    <p v-else-if="failure" class="cs-init-status is-error" role="alert">生成失败：{{ failure }}</p>
    <div v-if="!busy && phase === 'awaiting_approval'" class="cs-init-inline-actions">
      <span>可在下方输入修改意见</span>
      <button class="cs-init-confirm" type="button" :disabled="busy" @click="emit('confirm')">确认并创建项目</button>
    </div>
    <div v-else-if="!busy && phase === 'drafting_charter' && (charter || failure)" class="cs-init-inline-actions">
      <button class="cs-init-draft" type="button" :disabled="busy" @click="emit('draft')">重新生成纲领</button>
    </div>
    <p v-else-if="failure" class="cs-init-status">检查模型配置后，可在下方继续输入。</p>
  </section>

  <section v-else-if="init" class="cs-init">
    <header class="cs-init-bar">
      <span class="cs-init-phase">{{ label }}</span>
      <span v-if="phase !== 'created'" class="cs-init-progress">已答 {{ answered }} / 6 维</span>
      <button
        v-if="phase !== 'created'"
        type="button"
        class="cs-init-exit"
        :disabled="busy"
        @click="emit('exit')"
      >退出提问</button>
    </header>

    <p v-if="busy" class="cs-init-status" role="status">正在处理…</p>
    <p v-else-if="error" class="cs-init-status is-error" role="alert">{{ error }}</p>
    <p v-else-if="failure" class="cs-init-status is-error" role="alert">生成失败：{{ failure }}</p>

    <div v-if="pending" class="cs-init-question">
      <div class="cs-init-question-text">
        <template v-for="(block, index) in questionBlocks" :key="index">
          <MarkdownFlowchart v-if="block.kind === 'flowchart'" :block="block" />
          <pre v-else-if="block.kind === 'code'" class="cs-init-code"><code>{{ block.text }}</code></pre>
          <component :is="headingTag(block.level)" v-else-if="block.kind === 'heading'" class="cs-init-heading">
            <template v-for="(segment, si) in inlineOf(block)" :key="si"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-init-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
          </component>
          <ul v-else-if="block.kind === 'list' && !block.ordered" class="cs-init-list">
            <li v-for="(item, ii) in block.items" :key="ii">
              <template v-for="(segment, si) in item" :key="si"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-init-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
            </li>
          </ul>
          <ol v-else-if="block.kind === 'list'" class="cs-init-list">
            <li v-for="(item, ii) in block.items" :key="ii">
              <template v-for="(segment, si) in item" :key="si"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-init-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
            </li>
          </ol>
          <table v-else-if="block.kind === 'table'" class="cs-init-table">
            <thead><tr>
              <th v-for="(h, hi) in block.header" :key="hi">
                <template v-for="(segment, si) in h" :key="si"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-init-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
              </th>
            </tr></thead>
            <tbody>
              <tr v-for="(row, ri) in block.rows" :key="ri">
                <td v-for="(cell, ci) in row" :key="ci">
                  <template v-for="(segment, si) in cell" :key="si"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-init-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
                </td>
              </tr>
            </tbody>
          </table>
          <p v-else class="cs-init-paragraph">
            <template v-for="(segment, si) in inlineOf(block)" :key="si"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-init-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
          </p>
        </template>
      </div>

      <div v-if="options.length" class="cs-init-options">
        <p class="cs-init-options-hint">{{ multi ? '多选题，可勾选任意多项' : '单选题，只能择其一' }}</p>
        <label
          v-for="option in options"
          :key="option.key"
          class="cs-init-option"
          :class="{ 'is-on': picked.includes(option.key) }"
        >
          <input
            class="cs-init-pick"
            :class="{ 'is-on': picked.includes(option.key) }"
            :type="multi ? 'checkbox' : 'radio'"
            :name="multi ? undefined : radioName"
            :value="option.key"
            :checked="picked.includes(option.key)"
            @change="multi ? pickMulti(option.key) : pickOne(option.key)"
          />
          <span class="cs-init-option-key">{{ option.key }}</span>
          <span class="cs-init-option-body">
            <span class="cs-init-option-label">{{ option.label }}</span>
            <span v-if="option.detail" class="cs-init-option-detail">{{ option.detail }}</span>
          </span>
        </label>
        <label class="cs-init-option" :class="{ 'is-on': picked.includes(OTHER_KEY) }">
          <input
            class="cs-init-pick"
            :class="{ 'is-on': picked.includes(OTHER_KEY) }"
            :type="multi ? 'checkbox' : 'radio'"
            :name="multi ? undefined : radioName"
            :value="OTHER_KEY"
            :checked="picked.includes(OTHER_KEY)"
            @change="multi ? pickMulti(OTHER_KEY) : pickOne(OTHER_KEY)"
          />
          <span class="cs-init-option-key">其他</span>
          <span class="cs-init-option-body">
            <span class="cs-init-option-label">其他看法（自己填写）</span>
            <input
              v-model="otherText"
              class="cs-init-other-input"
              type="text"
              placeholder="填写你的看法，提交时一并作为答复"
              :disabled="!picked.includes(OTHER_KEY)"
              @keydown.enter.prevent="submitAnswer"
            />
          </span>
        </label>
        <div class="cs-init-answer">
          <span class="cs-init-answer-text">
            {{ answerText || (multi ? '勾选一个或多个选项' : '点选一个选项') }}
          </span>
          <button type="button" class="cs-init-submit" :disabled="!answerText || busy" @click="submitAnswer">提交答复</button>
        </div>
      </div>

      <button type="button" class="cs-init-draft" :disabled="busy" @click="emit('draft')">{{ busy ? '正在生成…' : '生成纲领' }}</button>
    </div>

    <div v-else-if="phase !== 'created'" class="cs-init-waiting" :role="failure ? 'alert' : 'status'">
      <span v-if="!failure" class="cs-init-waiting-dot" aria-hidden="true"></span>
      <span class="cs-init-waiting-text">{{ failure ? '本轮未完成，可直接重试，或先补充信息再重试。' : waitingText }}</span>
      <button
        v-if="failure"
        type="button"
        class="cs-init-draft"
        :disabled="busy"
        @click="emit('draft')"
      >{{ busy ? '正在生成…' : '重试生成纲领' }}</button>
    </div>

    <div v-if="charter && phase !== 'created'" class="cs-init-charter">
      <p class="cs-init-charter-title">纲领已生成，请确认或提出修改意见</p>
      <div class="cs-init-charter-body">
        <template v-for="(block, index) in charterBlocks" :key="index">
          <pre v-if="block.kind === 'code'" class="cs-init-code"><code>{{ block.text }}</code></pre>
          <component :is="headingTag(block.level)" v-else-if="block.kind === 'heading'" class="cs-init-heading">
            <template v-for="(segment, si) in inlineOf(block)" :key="si"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-init-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
          </component>
          <ul v-else-if="block.kind === 'list' && !block.ordered" class="cs-init-list">
            <li v-for="(item, ii) in block.items" :key="ii">
              <template v-for="(segment, si) in item" :key="si"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-init-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
            </li>
          </ul>
          <ol v-else-if="block.kind === 'list'" class="cs-init-list">
            <li v-for="(item, ii) in block.items" :key="ii">
              <template v-for="(segment, si) in item" :key="si"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-init-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
            </li>
          </ol>
          <table v-else-if="block.kind === 'table'" class="cs-init-table">
            <thead><tr>
              <th v-for="(h, hi) in block.header" :key="hi">
                <template v-for="(segment, si) in h" :key="si"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-init-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
              </th>
            </tr></thead>
            <tbody>
              <tr v-for="(row, ri) in block.rows" :key="ri">
                <td v-for="(cell, ci) in row" :key="ci">
                  <template v-for="(segment, si) in cell" :key="si"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-init-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
                </td>
              </tr>
            </tbody>
          </table>
          <p v-else class="cs-init-paragraph">
            <template v-for="(segment, si) in inlineOf(block)" :key="si"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-init-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
          </p>
        </template>
      </div>
      <button type="button" class="cs-init-confirm" :disabled="busy" @click="emit('confirm')">{{ busy ? '正在创建…' : '确认并创建项目' }}</button>
    </div>

    <div v-if="phase === 'created'" class="cs-init-charter">
      <p class="cs-init-charter-title">项目已创建</p>
      <button type="button" class="cs-init-charter-toggle" @click="charterOpen = !charterOpen">
        纲领 {{ charterOpen ? '▾' : '▸' }}
      </button>
      <div v-if="charterOpen" class="cs-init-charter-body">
        <template v-for="(block, index) in charterBlocks" :key="index">
          <pre v-if="block.kind === 'code'" class="cs-init-code"><code>{{ block.text }}</code></pre>
          <component :is="headingTag(block.level)" v-else-if="block.kind === 'heading'" class="cs-init-heading">
            <template v-for="(segment, si) in inlineOf(block)" :key="si"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-init-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
          </component>
          <ul v-else-if="block.kind === 'list' && !block.ordered" class="cs-init-list">
            <li v-for="(item, ii) in block.items" :key="ii">
              <template v-for="(segment, si) in item" :key="si"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-init-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
            </li>
          </ul>
          <ol v-else-if="block.kind === 'list'" class="cs-init-list">
            <li v-for="(item, ii) in block.items" :key="ii">
              <template v-for="(segment, si) in item" :key="si"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-init-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
            </li>
          </ol>
          <table v-else-if="block.kind === 'table'" class="cs-init-table">
            <thead><tr>
              <th v-for="(h, hi) in block.header" :key="hi">
                <template v-for="(segment, si) in h" :key="si"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-init-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
              </th>
            </tr></thead>
            <tbody>
              <tr v-for="(row, ri) in block.rows" :key="ri">
                <td v-for="(cell, ci) in row" :key="ci">
                  <template v-for="(segment, si) in cell" :key="si"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-init-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
                </td>
              </tr>
            </tbody>
          </table>
          <p v-else class="cs-init-paragraph">
            <template v-for="(segment, si) in inlineOf(block)" :key="si"><strong v-if="segment.kind === 'bold'">{{ segment.text }}</strong><code v-else-if="segment.kind === 'code'" class="cs-init-inline-code">{{ segment.text }}</code><em v-else-if="segment.kind === 'italic'">{{ segment.text }}</em><a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noreferrer">{{ segment.text }}</a><span v-else>{{ segment.text }}</span></template>
          </p>
        </template>
      </div>
    </div>
  </section>
</template>

<style scoped>
.cs-init {
  width: 100%;
  max-width: 920px;
  flex: none;
  margin: 12px auto 0;
  padding: 0 max(16px, calc((100% - 920px) / 2));
  display: flex;
  flex-direction: column;
  justify-content: flex-start;
  align-items: stretch;
  gap: 10px;
  box-sizing: border-box;
}
.cs-init-bar {
  display: flex;
  flex: none;
  align-items: center;
  gap: 10px;
  min-height: 26px;
  font-size: 12px;
  color: var(--color-ink-3, var(--color-ink-2));
}
.cs-init-phase {
  flex: none;
}
.cs-init-progress {
  flex: 1;
}
.cs-init-exit {
  flex: none;
  min-height: var(--btn-h-sm, 24px);
  padding: 3px 10px;
  border: 1px solid var(--color-stroke-1);
  border-radius: 999px;
  background: var(--color-surface-1);
  color: var(--color-ink-2);
  font-size: 11.5px;
  cursor: pointer;
}
.cs-init-exit:hover:not(:disabled) {
  border-color: var(--color-accent-line, var(--color-accent));
  color: var(--color-ink-1);
}
.cs-init-exit:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.cs-init-question,
.cs-init-charter {
  border: 1px solid var(--color-stroke-1);
  border-radius: 12px;
  padding: 14px 16px;
  background: var(--color-surface-1);
}
.cs-init-question-text,
.cs-init-charter-body {
  font-size: 13.5px;
  line-height: 1.8;
  color: var(--color-ink-2, var(--color-ink-1));
}
.cs-init-charter-body {
  max-height: 260px;
  overflow: auto;
  font-size: 12.5px;
}
.cs-init-paragraph {
  margin: 0 0 10px;
}
.cs-init-paragraph:last-child {
  margin-bottom: 0;
}
.cs-init-heading {
  margin: 12px 0 6px;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--color-ink-1);
}
.cs-init-heading:first-child {
  margin-top: 0;
}
.cs-init-list {
  margin: 0 0 10px;
  padding-left: 22px;
}
.cs-init-list li {
  margin: 4px 0;
}
.cs-init-list li::marker {
  color: var(--color-ink-4, var(--color-ink-3));
}
.cs-init-inline-code {
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--color-surface-3, var(--color-surface-2));
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 0.92em;
}
.cs-init-code {
  margin: 0 0 10px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--color-surface-3, var(--color-surface-2));
  border: 1px solid var(--color-stroke-1);
  overflow: auto;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  line-height: 1.7;
}
.cs-init-table {
  width: 100%;
  margin: 0 0 10px;
  border-collapse: collapse;
  font-size: 12.5px;
}
.cs-init-table th,
.cs-init-table td {
  border: 1px solid var(--color-stroke-1);
  padding: 6px 9px;
  text-align: left;
  vertical-align: top;
}
.cs-init-table th {
  background: var(--color-surface-2, var(--color-surface-1));
  font-weight: 600;
}
.cs-init-question-text a,
.cs-init-charter-body a {
  color: var(--color-accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}
/* —— 提问卡未就绪时的进行中反馈 —— */
.cs-init-waiting {
  display: flex;
  align-items: center;
  gap: 10px;
  border: 1px dashed var(--color-stroke-1);
  border-radius: 12px;
  padding: 18px 16px;
  background: var(--color-surface-1);
  color: var(--color-ink-2, var(--color-ink-1));
  font-size: 13px;
}
.cs-init-waiting-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--color-accent);
  animation: cs-init-pulse 1.2s ease-in-out infinite;
}
.cs-init-waiting-text {
  flex: 1;
}
@keyframes cs-init-pulse {
  0%,
  100% {
    opacity: 0.25;
  }
  50% {
    opacity: 1;
  }
}
@media (prefers-reduced-motion: reduce) {
  .cs-init-waiting-dot {
    animation: none;
  }
}

/* —— 候选选项：按题型单选或多选 —— */
.cs-init-options {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 12px 0 10px;
}
.cs-init-options-hint {
  margin: 0 0 2px;
  font-size: 11.5px;
  color: var(--color-ink-3, var(--color-ink-2));
}
.cs-init-option {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 9px 11px;
  border: 1px solid var(--color-stroke-1);
  border-radius: 10px;
  background: var(--color-surface-2, var(--color-surface-1));
  cursor: pointer;
}
.cs-init-option.is-on {
  border-color: var(--color-accent);
  background: var(--color-accent-soft, color-mix(in srgb, var(--color-accent) 12%, transparent));
}
.cs-init-option-key {
  flex: none;
  min-width: 20px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--color-ink-1);
}
.cs-init-option-body {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.cs-init-option-label {
  font-size: 13px;
  color: var(--color-ink-1);
}
.cs-init-option-detail {
  font-size: 12px;
  line-height: 1.7;
  color: var(--color-ink-3, var(--color-ink-2));
}
/* —— 「其他看法」自由输入 —— */
.cs-init-other-input {
  width: 100%;
  box-sizing: border-box;
  margin-top: 2px;
  padding: 6px 9px;
  border: 1px solid var(--color-stroke-1);
  border-radius: 8px;
  background: var(--color-surface-1);
  color: var(--color-ink-1);
  font-size: 12.5px;
  font-family: inherit;
}
.cs-init-other-input:focus {
  outline: none;
  border-color: var(--color-accent);
}
.cs-init-other-input:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
/* —— 候选选项控件：原生 radio / checkbox，外观自绘 —— */
.cs-init-pick {
  flex: none;
  box-sizing: border-box;
  width: 16px;
  height: 16px;
  margin: 2px 0 0;
  padding: 0;
  appearance: none;
  border: 1.5px solid var(--color-stroke-2, var(--color-stroke-1));
  border-radius: 5px;
  background: var(--color-surface-1) center / 10px no-repeat;
  cursor: pointer;
}
.cs-init-pick[type='radio'] {
  border-radius: 50%;
}
.cs-init-pick:hover {
  border-color: var(--color-accent-line, var(--color-accent));
}
.cs-init-pick:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}
.cs-init-pick.is-on {
  border-color: var(--color-accent);
  background-color: var(--color-accent);
}
.cs-init-pick[type='checkbox'].is-on {
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'%3E%3Cpath d='M2.5 6.2l2.4 2.4 4.6-5' fill='none' stroke='%23fff' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
}
.cs-init-pick[type='radio'].is-on {
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'%3E%3Ccircle cx='6' cy='6' r='2.6' fill='%23fff'/%3E%3C/svg%3E");
}
.cs-init-answer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 4px;
}
.cs-init-answer-text {
  font-size: 12.5px;
  color: var(--color-ink-3, var(--color-ink-2));
}
.cs-init-submit {
  min-height: var(--btn-h-sm, 24px);
  padding: 6px 14px;
  border: 1px solid var(--color-accent-line, var(--color-accent));
  border-radius: 10px;
  background: var(--color-accent);
  color: var(--color-accent-ink, #fff);
  font-size: 12.5px;
  cursor: pointer;
}
.cs-init-submit:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.cs-init-status {
  margin: 0;
  padding: 8px 12px;
  border-radius: 10px;
  background: var(--color-surface-2);
  color: var(--color-ink-2);
  font-size: 12.5px;
  line-height: 1.6;
}
.cs-init-status.is-error {
  border: 1px solid var(--color-danger);
  background: var(--color-accent-soft, color-mix(in srgb, var(--color-danger) 10%, transparent));
  color: var(--color-danger);
}
.cs-init-draft,
.cs-init-confirm,
.cs-init-charter-toggle {
  border-radius: 10px;
  border: 1px solid var(--color-accent-line, var(--color-accent));
  background: var(--color-accent-soft, color-mix(in srgb, var(--color-accent) 12%, transparent));
  color: var(--color-accent-ink, var(--color-accent));
  padding: 6px 14px;
  font-size: 12.5px;
  cursor: pointer;
  min-height: var(--btn-h-sm);
}
.cs-init-draft:hover,
.cs-init-confirm:hover,
.cs-init-charter-toggle:hover {
  background: var(--color-accent-soft, color-mix(in srgb, var(--color-accent) 20%, transparent));
}
.cs-init.is-inline { display: flex; flex-direction: column; gap: 6px; margin: 4px 0 0; padding: 10px 12px; border: 0.5px solid var(--color-stroke-2); border-radius: 12px; background: var(--color-surface-2, rgba(0, 0, 0, 0.03)); }
.cs-init.is-inline .cs-init-inline-bar { display: flex; align-items: center; gap: 10px; }
.cs-init.is-inline .cs-init-inline-actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 6px; }
.cs-init.is-inline .cs-init-status { margin: 0; }
.cs-init.is-card { display: flex; flex-direction: column; gap: 8px; padding: 14px 16px; border: 0.5px solid var(--color-stroke-2); border-radius: 16px; background: var(--color-surface-1-solid); box-shadow: 0 10px 32px var(--color-shadow); }
.cs-init-card-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.cs-init-card-index { color: var(--color-ink-3); font-family: var(--font-mono); font-size: 11px; letter-spacing: 0.06em; }
.cs-init-card-skip { border: 0; background: transparent; color: var(--color-ink-4); font: inherit; font-size: 12px; cursor: pointer; }
.cs-init-card-skip:hover { color: var(--color-ink-1); }
.cs-init.is-card .cs-init-options { margin:2px 0; }
.cs-init.is-card .cs-init-question { margin:0; border:0; background:transparent; padding:0; font:550 15px/1.6 var(--font-sans); color:var(--color-ink-1); }
.cs-init.is-card .cs-init-card-index { color:var(--color-accent-ink); }
.cs-init.is-card .cs-init-options .cs-init-option { padding-block:6px; }
.cs-init.is-card .cs-init-option { position: relative; display: flex; align-items: center; gap: 10px; margin: 0; padding: 9px 12px; border: 0.5px solid transparent; border-radius: 10px; background: var(--color-surface-2, rgba(0, 0, 0, 0.025)); cursor: pointer; }
.cs-init.is-card .cs-init-option:hover { background: var(--color-interactive-hover); }
.cs-init.is-card .cs-init-option.is-on { border-color: var(--color-accent); background: var(--color-accent-soft, rgba(59, 130, 246, 0.08)); }
.cs-init.is-card .cs-init-option-key { display: grid; width: 22px; height: 22px; flex: 0 0 auto; place-items: center; border-radius: 6px; background: var(--color-surface-1-solid); color: var(--color-ink-2); font-family: var(--font-mono); font-size: 12px; }
.cs-init.is-card .cs-init-option.is-on .cs-init-option-key { background: var(--color-accent); color: #fff; }
.cs-init.is-card .cs-init-option-label { font-weight: 500; }
.cs-init.is-card .cs-init-submit { align-self: flex-end; height: 32px; padding: 0 16px; border: 0; border-radius: 8px; background: var(--color-accent); color: #fff; font: inherit; font-size: 12.5px; cursor: pointer; }
.cs-init.is-card .cs-init-submit:disabled { opacity: 0.45; cursor: default; }
.cs-init.is-card .cs-init-answer { display:flex; justify-content:flex-end; margin-top:0; }
.cs-init.is-card .cs-init-submit { color:var(--color-on-accent); }
.cs-init-inline-bar,.cs-init-inline-actions { flex-wrap:wrap; }
</style>
