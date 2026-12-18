import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { buildMemberTree, useTeamCluster } from '../team-cluster';
import type { ClusterMember } from '../team-cluster';

function member(patch: Partial<ClusterMember> & { id: string }): ClusterMember {
  return {
    teamId: 'team-sess1',
    parentId: null,
    sessionId: 'sess1',
    name: '主代理',
    description: '会话主代理',
    kind: 'main',
    resumable: true,
    status: 'idle',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    vv: { 'team-sess1': 1 },
    ...patch,
  };
}

describe('团队集群成员树', () => {
  it('按 parentId 组装两级成员树并计算深度', () => {
    const main = member({ id: 'm1' });
    const child = member({ id: 'm2', parentId: 'm1', kind: 'subagent', name: '子代理', resumable: false });
    const grand = member({ id: 'm3', parentId: 'm2', kind: 'subagent', name: '孙代理' });
    const tree = buildMemberTree([main, child, grand]);
    expect(tree).toHaveLength(1);
    expect(tree[0].children.map((node) => node.id)).toEqual(['m2']);
    expect(tree[0].children[0].depth).toBe(1);
    expect(tree[0].children[0].children[0].depth).toBe(2);
  });

  it('父成员缺失时保留成员为根节点', () => {
    const orphan = member({ id: 'm9', parentId: 'missing', kind: 'subagent', name: '孤立成员' });
    const tree = buildMemberTree([orphan]);
    expect(tree.map((node) => node.id)).toEqual(['m9']);
  });
});

describe('团队集群 store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body ?? '{}')) as { method?: string; params?: { sessionId?: string } };
      if (request.method === 'swarm.team.members' && request.params?.sessionId === 'sess1') {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            result: {
              teamId: 'team-sess1',
              goal: '会话目标',
              status: 'created',
              members: [
                member({ id: 'm1' }),
                member({ id: 'm2', parentId: 'm1', kind: 'subagent', name: '子代理', resumable: true, status: 'working' }),
              ],
              counts: { total: 2, subagents: 1, working: 1, idle: 1, blocked: 0, done: 0 },
              messages: [],
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          }),
        } as Response;
      }
      return { ok: true, json: async () => ({ ok: false, error: '团队集群不可用' }) } as Response;
    }));
  });

  it('按会话读取真实成员与计数', async () => {
    const cluster = useTeamCluster();
    await cluster.load('sess1');
    expect(cluster.snapshot?.counts.subagents).toBe(1);
    expect(cluster.snapshot?.members.map((item) => item.name)).toEqual(['主代理', '子代理']);
    expect(cluster.error).toBe('');
  });

  it('RPC 失败时不保留成员并给出错误', async () => {
    const cluster = useTeamCluster();
    await cluster.load('sess-other');
    expect(cluster.snapshot).toBeNull();
    expect(cluster.error).toBe('团队集群不可用');
  });

  it('成员状态徽标用中文状态名', () => {
    const cluster = useTeamCluster();
    expect(cluster.statusLabel('working')).toBe('工作');
    expect(cluster.statusLabel('idle')).toBe('空闲');
    expect(cluster.statusLabel('blocked')).toBe('阻塞');
    expect(cluster.statusLabel('done')).toBe('完成');
  });
});
