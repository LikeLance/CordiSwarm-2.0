<script setup lang="ts">
/**
 * 认忆系统：真实 swarm.archive.knowledge + 知识目录索引。
 * 空态/错误来自 Runtime 真实回包，不注入示例数据。
 */
import { computed, onMounted, ref } from 'vue';
import { useWorkbench } from '../../stores/workbench';
import { rpc } from '../../lib/rpc';
import PanelState from '../ui/PanelState.vue';
import type { KnowledgeEntry } from '../../lib/archive-types';

const wb = useWorkbench();
const query = ref('');
const typeFilter = ref<'全部' | KnowledgeEntry['type']>('全部');
const selectedPath = ref<string | null>(null);
interface UserMemoryEntry { id: string; text: string; source: string; updatedAt: string }
const userMemory = ref<{ enabled: boolean; automatic: boolean; entries: UserMemoryEntry[] } | null>(null)
const memoryBusy = ref(false)
const memoryMessage = ref('')
const memoryDraft = ref('')
const memoryEditing = ref('')

const TYPE_ORDER: Array<KnowledgeEntry['type']> = ['条目', '原则', '配方', '操作记录', '文档', '草稿', '参考'];

const typeCounts = computed(() => {
  const map = new Map<string, number>();
  for (const entry of wb.knowledge) {
    map.set(entry.type, (map.get(entry.type) ?? 0) + 1);
  }
  return TYPE_ORDER.map((t) => ({ type: t, count: map.get(t) ?? 0 })).filter((row) => row.count > 0 || typeFilter.value === row.type);
});

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase();
  return wb.knowledge.filter((entry) => {
    if (typeFilter.value !== '全部' && entry.type !== typeFilter.value) return false;
    if (!q) return true;
    return [entry.id, entry.title, entry.type, entry.status, entry.path, entry.summary ?? '']
      .join(' ')
      .toLowerCase()
      .includes(q);
  });
});

const grouped = computed(() => {
  const out: Array<{ type: string; items: KnowledgeEntry[] }> = [];
  for (const type of TYPE_ORDER) {
    const items = filtered.value.filter((e) => e.type === type);
    if (items.length) out.push({ type, items });
  }
  return out;
});

const lessons = computed(() => wb.archive?.lessons ?? []);
const selectedEntry = computed(() => wb.knowledge.find((e) => e.path === selectedPath.value) ?? null);

const totalIndexed = computed(() => wb.knowledge.length);
const repoStats = computed(() => ({
  graph: wb.kbStats.entryCount,
  principles: wb.kbStats.principles,
  recipes: wb.kbStats.recipes,
  operations: wb.knowledge.filter((e) => e.type === '操作记录').length,
  docs: wb.knowledge.filter((e) => e.type === '文档').length,
  drafts: wb.knowledge.filter((e) => e.type === '草稿').length,
  reference: wb.knowledge.filter((e) => e.type === '参考').length,
}));

function compactPath(value: string): string {
  return value.replace(/\\/g, '/').split('/').filter(Boolean).slice(-4).join('/');
}

function typeClass(type: string): string {
  if (type === '原则') return 'tone-warm';
  if (type === '配方') return 'tone-leaf';
  if (type === '操作记录') return 'tone-accent';
  return 'tone-blue';
}

onMounted(() => {
  void wb.refresh();
  void loadUserMemory();
});

async function loadUserMemory(): Promise<void> {
  const reply = await rpc.call('user.memory.get')
  if (reply.ok) userMemory.value = reply.result as typeof userMemory.value
  else memoryMessage.value = reply.error ?? '用户记忆读取失败'
}

async function updateUserMemory(patch: Record<string, unknown>): Promise<void> {
  memoryBusy.value = true
  memoryMessage.value = ''
  const reply = await rpc.call('user.memory.update', patch)
  memoryBusy.value = false
  if (reply.ok) userMemory.value = reply.result as typeof userMemory.value
  else memoryMessage.value = reply.error ?? '用户记忆更新失败'
}

async function saveUserMemory(): Promise<void> {
  if (!memoryDraft.value.trim()) return
  await updateUserMemory({ entry: { id: memoryEditing.value || undefined, text: memoryDraft.value.trim() } })
  if (!memoryMessage.value) {
    memoryDraft.value = ''
    memoryEditing.value = ''
  }
}

function editUserMemory(entry: UserMemoryEntry): void {
  memoryEditing.value = entry.id
  memoryDraft.value = entry.text
}

async function removeUserMemory(id: string): Promise<void> {
  await updateUserMemory({ removeId: id })
  if (memoryEditing.value === id) { memoryEditing.value = ''; memoryDraft.value = '' }
}
</script>

<template>
  <section class="mem-root" aria-label="记忆系统">
    <header class="mem-head">
      <div>
        <span class="mem-eyebrow">CordiSwarm · 群体记忆</span>
        <h1>记忆系统</h1>
        <p class="mem-sub">数据来源：Runtime <code>swarm.archive</code> 与仓库 <code>knowledge/</code> 目录索引</p>
      </div>
      <button class="mem-refresh" type="button" :disabled="wb.refreshing" @click="wb.refresh()">
        {{ wb.refreshing ? '读取中…' : '刷新真实数据' }}
      </button>
    </header>

    <div v-if="wb.error" class="mem-alert" role="alert">{{ wb.error }}</div>

    <section class="mem-user-card" aria-label="用户记忆状态">
      <header><div><strong>用户记忆</strong><p>与设置中的记忆数据共用。开启自动学习后，Agent 会从明确表达的姓名、习惯和偏好中学习。</p></div><button type="button" @click="loadUserMemory">刷新</button></header>
      <div v-if="userMemory" class="mem-user-controls">
        <label><input type="checkbox" :checked="userMemory.enabled" :disabled="memoryBusy" @change="updateUserMemory({ enabled: ($event.target as HTMLInputElement).checked })" />回答时使用记忆</label>
        <label><input type="checkbox" :checked="userMemory.automatic" :disabled="memoryBusy" @change="updateUserMemory({ automatic: ($event.target as HTMLInputElement).checked })" />自动学习明确偏好</label>
      </div>
      <form class="mem-user-form" @submit.prevent="saveUserMemory">
        <input v-model="memoryDraft" type="text" :placeholder="memoryEditing ? '修改记忆内容' : '添加要记住的信息或习惯'" />
        <button type="submit" :disabled="memoryBusy || !memoryDraft.trim()">{{ memoryEditing ? '保存修改' : '添加记忆' }}</button>
        <button v-if="memoryEditing" type="button" @click="memoryEditing = ''; memoryDraft = ''">取消</button>
      </form>
      <div v-if="userMemory && !userMemory.entries.length" class="mem-empty">暂无用户记忆</div>
      <ul v-else-if="userMemory" class="mem-user-list">
        <li v-for="entry in userMemory.entries" :key="entry.id"><span>{{ entry.text }}</span><small>{{ entry.source === 'learned' ? '自动学习' : '手动添加' }}</small><button type="button" @click="editUserMemory(entry)">编辑</button><button type="button" @click="removeUserMemory(entry.id)">删除</button></li>
      </ul>
      <p v-if="memoryMessage" class="mem-alert" role="status">{{ memoryMessage }}</p>
    </section>

    <div class="mem-kpis">
      <article class="mem-kpi"><strong>{{ totalIndexed }}</strong><span>索引条目</span></article>
      <article class="mem-kpi"><strong>{{ repoStats.graph }}</strong><span>Graph 条目</span></article>
      <article class="mem-kpi"><strong>{{ repoStats.principles }}</strong><span>原则</span></article>
      <article class="mem-kpi"><strong>{{ repoStats.recipes }}</strong><span>配方</span></article>
      <article class="mem-kpi"><strong>{{ repoStats.operations }}</strong><span>操作记录</span></article>
      <article class="mem-kpi"><strong>{{ repoStats.docs }}</strong><span>文档</span></article>
      <article class="mem-kpi"><strong>{{ repoStats.drafts }}</strong><span>草稿</span></article>
      <article class="mem-kpi"><strong>{{ repoStats.reference }}</strong><span>参考</span></article>
    </div>

    <div class="mem-toolbar">
      <input v-model="query" class="mem-search" type="search" placeholder="搜索标题 / id / 路径 / 摘要" />
      <div class="mem-filters" role="group" aria-label="类型筛选">
        <button class="mem-chip" :class="{ active: typeFilter === '全部' }" type="button" @click="typeFilter = '全部'">全部 {{ totalIndexed }}</button>
        <button
          v-for="row in typeCounts"
          :key="row.type"
          class="mem-chip"
          :class="{ active: typeFilter === row.type }"
          type="button"
          @click="typeFilter = row.type"
        >{{ row.type }} {{ row.count }}</button>
      </div>
    </div>

    <div class="mem-body">
      <div class="mem-list">
        <PanelState v-if="!wb.archive" kind="loading" title="正在读取群体记忆" description="等待 Runtime 返回 swarm.archive。" />
        <PanelState v-else-if="!totalIndexed" kind="empty" title="知识目录暂无有效索引" description="检查 Runtime 的 knowledgeDir，以及 knowledge/graph 与 knowledge/recipes 下的条目。" />
        <PanelState v-else-if="!filtered.length" kind="empty" title="没有匹配当前筛选的条目" description="调整关键词，或切换上方的类型筛选。" />
        <template v-else>
          <section v-for="group in grouped" :key="group.type" class="mem-group">
            <h2>{{ group.type }} <small>{{ group.items.length }}</small></h2>
            <article
              v-for="entry in group.items"
              :key="entry.id + entry.path"
              class="mem-row"
              :class="{ active: selectedPath === entry.path }"
              tabindex="0"
              @click="selectedPath = entry.path"
              @keydown.enter="selectedPath = entry.path"
            >
              <div class="mem-row-main">
                <div class="mem-row-title">
                  <span class="mem-type" :class="typeClass(entry.type)">{{ entry.type }}</span>
                  <strong>{{ entry.title }}</strong>
                  <code class="mem-id">{{ entry.id }}</code>
                </div>
                <p v-if="entry.summary" class="mem-summary">{{ entry.summary }}</p>
                <div class="mem-row-meta">
                  <span>{{ entry.status }}</span>
                  <code :title="entry.path">{{ compactPath(entry.path) }}</code>
                </div>
              </div>
            </article>
          </section>
        </template>
      </div>

      <aside class="mem-detail" aria-label="条目详情">
        <h2>条目详情</h2>
        <template v-if="selectedEntry">
          <div class="mem-detail-title">{{ selectedEntry.title }}</div>
          <dl>
            <div><dt>ID</dt><dd>{{ selectedEntry.id }}</dd></div>
            <div><dt>类型</dt><dd>{{ selectedEntry.type }}</dd></div>
            <div><dt>状态</dt><dd>{{ selectedEntry.status }}</dd></div>
            <div><dt>路径</dt><dd><code>{{ selectedEntry.path }}</code></dd></div>
          </dl>
          <p v-if="selectedEntry.summary" class="mem-detail-summary">{{ selectedEntry.summary }}</p>
        </template>
        <div v-else class="mem-empty">从左侧选择一条真实知识索引。</div>

        <div class="mem-lessons">
          <h3>运行教训（swarm.archive.lessons）</h3>
          <ol v-if="lessons.length">
            <li v-for="(line, index) in lessons.slice(0, 20)" :key="index">{{ line }}</li>
          </ol>
          <div v-else class="mem-empty">存档中暂无教训回写。</div>
        </div>
      </aside>
    </div>
  </section>
</template>

<style scoped>
.mem-root { display: grid; gap: 14px; min-width: 0; height: 100%; overflow: auto; padding: 18px 20px 28px; }
.mem-head { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 12px; }
.mem-eyebrow { color: var(--color-ink-4); font-size: 12px; }
.mem-head h1 { margin: 4px 0 0; font-size: 22px; font-weight: 700; }
.mem-sub { margin: 6px 0 0; color: var(--color-ink-3); font-size: 12px; }
.mem-sub code, .mem-id, .mem-row-meta code, .mem-detail code { font-family: var(--font-mono); font-size: 11px; }
.mem-refresh { height: 32px; padding: 0 12px; border: 1px solid var(--color-stroke-1); border-radius: 8px; background: var(--color-surface-1); color: var(--color-ink-1); font-size: 12px; cursor: pointer; }
.mem-refresh:disabled { opacity: .55; cursor: wait; }
.mem-alert { padding: 10px 12px; border: 1px solid color-mix(in srgb, var(--color-danger, #b91c1c) 35%, var(--color-stroke-1)); border-radius: 8px; color: var(--color-danger, #b91c1c); font-size: 12px; }
.mem-user-card { display: grid; gap: 10px; padding: 12px; border: 1px solid var(--color-accent-line); border-radius: 12px; background: color-mix(in srgb, var(--color-accent) 5%, var(--color-surface-1)); }
.mem-user-card header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.mem-user-card header strong { font-size: 14px; }
.mem-user-card header p { margin: 4px 0 0; color: var(--color-ink-3); font-size: 11px; line-height: 1.5; }
.mem-user-card button { height: 28px; padding: 0 9px; border: 1px solid var(--color-stroke-1); border-radius: 7px; background: var(--color-surface-1); color: var(--color-ink-2); cursor: pointer; font-size: 11px; }
.mem-user-controls { display: flex; flex-wrap: wrap; gap: 12px; color: var(--color-ink-2); font-size: 12px; }
.mem-user-form { display: flex; gap: 7px; }
.mem-user-form input { min-width: 0; flex: 1; height: 30px; padding: 0 9px; border: 1px solid var(--color-stroke-1); border-radius: 7px; background: var(--color-surface-1); color: var(--color-ink-1); }
.mem-user-list { display: grid; gap: 5px; margin: 0; padding: 0; list-style: none; }
.mem-user-list li { display: flex; align-items: center; gap: 7px; padding: 7px 8px; border-radius: 8px; background: var(--color-surface-1); font-size: 12px; }
.mem-user-list li span { min-width: 0; flex: 1; overflow-wrap: anywhere; }
.mem-user-list li small { color: var(--color-ink-4); }
.mem-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(96px, 1fr)); gap: 8px; }
.mem-kpi { display: grid; gap: 2px; padding: 10px 12px; border: 1px solid var(--color-stroke-1); border-radius: 10px; background: var(--color-surface-1); }
.mem-kpi strong { font-family: var(--font-mono); font-size: 18px; }
.mem-kpi span { color: var(--color-ink-3); font-size: 11px; }
.mem-toolbar { display: grid; gap: 8px; }
.mem-search { height: 34px; padding: 0 12px; border: 1px solid var(--color-stroke-1); border-radius: 8px; background: var(--color-surface-1); color: var(--color-ink-1); font-size: 12px; }
.mem-search:focus { border-color: var(--color-accent); outline: none; box-shadow: 0 0 0 2px color-mix(in srgb, var(--color-accent) 25%, transparent); }
.mem-filters { display: flex; flex-wrap: wrap; gap: 6px; }
.mem-chip { height: var(--btn-h-sm); padding: 0 10px; border: 1px solid var(--color-stroke-1); border-radius: 999px; background: var(--color-surface-1); color: var(--color-ink-2); font-size: 11px; cursor: pointer; }
.mem-chip.active { border-color: var(--color-accent); background: color-mix(in srgb, var(--color-accent) 12%, var(--color-surface-1)); color: var(--color-accent-ink); }
.mem-body { display: grid; grid-template-columns: minmax(0, 1fr) minmax(240px, 320px); gap: 12px; min-height: 0; }
.mem-list { display: grid; gap: 12px; min-width: 0; }
.mem-group h2 { margin: 0 0 6px; color: var(--color-ink-2); font-size: 13px; font-weight: 650; }
.mem-group h2 small { color: var(--color-ink-4); font-weight: 500; }
.mem-row { display: block; margin-bottom: 6px; padding: 10px 12px; border: 1px solid var(--color-stroke-1); border-radius: 10px; background: var(--color-surface-1); cursor: pointer; }
.mem-row:hover, .mem-row.active { border-color: var(--color-accent); }
.mem-row-title { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; }
.mem-row-title strong { font-size: 13px; }
.mem-type { padding: 1px 6px; border-radius: 999px; background: var(--color-surface-2); font-size: 10px; }
.mem-type.tone-warm { background: color-mix(in srgb, var(--color-warm, #d97706) 18%, var(--color-surface-2)); }
.mem-type.tone-leaf { background: color-mix(in srgb, var(--color-leaf, #16a34a) 16%, var(--color-surface-2)); }
.mem-type.tone-accent { background: color-mix(in srgb, var(--color-accent) 16%, var(--color-surface-2)); color: var(--color-accent-ink); }
.mem-type.tone-blue { background: var(--color-surface-2); color: var(--color-ink-3); }
.mem-summary { margin: 6px 0 0; color: var(--color-ink-3); font-size: 12px; line-height: 1.5; }
.mem-row-meta { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 6px; color: var(--color-ink-4); font-size: 11px; }
.mem-detail { min-width: 0; padding: 12px; border: 1px solid var(--color-stroke-1); border-radius: 12px; background: var(--color-surface-1); }
.mem-detail h2, .mem-detail h3 { margin: 0 0 8px; font-size: 13px; }
.mem-detail-title { margin-bottom: 8px; font-size: 14px; font-weight: 650; line-height: 1.4; }
.mem-detail dl { margin: 0 0 10px; display: grid; gap: 6px; }
.mem-detail dl > div { display: grid; grid-template-columns: 48px minmax(0, 1fr); gap: 8px; font-size: 12px; }
.mem-detail dt { color: var(--color-ink-4); }
.mem-detail dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.mem-detail-summary { margin: 0 0 10px; color: var(--color-ink-3); font-size: 12px; line-height: 1.55; }
.mem-lessons { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--color-stroke-1); }
.mem-lessons ol { margin: 0; padding-left: 18px; color: var(--color-ink-2); font-size: 12px; line-height: 1.55; }
.mem-lessons li + li { margin-top: 4px; }
.mem-empty { padding: 16px 8px; color: var(--color-ink-4); font-size: 12px; }
@media (max-width: 900px) {
  .mem-body { grid-template-columns: 1fr; }
}
</style>
