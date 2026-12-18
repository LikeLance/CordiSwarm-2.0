/** 面板三态判定契约 */
import { describe, expect, it } from 'vitest';
import { idlePanelState } from '../panel-state';

const copy = {
  loading: { title: '正在读取', description: '等待 runtime 返回数据。' },
  empty: { title: '暂无数据', description: '先运行一次再回来。' },
};

describe('idlePanelState', () => {
  it('未初始化时给出加载态', () => {
    expect(idlePanelState({ initialized: false, rpcOk: false, ...copy }).kind).toBe('loading');
  });

  it('已初始化且运行时不可达时给出错误态', () => {
    const state = idlePanelState({ initialized: true, rpcOk: false, ...copy });
    expect(state.kind).toBe('error');
    expect(state.title).toBe('运行时不可达');
  });

  it('运行时可达但无数据时给出空态并沿用调用方文案', () => {
    const state = idlePanelState({ initialized: true, rpcOk: true, ...copy });
    expect(state).toEqual({ kind: 'empty', ...copy.empty });
  });

  it('可覆盖默认的不可达文案', () => {
    const state = idlePanelState({
      initialized: true,
      rpcOk: false,
      ...copy,
      unreachable: { title: '服务已停止', description: '请启动 runtime。' },
    });
    expect(state.title).toBe('服务已停止');
  });
});
