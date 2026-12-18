/**
 * 集群组件测试公共辅助（R40）：pinia store 填充 + VueFlow 替代 stub。
 * - setupClusterStore：用 mock 数据填充 cluster store（等价 RPC 离线降级口径）；
 * - FlowStub：替代 @vue-flow/core 的 VueFlow，渲染 nodes/edges 供断言。
 */
import { vi } from 'vitest';
import { defineComponent } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { useCluster } from '../../../stores/cluster';

// 离线降级：happy-dom 的 fetch 对 /rpc 请求可能挂起，统一 stub 为立即失败，
// 使 store 内 callCluster 走 mock 降级分支（与 RPC 不可达的生产口径一致）。
vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline (test)')));
import {
  mockBenchmark,
  mockChaosReport,
  mockClusterEvents,
  mockClusterMetrics,
  mockClusterNodeState,
  mockClusterStatus,
  mockClusterTopology,
  mockConsensusGossip,
  mockDiagnosticsReport,
  mockEvalReport,
  mockScheduleRun,
} from '../../../test-fixtures';

/** 建 pinia 并用 mock 数据填充 cluster store（RPC 不可达时即此口径） */
export function setupClusterStore() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const cluster = useCluster();
  cluster.status = mockClusterStatus;
  cluster.topology = mockClusterTopology;
  cluster.nodeStates = mockClusterNodeState;
  cluster.events = mockClusterEvents;
  cluster.metrics = { ...mockClusterMetrics };
  cluster.consensus = mockConsensusGossip;
  cluster.schedule = mockScheduleRun;
  cluster.benchmark = mockBenchmark;
  cluster.chaos = mockChaosReport;
  cluster.diagnostics = mockDiagnosticsReport;
  cluster.evalReport = mockEvalReport;
  cluster.rpcOk = false;
  return { pinia, cluster };
}

/** VueFlow 替代组件：把 nodes/edges 渲染为普通 DOM 供断言 */
export const FlowStub = defineComponent({
  name: 'VueFlow',
  props: {
    nodes: { type: Array, default: () => [] },
    edges: { type: Array, default: () => [] },
  },
  emits: ['node-click', 'node-mouse-enter', 'node-mouse-leave', 'pane-click'],
  template: `
    <div class="flow-stub">
      <div
        v-for="n in nodes"
        :key="n.id"
        class="vue-flow__node"
        @click="$emit('node-click', { node: n })"
        @mouseenter="$emit('node-mouse-enter', { node: n })"
        @mouseleave="$emit('node-mouse-leave')"
      >{{ n.data.label }}</div>
      <div v-for="e in edges" :key="e.id" class="flow-edge-stub" data-testid="flow-edge">{{ e.id }}</div>
      <slot />
    </div>`,
});
