/**
 * 共识视图组件测试（R40 / R26）：头部统计、收敛矩阵行列、拜占庭标记、引擎切换。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import ConsensusView from '../ConsensusView.vue';
import { setupClusterStore } from './helpers';
import { mockConsensusGossip, mockConsensusPbft, mockClusterNodeState } from '../../../test-fixtures';

describe('共识视图（R26）', () => {
  let pinia: ReturnType<typeof setupClusterStore>['pinia'];
  let cluster: ReturnType<typeof setupClusterStore>['cluster'];
  beforeEach(() => {
    ({ pinia, cluster } = setupClusterStore());
  });

  it('头部统计与共识报告一致（引擎/轮次/一致率/消息数）', async () => {
    const wrapper = mount(ConsensusView, { global: { plugins: [pinia] } });
    await nextTick();
    expect(wrapper.text()).toContain('gossip');
    expect(wrapper.text()).toContain('6');
    expect(wrapper.text()).toContain('100%'); // agreementRate=1 → 100%
    expect(wrapper.text()).toContain('84'); // messages
    expect(wrapper.text()).toContain(mockConsensusGossip.decided!);
  });

  it('收敛矩阵行数 = 节点数、列数 = maxRounds（16 行 × 8 列）', async () => {
    const wrapper = mount(ConsensusView, { global: { plugins: [pinia] } });
    await nextTick();
    const rows = wrapper.findAll('tbody tr');
    expect(rows).toHaveLength(mockClusterNodeState.length); // 16 节点
    const firstRowCells = rows[0]!.findAll('td[data-testid^="consensus-cell-"]');
    expect(firstRowCells).toHaveLength(8); // R1..R8
  });

  it('切换引擎 pbft → 调用 runConsensus 并渲染拜占庭标记矩阵', async () => {
    vi.spyOn(cluster, 'runConsensus').mockImplementation(async () => {
      cluster.$patch({ consensus: mockConsensusPbft });
    });
    const wrapper = mount(ConsensusView, { global: { plugins: [pinia] } });
    await nextTick();
    await wrapper.findAll('button').find((b) => b.text().includes('切换引擎 pbft'))!.trigger('click');
    await flushPromises();
    cluster.$patch({ consensus: mockConsensusPbft });
    await nextTick();
    expect(cluster.runConsensus).toHaveBeenCalled();
    // pbft（N=7 F=2）：矩阵 7 行，末两节点 n5/n6 为拜占庭
    expect(wrapper.findAll('tbody tr')).toHaveLength(7);
    expect(wrapper.findAll('[data-testid="byzantine-mark"]')).toHaveLength(2);
    // 拜占庭行伪造值恒为 v9（危险色）
    expect(wrapper.find('[data-testid="consensus-cell-n5-1"]').text()).toBe('v9');
    expect(wrapper.find('[data-testid="consensus-cell-n6-1"]').text()).toBe('v9');
  });

  it('F 选值按钮存在且默认 F=2 高亮', async () => {
    const wrapper = mount(ConsensusView, { global: { plugins: [pinia] } });
    await nextTick();
    const fBtns = wrapper.findAll('button').filter((b) => /^F=[123]$/.test(b.text()));
    expect(fBtns).toHaveLength(3);
    const f2 = fBtns.find((b) => b.text() === 'F=2')!;
    expect(f2.attributes('style')).toContain('var(--color-accent)');
  });
});
