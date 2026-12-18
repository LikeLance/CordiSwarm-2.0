/**
 * DSH 检出内的模块解析：把产物里的说明符（相对路径 / 裸包名）解析成检出内可取的地址。
 *
 * 裸包名按 node 解析序逐级探测 node_modules，再落到 pnpm 隐藏提升目录
 * （node_modules/.pnpm/node_modules）与 seeds.ts 的运行期依赖清单；
 * 所有探测都在运行时 fetch 真实文件，取不到就抛真实错误，不做替代实现。
 */
import { normalizeDshHome } from './seeds';

/** 取回文本；文件不存在（HTTP 非 2xx）时给 null。 */
export type DshProbeFetch = (url: string) => Promise<string | null>;

/** 解析器输入：检出根、探测取回与运行期依赖清单。 */
export interface DshArtifactResolverOptions {
  home: string;
  /** 探测取回实现（真实 fetch 或测试替身）。 */
  fetch: DshProbeFetch;
  /** 运行期依赖清单：说明符 → 检出内候选包目录（按序探测）。 */
  packageDirs?: Readonly<Record<string, readonly string[]>>;
}

/** 一次成功解析：地址 + 已取回文本。 */
export interface DshResolvedArtifact {
  url: string;
  text: string;
}

/** 扩展名探测顺序。 */
const EXTENSIONS = ['', '.js', '.mjs', '.cjs', '.json'] as const;

/** 地址的目录部分。 */
function directoryOf(url: string): string {
  const cut = Math.max(url.lastIndexOf('/'), url.lastIndexOf('\\'));
  return cut >= 0 ? url.slice(0, cut) : url;
}

/** 地址使用的分隔符。 */
function separatorOf(url: string): string {
  return !/^[a-zA-Z][\w+.-]*:\/\//.test(url) && url.includes('\\') ? '\\' : '/';
}

/** 目录的父目录；到盘根或 URL 主机为止给 null。 */
function parentDirectory(directory: string): string | null {
  const separator = separatorOf(directory);
  const normalized = directory.replace(/[/\\]+$/, '');
  if (/^[a-zA-Z][\w+.-]*:\/\/[^/]*$/.test(normalized)) return null;
  const cut = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  if (cut < 0) return null;
  const parent = normalized.slice(0, cut);
  if (parent === '' || parent === normalized) return null;
  if (/^[a-zA-Z]:$/.test(parent)) return null;
  if (/^[a-zA-Z][\w+.-]*:\/\/[^/]*$/.test(parent)) return null;
  return parent.replace(/[/\\]+$/, '') || separator;
}

/** 拼接地址段。 */
function joinUrl(base: string, segment: string): string {
  const separator = separatorOf(base);
  return `${base.replace(/[/\\]+$/, '')}${separator}${segment.replace(/^[/\\]+/, '')}`;
}

/** package.json 的导出条件解析（字符串 / 条件对象 / 子路径表）。 */
function resolveConditional(value: unknown, subpath: string): string | null {
  if (typeof value === 'string') return value;
  if (value === null || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const candidate of value) {
      const resolved = resolveConditional(candidate, subpath);
      if (resolved !== null) return resolved;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some(key => key === '.' || key.startsWith('./'))) {
    for (const key of keys) {
      if (key === subpath) return resolveConditional(record[key], subpath);
      if (key.endsWith('/*') && subpath.startsWith(key.slice(0, -1))) {
        const resolved = resolveConditional(record[key], subpath);
        if (resolved !== null) return resolved.replace('*', subpath.slice(key.length - 1));
      }
    }
    return null;
  }
  for (const condition of ['browser', 'import', 'module', 'default', 'require', 'node']) {
    if (condition in record) {
      const resolved = resolveConditional(record[condition], subpath);
      if (resolved !== null) return resolved;
    }
  }
  return null;
}

/** 包目录内的相对候选路径（exports / module / main / index）。 */
function packageEntryCandidates(manifest: Record<string, unknown>, subpath: string): string[] {
  const candidates: string[] = [];
  const exportsField = manifest['exports'];
  if (exportsField !== undefined) {
    const key = subpath === '' ? '.' : (subpath.startsWith('.') ? subpath : `./${subpath}`);
    const resolved = resolveConditional(exportsField, key);
    if (typeof resolved === 'string') candidates.push(resolved);
  }
  if (subpath === '') {
    for (const field of ['module', 'main']) {
      const value = manifest[field];
      if (typeof value === 'string') candidates.push(value);
    }
    candidates.push('index');
  } else {
    candidates.push(subpath);
  }
  return candidates;
}

/** DSH 检出内的说明符解析器。 */
export class DshArtifactResolver {
  private readonly home: string;
  private readonly probe: DshProbeFetch;
  private readonly packageDirs: Readonly<Record<string, readonly string[]>>;
  private readonly texts = new Map<string, string | null>();
  private readonly manifests = new Map<string, Record<string, unknown> | null>();
  private readonly resolved = new Map<string, string>();

  /**
   * @param options - 检出根、探测取回与运行期依赖清单。
   */
  constructor(options: DshArtifactResolverOptions) {
    this.home = normalizeDshHome(options.home);
    this.probe = options.fetch;
    this.packageDirs = options.packageDirs ?? {};
  }

  /** 带缓存的探测取回。 */
  private async tryFetch(url: string): Promise<string | null> {
    const cached = this.texts.get(url);
    if (cached !== undefined) return cached;
    const text = await this.probe(url);
    this.texts.set(url, text);
    return text;
  }

  /** 按扩展名探测一个文件地址。 */
  private async probeFile(baseUrl: string): Promise<DshResolvedArtifact | null> {
    for (const extension of EXTENSIONS) {
      const text = await this.tryFetch(`${baseUrl}${extension}`);
      if (text !== null) return { url: `${baseUrl}${extension}`, text };
    }
    for (const index of ['index.js', 'index.mjs']) {
      const url = `${baseUrl.replace(/[/\\]+$/, '')}${separatorOf(baseUrl)}${index}`;
      const text = await this.tryFetch(url);
      if (text !== null) return { url, text };
    }
    return null;
  }

  /** 一个包目录内的候选路径探测。 */
  private async resolveInPackage(packageUrl: string, subpath: string): Promise<DshResolvedArtifact | null> {
    let manifest = this.manifests.get(packageUrl);
    if (manifest === undefined) {
      const text = await this.tryFetch(joinUrl(packageUrl, 'package.json'));
      manifest = text === null ? null : (JSON.parse(text) as Record<string, unknown>);
      this.manifests.set(packageUrl, manifest);
    }
    if (manifest === null) return null;
    for (const candidate of packageEntryCandidates(manifest, subpath)) {
      const artifact = await this.probeFile(joinUrl(packageUrl, candidate.replace(/^\.\//, '')));
      if (artifact !== null) return artifact;
    }
    return null;
  }

  /** 相对说明符解析：靠调用者给出的地址目录。 */
  private async resolveRelative(fromUrl: string, spec: string): Promise<DshResolvedArtifact | null> {
    const base = joinUrl(directoryOf(fromUrl), spec);
    const direct = await this.tryFetch(base);
    if (direct !== null) return { url: base, text: direct };
    return await this.probeFile(base);
  }

  /** 裸包名解析：逐级 node_modules → pnpm 提升目录 → 运行期清单。 */
  private async resolveBare(fromUrl: string, spec: string): Promise<DshResolvedArtifact | null> {
    const parts = spec.split('/');
    const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
    const subpath = spec.slice(name.length).replace(/^\//, '');
    let directory: string = fromUrl === '' ? this.home : directoryOf(fromUrl);
    while (directory.startsWith(this.home) || this.home === '') {
      const artifact = await this.resolveInPackage(joinUrl(directory, `node_modules/${name}`), subpath);
      if (artifact !== null) return artifact;
      const parent = parentDirectory(directory);
      if (parent === null || parent.length >= directory.length) break;
      directory = parent;
    }
    const hoisted = await this.resolveInPackage(joinUrl(this.home, `node_modules/.pnpm/node_modules/${name}`), subpath);
    if (hoisted !== null) return hoisted;
    const hints = [...(this.packageDirs[spec] ?? []), ...(this.packageDirs[name] ?? [])];
    for (const candidate of hints) {
      const artifact = await this.resolveInPackage(joinUrl(this.home, candidate), subpath);
      if (artifact !== null) return artifact;
    }
    return null;
  }

  /**
   * 按绝对地址取回一份产物（含扩展名探测）。
   * @param url - 已由模块表给出的产物地址。
   * @returns 取回地址与文本；探测不到给 null。
   */
  async resolveUrl(url: string): Promise<DshResolvedArtifact | null> {
    const direct = await this.tryFetch(url);
    if (direct !== null) return { url, text: direct };
    return await this.probeFile(url);
  }

  /**
   * 解析一个说明符。
   * @param fromUrl - 发起请求的产物地址。
   * @param spec - 相对路径或裸包名。
   * @returns 取回地址与文本。
   * @throws {Error} 检出内无法解析时抛出（信息含发起地址）。
   */
  async resolve(fromUrl: string, spec: string): Promise<DshResolvedArtifact> {
    const key = `${fromUrl}\u0000${spec}`;
    const cachedUrl = this.resolved.get(key);
    if (cachedUrl !== undefined) {
      const text = await this.tryFetch(cachedUrl);
      if (text === null) throw new Error(`DSH 产物 ${spec} 已解析到 ${cachedUrl} 但取回失败`);
      return { url: cachedUrl, text };
    }
    const artifact = spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')
      ? await this.resolveRelative(fromUrl, spec)
      : await this.resolveBare(fromUrl, spec);
    if (artifact === null) throw new Error(`DSH 产物依赖 "${spec}" 在检出内无法解析（来自 ${fromUrl}）`);
    this.resolved.set(key, artifact.url);
    return artifact;
  }
}
