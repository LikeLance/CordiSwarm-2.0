/**
 * Vue 外壳里的 React 岛渲染器：按 DSH ui-renderer 的份额合成规则渲染 slot。
 *
 * 每条登记的组件 props = 标准 kit（根标准源 Hook + 普通值）+ locale t 席位 +
 * store 席位（useStore/actions）+ renderSlot 绑定 + 注入面 + owner props（owner 覆盖）。
 * 条目崩溃走渲染边界：登记退位、插件转真实错误态。
 */
import { reactRuntime } from './seeds';
import { standardHookPropName } from './slots';
import type { StoredEntry } from './slots';
import type { DshClientHost, DshHostObservable } from './host';

/** 运行时装填的 React 面：属性取用时才落到已装载的运行时，构建期不引用 React 包。 */
const React = new Proxy({} as Record<string | symbol, unknown>, {
  get: (_target, property) => (reactRuntime().React as Record<string | symbol, unknown>)[property as string],
}) as unknown as Record<string, any>;

/** 宿主未提供该源时的空源（保持 Hook 调用序稳定）。 */
const absentSource: DshHostObservable<undefined> = {
  getSnapshot: (): undefined => undefined,
  subscribe: (): (() => void) => () => {},
};

/** 固定名 selector Hook 的形状。 */
export type DshSelectorHook = (
  selector?: (value: never) => unknown,
  equal?: (left: never, right: never) => boolean,
) => unknown;

/** 开键 selector Hook 的形状。 */
export type DshKeyedSelectorHook = (
  key: string,
  selector?: (value: never) => unknown,
  equal?: (left: never, right: never) => boolean,
) => unknown;

const hookCache = new WeakMap<object, DshSelectorHook>();

/**
 * 把一个观察者源绑定成 identity 稳定的 selector Hook（按源缓存，与 DSH observableHook 同构）。
 * @param source - 观察者源。
 * @returns selector Hook。
 */
export function observableHook(source: DshHostObservable<unknown>): DshSelectorHook {
  const key = source as unknown as object;
  let hook = hookCache.get(key);
  if (hook === undefined) {
    hook = function useBoundSource(
      selector?: (value: never) => unknown,
      equal?: (left: never, right: never) => boolean,
    ): unknown {
      const cacheRef = React.useRef({ value: undefined, has: false }) as { current: { value: unknown; has: boolean } };
      const read = React.useCallback(
        (): unknown => (typeof selector === 'function'
          ? (selector as (value: unknown) => unknown)(source.getSnapshot())
          : source.getSnapshot()),
        [selector],
      );
      const getSnapshot = React.useCallback((): unknown => {
        const next = read();
        const previous = cacheRef.current;
        if (previous.has && (typeof equal === 'function'
          ? (equal as unknown as (left: unknown, right: unknown) => boolean)(previous.value, next)
          : Object.is(previous.value, next))) return previous.value;
        cacheRef.current = { value: next, has: true };
        return next;
      }, [read, equal]);
      return React.useSyncExternalStore(source.subscribe, getSnapshot, getSnapshot);
    };
    hookCache.set(key, hook);
  }
  return hook;
}

/**
 * 绑定开键源族（use<Name>(key, selector)）。
 * @param resolve - key → 观察者源。
 * @returns 开键 selector Hook。
 */
export function keyedObservableHook(resolve: (key: string) => DshHostObservable<unknown> | undefined): DshKeyedSelectorHook {
  return (
    key: string,
    selector?: (value: never) => unknown,
    equal?: (left: never, right: never) => boolean,
  ): unknown => observableHook(resolve(key) ?? absentSource)(selector, equal);
}

/** 一次观察者读取（对象源直接给快照，引用稳定）。 */
function useObservable<T>(source: DshHostObservable<T>): T {
  return React.useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
}

/** 订阅某个 slot key 的登记版本。 */
function useSlotVersion(host: DshClientHost, key: string): number {
  const subscribe = React.useCallback((listener: () => void) => host.core.subscribe(key, listener), [host, key]);
  const getSnapshot = React.useCallback(() => host.core.getVersion(key), [host, key]);
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

interface LocaleSeat {
  revision: number;
  seat: (key: string, params?: Record<string, unknown>) => string;
}

const localeSeatCache = new WeakMap<DshClientHost, Map<string, LocaleSeat>>();

/** 按 (命名空间, revision) 合成 t 席位：语言或字典变化换新引用。 */
function localeSeat(host: DshClientHost, namespace: string): LocaleSeat['seat'] {
  const revision = host.localeFace.getSnapshot().revision;
  let byNamespace = localeSeatCache.get(host);
  if (byNamespace === undefined) {
    byNamespace = new Map();
    localeSeatCache.set(host, byNamespace);
  }
  const cached = byNamespace.get(namespace);
  if (cached !== undefined && cached.revision === revision) return cached.seat;
  const seat = host.bindLocale(namespace);
  byNamespace.set(namespace, { revision, seat });
  return seat;
}

/** 绑定注入面的 hooks/keyedHooks 舱位（成为 use<Name> prop）。 */
function bindInjectFace(face: Record<string, unknown>): Record<string, unknown> {
  const sources = face['hooks'];
  const keyedSources = face['keyedHooks'];
  if (sources === undefined && keyedSources === undefined) return face;
  const { hooks: _hooks, keyedHooks: _keyedHooks, ...rest } = face;
  const bound: Record<string, unknown> = rest;
  for (const [name, source] of Object.entries((sources ?? {}) as Record<string, DshHostObservable<unknown>>)) {
    bound[standardHookPropName(name)] = observableHook(source);
  }
  for (const [name, source] of Object.entries((keyedSources ?? {}) as Record<string, (key: string) => DshHostObservable<unknown> | undefined>)) {
    bound[standardHookPropName(name)] = keyedObservableHook(source);
  }
  return bound;
}

/** 注入面求值：root 作用域传 actions。 */
function runInject(entry: StoredEntry, actions: unknown): Record<string, unknown> {
  const inject = entry.inject;
  if (inject === undefined) return {};
  const args: unknown[] = [];
  if (actions !== undefined) args.push(actions);
  return bindInjectFace((inject as (...args: unknown[]) => Record<string, unknown>)(...args));
}

interface SlotErrorBoundaryProps {
  slotKey: string;
  onError: (error: unknown) => void;
  children?: unknown;
}

interface SlotErrorBoundaryBase {
  props: SlotErrorBoundaryProps;
  state: { failed: boolean };
}

/** 已取用过的渲染边界类（首次渲染时才从运行面取 React.Component 基类）。 */
let slotBoundary: (new (props: SlotErrorBoundaryProps) => SlotErrorBoundaryBase) | null = null;

/** 条目渲染边界：崩溃时报告真实原因（登记退位由宿主上报处理）。 */
function slotErrorBoundary(): new (props: SlotErrorBoundaryProps) => SlotErrorBoundaryBase {
  if (slotBoundary !== null) return slotBoundary;
  const Base = (React as { Component: new (props: SlotErrorBoundaryProps) => SlotErrorBoundaryBase }).Component;
  slotBoundary = class extends Base {
    constructor(props: SlotErrorBoundaryProps) {
      super(props);
      this.state = { failed: false };
    }

    static getDerivedStateFromError(): { failed: boolean } {
      return { failed: true };
    }

    componentDidCatch(error: unknown): void {
      this.props.onError(error);
    }

    render(): unknown {
      if (this.state.failed) return React.createElement('div', { 'data-slot-error': this.props.slotKey });
      return this.props.children;
    }
  };
  return slotBoundary;
}

/** 渲染一条在册登记：合成份额后调用插件组件。 */
function EntryView(props: {
  host: DshClientHost;
  entry: StoredEntry;
  ownerProps: Record<string, unknown>;
  matched?: unknown;
}): unknown {
  const { host, entry } = props;
  const binding = useObservable(host.root);
  const kit: Record<string, unknown> = {};
  for (const [name, source] of Object.entries(binding.hooks)) {
    if (source !== undefined) kit[standardHookPropName(name)] = observableHook(source);
  }
  for (const [name, source] of Object.entries(binding.keyedHooks)) {
    if (source !== undefined) kit[standardHookPropName(name)] = keyedObservableHook(source);
  }
  Object.assign(kit, binding.props);
  useObservable(host.localeFace);
  if (entry.locale !== undefined) kit['t'] = localeSeat(host, entry.locale);
  const store = host.storeOf(entry);
  if (store !== undefined) {
    kit['useStore'] = observableHook(store as unknown as DshHostObservable<unknown>);
    kit['actions'] = store.actions;
  }
  if (entry.children !== undefined) {
    kit['renderSlot'] = boundRenderSlot(host, entry);
    if (Object.values(entry.children).some(spec => spec.kind === 'chain')) kit['renderSlotChain'] = boundRenderSlotChain(host, entry);
  }
  const injected = React.useMemo(
    () => runInject(entry, store === undefined ? undefined : store.actions),
    [entry, store],
  ) as Record<string, unknown>;
  const componentProps: Record<string, unknown> = { ...kit, ...injected };
  if (props.matched !== undefined) componentProps['matched'] = props.matched;
  Object.assign(componentProps, props.ownerProps);
  return React.createElement(entry.component as never, componentProps);
}

const entryOrdinals = new WeakMap<object, number>();
let entryOrdinalSeq = 0;

/** 每条登记一个稳定序数：React 协调按登记身份而不是格子键（遮蔽换人时必须换实例）。 */
function entryOrdinal(entry: StoredEntry): number {
  const key = entry as unknown as object;
  let ordinal = entryOrdinals.get(key);
  if (ordinal === undefined) {
    entryOrdinalSeq += 1;
    ordinal = entryOrdinalSeq;
    entryOrdinals.set(key, ordinal);
  }
  return ordinal;
}

interface SlotOutletProps {
  host: DshClientHost;
  slotKey: string;
  ownerProps: Record<string, unknown>;
  entryKey?: string;
  chainFallback?: unknown;
}

/** 渲染一个 slot：single 取胜出者，list 全渲染，keyed 按键分派，chain 选择器选举。 */
function SlotOutlet(props: SlotOutletProps): unknown {
  const { host, slotKey } = props;
  useSlotVersion(host, slotKey);
  const spec = host.core.specDynamic(slotKey);
  if (spec === undefined) return null;
  const entries = host.core.entriesOfSlot(slotKey);
  if (entries.length === 0) return props.chainFallback ?? null;
  const wrap = (entry: StoredEntry, matched?: unknown): unknown =>
    React.createElement(
      slotErrorBoundary(),
      {
        key: String(entryOrdinal(entry)),
        slotKey,
        children: React.createElement(EntryView, { host, entry, ownerProps: props.ownerProps, matched }),
        onError: (error: unknown): void => { host.reportRenderError(slotKey, entry, error); },
      },
    );
  if (spec.kind === 'chain') {
    for (const entry of entries) {
      const select = entry.select as ((owner: never) => unknown) | undefined;
      if (typeof select !== 'function') continue;
      const matched = select(props.ownerProps as never);
      if (matched === null) continue;
      return wrap(entry, matched);
    }
    return props.chainFallback ?? null;
  }
  if (spec.kind === 'keyed') {
    const entry = entries.find(candidate => candidate.options.key === props.entryKey);
    return entry === undefined ? null : wrap(entry);
  }
  if (spec.kind === 'list') return entries.map(entry => wrap(entry));
  return wrap(entries[0] as StoredEntry);
}

const renderSlotCache = new WeakMap<StoredEntry, (key: string, owner: Record<string, unknown>, opts?: { entryKey?: string }) => unknown>();
const renderSlotChainCache = new WeakMap<StoredEntry, (key: string, owner: Record<string, unknown>, opts?: { fallback?: unknown }) => unknown>();

/** 为一条登记绑定 renderSlot：只允许渲染它声明过的非 chain 子 slot。 */
function boundRenderSlot(host: DshClientHost, entry: StoredEntry): (key: string, owner: Record<string, unknown>, opts?: { entryKey?: string }) => unknown {
  let binding = renderSlotCache.get(entry);
  if (binding === undefined) {
    binding = (key: string, owner: Record<string, unknown>, opts?: { entryKey?: string }): unknown => {
      if (!host.core.isLive(entry)) throw new Error(`renderSlot('${key}') from a disposed registration`);
      if (entry.children === undefined || entry.children[key] === undefined) {
        throw new Error(`renderSlot('${key}') is not declared by "${entry.registrant ?? 'unknown'}"`);
      }
      const spec = host.core.specDynamic(key);
      if (spec?.kind === 'chain') throw new Error(`slot '${key}' is declared 'chain' — use renderSlotChain`);
      return React.createElement(SlotOutlet, { host, slotKey: key, ownerProps: owner, entryKey: opts?.entryKey });
    };
    renderSlotCache.set(entry, binding);
  }
  return binding;
}

/** 为一条登记绑定 renderSlotChain：选择器选举，全空时用 fallback。 */
function boundRenderSlotChain(host: DshClientHost, entry: StoredEntry): (key: string, owner: Record<string, unknown>, opts?: { fallback?: unknown }) => unknown {
  let binding = renderSlotChainCache.get(entry);
  if (binding === undefined) {
    binding = (key: string, owner: Record<string, unknown>, opts?: { fallback?: unknown }): unknown => {
      if (!host.core.isLive(entry)) throw new Error(`renderSlotChain('${key}') from a disposed registration`);
      if (entry.children === undefined || entry.children[key] === undefined) {
        throw new Error(`renderSlotChain('${key}') is not declared by "${entry.registrant ?? 'unknown'}"`);
      }
      return React.createElement(SlotOutlet, {
        host,
        slotKey: key,
        ownerProps: owner,
        ...(opts?.fallback === undefined ? {} : { chainFallback: opts.fallback }),
      });
    };
    renderSlotChainCache.set(entry, binding);
  }
  return binding;
}

/** 渲染树根：DSH 外壳只渲染 root。 */
function RootOutlet(props: { host: DshClientHost }): unknown {
  return React.createElement(SlotOutlet, { host: props.host, slotKey: 'root', ownerProps: {} });
}

/** React 根实例（测试可注入替身断言 unmount）。 */
export interface DshReactRoot {
  render(node: unknown): void;
  unmount(): void;
}

/** 渲染岛可注入坑位。 */
export interface DshIslandSeams {
  createRoot?: (container: HTMLElement) => DshReactRoot;
  flushSync?: (callback: () => void) => void;
}

/** 渲染岛：挂载/卸载一个 React 根。 */
export interface DshIsland {
  mount(container: HTMLElement): void;
  unmount(): void;
  readonly mounted: boolean;
  readonly unmounted: boolean;
}

/**
 * 创建一个 React 岛。
 * @param host - DSH 客户端宿主。
 * @param seams - 测试注入坑位。
 * @returns 渲染岛句柄。
 */
export function createDshIsland(host: DshClientHost, seams: DshIslandSeams = {}): DshIsland {
  const createRoot = seams.createRoot ?? ((container: HTMLElement): DshReactRoot =>
    (reactRuntime().ReactDomClient as { createRoot: (element: HTMLElement) => DshReactRoot }).createRoot(container));
  const flushSync = seams.flushSync ?? ((callback: () => void): void => {
    (reactRuntime().ReactDom as { flushSync: (run: () => void) => void }).flushSync(callback);
  });
  let root: DshReactRoot | null = null;
  let mountedOnce = false;
  return {
    mount(container: HTMLElement): void {
      if (root !== null) throw new Error('dsh client island is already mounted');
      const created = createRoot(container);
      root = created;
      mountedOnce = true;
      flushSync((): void => { created.render(React.createElement(RootOutlet, { host })); });
    },
    unmount(): void {
      if (root === null) return;
      const current = root;
      root = null;
      current.unmount();
      console.info('[dsh-host] react island unmounted (root.unmount())');
    },
    get mounted(): boolean { return root !== null; },
    get unmounted(): boolean { return mountedOnce && root === null; },
  };
}
