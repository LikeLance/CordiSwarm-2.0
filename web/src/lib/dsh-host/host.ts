/**
 * DSH 客户端宿主：最小但真实的 Cordis 客户端上下文 + 插件激活。
 *
 * 提供 ui-layout / ui-directory-picker-native 等真实客户端插件所需的全部 API：
 * ctx.effect / ctx.get / ctx.reflect.provide / ctx.on / ctx.slots / ctx.locale /
 * ctx.theme / ctx.uiWorkspace，以及根标准源（sessions）与 store 席位。
 * 插件按 inject 声明等待服务，服务缺失时保持 pending 并在服务到达后重试。
 */
import { DshClientModuleTable } from './modules';
import type { DshClientBundle } from './bundles';
import { DshSlotCore } from './slots';
import type { LiveSlotNode, SlotRegisterOptions, SlotSpec, StoredEntry } from './slots';

/** 观察者源（getSnapshot/subscribe），与 DSH 标准源同一货币。 */
export interface DshHostObservable<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
}

/** 根标准源绑定。 */
export interface DshStandardBinding {
  key: string | undefined;
  hooks: Record<string, DshHostObservable<unknown> | undefined>;
  keyedHooks: Record<string, ((key: string) => DshHostObservable<unknown> | undefined) | undefined>;
  props: Record<string, unknown>;
}

/** 根标准源贡献（ctx.slots.provideRoot）。 */
export interface DshRootContribution {
  hooks?: Record<string, DshHostObservable<unknown>>;
  keyedHooks?: Record<string, (key: string) => DshHostObservable<unknown> | undefined>;
  props?: Record<string, unknown>;
}

/** store 席位实例面。 */
export interface DshStoreInstance {
  getSnapshot(): unknown;
  subscribe(listener: () => void): () => void;
  readonly actions: Record<string, unknown>;
}

/** slots 服务面（每个插件一份，注册随调用者 fiber 卸载级联）。 */
export interface DshSlotsFacade {
  register(options: SlotRegisterOptions, component: unknown): () => void;
  inject(key: string, callback: () => unknown): () => void;
  entries(key: string): readonly StoredEntry[];
  entriesOfSlot(key: string): readonly StoredEntry[];
  subscribe(key: string, fn: () => void): () => void;
  provideRoot(contribution: DshRootContribution): () => void;
  specOf(key: string): SlotSpec | undefined;
  getVersion(key: string): number;
}

/** locale 服务面。 */
export interface DshLocaleService {
  register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void;
  bind(namespace: string): (key: string, params?: Record<string, unknown>) => string;
  subscribe(listener: () => void): () => void;
  readonly active: string;
}

/** settings 席位登记项（DSH 插件向设置页登记的命名空间）。 */
export interface DshSettingsRegistration {
  namespace: string;
  options: Record<string, unknown>;
}

/** settings 服务面：DSH 插件登记设置卡命名空间的契约（与真实 DSH settings 服务同形）。 */
export interface DshSettingsService {
  register(namespace: string, schema: unknown, options?: Record<string, unknown>): () => void;
  entries(): readonly DshSettingsRegistration[];
  subscribe(listener: () => void): () => void;
}

/** 主题快照（真实 DSH ThemePresenter 消费的形状）。 */
export interface DshThemeSnapshot {
  active: { colorScheme: 'light' | 'dark'; tokens: Record<string, string> };
  fontSize: number;
}

/** 插件上下文（服务经 Proxy 动态解析，插件中途 provide 的服务对后加载插件可见）。 */
export interface DshClientContext {
  effect(callback: () => unknown, label?: string): () => void;
  get(name: string): unknown;
  on(event: string, callback: (...args: unknown[]) => void): () => void;
  emit(event: string, ...args: unknown[]): void;
  reflect: { provide(name: string, value: unknown): () => void };
  slots: DshSlotsFacade;
  locale: DshLocaleService;
  theme: { getTheme(): DshThemeSnapshot };
  uiWorkspace: { pickDirectory(): Promise<string | null> };
  [service: string]: unknown;
}

/** 会话投影（根标准源 sessions 的快照形状）。 */
export interface DshSessionProjection {
  current: string | null;
  byId: Record<string, { title?: string }>;
}

/** 一条客户端插件的运行状态。 */
export interface DshPluginStatus {
  id: string;
  version: string;
  /** dsh = 取自 DSH 检出的已编译产物；host = 宿主侧对拍/桥接件。 */
  origin: 'dsh' | 'host';
  state: 'pending' | 'active' | 'failed';
  error: string | null;
  services: string[];
  registrations: number;
}

/** 宿主快照（Pinia 与宿主面板的数据源）。 */
export interface DshHostSnapshot {
  checkout: string;
  version: string;
  react: string;
  plugins: DshPluginStatus[];
  slots: LiveSlotNode[];
  /** 插件经 settings 服务登记的设置卡命名空间。 */
  settings?: string[];
  session: DshSessionProjection;
  directoryPicks: number;
  directoryOutcome: string;
  error: string | null;
}

/** 宿主侧插件（对拍件或桥接件）的形状。 */
export interface DshLocalPlugin {
  inject?: string[];
  apply(ctx: DshClientContext): void;
}

/** 宿主选项。 */
export interface DshHostOptions {
  seeds?: Record<string, unknown>;
  /** 运行期已装填的模块表（缺省按 seeds 新建一张）。 */
  table?: DshClientModuleTable;
  /** 当前 DSH 检出根（快照展示）。 */
  home?: string;
  /** DSH 客户端随包版本（快照展示）。 */
  version?: string;
  /** 运行期装载的 React 版本（快照展示）。 */
  reactVersion?: string;
  /** 工作目录选择器：宿主注入；默认返回 null。 */
  pickDirectory?: () => Promise<string | null>;
  activeLocale?: string;
}

interface DshFiber {
  id: string;
  disposed: boolean;
  effects: Array<{ dispose: () => void; active: boolean }>;
}

/** 经 ctx 属性面（而非 services 表）提供的服务名：slots 面按调用者 fiber 绑定。 */
const CONTEXT_SERVICES: readonly string[] = ['slots'];

interface DshPluginEntry {
  id: string;
  origin: 'dsh' | 'host';
  status: DshPluginStatus;
  fiber: DshFiber | null;
}

/** DSH 客户端宿主。 */
export class DshClientHost {
  /** 模块表（平台 seed + 已登记 bundle）。 */
  readonly table: DshClientModuleTable;
  /** slot 登记表内核。 */
  readonly core = new DshSlotCore();
  /** 根标准源（渲染器订阅它取标准 props）。 */
  readonly root: DshHostObservable<DshStandardBinding>;
  /** 宿主快照源（uSES 安全：只在 notify 时换新引用）。 */
  readonly snapshotSource: DshHostObservable<DshHostSnapshot>;
  /** 真实 CordiSwarm 会话投影（根标准源 sessions）。 */
  readonly sessionSource: DshHostObservable<DshSessionProjection>;
  /** locale 面：字典 revision 源（渲染器订阅它重建每命名空间的 t 引用）。 */
  readonly localeFace: DshHostObservable<{ revision: number }>;

  private readonly options: DshHostOptions;
  private readonly services = new Map<string, unknown>();
  private readonly plugins = new Map<string, DshPluginEntry>();
  private readonly pending = new Set<string>();
  private readonly localPlugins = new Map<string, DshLocalPlugin>();
  private readonly listeners = new Set<() => void>();
  private readonly rootListeners = new Set<() => void>();
  private readonly sessionListeners = new Set<() => void>();
  private readonly localeListeners = new Set<() => void>();
  private readonly events = new Map<string, Set<(...args: unknown[]) => void>>();
  private readonly storeInstances = new Map<StoredEntry, DshStoreInstance>();
  private readonly dictionaries = new Map<string, Map<string, Record<string, string>>>();
  private readonly theme: DshThemeSnapshot = {
    active: {
      colorScheme: 'light',
      tokens: {
        '--dsw-alias-bg-base': '#ffffff',
        '--dsw-alias-bg-layer-1': '#ffffff',
        '--dsw-alias-bg-layer-2': '#f4f5f7',
        '--dsw-alias-bg-overlay': 'rgba(15, 18, 24, 0.32)',
        '--dsw-alias-border-l1': 'rgba(15, 18, 24, 0.12)',
        '--dsw-alias-border-l2': 'rgba(15, 18, 24, 0.08)',
        '--dsw-alias-border-l3': 'rgba(15, 18, 24, 0.08)',
        '--dsw-alias-border-l4': 'rgba(15, 18, 24, 0.14)',
        '--dsw-alias-brand-primary': '#4d6bfe',
        '--dsw-alias-label-primary': '#14161a',
        '--dsw-alias-label-secondary': '#4a4f57',
        '--dsw-alias-label-tertiary': '#8a9099',
        '--dsw-alias-label-dimmed': '#b3b9c2',
        '--dsw-alias-interactive-bg-hover': 'rgba(15, 18, 24, 0.05)',
        '--dsw-alias-state-success-primary': '#12904a',
        '--dsw-alias-state-warn-primary': '#b7791f',
        '--dsw-alias-state-error-primary': '#d64545',
        '--dsw-specific-sidebar-fill': '#f7f8fa',
        '--dsw-specific-menu': '#ffffff',
        '--dsw-elevation-prominent': '0 8px 24px rgba(15, 18, 24, 0.12)',
        '--ds-transition-duration-slow': '180ms',
        '--ds-ease-in-out': 'cubic-bezier(0.4, 0, 0.2, 1)',
      },
    },
    fontSize: 13,
  };
  private readonly localeService: DshLocaleService;
  private readonly settingsRegistrations = new Map<string, { options: Record<string, unknown> }>();
  private readonly settingsListeners = new Set<() => void>();
  readonly settingsFace: DshSettingsService;
  private rootContributions: Array<{ contribution: DshRootContribution }> = [];
  private rootBinding: DshStandardBinding = { key: undefined, hooks: {}, keyedHooks: {}, props: {} };
  private sessionValue: DshSessionProjection = { current: null, byId: {} };
  private localeFaceValue: { revision: number } = { revision: 0 };
  private localeRevision = 0;
  private picks = 0;
  private lastOutcome = '';
  private lastError: string | null = null;
  private cachedSnapshot: DshHostSnapshot;
  private disposed = false;

  /**
   * @param options - 宿主选项（平台 seed 覆盖、目录选择器、活动语言）。
   */
  constructor(options: DshHostOptions = {}) {
    this.options = options;
    this.table = options.table ?? new DshClientModuleTable(options.seeds ?? {});
    this.sessionSource = {
      getSnapshot: (): DshSessionProjection => this.sessionValue,
      subscribe: (listener: () => void): (() => void) => {
        this.sessionListeners.add(listener);
        return () => { this.sessionListeners.delete(listener); };
      },
    };
    this.localeService = {
      register: (namespace: string, dictionaries: Record<string, Record<string, string>>): (() => void) => this.registerDictionaries(namespace, dictionaries),
      bind: (namespace: string) => (key: string, params?: Record<string, unknown>): string => this.translate(namespace, key, params),
      subscribe: (listener: () => void): (() => void) => {
        this.localeListeners.add(listener);
        return () => { this.localeListeners.delete(listener); };
      },
      active: options.activeLocale ?? 'zh',
    };
    this.localeFace = {
      getSnapshot: (): { revision: number } => this.localeFaceValue,
      subscribe: (listener: () => void): (() => void) => {
        this.localeListeners.add(listener);
        return () => { this.localeListeners.delete(listener); };
      },
    };
    this.root = {
      getSnapshot: (): DshStandardBinding => this.rootBinding,
      subscribe: (listener: () => void): (() => void) => {
        this.rootListeners.add(listener);
        return () => { this.rootListeners.delete(listener); };
      },
    };
    this.core.onMutate(() => { this.notify(); });
    this.rebuildRoot();
    this.cachedSnapshot = this.buildSnapshot();
    this.snapshotSource = {
      getSnapshot: (): DshHostSnapshot => this.cachedSnapshot,
      subscribe: (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
      },
    };
    this.settingsFace = {
      register: (namespace: string, _schema: unknown, options?: Record<string, unknown>): (() => void) => {
        this.settingsRegistrations.set(namespace, { options: options ?? {} });
        this.notifySettings();
        return (): void => {
          this.settingsRegistrations.delete(namespace);
          this.notifySettings();
        };
      },
      entries: (): readonly DshSettingsRegistration[] =>
        [...this.settingsRegistrations.entries()].map(([namespace, record]) => ({ namespace, options: record.options })),
      subscribe: (listener: () => void): (() => void) => {
        this.settingsListeners.add(listener);
        return () => { this.settingsListeners.delete(listener); };
      },
    };
    // 内建设置卡：CordiSwarm 供应商与模型配置由宿主设置页承载。
    this.settingsRegistrations.set('cordiswarm-llm', { options: { title: '供应商与模型', source: 'cordiswarm' } });
    this.provide('theme', { getTheme: (): DshThemeSnapshot => this.theme });
    this.provide('locale', this.localeService);
    this.provide('settings', this.settingsFace);
    this.provide('uiWorkspace', { pickDirectory: (): Promise<string | null> => this.pickDirectory() });
  }

  private notifySettings(): void {
    for (const listener of [...this.settingsListeners]) listener();
    this.notify();
  }

  /** 当前活动语言。 */
  get activeLocale(): string {
    return this.options.activeLocale ?? 'zh';
  }

  /**
   * 宿主侧字典注册（common 命名空间等宿主自有文案）。
   * @param namespace - 命名空间。
   * @param dictionaries - 语言 → 字典。
   * @returns 注销函数。
   */
  registerDictionary(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void {
    return this.registerDictionaries(namespace, dictionaries);
  }

  /** 登记并激活一个已编译的 DSH 客户端插件产物。 */
  loadBundle(bundle: DshClientBundle): DshPluginStatus {
    this.table.evaluate(bundle.source);
    return this.definePlugin(bundle.id, 'dsh', bundle.version);
  }

  /** 登记并激活一个宿主侧插件（对拍件或桥接件）。 */
  loadLocal(id: string, version: string, plugin: DshLocalPlugin): DshPluginStatus {
    this.localPlugins.set(id, plugin);
    return this.definePlugin(id, 'host', version);
  }

  /** 宿主内建会话面：真实会话 id 与标题投影。 */
  setSession(current: string | null, byId: Record<string, { title?: string }> = {}): void {
    this.sessionValue = { current, byId };
    for (const listener of [...this.sessionListeners]) listener();
    this.notify();
  }

  /**
   * 绑定一个命名空间的翻译函数（渲染器据此合成条目级 t 席位）。
   * @param namespace - 字典命名空间。
   * @returns translate 函数。
   */
  bindLocale(namespace: string): (key: string, params?: Record<string, unknown>) => string {
    return this.localeService.bind(namespace);
  }

  /** 渲染边界崩溃上报：登记退位、真实插件转入错误态，宿主记录真实原因。 */
  reportRenderError(slotKey: string, entry: StoredEntry, error: unknown): void {
    this.core.abdicate(entry);
    const message = error instanceof Error ? error.message : String(error);
    this.lastError = `slot "${slotKey}" entry "${entry.registrant ?? 'unknown'}" crashed: ${message}`;
    const owner = entry.registrant === undefined ? undefined : this.plugins.get(entry.registrant);
    if (owner !== undefined) {
      owner.status.state = 'failed';
      owner.status.error = this.lastError;
    }
    this.notify();
  }

  /** store 席位：为一条登记实例化并缓存 store 实例。 */
  storeOf(entry: StoredEntry): DshStoreInstance | undefined {
    if (entry.store === undefined) return undefined;
    const cached = this.storeInstances.get(entry);
    if (cached !== undefined) return cached;
    const handle = entry.store as { create?: () => DshStoreInstance };
    if (typeof handle.create !== 'function') return undefined;
    const instance = handle.create();
    this.storeInstances.set(entry, instance);
    return instance;
  }

  /** 当前快照。 */
  snapshot(): DshHostSnapshot {
    return this.cachedSnapshot;
  }

  /** 快照变更订阅。 */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** 卸载全部插件 fiber（反向释放 effect，级联注销 slot 登记）。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of [...this.plugins.values()].reverse()) this.disposeFiber(entry);
    this.pending.clear();
    this.storeInstances.clear();
    this.notify();
  }

  /** 提供一个服务（插件通过 ctx.reflect.provide 时走同一入口）。 */
  provide(name: string, value: unknown): () => void {
    this.services.set(name, value);
    this.retryPending();
    this.notify();
    return () => {
      if (this.services.get(name) === value) {
        this.services.delete(name);
        this.notify();
      }
    };
  }

  private definePlugin(id: string, origin: 'dsh' | 'host', version: string): DshPluginStatus {
    const status: DshPluginStatus = { id, version, origin, state: 'pending', error: null, services: [], registrations: 0 };
    this.plugins.set(id, { id, origin, status, fiber: null });
    return this.activate(id);
  }

  private activate(id: string): DshPluginStatus {
    const entry = this.plugins.get(id);
    if (entry === undefined) throw new Error(`client plugin "${id}" is not registered`);
    const status = entry.status;
    try {
      const exports = this.exportsOf(id) as { apply?: unknown; inject?: unknown };
      const inject = Array.isArray(exports.inject) ? exports.inject.filter((name): name is string => typeof name === 'string') : [];
      status.services = inject;
      const missing = inject.filter(name => !this.hasService(name));
      if (missing.length > 0) {
        status.state = 'pending';
        status.error = `pending (waiting for service${missing.length === 1 ? '' : 's'}: ${missing.join(', ')})`;
        this.pending.add(id);
        this.notify();
        return status;
      }
      if (typeof exports.apply !== 'function') throw new Error(`client plugin "${id}" exports no apply()`);
      this.pending.delete(id);
      const fiber: DshFiber = { id, disposed: false, effects: [] };
      entry.fiber = fiber;
      status.state = 'active';
      status.error = null;
      (exports.apply as (ctx: DshClientContext) => void)(this.createContext(fiber));
      this.notify();
      return status;
    } catch (error) {
      this.disposeFiber(entry);
      status.state = 'failed';
      status.error = error instanceof Error ? error.message : String(error);
      this.lastError = status.error;
      this.notify();
      return status;
    }
  }

  /** 该服务名当前是否可用（services 表或 ctx 面服务）。 */
  private hasService(name: string): boolean {
    return this.services.has(name) || CONTEXT_SERVICES.includes(name);
  }

  private exportsOf(id: string): unknown {
    const local = this.localPlugins.get(id);
    if (local !== undefined) return local;
    return this.table.require(id);
  }

  private retryPending(): void {
    for (const id of [...this.pending]) {
      const entry = this.plugins.get(id);
      if (entry === undefined) { this.pending.delete(id); continue; }
      const exports = this.exportsOf(id) as { inject?: unknown };
      const inject = Array.isArray(exports.inject) ? exports.inject.filter((name): name is string => typeof name === 'string') : [];
      if (inject.every(name => this.hasService(name))) this.activate(id);
    }
  }

  private disposeFiber(entry: DshPluginEntry): void {
    const fiber = entry.fiber;
    entry.fiber = null;
    if (fiber === null) return;
    fiber.disposed = true;
    for (const effect of [...fiber.effects].reverse()) {
      if (!effect.active) continue;
      effect.active = false;
      effect.dispose();
    }
    fiber.effects = [];
  }

  /** 运行一次 effect：收集返回的注销函数，随 fiber 卸载反向释放。 */
  private runEffect(fiber: DshFiber, callback: () => unknown, label?: string): () => void {
    if (fiber.disposed) throw new Error(`plugin "${fiber.id}" effect after unload${label === undefined ? '' : ` (${label})`}`);
    const result = callback();
    const disposers: Array<() => void> = [];
    if (typeof result === 'function') disposers.push(result as () => void);
    else if (result !== null && typeof result === 'object' && Symbol.iterator in (result as object)) {
      for (const item of result as Iterable<unknown>) if (typeof item === 'function') disposers.push(item as () => void);
    }
    const record: { dispose: () => void; active: boolean } = {
      active: true,
      dispose: (): void => {
        for (const dispose of [...disposers].reverse()) dispose();
      },
    };
    fiber.effects.push(record);
    return (): void => {
      if (!record.active) return;
      record.active = false;
      const index = fiber.effects.indexOf(record);
      if (index >= 0) fiber.effects.splice(index, 1);
      record.dispose();
    };
  }

  private createContext(fiber: DshFiber): DshClientContext {
    const host = this;
    const slotsFacade = host.slotFacade(fiber);
    const base: Record<string, unknown> = {
      effect: (callback: () => unknown, label?: string): (() => void) => host.runEffect(fiber, callback, label),
      get: (name: string): unknown => (name === 'slots' ? slotsFacade : host.services.get(name)),
      on: (event: string, callback: (...args: unknown[]) => void): (() => void) => {
        let listeners = host.events.get(event);
        if (listeners === undefined) {
          listeners = new Set();
          host.events.set(event, listeners);
        }
        const set = listeners;
        set.add(callback);
        return (): void => { set.delete(callback); };
      },
      emit: (event: string, ...args: unknown[]): void => {
        for (const listener of [...(host.events.get(event) ?? [])]) listener(...args);
      },
      reflect: {
        provide: (name: string, value: unknown): (() => void) =>
          host.runEffect(fiber, () => host.provide(name, value), `provide(${name})`),
      },
      slots: slotsFacade,
      locale: host.localeService,
      theme: { getTheme: (): DshThemeSnapshot => host.theme },
      uiWorkspace: { pickDirectory: (): Promise<string | null> => host.pickDirectory() },
    };
    return new Proxy(base, {
      get: (target: Record<string, unknown>, property: string | symbol): unknown => {
        if (typeof property === 'symbol') return undefined;
        if (property in target) return target[property];
        return host.services.get(property);
      },
      has: (target: Record<string, unknown>, property: string | symbol): boolean =>
        typeof property === 'string' && (property in target || host.services.has(property)),
    }) as unknown as DshClientContext;
  }

  private slotFacade(fiber: DshFiber): DshSlotsFacade {
    return {
      register: (options: SlotRegisterOptions, component: unknown): (() => void) =>
        this.runEffect(fiber, () => this.core.register({
          ...options,
          registrant: options.registrant ?? fiber.id,
        }, component), `slots.register(${options.name})`),
      inject: (key: string, callback: () => unknown): (() => void) => this.injectSlot(fiber, key, callback),
      entries: (key: string): readonly StoredEntry[] => this.core.entries(key),
      entriesOfSlot: (key: string): readonly StoredEntry[] => this.core.entriesOfSlot(key),
      subscribe: (key: string, fn: () => void): (() => void) => this.core.subscribe(key, fn),
      provideRoot: (contribution: DshRootContribution): (() => void) =>
        this.runEffect(fiber, () => this.provideRoot(contribution), 'slots.provideRoot()'),
      specOf: (key: string): SlotSpec | undefined => this.core.specDynamic(key),
      getVersion: (key: string): number => this.core.getVersion(key),
    };
  }

  private injectSlot(fiber: DshFiber, key: string, callback: () => unknown): () => void {
    let active: (() => void) | undefined;
    let activeEpoch: number | undefined;
    const reconcile = (): void => {
      if (fiber.disposed) return;
      const spec = this.core.specDynamic(key);
      const epoch = this.core.declarationEpoch(key);
      if (active !== undefined && activeEpoch === epoch) return;
      const previous = active;
      active = undefined;
      activeEpoch = undefined;
      previous?.();
      if (spec === undefined) return;
      active = this.runEffect(fiber, callback, `slots.inject(${key})`);
      activeEpoch = epoch;
    };
    const unsubscribe = this.core.subscribeDeclaration(key, reconcile);
    return this.runEffect(fiber, () => {
      reconcile();
      return (): void => {
        unsubscribe();
        const previous = active;
        active = undefined;
        previous?.();
      };
    }, `slots.inject(${key})`);
  }

  private provideRoot(contribution: DshRootContribution): () => void {
    const record = { contribution };
    this.rootContributions.push(record);
    this.rebuildRoot();
    return (): void => {
      const index = this.rootContributions.indexOf(record);
      if (index >= 0) this.rootContributions.splice(index, 1);
      this.rebuildRoot();
    };
  }

  private rebuildRoot(): void {
    const hooks: Record<string, DshHostObservable<unknown> | undefined> = {};
    const keyedHooks: Record<string, ((key: string) => DshHostObservable<unknown> | undefined) | undefined> = {};
    const props: Record<string, unknown> = {};
    for (const { contribution } of this.rootContributions) {
      Object.assign(hooks, contribution.hooks ?? {});
      Object.assign(keyedHooks, contribution.keyedHooks ?? {});
      Object.assign(props, contribution.props ?? {});
    }
    hooks.sessions = this.sessionSource;
    this.rootBinding = { key: undefined, hooks, keyedHooks, props };
    for (const listener of [...this.rootListeners]) listener();
  }

  private registerDictionaries(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void {
    let byLocale = this.dictionaries.get(namespace);
    if (byLocale === undefined) {
      byLocale = new Map();
      this.dictionaries.set(namespace, byLocale);
    }
    const target = byLocale;
    for (const [locale, dictionary] of Object.entries(dictionaries)) target.set(locale, dictionary);
    this.bumpLocale();
    return (): void => {
      for (const locale of Object.keys(dictionaries)) {
        if (target.get(locale) === dictionaries[locale]) target.delete(locale);
      }
      this.bumpLocale();
    };
  }

  private bumpLocale(): void {
    this.localeRevision += 1;
    this.localeFaceValue = { revision: this.localeRevision };
    for (const listener of [...this.localeListeners]) listener();
  }

  private translate(namespace: string, key: string, params?: Record<string, unknown>): string {
    const locale = this.activeLocale;
    const own = this.dictionaries.get(namespace)?.get(locale);
    const common = this.dictionaries.get('common')?.get(locale);
    const template = own?.[key] ?? common?.[key] ?? key;
    return template.replace(/\{(\w+)\}/g, (match: string, name: string): string => (
      params !== undefined && name in params ? String(params[name]) : match
    ));
  }

  private async pickDirectory(): Promise<string | null> {
    this.picks += 1;
    this.notify();
    let path: string | null = null;
    try {
      path = this.options.pickDirectory === undefined ? null : await this.options.pickDirectory();
    } catch (error) {
      this.lastOutcome = error instanceof Error ? error.message : String(error);
      this.notify();
      throw error;
    }
    this.lastOutcome = path === null ? 'cancelled' : path;
    this.notify();
    return path;
  }

  private notify(): void {
    this.cachedSnapshot = this.buildSnapshot();
    for (const listener of [...this.listeners]) listener();
  }

  private buildSnapshot(): DshHostSnapshot {
    const slots = this.core.snapshot();
    const counts = new Map<string, number>();
    const walk = (nodes: LiveSlotNode[]): void => {
      for (const node of nodes) {
        for (const occupant of node.occupants) {
          if (occupant.registrant === undefined) continue;
          counts.set(occupant.registrant, (counts.get(occupant.registrant) ?? 0) + 1);
        }
        walk(node.children);
      }
    };
    walk(slots);
    return {
      checkout: this.options.home ?? '',
      version: this.options.version ?? '',
      react: this.options.reactVersion ?? 'unknown',
      plugins: [...this.plugins.values()].map((entry): DshPluginStatus => ({
        ...entry.status,
        services: [...entry.status.services],
        registrations: counts.get(entry.id) ?? 0,
      })),
      slots,
      settings: [...this.settingsRegistrations.keys()],
      session: this.sessionValue,
      directoryPicks: this.picks,
      directoryOutcome: this.lastOutcome,
      error: this.lastError,
    };
  }
}
