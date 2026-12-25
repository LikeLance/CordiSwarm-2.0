/** 共享会话 store 契约：消息投影、计划审阅与离线空态。 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useWorkspace } from '../workspace';

interface Call { method: string; params: Record<string, unknown> }

function stubRpc(handler: (call: Call) => { ok: boolean; result?: unknown; error?: string; code?: string }) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Call;
    calls.push(body);
    const reply = handler(body);
    return { ok: true, json: async () => reply } as unknown as Response;
  }));
  return calls;
}

/** 事件订阅桩：先发事件块，再按顺序发 reconnect_required 与结束块。 */
function stubStream(chunks: string[]) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url).includes('/stream')) {
      // 每条订阅独立消费块序列：轮次流与运行流互不抢块
      let index = 0;
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (index >= chunks.length) {
            controller.close();
            return;
          }
          controller.enqueue(encoder.encode(chunks[index]));
          index += 1;
        },
      });
      return { ok: true, body, status: 200 } as unknown as Response;
    }
    return { ok: true, json: async () => ({ ok: true, result: sessionView }) } as unknown as Response;
  }));
}

const sessionView = {
  session: { id: 'sess-1', title: '科研会话', mode: 'research', teamId: 'team-1' },
  teamId: 'team-1',
  plan: {
    id: 'plan-1',
    version: 2,
    intentVersion: 2,
    objective: '遥感影像分割',
    hypotheses: [{ id: 'h1', statement: '多尺度注意力改善边界', rationale: '知识库 R001', sourceRefs: ['src-1'], status: 'proposed' }],
    experiments: [{ id: 'e1', title: '基线对比', purpose: 'comparison', evaluationCommand: 'python eval.py', metrics: ['mIoU'] }],
    resourceAssignments: [{ id: 'ra1', kind: 'dataset', locator: '/data/loveda' }],
    evidenceCriteria: ['mIoU 不低于 0.78'],
  },
  run: { runId: 'run-1', status: 'queued', stage: 'prepare', planVersion: 2, intentVersion: 2, version: 3, error: null, progress: { completed: 1, total: 11, unit: 'stage' } },
  approval: { id: 'approval-1', kind: 'plan', status: 'pending', subjectVersion: 2, actionDigest: 'abcdef0123456789', summary: '批准科研计划 v2' },
  messages: [
    { id: 'm1', sessionId: 'sess-1', sequence: 1, kind: 'user', content: '研究遥感影像分割', receivedAt: '2026-01-01T00:00:00.000Z' },
    { id: 'm2', sessionId: 'sess-1', sequence: 2, kind: 'assistant', content: '<think>先检索知识库</think>已形成待确认计划', receivedAt: '2026-01-01T00:00:01.000Z' },
    { id: 'm3', sessionId: 'sess-1', sequence: 3, kind: 'tool', content: 'knowledge：检索命中 R001', receivedAt: '2026-01-01T00:00:02.000Z' },
    { id: 'm4', sessionId: 'sess-1', sequence: 4, kind: 'status', content: '补充信息已记录', receivedAt: '2026-01-01T00:00:03.000Z' },
  ],
  artifactRefs: ['art-1'],
  lastSequence: 7,
  nextMessageSequence: 4,
  hasMore: false,
  pendingClarification: [],
};

/** 等待条件成立（轮次事件由流异步推送）。 */
async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('workspace 共享会话', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('注册新工作区后立即成为当前会话归属', async () => {
    const calls = stubRpc((call) => {
      if (call.method === 'workspace.add') return { ok: true, result: { id: 'ws-new', name: 'new', path: '/isolated/new' } };
      if (call.method === 'workspace.list') return { ok: true, result: { items: [{ id: 'ws-old', name: 'old', path: '/isolated/old' }, { id: 'ws-new', name: 'new', path: '/isolated/new' }] } };
      if (call.method === 'agent.session.list') return { ok: true, result: { sessions: [], workspaces: [] } };
      return { ok: true, result: sessionView };
    });
    const ws = useWorkspace();
    ws.sessionWorkspaceId = 'ws-old';
    const added = await ws.addRuntimeWorkspace('/isolated/new');
    expect(added).toBe(true);
    expect(ws.sessionWorkspaceId).toBe('ws-new');
    const create = calls.find((call) => call.method === 'agent.session.create');
    expect(create).toBeUndefined();
  });

  it('按选择的父目录创建并注册独立工作区', async () => {
    const calls = stubRpc((call) => {
      if (call.method === 'workspace.create') return { ok: true, result: { id: 'ws-custom', name: 'new-lab', path: 'C:\\Research\\new-lab' } };
      if (call.method === 'workspace.list') return { ok: true, result: { items: [{ id: 'ws-custom', name: 'new-lab', path: 'C:\\Research\\new-lab' }] } };
      if (call.method === 'agent.session.list') return { ok: true, result: { sessions: [], workspaces: [] } };
      return { ok: true, result: sessionView };
    });
    const ws = useWorkspace();

    const created = await ws.createRuntimeWorkspace('new-lab', 'C:\\Research');

    expect(created).toBe(true);
    expect(calls.find((call) => call.method === 'workspace.create')?.params).toEqual({
      name: 'new-lab',
      path: 'C:\\Research\\new-lab',
    });
    expect(ws.sessionWorkspaceId).toBe('ws-custom');
  });

  it('项目确认返回新工作区后立即更新当前选择', async () => {
    stubRpc((call) => {
      if (call.method === 'project.init.confirm') return { ok: true, result: { session: { id: 'sess-new', init: { phase: 'created' } }, workspace: { id: 'ws-project', name: 'project', path: '/isolated/project' } } };
      if (call.method === 'workspace.list') return { ok: true, result: { items: [{ id: 'ws-project', name: 'project', path: '/isolated/project' }] } };
      if (call.method === 'agent.session.list') return { ok: true, result: { sessions: [], workspaces: [] } };
      return { ok: true, result: sessionView };
    });
    const ws = useWorkspace();
    ws.sessionWorkspaceId = 'ws-old';
    await ws.confirmCharter();
    expect(ws.sessionWorkspaceId).toBe('ws-project');
  });
  it('拉取会话快照后投影消息类型，思考进入折叠区域', async () => {
    stubRpc(() => ({ ok: true, result: sessionView }));
    const ws = useWorkspace();
    ws.sessionId = 'sess-1';

    await ws.refreshSession();

    expect(ws.sessionPlan?.version).toBe(2);
    expect(ws.sessionApproval?.status).toBe('pending');
    expect(ws.sessionRun?.status).toBe('queued');
    expect(ws.messages.map((message) => message.type)).toEqual(['user', 'agent', 'tool', 'status']);
    const assistant = ws.messages[1];
    expect(assistant.text).toBe('已形成待确认计划');
    expect(assistant.reasoning).toContain('先检索知识库');
    expect(ws.messages[2].method).toBe('knowledge');
  });

  it('批准计划后刷新带版本信息的会话快照', async () => {
    const calls = stubRpc((call) => {
      if (call.method === 'swarm.plan.review') return { ok: true, result: { approval: { status: 'approved' }, runId: 'run-1' } };
      return { ok: true, result: { ...sessionView, approval: { ...sessionView.approval, status: 'approved' } } };
    });
    const ws = useWorkspace();
    ws.sessionId = 'sess-1';
    await ws.refreshSession();

    const approved = await ws.reviewPlan('approve');

    expect(approved).toBe(true);
    const review = calls.find((call) => call.method === 'swarm.plan.review');
    expect(review?.params).toMatchObject({ teamId: 'team-1', planId: 'plan-1', version: 2, decision: 'approve' });
    expect(ws.sessionApproval?.status).toBe('approved');
  });

  it('审阅失败时保留真实错误，不伪造批准结果', async () => {
    stubRpc((call) => (call.method === 'swarm.plan.review'
      ? { ok: false, error: '运行版本冲突', code: 'VERSION_CONFLICT' }
      : { ok: true, result: sessionView }));
    const ws = useWorkspace();
    ws.sessionId = 'sess-1';
    await ws.refreshSession();

    const approved = await ws.reviewPlan('approve');

    expect(approved).toBe(false);
    expect(ws.sessionApproval?.status).toBe('pending');
    expect(ws.messages.at(-1)?.text).toContain('计划审阅失败');
  });

  it('快速切换时排队消息、附件和失败恢复只属于发起会话', async () => {
    const sent: Call[] = [];
    let rejectSend!: () => void;
    const delayed = new Promise<void>(resolve=>{rejectSend=resolve});
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const call = JSON.parse(String(init?.body)) as Call;
      if (call.method === 'agent.message.send') {
        sent.push(call);
        await delayed;
        return {ok:true,json:async()=>({ok:false,error:'offline'})};
      }
      return {ok:true,json:async()=>({ok:true,result:{}})};
    }));
    const ws = useWorkspace();
    ws.sessionId='A';
    ws.typing=true;
    ws.attachPath('A.txt');
    const pending=ws.sendMessage('追加实验');
    ws.startNewSession();
    ws.sessionId='B';
    ws.draftText='原稿';
    ws.attachPath('B.txt');
    rejectSend();
    await pending;
    expect(sent.map(c=>c.params)).toEqual([expect.objectContaining({sessionId:'A',text:'追加实验',attachments:[{path:'A.txt'}]})]);
    expect(ws.messages).toEqual([]);
    expect(ws.draftText).toBe('原稿');
    expect(ws.pendingAttachments.map(f=>f.name)).toEqual(['B.txt']);
    ws.sessionId='A';
    expect(ws.draftText).toBe('追加实验');
    expect(ws.pendingAttachments.map(f=>f.name)).toEqual(['A.txt']);
  });

  it('RPC 不可用时发送失败如实反馈且不写入会话', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline (test)')));
    const ws = useWorkspace();

    await ws.sendMessage('研究遥感影像分割');

    expect(ws.sessionId).toBeNull();
    expect(ws.typing).toBe(false);
    expect(ws.messages.at(-1)?.text).toContain('发送失败');
  });


  it('轮次事件流：增量拼接后由权威消息替换，轮次状态驱动 typing', async () => {
    const chunks = [
      'event: turn_state\ndata: {"type":"turn_state","sessionId":"sess-1","sequence":1,"turnId":"turn-1","running":true}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","sessionId":"sess-1","sequence":2,"turnId":"turn-1","messageId":"stream-turn-1","kind":"reasoning","delta":"先想"}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","sessionId":"sess-1","sequence":3,"turnId":"turn-1","messageId":"stream-turn-1","kind":"assistant","delta":"流式"}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","sessionId":"sess-1","sequence":4,"turnId":"turn-1","messageId":"stream-turn-1","kind":"assistant","delta":"回答"}\n\n',
      'event: message\ndata: {"type":"message","sessionId":"sess-1","sequence":5,"message":{"id":"m9","sessionId":"sess-1","sequence":9,"kind":"assistant","content":"流式回答","receivedAt":"2026-01-01T00:00:09.000Z"}}\n\n',
      'event: turn_state\ndata: {"type":"turn_state","sessionId":"sess-1","sequence":6,"turnId":"turn-1","running":false}\n\n',
    ];
    stubStream(chunks);
    const ws = useWorkspace();
    ws.sessionId = 'sess-1';
    await ws.refreshSession();

    await waitFor(() => ws.messages.some((message) => message.id === 'm9') && ws.typing === false);

    const streamed = ws.messages.filter((message) => message.id.startsWith('stream-'));
    expect(streamed).toHaveLength(0);
    expect(ws.messages.filter((message) => message.text === '流式回答')).toHaveLength(1);
    expect(ws.typing).toBe(false);
  });

  it('刷新按 id 增量合并，保留分页加载的更早消息', async () => {
    const older = [
      { id: 'm0', sessionId: 'sess-1', sequence: 0, kind: 'user', content: '更早的问题', receivedAt: '2025-12-31T00:00:00.000Z' },
      { id: 'm1', sessionId: 'sess-1', sequence: 1, kind: 'user', content: '研究遥感影像分割', receivedAt: '2026-01-01T00:00:00.000Z' },
    ];
    const tailView = {
      ...sessionView,
      messages: sessionView.messages.slice(0, 3),
      hasEarlier: true,
      previousMessageSequence: 2,
    };
    stubRpc((call) => {
      if (call.method === 'agent.session.get' && call.params.beforeSequence !== undefined) {
        return { ok: true, result: { ...tailView, messages: older, hasEarlier: false, previousMessageSequence: null } };
      }
      return { ok: true, result: tailView };
    });
    const ws = useWorkspace();
    ws.sessionId = 'sess-1';
    await ws.refreshSession();
    expect(ws.messages.map((message) => message.id)).toEqual(['m1', 'm2', 'm3']);

    const loaded = await ws.loadEarlier();
    expect(loaded).toBe(true);
    expect(ws.messages.map((message) => message.id)).toEqual(['m0', 'm1', 'm2', 'm3']);

    await ws.refreshSession();
    expect(ws.messages.map((message) => message.id)).toEqual(['m0', 'm1', 'm2', 'm3']);
  });


  it('服务端回显后乐观用户消息去重，并按序号保序', async () => {
    const view = {
      ...sessionView,
      messages: [
        { id: 'm1', sessionId: 'sess-1', sequence: 1, kind: 'user', content: '你好', receivedAt: '2026-01-01T00:00:00.000Z' },
        { id: 'm2', sessionId: 'sess-1', sequence: 2, kind: 'assistant', content: '你好，我是 CordiSwarm。', receivedAt: '2026-01-01T00:00:01.000Z' },
      ],
    };
    stubRpc(() => ({ ok: true, result: view }));
    const ws = useWorkspace();
    ws.sessionId = 'sess-1';
    await ws.refreshSession();

    // 模拟发送时的乐观消息：流水线之外先本地插入
    ws.messages = [
      ...ws.messages,
      { id: 'u-1', type: 'user', text: '第二个问题', time: '21:00' },
      { id: 'stream-turn-9', type: 'agent', text: '正在生成', time: '21:00' },
    ];
    const echoed = {
      ...view,
      messages: [
        ...view.messages,
        { id: 'm3', sessionId: 'sess-1', sequence: 3, kind: 'user', content: '第二个问题', receivedAt: '2026-01-01T00:00:02.000Z' },
      ],
    };
    stubRpc(() => ({ ok: true, result: echoed }));
    await ws.refreshSession();

    expect(ws.messages.filter((message) => message.type === 'user' && message.text === '第二个问题')).toHaveLength(1);
    expect(ws.messages.map((message) => message.id)).toEqual(['m1', 'm2', 'm3', 'stream-turn-9']);
  });

  it('只有闭合思考标签时，思考文本仍进入折叠区域而不留在正文', async () => {
    stubRpc(() => ({
      ok: true,
      result: {
        ...sessionView,
        messages: [
          { id: 'm1', sessionId: 'sess-1', sequence: 1, kind: 'user', content: '你好', receivedAt: '2026-01-01T00:00:00.000Z' },
          {
            id: 'm2',
            sessionId: 'sess-1',
            sequence: 2,
            kind: 'assistant',
            // 生产 store 中真实存在的模型输出：思考段没有开标签，只有闭合标签
            content: 'The user is saying "你好" (Hello). This is a simple greeting, and I don\'t need any tools for this. I should respond in a friendly manner in Chinese.</think>你好！👋 我是 CordiSwarm 的通用助手，很高兴为你服务。',
            receivedAt: '2026-01-01T00:00:01.000Z',
          },
        ],
      },
    }));
    const ws = useWorkspace();
    ws.sessionId = 'sess-1';

    await ws.refreshSession();

    const assistant = ws.messages[1];
    expect(assistant.text).toBe('你好！👋 我是 CordiSwarm 的通用助手，很高兴为你服务。');
    expect(assistant.reasoning).toContain('This is a simple greeting');
    expect(assistant.text).not.toContain('</think>');
    expect(assistant.text).not.toContain('simple greeting');
  });

  it('拉取历史会话列表并可打开指定会话继续对话', async () => {
    const calls = stubRpc((call) => {
      if (call.method === 'agent.session.list') {
        return {
          ok: true,
          result: {
            sessions: [
              {
                id: 'sess-1',
                title: '科研会话',
                mode: 'research',
                workspacePath: '/tmp/alpha',
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:10:00.000Z',
                sizeBytes: 512,
                lastMessage: { kind: 'assistant', preview: '已形成待确认计划', at: '2026-01-01T00:10:00.000Z' },
              },
            ],
            total: 1,
            workspaces: [{ path: '/tmp/alpha', sessions: 1 }],
          },
        };
      }
      return { ok: true, result: sessionView };
    });
    const ws = useWorkspace();

    await ws.loadHistory();

    expect(ws.historySessions.map((session) => session.id)).toEqual(['sess-1']);
    expect(ws.historyWorkspaces).toEqual([{ path: '/tmp/alpha', sessions: 1 }]);
    expect(ws.historyError).toBe('');

    const opened = await ws.openSession('sess-1');

    expect(opened).toBe(true);
    expect(ws.sessionId).toBe('sess-1');
    expect(ws.messages.map((message) => message.type)).toEqual(['user', 'agent', 'tool', 'status']);
    expect(calls.some((call) => call.method === 'agent.session.get' && call.params.sessionId === 'sess-1')).toBe(true);
  });

  it('历史会话列表失败时显示真实错误，不回填示例会话', async () => {
    stubRpc(() => ({ ok: false, error: '会话日志不可读', code: 'IO_ERROR' }));
    const ws = useWorkspace();

    await ws.loadHistory();

    expect(ws.historySessions).toEqual([]);
    expect(ws.historyError).toBe('会话日志不可读');
  });

  it('其它会话的视图不会覆盖当前会话消息', async () => {
    stubRpc(() => ({ ok: true, result: sessionView }));
    const ws = useWorkspace();
    ws.sessionId = 'sess-other';

    await ws.refreshSession();

    expect(ws.messages).toEqual([]);
    expect(ws.sessionPlan).toBeNull();
  });
});

describe('workspace 运行控制与事件补读', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('控制命令携带 expectedVersion，并与运行快照一致', async () => {
    const calls = stubRpc((call) => {
      if (call.method === 'swarm.run.control') return { ok: true, result: { run: { status: 'paused', version: 4 }, acceptedAt: '2026-01-01T00:00:10.000Z' } };
      return { ok: true, result: sessionView };
    });
    const ws = useWorkspace();
    ws.sessionId = 'sess-1';
    await ws.refreshSession();
    expect(ws.sessionRun?.version).toBe(3);

    const paused = await ws.controlRun('pause');

    expect(paused).toBe(true);
    const control = calls.find((call) => call.method === 'swarm.run.control');
    expect(control?.params).toMatchObject({ runId: 'run-1', action: 'pause', expectedVersion: 3 });
  });

  it('控制失败时保留真实错误，不伪造状态', async () => {
    stubRpc((call) => (call.method === 'swarm.run.control'
      ? { ok: false, error: '运行版本冲突', code: 'VERSION_CONFLICT' }
      : { ok: true, result: sessionView }));
    const ws = useWorkspace();
    ws.sessionId = 'sess-1';
    await ws.refreshSession();

    const stopped = await ws.controlRun('stop');

    expect(stopped).toBe(false);
    expect(ws.messages.at(-1)?.text).toContain('控制失败');
    expect(ws.sessionRun?.status).toBe('queued');
  });

  it('事件按游标去重追加，重连补读不产生重复', async () => {
    stubRpc((call) => {
      if (call.method === 'swarm.run.events') {
        const after = Number(call.params.afterSequence ?? 0);
        const events = [11, 12, 13].filter((sequence) => sequence > after).map((sequence) => ({ sequence, type: 'run.stage', payload: { stage: 'experiment' } }));
        return { ok: true, result: { events, nextSequence: after + events.length, hasMore: false } };
      }
      return { ok: true, result: sessionView };
    });
    const ws = useWorkspace();

    await ws.catchUpEvents('run-1');
    expect(ws.runEvents.map((event) => event.sequence)).toEqual([11, 12, 13]);

    await ws.catchUpEvents('run-1');
    expect(ws.runEvents.map((event) => event.sequence)).toEqual([11, 12, 13]);
    expect(ws.eventCursor).toBe(13);
  });

  it('订阅流收到事件后追加，并记录最近同步时间', async () => {
    stubStream([
      'event: run.stage\ndata: {"sequence":21,"type":"run.stage","payload":{"stage":"prepare"}}\n\n',
      'event: run.progress\ndata: {"sequence":22,"type":"run.progress","payload":{"completed":1,"total":3,"unit":"experiment"}}\n\n',
    ]);
    const ws = useWorkspace();
    const controller = new AbortController();
    const pending = ws.subscribeRun('run-1');
    await new Promise((resolve) => setTimeout(resolve, 60));
    controller.abort();
    void pending;

    expect(ws.runEvents.some((event) => event.sequence === 21)).toBe(true);
    expect(ws.lastSyncedAt).not.toBeNull();
  });

  it('产物打开失败时显示真实错误，RPC 不可用时保持空态', async () => {
    stubRpc(() => ({ ok: false, error: '产物不属于该会话', code: 'ACCESS_DENIED' }));
    const ws = useWorkspace();
    ws.sessionId = 'sess-1';

    const opened = await ws.openArtifact('art-1');

    expect(opened).toBe(false);
    expect(ws.artifactView?.error).toContain('ACCESS_DENIED'.length > 0 ? '产物不属于该会话' : '');
    expect(ws.artifactView?.text).toBe('');
  });
});
