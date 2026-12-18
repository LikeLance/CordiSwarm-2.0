/**
 * 对比视图组件测试（R40 / R28）：摘要表、柱高/CI 误差棒/相对基线标签与报告同源。
 */
import { describe, expect, it, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import CompareView from '../CompareView.vue';
import { setupClusterStore } from './helpers';
import { mockBenchmark } from '../../../test-fixtures';

const CHART_H = 110;

describe('对比视图（R28）', () => {
  let pinia: ReturnType<typeof setupClusterStore>['pinia'];
  beforeEach(() => {
    ({ pinia } = setupClusterStore());
  });

  it('摘要表单元格与基准报告 mean 一致', async () => {
    const wrapper = mount(CompareView, { global: { plugins: [pinia] } });
    await nextTick();
    const cell = wrapper.find('[data-testid="compare-cell-makespan-bft-optimizer"]');
    expect(cell.text()).toContain('96'); // makespan mean 96，fmt=toFixed(0)
    const rr = wrapper.find('[data-testid="compare-cell-commRounds-round-robin"]');
    expect(rr.text()).toContain('88'); // commRounds mean 88
  });

  it('柱高与 mean 线性映射一致（同一数据源）', async () => {
    const wrapper = mount(CompareView, { global: { plugins: [pinia] } });
    await nextTick();
    const rows = mockBenchmark.strategies;
    // makespan 指标：max = 各策略 ci95 上界最大值 = 155
    const maxV = Math.max(...rows.map((r) => r.makespan.ci95[1] ?? r.makespan.mean));
    const expected = Math.max(2, (rows[3]!.makespan.mean / maxV) * CHART_H);
    const bar = wrapper.find('[data-testid="bar-makespan-bft-optimizer"]');
    const height = parseFloat(bar.attributes('style')!.match(/height:\s*([\d.]+)px/)![1]!);
    expect(height).toBeCloseTo(expected, 4);
  });

  it('CI 误差棒高度映射 ci95 区间宽度', async () => {
    const wrapper = mount(CompareView, { global: { plugins: [pinia] } });
    await nextTick();
    const rows = mockBenchmark.strategies;
    const maxV = Math.max(...rows.map((r) => r.makespan.ci95[1] ?? r.makespan.mean));
    const c = rows[3]!.makespan;
    const expected = Math.max(2, ((c.ci95[1]! - c.ci95[0]!) / maxV) * CHART_H);
    const err = wrapper.find('[data-testid="err-makespan-bft-optimizer"]');
    expect(err.exists()).toBe(true);
    const h = parseFloat(err.attributes('style')!.match(/height:\s*([\d.]+)px/)![1]!);
    expect(h).toBeCloseTo(expected, 4);
  });

  it('相对基线标签读取报告 relative 字段（-35% makespan）', async () => {
    const wrapper = mount(CompareView, { global: { plugins: [pinia] } });
    await nextTick();
    const rel = wrapper.find('[data-testid="compare-relative-makespan"]');
    expect(rel.exists()).toBe(true);
    expect(rel.text()).toBe('-35%'); // pct=-35.1 → toFixed(0)=-35
  });
});
