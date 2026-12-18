<script setup lang="ts">
/**
 * 协作网络视图：把团队看板真实快照交给放射式协作图。
 *
 * 取数只经 `agent.teams.snapshot`（位置参数数组约定），按当前会话的队长优先选团队；
 * 组件卸载时停止轮询，RPC 失败展示错误，无团队时展示空态。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { rpc } from '../../lib/rpc';
import { startVisibleInterval } from '../../lib/visibility';
import AgentCollaborationWeb from './AgentCollaborationWeb.vue';
import type { WebLink, WebMember, WebTask } from './AgentCollaborationWeb.vue';

interface TeamSnapshotView {
  teamId: string;
  name: string;
  captainSessionId: string;
  phase: string;
  halted: boolean;
  members: WebMember[];
  tasks: WebTask[];
  links: WebLink[];
}

const props = defineProps<{ sessionId?: string | null; pollMs?: number; compact?: boolean; statusLabel?: string }>();

const teams = ref<TeamSnapshotView[]>([]);
const error = ref('');
const busy = ref(false);
let stopTimer: (() => void) | null = null;

const active = computed<TeamSnapshotView | null>(() => {
  if (!props.sessionId || teams.value.length === 0) return null;
  return teams.value.find((team) => team.captainSessionId === props.sessionId) ?? null;
});

async function load(): Promise<void> {
  busy.value = true;
  try {
    if (!props.sessionId) {
      teams.value = [];
      error.value = '';
      return;
    }
    const reply = await rpc.call('agent.teams.snapshot', [{ captainSessionId: props.sessionId }]);
    if (!reply.ok) {
      teams.value = [];
      error.value = reply.error ?? '协作数据不可用';
      return;
    }
    const payload = (reply.result ?? {}) as { teams?: TeamSnapshotView[] };
    teams.value = Array.isArray(payload.teams) ? payload.teams : [];
    error.value = '';
  } catch (cause) {
    teams.value = [];
    error.value = cause instanceof Error ? cause.message : '协作数据不可用';
  } finally {
    busy.value = false;
  }
}

onMounted(() => {
  void load();
  stopTimer = startVisibleInterval(() => { if (!busy.value) void load(); }, props.pollMs ?? 10_000);
});
onUnmounted(() => { stopTimer?.(); });
</script>

<template>
  <div class="collab-view">
    <div v-if="busy && !active" class="collab-state" role="status">读取协作网络…</div>
    <div v-else-if="error" class="collab-state is-error" role="alert">{{ error }}</div>
    <div v-else-if="!active" class="collab-state">当前没有团队：在会话里发起研究后，这里会展开协作网络</div>
    <AgentCollaborationWeb
      v-else
      :name="active.name"
      :compact="compact"
      :status-label="statusLabel"
      :phase="active.phase"
      :halted="active.halted"
      :members="active.members"
      :tasks="active.tasks"
      :links="active.links"
    />
  </div>
</template>

<style scoped>
.collab-view { display: flex; min-height: 0; flex: 1; flex-direction: column; }
.collab-state { padding: 24px; color: var(--color-text-secondary, #5f5e5a); font-size: 13px; }
.collab-state.is-error { color: var(--color-text-danger, #a32d2d); }
</style>
