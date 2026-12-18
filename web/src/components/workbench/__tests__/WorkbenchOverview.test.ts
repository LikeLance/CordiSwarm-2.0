import { beforeEach, describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import WorkbenchOverview from '../WorkbenchOverview.vue';
import { useWorkbench, type SwarmArchive } from '../../../stores/workbench';

function makeArchive(): SwarmArchive {
  return {
    generatedAt: '2026-09-04T00:00:00.000Z',
    storeDir: 'runtime/store',
    teams: [
      {
        id: 'team-alpha',
        goal: 'Alpha 目标',
        status: 'converged',
        roles: { explorer: 'task-alpha-1', worker: 'task-alpha-2', validator: 'task-alpha-3' },
        createdAt: '2026-09-04T00:00:00.000Z',
        updatedAt: '2026-09-04T00:00:02.000Z',
      },
      {
        id: 'team-beta',
        goal: 'Beta 目标',
        status: 'converged',
        roles: { explorer: 'task-beta-1', worker: 'task-beta-2', validator: 'task-beta-3' },
        createdAt: '2026-09-04T00:00:03.000Z',
        updatedAt: '2026-09-04T00:00:05.000Z',
      },
    ],
    tasks: [
      { id: 'task-alpha-1', teamId: 'team-alpha', role: 'explorer', title: 'Alpha 探索', status: 'approved', validationRounds: 0, createdAt: '2026-09-04T00:00:00.000Z', updatedAt: '2026-09-04T00:00:01.000Z' },
      { id: 'task-beta-1', teamId: 'team-beta', role: 'explorer', title: 'Beta 探索', status: 'approved', validationRounds: 0, createdAt: '2026-09-04T00:00:03.000Z', updatedAt: '2026-09-04T00:00:04.000Z' },
    ],
    attempts: [],
    events: [],
    outcomes: [],
    experiences: [],
    digest: null,
    lessons: [],
    knowledge: { entryCount: 0, principles: 0, recipes: 0, entries: [] },
    experiments: [],
    latest: { teamId: 'team-beta', outcome: null, experiment: null },
    integrity: {
      ok: false,
      issues: ['历史记录提示'],
      files: [
        { path: 'teams.json', required: true, exists: true, readable: true, valid: true, bytes: 10 },
        { path: 'tasks.json', required: true, exists: true, readable: true, valid: false, bytes: 20 },
      ],
      counts: { teams: 2, tasks: 2, attempts: 0, events: 0, outcomes: 0, experiences: 0, experiments: 0, knowledge: 0 },
    },
  };
}

describe('WorkbenchOverview archive presentation', () => {
  let pinia: ReturnType<typeof createPinia>;

  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
  });

  it('filters task records using the live archive search field', async () => {
    const workbench = useWorkbench();
    workbench.archive = makeArchive();
    workbench.online = true;
    workbench.loading = false;
    workbench.setPanel('task');

    const wrapper = mount(WorkbenchOverview, { global: { plugins: [pinia] } });
    await nextTick();

    const search = wrapper.find('input[type="search"]');
    expect(search.exists()).toBe(true);
    await search.setValue('Beta');

    expect(wrapper.text()).toContain('Beta 探索');
    expect(wrapper.text()).not.toContain('Alpha 探索');
    expect(wrapper.text()).toContain('1 / 2 条');
  });

  it('keeps the runtime panel available when the archive is empty', async () => {
    const workbench = useWorkbench();
    const archive = makeArchive();
    archive.teams = [];
    archive.tasks = [];
    archive.latest = { teamId: null, outcome: null, experiment: null };
    archive.integrity.counts = { teams: 0, tasks: 0, attempts: 0, events: 0, outcomes: 0, experiences: 0, experiments: 0, knowledge: 0 };
    workbench.archive = archive;
    workbench.online = true;
    workbench.loading = false;
    workbench.setPanel('settings');

    const wrapper = mount(WorkbenchOverview, { global: { plugins: [pinia] } });
    await nextTick();

    expect(wrapper.text()).toContain('运行时状态');
    expect(wrapper.text()).toContain('能力注册与挂载');
    expect(wrapper.text()).not.toContain('当前存档为空');
  });

  it('opens the selected historical team in the session workspace', async () => {
    const workbench = useWorkbench();
    workbench.archive = makeArchive();
    workbench.online = true;
    workbench.loading = false;

    const wrapper = mount(WorkbenchOverview, { global: { plugins: [pinia] } });
    await nextTick();
    const alphaRow = wrapper.findAll('tbody tr').find((row) => row.text().includes('Alpha 目标'));
    await alphaRow?.find('.wb-link-btn').trigger('click');

    expect(workbench.currentTeam?.id).toBe('team-alpha');
    // 任务 id 不再冒充会话 id：归属会话由真实会话 RPC 解析后才回填。
    expect(workbench.selectedSessionId).toBeNull();
    expect(workbench.view).toBe('canvas');
  });
});
