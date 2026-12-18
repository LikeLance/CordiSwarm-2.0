import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import DiagnosticsView from '../DiagnosticsView.vue';
import { mockDiagnosticsReport } from '../../../test-fixtures';
import { setupClusterStore } from './helpers';

describe('DiagnosticsView', () => {
  it('renders the selected case and real span rows from the report', () => {
    setupClusterStore();

    const wrapper = mount(DiagnosticsView);

    expect(wrapper.find('[data-testid="diag-case-select"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-testid^="diag-span-"]').length).toBe(mockDiagnosticsReport.cases[0]!.spans.length);
    expect(wrapper.text()).toContain(mockDiagnosticsReport.cases[0]!.fault_id);
  });

  it('keeps a clear empty state when no report is available', () => {
    const { cluster } = setupClusterStore();
    cluster.diagnostics = null;
    cluster.rpcOk = true;

    const wrapper = mount(DiagnosticsView);

    expect(wrapper.text()).toContain('点击「运行诊断」执行故障注入');
    expect(wrapper.find('[data-testid="diag-case-select"]').exists()).toBe(false);
  });

  it('shows an error state when runtime is unavailable', () => {
    const { cluster } = setupClusterStore();
    cluster.diagnostics = null;
    cluster.rpcOk = false;

    const wrapper = mount(DiagnosticsView);

    expect(wrapper.text()).toContain('运行时不可达');
  });

  it('shows a loading state while the report is being fetched', () => {
    const { cluster } = setupClusterStore();
    cluster.diagnostics = null;
    cluster.diagnosticsLoading = true;

    const wrapper = mount(DiagnosticsView);

    expect(wrapper.text()).toContain('正在读取诊断报告');
    expect((wrapper.find('[data-testid="diag-run-btn"]').element as HTMLButtonElement).disabled).toBe(true);
  });

  it('switches the selected case and refreshes its span projection', async () => {
    setupClusterStore();

    const wrapper = mount(DiagnosticsView);
    const nextCase = mockDiagnosticsReport.cases[1]!;

    await wrapper.find('[data-testid="diag-case-select"]').setValue(nextCase.fault_id);

    expect(wrapper.text()).toContain(`span 瀑布 · ${nextCase.fault_id}`);
    expect(wrapper.findAll('[data-testid^="diag-span-"]').length).toBe(nextCase.spans.length);
  });
});
