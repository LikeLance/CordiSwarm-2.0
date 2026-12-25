/**
 * 拓扑视图组件测试（R40 / R25）：节点数、边数、hover 快照与运行时数据一致。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import TopologyView from '../TopologyView.vue';
import { setupClusterStore } from './helpers';
import { mockClusterNodeState, mockClusterTopology } from '../../../test-fixtures';

vi.mock('@vue-flow/core', async () => {
  const { FlowStub } = await import('./helpers');
  const { ref } = await import('vue');
  return { VueFlow: FlowStub, useVueFlow: () => ({
    fitView: vi.fn(), dimensions: ref({ width: 900, height: 440 }), viewport: ref({ zoom: 1 }),
  }) };
});
vi.mock('@vue-flow/minimap', () => ({ MiniMap: { name: 'MiniMap', template: '<div />' } }));

describe('拓扑视图（R25）', () => {
  let pinia: ReturnType<typeof setupClusterStore>['pinia'];
  beforeEach(() => {
    ({ pinia } = setupClusterStore());
  });

  it('左下角全屏入口在全屏状态下切换为退出', async () => {
    const wrapper = mount(TopologyView, { global: { plugins: [pinia] } });
    const button = wrapper.get('.topology-controls .topology-fullscreen');
    expect(button.text()).toBe('全屏');
    await button.trigger('click');
    await wrapper.setProps({ fullscreen: true });
    expect(button.text()).toBe('退出全屏');
    await button.trigger('click');
    expect(wrapper.emitted('toggle-fullscreen')).toHaveLength(2);
  });

  it('渲染节点数与运行时拓扑一致（16 节点）', async () => {
    const wrapper = mount(TopologyView, { global: { plugins: [pinia] } });
    await nextTick();
    expect(wrapper.findAll('.vue-flow__node')).toHaveLength(mockClusterTopology.length);
    expect(mockClusterTopology.length).toBe(16);
  });

  it('渲染边数与星型邻居对数一致（16 节点 = 15 条无向边）', async () => {
    const wrapper = mount(TopologyView, { global: { plugins: [pinia] } });
    await nextTick();
    const edgeCount = wrapper.findAll('[data-testid="flow-edge"]').length;
    expect(edgeCount).toBe(mockClusterTopology.length - 1);
    expect(edgeCount).toBe(15);
  });

  it('hover 节点显示本地状态快照（状态根哈希与数据源一致）', async () => {
    const wrapper = mount(TopologyView, { global: { plugins: [pinia] } });
    await nextTick();
    await wrapper.findAll('.vue-flow__node')[0]!.trigger('mouseenter');
    await nextTick();
    const snap = wrapper.find('[data-testid="topo-snapshot-n0"]');
    expect(snap.exists()).toBe(true);
    expect(snap.text()).toContain(mockClusterNodeState[0]!.stateRoot);
  });

  it('hover 快照展示的逻辑步等于后端当前步（cluster.status.step）', async () => {
    const wrapper = mount(TopologyView, { global: { plugins: [pinia] } });
    await nextTick();
    await wrapper.findAll('.vue-flow__node')[0]!.trigger('mouseenter');
    await nextTick();
    const snap = wrapper.find('[data-testid="topo-snapshot-n0"]');
    expect(snap.text()).toContain(`逻辑步`);
    expect(wrapper.text()).toContain(`步 128`);
  });
});
