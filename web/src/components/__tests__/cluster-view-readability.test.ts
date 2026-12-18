import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TASK_KIND_LABEL, TASK_STATE_LABEL, TASK_VERDICT_LABEL, TEAM_STATUS_LABEL } from '../../lib/labels';

const read = (relative: string): string => readFileSync(path.join(process.cwd(), 'src', relative), 'utf8');

describe('集群协同与团队看板不直出原始数据', () => {
  it('集群视图不输出集群标识、摘要与原始 RPC 名', () => {
    const source = read('components/cluster/ClusterWorkspace.vue');
    expect(source).not.toContain('<span>clusterId</span>');
    expect(source).not.toContain('<span>seed</span>');
    expect(source).not.toContain('<span>digest</span>');
    expect(source).not.toContain('digest=');
    expect(source).not.toContain('（cluster.topology）');
    expect(source).not.toContain('（cluster.node_state）');
    expect(source).not.toContain('（a2a.topology）');
    expect(source).not.toContain('（swarm.archive）');
    expect(source).not.toContain('（agent.teams.snapshot）');
    expect(source).not.toContain('stateRoot');
  });

  it('团队看板与任务图不输出内部字段', () => {
    for (const file of [
      'components/ui/AgentTeamsPanel.vue',
      'components/cluster/TeamTaskGraph.vue',
      'components/cluster/AgentCollaborationWeb.vue',
      'components/cluster/CollaborationView.vue',
    ]) {
      const source = read(file);
      expect(source).not.toContain('attemptId');
      expect(source).not.toContain('handoffId');
    }
  });

  it('成员画布与协作图用成员名表达隶属与状态，不直出内部标识', () => {
    const canvas = read('components/cluster/AgentTeamCanvas.vue');
    expect(canvas).not.toContain('selected.sessionId');
    expect(canvas).not.toContain('<dt>Member</dt>');
    expect(canvas).not.toContain('<dt>Session</dt>');
    expect(canvas).toContain('parentNameOf');

    const web = read('components/cluster/AgentCollaborationWeb.vue');
    expect(web).toContain('TASK_STATE_LABEL');
    expect(web).toContain('TASK_KIND_LABEL');
    expect(web).not.toContain('{{ node.id }}');
  });

  it('运行时存档状态都有中文标签', () => {
    for (const status of ['created', 'running', 'converged', 'failed']) {
      expect(TEAM_STATUS_LABEL[status]).toBeTruthy();
    }
    for (const state of ['blocked', 'open', 'running', 'completed', 'failed', 'cancelled']) {
      expect(TASK_STATE_LABEL[state]).toBeTruthy();
    }
    for (const kind of ['requirements', 'implementation', 'verification', 'review', 'repair', 'integration', 'work']) {
      expect(TASK_KIND_LABEL[kind]).toBeTruthy();
    }
    for (const verdict of ['pass', 'needs_revision', 'reject']) {
      expect(TASK_VERDICT_LABEL[verdict]).toBeTruthy();
    }
  });
});
