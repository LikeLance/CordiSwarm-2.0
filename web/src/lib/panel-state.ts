/**
 * 面板三态判定：首次加载 / 运行时不可达 / 连接正常但无数据。
 * 调用方只在确认当前没有可渲染数据时使用；有数据时直接渲染内容。
 */
export interface PanelStateView {
  kind: 'loading' | 'empty' | 'error';
  title: string;
  description: string;
}

interface PanelCopy {
  title: string;
  description: string;
}

const UNREACHABLE: PanelCopy = {
  title: '运行时不可达',
  description: '该面板需要 runtime 连接，请检查服务后刷新。',
};

export function idlePanelState(input: {
  initialized: boolean;
  rpcOk: boolean;
  loading: PanelCopy;
  empty: PanelCopy;
  unreachable?: PanelCopy;
}): PanelStateView {
  if (!input.initialized) return { kind: 'loading', ...input.loading };
  if (!input.rpcOk) return { kind: 'error', ...(input.unreachable ?? UNREACHABLE) };
  return { kind: 'empty', ...input.empty };
}
