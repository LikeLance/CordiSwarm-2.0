/**
 * 调度视图组件测试（R40 / R27）：甘特行/块与分配同源、冲突块标记、负载条百分比。
 */
import { describe, expect, it, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import ScheduleView from '../ScheduleView.vue';
import { setupClusterStore } from './helpers';
import { mockScheduleRun } from '../../../test-fixtures';

describe('调度视图（R27）', () => {
  let pinia: ReturnType<typeof setupClusterStore>['pinia'];
  beforeEach(() => {
    ({ pinia } = setupClusterStore());
  });

  it('头部统计与调度报告一致（任务/节点/makespan/利用率）', async () => {
    const wrapper = mount(ScheduleView, { global: { plugins: [pinia] } });
    await nextTick();
    expect(wrapper.text()).toContain(`${mockScheduleRun.taskCount}`);
    expect(wrapper.text()).toContain(`${mockScheduleRun.nodeCount}`);
    expect(wrapper.text()).toContain(`${mockScheduleRun.makespan}`);
    expect(wrapper.text()).toContain(`${Math.round(mockScheduleRun.utilization * 100)}%`); // 86%
  });

  it('甘特行数 = 分配涉及的节点数、块数 = 分配总数', async () => {
    const wrapper = mount(ScheduleView, { global: { plugins: [pinia] } });
    await nextTick();
    const nodeIds = new Set(mockScheduleRun.assignments!.map((a) => a.nodeId));
    const rows = wrapper.findAll('[data-testid^="gantt-row-"]');
    expect(rows).toHaveLength(nodeIds.size);
    expect(rows).toHaveLength(mockScheduleRun.nodeCount);
    const blocks = wrapper.findAll('[data-testid^="gantt-block-"]');
    expect(blocks).toHaveLength(mockScheduleRun.assignments!.length);
    expect(mockScheduleRun.assignments!.length).toBe(mockScheduleRun.taskCount);
  });

  it('冲突块带 gantt-conflict 类且数量与派生标记一致', async () => {
    const wrapper = mount(ScheduleView, { global: { plugins: [pinia] } });
    await nextTick();
    const conflictBlocks = wrapper.findAll('.gantt-conflict');
    const expected = mockScheduleRun.assignments!.filter((a) => a.conflict).length;
    expect(conflictBlocks).toHaveLength(expected);
    expect(expected).toBeGreaterThan(0);
    // 点击第一个冲突块 → 定位记录展示（taskId 取自块自身 data-testid）
    const clicked = conflictBlocks[0]!;
    const clickedTaskId = clicked.attributes('data-testid')!.replace('gantt-block-', '');
    await clicked.trigger('click');
    await nextTick();
    expect(wrapper.text()).toContain(`当前选中：${clickedTaskId}`);
  });

  it('负载条百分比与 load 数据源一致（同源推导）', async () => {
    const wrapper = mount(ScheduleView, { global: { plugins: [pinia] } });
    await nextTick();
    const load = mockScheduleRun.load!;
    const total = Object.values(load).reduce((s, v) => s + v, 0);
    const expectedPct = Math.round((load['n0']! / total) * 100);
    const bar = wrapper.find('[data-testid="load-bar-n0"]');
    expect(bar.exists()).toBe(true);
    expect(bar.text()).toContain(`${expectedPct}%`);
  });
});
