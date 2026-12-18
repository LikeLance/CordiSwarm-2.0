/**
 * 混沌控制台组件测试（R40 / R29）：参数合法/非法时注入按钮禁用逻辑、注入结果展示、回放定位。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import ChaosView from '../ChaosView.vue';
import { setupClusterStore } from './helpers';
import { mockChaosReport, mockChaosInjectParams } from '../../../test-fixtures';

function isDisabled(btn: { element: Element }) {
  return (btn.element as HTMLButtonElement).disabled;
}

describe('混沌控制台（R29）', () => {
  let pinia: ReturnType<typeof setupClusterStore>['pinia'];
  let cluster: ReturnType<typeof setupClusterStore>['cluster'];
  beforeEach(() => {
    ({ pinia, cluster } = setupClusterStore());
  });

  it('默认参数合法（crash + 目标非空 + 注入步/持续步 ≥ 1）→ 注入按钮可用', async () => {
    const wrapper = mount(ChaosView, { global: { plugins: [pinia] } });
    await nextTick();
    expect(isDisabled(wrapper.find('[data-testid="chaos-inject-btn"]'))).toBe(false);
  });

  it('目标节点为空 → 参数非法，注入按钮禁用', async () => {
    const wrapper = mount(ChaosView, { global: { plugins: [pinia] } });
    await nextTick();
    await wrapper.find('[data-testid="chaos-target-input"]').setValue('');
    await nextTick();
    expect(isDisabled(wrapper.find('[data-testid="chaos-inject-btn"]'))).toBe(true);
    expect(wrapper.text()).toContain('参数非法');
  });

  it('byzantine 不满足 2F+1 ≤ N（N=4,F=2）→ 注入按钮禁用；满足时可用', async () => {
    const wrapper = mount(ChaosView, { global: { plugins: [pinia] } });
    await nextTick();
    await wrapper.find('[data-testid="chaos-kind-select"]').setValue('byzantine');
    await nextTick();
    // 默认 N=7,F=2：2*2+1=5 ≤ 7 → 合法
    expect(isDisabled(wrapper.find('[data-testid="chaos-inject-btn"]'))).toBe(false);
    // 调 N=4 → 5 ≤ 4 不成立 → 非法（N 输入框 min=4）
    const nInput = wrapper.findAll('input[type="number"]').find((i) => i.attributes('min') === '4')!;
    await nInput.setValue('4');
    await nextTick();
    expect(isDisabled(wrapper.find('[data-testid="chaos-inject-btn"]'))).toBe(true);
    expect(wrapper.text()).toContain('需要满足 2F+1 ≤ N');
  });

  it('注入后展示代表用例结果（混沌报告同源）', async () => {
    vi.spyOn(cluster, 'injectChaos').mockImplementation(async () => {
      cluster.chaos = mockChaosReport;
      cluster.lastInjected = mockChaosReport.cases.find((c) => c.kind === mockChaosInjectParams.kind) ?? null;
    });
    const wrapper = mount(ChaosView, { global: { plugins: [pinia] } });
    await nextTick();
    await wrapper.find('[data-testid="chaos-inject-btn"]').trigger('click');
    await flushPromises();
    await nextTick();
    const result = wrapper.find('[data-testid="chaos-result"]');
    expect(result.exists()).toBe(true);
    const expected = mockChaosReport.cases.find((c) => c.kind === mockChaosInjectParams.kind)!;
    expect(result.text()).toContain(expected.id);
    expect(result.text()).toContain('PASS');
    expect(result.text()).toContain(`恢复步 ${expected.recoverStep}`);
  });

  it('回放后 emit focus-step 定位到代表用例注入步', async () => {
    vi.spyOn(cluster, 'injectChaos').mockImplementation(async () => {
      cluster.chaos = mockChaosReport;
      cluster.lastInjected = mockChaosReport.cases.find((c) => c.kind === mockChaosInjectParams.kind) ?? null;
    });
    vi.spyOn(cluster, 'replayChaos').mockResolvedValue();
    const wrapper = mount(ChaosView, { global: { plugins: [pinia] } });
    await nextTick();
    await wrapper.find('[data-testid="chaos-inject-btn"]').trigger('click');
    await flushPromises();
    await nextTick();
    await wrapper.find('[data-testid="chaos-replay-btn"]').trigger('click');
    await flushPromises();
    await nextTick();
    const emitted = wrapper.emitted('focus-step');
    expect(emitted).toBeTruthy();
    const step = (emitted![0] as [number])[0];
    expect(step).toBe(0); // mock 用例 injectStep=0
  });

  it('矩阵总览渲染全部混沌用例 chip', async () => {
    const wrapper = mount(ChaosView, { global: { plugins: [pinia] } });
    await nextTick();
    expect(wrapper.findAll('[data-testid^="chaos-case-"]')).toHaveLength(mockChaosReport.total);
    expect(mockChaosReport.total).toBe(24);
  });
});
