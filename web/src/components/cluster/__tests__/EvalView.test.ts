/**
 * 评测子页组件测试（u-e31 W19）：渲染冒烟 / 五维评分卡 / 漂移混淆矩阵 / 优化前后对比 / 用例覆盖。
 * 离线口径：mockEvalReport 与后端 eval-report.json snake_case 字段一致（RPC 不可达即此数据）。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import EvalView from '../EvalView.vue';
import { setupClusterStore } from './helpers';
import { mockEvalReport } from '../../../test-fixtures';

describe('评测子页（u-e31 W19）', () => {
  let pinia: ReturnType<typeof setupClusterStore>['pinia'];
  let cluster: ReturnType<typeof setupClusterStore>['cluster'];
  beforeEach(() => {
    ({ pinia, cluster } = setupClusterStore());
  });

  it('渲染五维评分卡（correctness/reliability/consistency/resource/roi 五条）', async () => {
    const wrapper = mount(EvalView, { global: { plugins: [pinia] } });
    await nextTick();
    for (const d of mockEvalReport.dimensions) {
      expect(wrapper.find(`[data-testid="eval-dim-${d}"]`).exists()).toBe(true);
    }
    // 五维评分卡数量 = dimension_count = 5
    expect(wrapper.findAll('[data-testid^="eval-dim-"]')).toHaveLength(mockEvalReport.dimension_count);
  });

  it('漂移混淆矩阵：对角命中计数渲染（accuracy/fp 来自报告）', async () => {
    const wrapper = mount(EvalView, { global: { plugins: [pinia] } });
    await nextTick();
    const confusion = mockEvalReport.drift.confusion;
    const gtKinds = Object.keys(confusion);
    for (const gt of gtKinds) {
      expect(wrapper.find(`[data-testid="eval-drift-cell-${gt}-${gt}"]`).exists()).toBe(true);
      const predicted = confusion[gt]![gt];
      const expected = predicted === undefined ? '—' : String(predicted);
      expect(wrapper.find(`[data-testid="eval-drift-cell-${gt}-${gt}"]`).text()).toBe(expected);
    }
    expect(gtKinds.length).toBeGreaterThanOrEqual(4);
  });

  it('优化前后对比：冷启动首点 < 进化后末点（提升 ≥30%）', async () => {
    const wrapper = mount(EvalView, { global: { plugins: [pinia] } });
    await nextTick();
    const series = mockEvalReport.evolution.quality_series;
    const cold = series[0]!;
    const evolved = series[series.length - 1]!;
    expect(wrapper.find('[data-testid="eval-compare-cold"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="eval-compare-evolved"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="eval-series"]').exists()).toBe(true);
    expect((evolved - cold) / cold >= 0.3).toBe(true);
    expect(mockEvalReport.evolution.improve_pct).toBeGreaterThanOrEqual(30);
  });

  it('用例全表覆盖 2 场景 ≥12 例，全部 passed 且渲染 ✓', async () => {
    const wrapper = mount(EvalView, { global: { plugins: [pinia] } });
    await nextTick();
    const cases = mockEvalReport.cases;
    expect(cases.length).toBeGreaterThanOrEqual(12);
    const scenarios = new Set(cases.map((c) => c.scenario));
    expect(scenarios.size).toBeGreaterThanOrEqual(2);
    for (const c of cases) {
      expect(wrapper.find(`[data-testid="eval-case-${c.case_id}"]`).exists()).toBe(true);
    }
    expect(cases.every((c) => c.passed)).toBe(true);
  });

  it('运行评测（cluster.eval_run）按钮存在并可点击', async () => {
    vi.spyOn(cluster, 'runEval').mockImplementation(async () => {
      cluster.evalReport = mockEvalReport;
    });
    const wrapper = mount(EvalView, { global: { plugins: [pinia] } });
    await nextTick();
    const btn = wrapper.find('[data-testid="eval-run-btn"]');
    expect(btn.exists()).toBe(true);
    expect((btn.element as HTMLButtonElement).disabled).toBe(false);
    await btn.trigger('click');
    await flushPromises();
    await nextTick();
    // 受控报告响应：运行后继续渲染报告数据
    expect(wrapper.find('[data-testid="eval-dim-correctness"]').exists()).toBe(true);
  });

  it('shows a loading state while the report is being fetched', () => {
    cluster.evalReport = null;
    cluster.evalLoading = true;

    const wrapper = mount(EvalView, { global: { plugins: [pinia] } });

    expect(wrapper.text()).toContain('正在读取评测报告');
    expect((wrapper.find('[data-testid="eval-run-btn"]').element as HTMLButtonElement).disabled).toBe(true);
  });
});
