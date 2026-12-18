/**
 * DSH 客户端模块表：与 DSH packages/client/modules 的懒 CJS 表同协议。
 *
 * bundle 执行时只登记 factory（window.__ModuleLoader__.load({ id, factory })），
 * 首次 require 才物化并记忆；运行期取回的产物（runtime.ts）以 URL 为键登记，
 * 相对 require 按同一解析器落回 URL，未登记的说明符抛真实缺失错误。
 */

/** bundle 登记的一项：id 为包名，factory 收到 require。 */
export interface DshModuleRecord {
  id: string;
  factory: (require: (spec: string) => unknown) => unknown;
}

/** 模块表协议面（window.__ModuleLoader__ 的形状）。 */
export interface DshModuleLoaderGlobal {
  load(record: DshModuleRecord): void;
}

/** 运行期取回的一份产物源码：id 为说明符或 URL，source 为 CommonJS 文本。 */
export interface DshSourceRecord {
  id: string;
  url: string;
  source: string;
}

/** 相对说明符 → 绝对 URL 的解析器（运行时按检出根注入）。 */
export type DshSpecifierResolver = (fromUrl: string, specifier: string) => string;

/** 产物 require 到尚未取回的依赖时抛出；加载器据此继续取回再重试。 */
export class DshMissingDependencyError extends Error {
  /** 尚未取回的产物 URL（裸说明符待解析时为空串）。 */
  readonly url: string;
  /** 尚未取回的裸说明符（相对依赖为空串）。 */
  readonly spec: string;

  /**
   * @param url - 尚未取回的产物 URL（裸说明符待解析时为空串）。
   * @param spec - 尚未解析的裸说明符（相对依赖为空串）。
   */
  constructor(url: string, spec = '') {
    super(spec === ''
      ? `client module dependency "${url}" has not been fetched`
      : `client module specifier "${spec}" has not been resolved`);
    this.name = 'DshMissingDependencyError';
    this.url = url;
    this.spec = spec;
  }
}

/** 按需续取：模块表遇到未解析的说明符时交给运行面解析并取回。 */
export type DshOnDemandResolver = (spec: string, fromUrl: string) => Promise<void>;

/** CJS 产物执行时的 process 面：固定 production 分支，避免依赖宿主环境。 */
const CJS_PROCESS = Object.freeze({ env: Object.freeze({ NODE_ENV: 'production' }) });

/** 模块表协议窗口：注入 __ModuleLoader__，其余属性落到真实 window（innerWidth 等）。 */
function loaderWindow(loader: DshModuleLoaderGlobal): Record<string, unknown> {
  const target: Record<string, unknown> = { __ModuleLoader__: loader };
  const real = typeof window === 'undefined' ? undefined : (window as unknown as Record<string, unknown>);
  return new Proxy(target, {
    get: (self, property) => {
      if (property in self) return (self as Record<string | symbol, unknown>)[property];
      if (real === undefined) return undefined;
      const value = Reflect.get(real, property);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(real) : value;
    },
    has: (self, property) => (property in self) || (real !== undefined && property in real),
  });
}

/** 懒 CJS 模块表：seed 字 → 已登记 factory / 已取回产物 → 真实缺失错误。 */
export class DshClientModuleTable {
  private readonly seeds: Record<string, unknown>;
  private readonly resolveSpecifier: DshSpecifierResolver;
  private readonly allowedSourcePrefixes: readonly string[];
  private readonly records = new Map<string, DshModuleRecord>();
  private readonly memo = new Map<string, unknown>();
  private readonly sources = new Map<string, DshSourceRecord>();
  private readonly specUrls = new Map<string, string>();
  private readonly sourceMemo = new Map<string, unknown>();
  private onDemand: DshOnDemandResolver | undefined;

  /**
   * @param seeds - 平台单例表（说明符 → 实现）。
   * @param resolveSpecifier - 相对说明符解析器；缺省按原样返回。
   * @param options - 允许来源前缀：配置后，产物 URL 必须落在这些检出根内才可登记执行。
   */
  constructor(
    seeds: Record<string, unknown>,
    resolveSpecifier: DshSpecifierResolver = (_fromUrl, specifier) => specifier,
    options: { allowedSourcePrefixes?: readonly string[] } = {},
  ) {
    this.seeds = seeds;
    this.resolveSpecifier = resolveSpecifier;
    this.allowedSourcePrefixes = (options.allowedSourcePrefixes ?? []).map(
      (prefix) => prefix.replace(/\\/g, '/').replace(/\/+$/, ''),
    );
  }

  /** 登记一个 bundle 的 factory；重复 id 抛错。 */
  load(record: DshModuleRecord): void {
    if (this.records.has(record.id)) throw new Error(`client module "${record.id}" is already registered`);
    this.records.set(record.id, record);
  }

  /**
   * 登记一份运行期取回的产物（同一 URL 重复登记幂等）。
   * @param record - 说明符/URL 与源码文本。
   */
  loadSource(record: DshSourceRecord): void {
    const url = record.url.replace(/\\/g, '/');
    if (this.allowedSourcePrefixes.length > 0 && !this.allowedSourcePrefixes.some((prefix) => url.startsWith(`${prefix}/`))) {
      throw new Error(`DSH 产物来源 ${record.url} 不在允许的检出根内，拒绝登记执行`);
    }
    if (record.id !== record.url) this.specUrls.set(record.id, record.url);
    if (!this.sources.has(record.url)) this.sources.set(record.url, record);
  }

  /** 该 URL 的产物是否已取回。 */
  hasSource(url: string): boolean {
    return this.sources.has(url);
  }

  /**
   * 装填按需续取入口：说明符未解析时抛缺失依赖错误，由运行面解析取回后重试。
   * @param resolver - 解析并取回一个说明符（含其静态依赖闭包）。
   */
  setOnDemandResolver(resolver: DshOnDemandResolver): void {
    this.onDemand = resolver;
  }

  /** 门面：bundle 顶层只认 window.__ModuleLoader__.load。 */
  get global(): DshModuleLoaderGlobal {
    return { load: (record: DshModuleRecord): void => { this.load(record); } };
  }

  /** 该说明符当前能否被 require 解析。 */
  canResolve(spec: string): boolean {
    return spec in this.seeds || this.memo.has(spec) || this.records.has(spec) || this.specUrls.has(spec);
  }

  /** 已登记 bundle 的包名。 */
  ids(): string[] {
    return [...this.records.keys()];
  }

  /** 已取回产物的 URL。 */
  sourceUrls(): string[] {
    return [...this.sources.keys()];
  }

  /**
   * 解析一个说明符：平台单例 → 已物化导出 → 已登记 factory → 已取回产物 → 抛错。
   * @param spec - 裸包名或子路径说明符。
   * @returns 模块导出。
   */
  require(spec: string): unknown {
    if (spec in this.seeds) return this.seeds[spec];
    if (this.memo.has(spec)) return this.memo.get(spec);
    const record = this.records.get(spec);
    if (record !== undefined) {
      const exports = record.factory((next: string) => this.require(next));
      this.memo.set(spec, exports);
      return exports;
    }
    const url = this.specUrls.get(spec);
    if (url !== undefined) {
      const exports = this.requireUrl(url);
      this.memo.set(spec, exports);
      return exports;
    }
    if (this.onDemand !== undefined && !spec.startsWith('./') && !spec.startsWith('../')) {
      throw new DshMissingDependencyError('', spec);
    }
    const known = [...this.records.keys()];
    throw new Error(`cannot resolve client module "${spec}" from the DSH module table (registered: ${known.length > 0 ? known.join(', ') : 'none'})`);
  }

  /**
   * 动态 import 的按需续取：先让运行面取回该说明符，再走普通 require。
   * @param fromUrl - 发起 import 的产物地址。
   * @param spec - 说明符。
   * @returns 模块导出。
   */
  async lazyImport(fromUrl: string, spec: string): Promise<unknown> {
    const resolver = this.onDemand;
    if (resolver === undefined) throw new Error(`client module "${spec}" imported dynamically (${fromUrl}) but no runtime resolver is installed`);
    try {
      return spec.startsWith('./') || spec.startsWith('../') ? this.requireUrl(this.resolveSpecifier(fromUrl, spec)) : this.require(spec);
    } catch (error) {
      if (!(error instanceof DshMissingDependencyError)) throw error;
    }
    await resolver(spec, fromUrl);
    return spec.startsWith('./') || spec.startsWith('../') ? this.requireUrl(this.resolveSpecifier(fromUrl, spec)) : this.require(spec);
  }

  /**
   * 按 URL 物化一份已取回的产物。
   * @param url - 产物取回地址。
   * @returns 模块导出。
   */
  requireUrl(url: string): unknown {
    if (this.sourceMemo.has(url)) return this.sourceMemo.get(url);
    const record = this.sources.get(url);
    if (record === undefined) throw new DshMissingDependencyError(url);
    const module = { exports: {} as unknown };
    const run = new Function('module', 'exports', 'require', 'process', record.source) as (
      module: { exports: unknown },
      exports: unknown,
      require: (spec: string) => unknown,
      process: unknown,
    ) => void;
    run(
      module,
      module.exports,
      (spec: string) => this.requireFrom(record.url, spec),
      { ...CJS_PROCESS, __CS_LAZY_IMPORT__: (spec: string): Promise<unknown> => this.lazyImport(record.url, spec) },
    );
    this.sourceMemo.set(url, module.exports);
    return module.exports;
  }

  /**
   * 执行一段 bundle 源码（只登记 factory，不物化）。
   * @param source - lib/client.js 的完整文本。
   */
  evaluate(source: string): void {
    const run = new Function('window', source) as (window: Record<string, unknown>) => void;
    run(loaderWindow(this.global));
  }

  /** 产物内的 require：相对说明符落回 URL，其余走模块表。 */
  private requireFrom(fromUrl: string, spec: string): unknown {
    if (spec.startsWith('./') || spec.startsWith('../')) return this.requireUrl(this.resolveSpecifier(fromUrl, spec));
    return this.require(spec);
  }
}
