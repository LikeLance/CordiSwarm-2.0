<script setup lang="ts">
/**
 * 右栏「任务管理」：Agent 团队集群的成员树。
 *
 * 数据来自运行时 swarm.team.members（自研集群协议），成员状态、可续接与子代理数量
 * 全部为真实值；无成员时显示空态，RPC 失败时显示错误，不显示占位数据。
 * 行按 DSH dock 度量：min-height 50px / padding 7px 8px 7px 11px / radius 8px / 13px，
 * 层级每层缩进 18px，竖线与横线为 0.5px 描边。
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { buildMemberTree, useTeamCluster } from '../../stores/team-cluster';
import type { MemberNode } from '../../stores/team-cluster';
import { APP_ICONS, ICON_SIZE, ICON_STROKE_WIDTH } from '../../lib/icons';
import AgentTeamCanvas from '../cluster/AgentTeamCanvas.vue';
import PanelState from './PanelState.vue';

const props = defineProps<{ sessionId: string | null; pollMs?: number }>();
const cluster = useTeamCluster();
/** 视图：成员树 / A2A 团队画布（synapse 风格）。 */
const view = ref<'tree' | 'map'>('map');

const tree = computed(() => buildMemberTree(cluster.snapshot?.members ?? []));
const counts = computed(() => cluster.snapshot?.counts ?? null);
const running = computed(() => (counts.value?.working ?? 0) > 0);
const goal = computed(() => cluster.snapshot?.goal ?? '');

/** 收起的分支 id；默认全部展开。 */
const collapsedIds = ref<Set<string>>(new Set());
const treeEl = ref<HTMLElement | null>(null);

/** 一条竖线：level 为层号（1 起），tail 表示末节点的断线。 */
interface TreeGuide {
  level: number;
  left: number;
  tail: boolean;
}

/** 扁平化后的可见行：深度、同级位置与树线都按真实父子关系算出。 */
interface VisibleMember extends MemberNode {
  hasChildren: boolean;
  expanded: boolean;
  position: number;
  setSize: number;
  guides: TreeGuide[];
}

function guidesFor(depth: number, tails: readonly number[]): TreeGuide[] {
  const out: TreeGuide[] = [];
  for (let level = 1; level <= depth; level += 1) {
    const tail = tails.includes(level);
    if (tail && level < depth) continue;
    out.push({ level, left: 2 + level * 18, tail });
  }
  return out;
}

const visible = computed<VisibleMember[]>(() => {
  const out: VisibleMember[] = [];
  const walk = (list: MemberNode[], depth: number, tails: readonly number[]): void => {
    list.forEach((node, index) => {
      const hasChildren = node.children.length > 0;
      const expanded = !collapsedIds.value.has(node.id);
      const nodeTails = index === list.length - 1 ? [...tails, depth] : tails;
      out.push({
        ...node,
        depth,
        hasChildren,
        expanded,
        position: index + 1,
        setSize: list.length,
        guides: guidesFor(depth, nodeTails),
      });
      if (hasChildren && expanded) walk(node.children, depth + 1, nodeTails);
    });
  };
  walk(tree.value, 0, []);
  return out;
});

/** 任一分支存在时保留展开列，行首对齐不因叶子行跳动。 */
const reserveDisclosure = computed(() => visible.value.some((node) => node.hasChildren));

/** 行状态文案：「一次性/可续接 · 状态」。 */
function badges(member: MemberNode): string {
  const mode = member.kind === 'main' ? '主代理' : member.resumable ? '可续接' : '一次性';
  return mode + ' · ' + cluster.statusLabel(member.status);
}

/** 折叠或展开一个分支。 */
function toggleBranch(id: string): void {
  const next = new Set(collapsedIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  collapsedIds.value = next;
}

function rows(): HTMLElement[] {
  return treeEl.value === null ? [] : Array.from(treeEl.value.querySelectorAll<HTMLElement>('[role="treeitem"]'));
}

function focusAt(index: number): void {
  const list = rows();
  if (list.length === 0) return;
  list[(index + list.length) % list.length]?.focus();
}

/** 键盘：Home/End/↑↓ 移动焦点，←→ 折叠或展开分支，Esc 移出焦点。 */
function onTreeKey(event: KeyboardEvent): void {
  const list = rows();
  const active = document.activeElement as HTMLElement | null;
  const index = active === null ? -1 : list.indexOf(active);
  if (event.key === 'Home') { event.preventDefault(); focusAt(0); return; }
  if (event.key === 'End') { event.preventDefault(); focusAt(list.length - 1); return; }
  if (event.key === 'ArrowDown') { event.preventDefault(); focusAt(index + 1); return; }
  if (event.key === 'ArrowUp') { event.preventDefault(); focusAt(index < 0 ? list.length - 1 : index - 1); return; }
  if (event.key === 'Escape') { event.preventDefault(); active?.blur(); return; }
  const node = index < 0 ? undefined : visible.value[index];
  if (node === undefined) return;
  if (event.key === 'ArrowRight' && node.hasChildren && !node.expanded) { event.preventDefault(); toggleBranch(node.id); }
  else if (event.key === 'ArrowLeft' && node.hasChildren && node.expanded) { event.preventDefault(); toggleBranch(node.id); }
}

let timer: ReturnType<typeof setInterval> | null = null;

function stopPolling(): void {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}

onMounted(() => {
  void cluster.load(props.sessionId);
  const interval = props.pollMs ?? 4000;
  timer = setInterval(() => {
    if (props.sessionId) void cluster.load(props.sessionId);
  }, interval);
});

onUnmounted(stopPolling);

watch(
  () => props.sessionId,
  (value) => {
    void cluster.load(value);
  },
);
</script>

<template>
  <section class="cs-team-panel" aria-label="团队集群">
    <header class="cs-team-head">
      <span class="cs-team-title">任务管理</span>
      <span v-if="goal" class="cs-team-goal" :title="goal">· {{ goal }}</span>
      <span v-if="counts" class="cs-team-count">{{ counts.subagents }} 个子代理</span>
      <span v-if="counts" class="cs-team-state" :class="{ running }">{{ running ? '运行中' : '空闲' }}</span>
      <div class="cs-team-views" role="tablist" aria-label="团队视图">
        <button type="button" :class="{ active: view === 'map' }" role="tab" :aria-selected="view === 'map'" @click="view = 'map'">画布</button>
        <button type="button" :class="{ active: view === 'tree' }" role="tab" :aria-selected="view === 'tree'" @click="view = 'tree'">列表</button>
      </div>
    </header>

    <AgentTeamCanvas v-if="view === 'map'" :session-id="props.sessionId" />

    <template v-else>
      <PanelState v-if="cluster.busy && !cluster.snapshot" kind="loading" title="正在读取成员" description="等待 Runtime 返回团队快照。" />
      <PanelState v-else-if="cluster.error && !cluster.snapshot" kind="error" title="成员读取失败" :description="cluster.error" />
      <PanelState v-else-if="!visible.length" kind="empty" title="暂无子代理" description="团队尚未派生子代理，或成员已全部结束。" />

    <ul v-else ref="treeEl" class="cs-team-tree" role="tree" aria-label="集群成员" @keydown="onTreeKey">
      <li
        v-for="node in visible"
        :key="node.id"
        class="cs-team-node"
        role="treeitem"
        tabindex="0"
        :data-member-id="node.id"
        :aria-level="node.depth + 1"
        :aria-posinset="node.position"
        :aria-setsize="node.setSize"
        :aria-expanded="node.hasChildren ? node.expanded : undefined"
        :aria-selected="node.status === 'working'"
        :style="{ paddingLeft: (11 + node.depth * 18) + 'px' }"
      >
        <span
          v-for="guide in node.guides"
          :key="guide.level"
          class="cs-team-guide"
          :class="{ 'is-tail': guide.tail }"
          :style="{ left: guide.left + 'px' }"
          aria-hidden="true"
        />
        <span v-if="node.depth > 0" class="cs-team-stub" :style="{ left: (2 + node.depth * 18) + 'px' }" aria-hidden="true" />
        <div class="cs-team-row">
          <button
            v-if="node.hasChildren"
            class="cs-team-disclosure"
            :class="{ open: node.expanded }"
            type="button"
            :aria-label="(node.expanded ? '收起 ' : '展开 ') + node.name + ' 的下级子代理'"
            @click.stop="toggleBranch(node.id)"
          >
            <component :is="APP_ICONS.chevronDown" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
          </button>
          <span v-else-if="reserveDisclosure" class="cs-team-disclosure-space" aria-hidden="true" />
          <span class="cs-team-dot" :class="node.status" aria-hidden="true" />
          <span class="cs-team-copy">
            <strong>{{ node.name }}</strong>
            <small>{{ node.description }} · {{ badges(node) }}</small>
          </span>
          <button
            v-if="node.resumable && node.status !== 'working'"
            class="cs-team-resume"
            type="button"
            :aria-label="'续接 ' + node.name"
            title="续接"
            @click="cluster.resume(node.id)"
          >
            <component :is="APP_ICONS.refresh" :size="ICON_SIZE.xs" :stroke-width="ICON_STROKE_WIDTH" aria-hidden="true" />
          </button>
        </div>
        <p v-if="node.summary" class="cs-team-summary">{{ node.summary }}</p>
      </li>
    </ul>
    </template>
  </section>
</template>

<style scoped>
.cs-team-panel { display: flex; min-height: 0; flex-direction: column; }
.cs-team-head { display: flex; align-items: center; gap: 6px; padding: 6px 8px 8px; }
.cs-team-title { font-size: 12px; font-weight: 600; }
.cs-team-goal { overflow: hidden; max-width: 140px; color: var(--color-ink-4); font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
.cs-team-count { margin-left: auto; color: var(--color-ink-3); font-size: 11px; white-space: nowrap; }
.cs-team-state { color: var(--color-ink-4); font-size: 11px; }
.cs-team-state.running { color: var(--color-ok); }
.cs-team-views { display: inline-flex; margin-left: 8px; overflow: hidden; border: 1px solid var(--color-stroke-1); border-radius: 8px; }
.cs-team-views button { height: 22px; padding: 0 8px; border: 0; background: transparent; color: var(--color-ink-3); cursor: pointer; font-size: 11px; }
.cs-team-views button.active { background: var(--color-surface-1-solid); color: var(--color-ink-1); font-weight: 550; }
.cs-team-tree { position: relative; margin: 0; padding: 0; list-style: none; }
.cs-team-node { position: relative; box-sizing: border-box; min-height: 50px; padding: 7px 8px 7px 11px; border-radius: 8px; font-size: 13px; line-height: 18px; }
.cs-team-node:hover, .cs-team-node:focus-visible { background: var(--color-surface-2); outline: 0; }
.cs-team-guide { position: absolute; top: 0; bottom: 0; width: 0; border-left: .5px solid var(--color-stroke-2); }
.cs-team-guide.is-tail { bottom: auto; height: 25px; }
.cs-team-stub { position: absolute; top: 18px; width: 9px; border-top: .5px solid var(--color-stroke-2); }
.cs-team-row { display: flex; align-items: flex-start; gap: 7px; }
.cs-team-disclosure { display: inline-flex; width: 14px; height: 18px; flex: 0 0 auto; align-items: center; justify-content: center; padding: 0; border: 0; background: transparent; color: var(--color-ink-3); cursor: pointer; }
.cs-team-disclosure svg { width: 14px; height: 14px; transform: rotate(-90deg); transition: transform .12s var(--ease-out); }
.cs-team-disclosure.open svg { transform: rotate(0deg); }
.cs-team-disclosure:hover { color: var(--color-ink-1); }
.cs-team-disclosure-space { width: 14px; height: 18px; flex: 0 0 auto; }
.cs-team-dot { width: 7px; height: 7px; flex: 0 0 auto; margin-top: 5px; border-radius: 50%; background: var(--color-ink-4); }
.cs-team-dot.working { background: var(--color-ok); }
.cs-team-dot.blocked { background: var(--color-danger, #d64545); }
.cs-team-dot.done { background: var(--color-ink-3); }
.cs-team-copy { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 1px; }
.cs-team-copy strong { overflow: hidden; font-size: 13px; font-weight: 550; text-overflow: ellipsis; white-space: nowrap; }
.cs-team-copy small { overflow: hidden; color: var(--color-ink-4); font-size: 11px; line-height: 16px; text-overflow: ellipsis; white-space: nowrap; }
.cs-team-summary { margin: 2px 0 0 14px; color: var(--color-ink-3); font-size: 11px; line-height: 1.5; }
.cs-team-resume { display: grid; width: 22px; height: 22px; flex: 0 0 auto; place-items: center; border: 0; border-radius: 11px; background: transparent; color: var(--color-ink-3); cursor: pointer; }
.cs-team-resume:hover { background: var(--color-surface-1); color: var(--color-ink-1); }
</style>
