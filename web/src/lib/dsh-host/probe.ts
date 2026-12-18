/**
 * 宿主面板（对拍件）：用与 DSH 插件相同的 public API 登记进真实 ui-layout 的 slot。
 *
 * 面板占据 ui-layout 的 keyed main slot（key = dsh-host），并声明两个 directoryFlow
 * 子 slot 并渲染其一，使真实插件
 * @deepseek-ai/dsh-client-ui-directory-picker-native 的组件挂载于此、
 * 其 effect 在 open 上升沿调用 ctx.uiWorkspace.pickDirectory()。
 */
import { reactRuntime } from './seeds';
import type { DshClientContext, DshClientHost, DshHostSnapshot, DshLocalPlugin, DshPluginStatus } from './host';

/** 运行时装填的 React 面：属性取用时才落到已装载的运行时，构建期不引用 React 包。 */
const React = new Proxy({} as Record<string | symbol, unknown>, {
  get: (_target, property) => (reactRuntime().React as Record<string | symbol, unknown>)[property as string],
}) as unknown as Record<string, any>;

/** createElement 简写（不用 JSX：宿主 TS 配置不做 React JSX 变换）。 */
const h = (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown =>
  (React as { createElement: (component: unknown, properties?: Record<string, unknown> | null, ...nodes: unknown[]) => unknown })
    .createElement(type, props, ...children);

/** 中心面板的 keyed 入口键。 */
export const DSH_HOST_MAIN_KEY = 'dsh-host';

/** 宿主面板插件包名。 */
export const DSH_HOST_PLUGIN_ID = '@cordiswarm/dsh-client-host-panel';

/** 宿主面板渲染的 directoryFlow 出口（真实插件注册的另一处仅声明不渲染）。 */
const RENDERED_DIRECTORY_FLOW = 'sidebar.workspaces.directoryFlow';

const styles = {
  panel: {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    height: '100%',
    minHeight: 0,
    boxSizing: 'border-box',
    overflowY: 'auto',
    padding: '16px',
    background: 'var(--dsw-alias-bg-base, #fff)',
    color: 'var(--dsw-alias-label-primary, #14161a)',
    fontFamily: 'var(--dsw-font-family, ui-sans-serif, system-ui, sans-serif)',
    fontSize: '12px',
    lineHeight: '1.5',
  },
  section: {
    border: '1px solid var(--dsw-alias-border-l3, rgba(15,18,24,.08))',
    borderRadius: '10px',
    padding: '8px 10px',
  },
  heading: { margin: '0 0 6px', fontSize: '11px', fontWeight: 600, color: 'var(--dsw-alias-label-secondary, #4a4f57)' },
  meta: { margin: 0, color: 'var(--dsw-alias-label-tertiary, #8a9099)', fontSize: '10px', wordBreak: 'break-all' },
  row: { display: 'flex', alignItems: 'baseline', gap: '6px', padding: '3px 0' },
  name: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  badge: {
    flex: 'none',
    border: '1px solid var(--dsw-alias-border-l4, rgba(15,18,24,.14))',
    borderRadius: '999px',
    padding: '0 6px',
    color: 'var(--dsw-alias-label-secondary, #4a4f57)',
    fontSize: '9.5px',
  },
  error: { margin: '4px 0 0', color: 'var(--dsw-alias-state-error-primary, #d64545)', fontSize: '10px', wordBreak: 'break-word' },
  button: {
    minHeight: '26px',
    border: '1px solid var(--dsw-alias-border-l4, rgba(15,18,24,.14))',
    borderRadius: '13px',
    background: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
    font: 'inherit',
    padding: '0 10px',
  },
  tree: { margin: 0, padding: 0, listStyle: 'none', fontSize: '10.5px' },
} as const;

/** 插件一行的状态色。 */
function stateColor(plugin: DshPluginStatus): string {
  if (plugin.state === 'active') return 'var(--dsw-alias-state-success-primary, #12904a)';
  if (plugin.state === 'failed') return 'var(--dsw-alias-state-error-primary, #d64545)';
  return 'var(--dsw-alias-label-tertiary, #8a9099)';
}

function pluginRow(plugin: DshPluginStatus): unknown {
  return h('div', { key: plugin.id, style: styles.row },
    h('span', { style: { ...styles.name, color: stateColor(plugin) } }, plugin.id),
    h('span', { style: styles.badge }, plugin.origin === 'dsh' ? 'DSH 产物' : '宿主面板'),
    h('span', { style: styles.badge }, plugin.state),
    h('span', { style: styles.badge }, String(plugin.registrations)),
  );
}

function slotLines(node: DshHostSnapshot['slots'][number], depth = 0): unknown[] {
  const lines: unknown[] = [
    h('li', { key: `${node.name}-${String(depth)}`, style: { paddingLeft: `${String(depth * 10)}px` } },
      h('span', {}, node.name),
      h('span', { style: { color: 'var(--dsw-alias-label-tertiary, #8a9099)' } },
        ` · ${node.kind}/${node.scope} · ${String(node.occupants.length)}`),
    ),
  ];
  for (const child of node.children) lines.push(...slotLines(child, depth + 1));
  return lines;
}

/** 宿主面板：DSH 宿主运行状态 + 真实插件驱动的目录流出口。 */
function HostPanel(props: Record<string, unknown>): unknown {
  const snapshot = (props['useDshHost'] as (selector: (value: DshHostSnapshot) => DshHostSnapshot) => DshHostSnapshot)((value) => value);
  const renderSlot = props['renderSlot'] as (key: string, owner: Record<string, unknown>) => unknown;
  const translate = props['t'] as ((key: string) => string) | undefined;
  const [open, setOpen] = React.useState(false);
  const [outcome, setOutcome] = React.useState('');
  const close = (text: string): void => { setOutcome(text); setOpen(false); };
  const flow = renderSlot(RENDERED_DIRECTORY_FLOW, {
    open,
    onPicked: (path: string): void => { close(`picked: ${path}`); },
    onCancel: (): void => { close('cancelled'); },
    onError: (message: string): void => { close(`error: ${message}`); },
  });
  const title = typeof translate === 'function' ? translate('brand.localBuild') : 'DSH plugin host';
  return h('div', { style: styles.panel },
    h('section', { style: styles.section },
      h('h3', { style: styles.heading }, title),
      h('p', { style: styles.meta }, `${snapshot.version} · react ${snapshot.react}`),
      h('p', { style: styles.meta }, snapshot.checkout),
    ),
    h('section', { style: styles.section },
      h('h3', { style: styles.heading }, `客户端插件 ${String(snapshot.plugins.length)}`),
      ...snapshot.plugins.map(pluginRow),
      ...snapshot.plugins.filter(plugin => plugin.error !== null).map(plugin =>
        h('p', { key: `error-${plugin.id}`, style: styles.error }, plugin.error)),
    ),
    h('section', { style: styles.section },
      h('h3', { style: styles.heading }, 'slot 台账'),
      h('ul', { style: styles.tree }, ...snapshot.slots.flatMap(node => slotLines(node))),
    ),
    h('section', { style: styles.section },
      h('h3', { style: styles.heading }, '工作目录流（真实 DSH 插件）'),
      h('div', { 'data-dsh-directory-flow': RENDERED_DIRECTORY_FLOW },
        h('button', {
          type: 'button',
          style: { ...styles.button, marginBottom: '6px' },
          disabled: open,
          onClick: (): void => { setOpen(true); },
        }, open ? '等待插件回调…' : '请求选择工作目录'),
        flow,
      ),
      h('p', { style: styles.meta }, `调用 ${String(snapshot.directoryPicks)} 次 · ${outcome || snapshot.directoryOutcome || '尚无回调'}`),
    ),
    h('section', { style: styles.section },
      h('h3', { style: styles.heading }, '当前会话'),
      h('p', { style: styles.meta }, snapshot.session.current ?? '未选择会话'),
    ),
    ...(snapshot.error === null ? [] : [h('section', { style: styles.section },
      h('h3', { style: styles.heading }, '最近错误'),
      h('p', { style: styles.error }, snapshot.error))]),
  );
}

/**
 * 宿主面板插件：登记进 ui-layout 的 keyed main slot 并选中。
 * @param host - DSH 客户端宿主。
 * @returns 宿主侧插件的 apply/inject 形状。
 */
export function createHostPanelPlugin(host: DshClientHost): DshLocalPlugin {
  const injected = (): Record<string, unknown> => ({ hooks: { dshHost: host.snapshotSource } });
  return {
    inject: ['slots', 'layout'],
    apply(ctx: DshClientContext): void {
      ctx.slots.register({
        name: 'main',
        key: DSH_HOST_MAIN_KEY,
        locale: 'common',
        inject: injected,
        children: {
          'conversation.hero.workspace.directoryFlow': { kind: 'single', scope: 'root' },
          'sidebar.workspaces.directoryFlow': { kind: 'single', scope: 'root' },
        },
      }, HostPanel);
      const layout = ctx.get('layout') as { selectPanel?: (id: string | null) => void } | undefined;
      layout?.selectPanel?.(DSH_HOST_MAIN_KEY);
    },
  };
}

/** 宿主字典：ui-layout 与宿主面板共用的 common 命名空间。 */
export const DSH_HOST_DICTIONARIES: Record<string, Record<string, string>> = {
  zh: { 'brand.localBuild': 'CordiSwarm · DSH 插件宿主' },
  en: { 'brand.localBuild': 'CordiSwarm · DSH plugin host' },
};
