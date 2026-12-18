/**
 * DSH 运行面加载器：按配置的检出根 fetch 真实产物，注入模块表并装填 React 面。
 *
 * 取回顺序：平台产物全部登记（含其静态依赖闭包）→ 逐条物化（相对依赖缺失时继续
 * 取回再重试）→ 插件产物。裸包名由 DshArtifactResolver 按检出内的真实文件解析，
 * 说明符解析不到的依赖由模块表抛 DshMissingDependencyError、加载器按需续取后重试。
 * 失败一律抛真实错误（HTTP 状态 / 解析错误 / 缺失说明符），不做替代实现。
 */
import { DSH_RUNTIME_BUNDLES } from './bundles';
import type { DshClientBundle, DshRuntimeBundle } from './bundles';
import { dshRelativeRequires, dshStaticSpecifiers, looksLikeDshEsm, transpileDshEsm } from './esm';
import { DshClientModuleTable, DshMissingDependencyError } from './modules';
import { DshArtifactResolver } from './resolve';
import type { DshResolvedArtifact } from './resolve';
import {
  activateReactFace, DSH_OPTIONAL_PACKAGE_DIRS, DSH_RUNTIME_MODULES, joinDshUrl, normalizeDshHome, resolveDshSpecifier,
} from './seeds';
import type { DshReactFace, DshRuntimeModule } from './seeds';

/** 一次运行期装载的结果。 */
export interface DshRuntime {
  /** 检出根（快照展示与后续取回用）。 */
  home: string;
  /** 随包版本（取不到为空串）。 */
  version: string;
  /** 已注入平台产物与插件 factory 的模块表。 */
  table: DshClientModuleTable;
  /** React 面（renderer/probe 使用）。 */
  react: DshReactFace;
  /** 逐字取回的插件产物。 */
  bundles: DshClientBundle[];
}

/** 装载选项。 */
export interface DshRuntimeOptions {
  home: string;
  /** 取回实现（默认全局 fetch；测试可替换）。 */
  fetchImpl?: typeof fetch;
}

/** 单个说明符的续取轮数上限。 */
const MAX_DEPENDENCY_FILES = 4096;

/** 一次装载取回的产物文件数上限。 */
const MAX_MODULE_FILES = 2048;

/** 样式模块导出的类名映射：产物里的类名即源码类名（检出未做类名哈希）。 */
function cssClassNames(text: string): Record<string, string> {
  const names = new Set<string>();
  for (const match of text.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) names.add(match[1]!);
  return Object.fromEntries([...names].map(name => [name, name]));
}

/**
 * 样式产物 → 可直接执行的 CommonJS 文本：注入样式表并导出类名映射。
 * @param url - 样式产物地址（去重键）。
 * @param text - 样式文本。
 * @returns CommonJS 文本。
 */
function cssModuleSource(url: string, text: string): string {
  const selector = JSON.stringify(`style[data-dsh-css="${url}"]`);
  return [
    `const css = ${JSON.stringify(cssClassNames(text))};`,
    'if (typeof document !== "undefined" && document.querySelector(' + selector + ') === null) {',
    '  const tag = document.createElement("style");',
    `  tag.setAttribute("data-dsh-css", ${JSON.stringify(url)});`,
    `  tag.textContent = ${JSON.stringify(text)};`,
    '  document.head.appendChild(tag);',
    '}',
    'module.exports = css;',
  ].join('\n');
}

/**
 * 取回的产物文本 → 模块表可执行的 CommonJS 文本。
 * @param declared - 清单声明的格式。
 * @param url - 产物地址。
 * @param text - 产物源码。
 * @returns CommonJS 文本。
 */
function moduleSource(declared: DshRuntimeModule['format'], url: string, text: string): string {
  if (/\.css$/i.test(url)) return cssModuleSource(url, text);
  if (/\.json$/i.test(url)) return `module.exports = ${text.trim()};`;
  const body = declared === 'esm' || looksLikeDshEsm(text) ? transpileDshEsm(text, url) : text;
  // 动态 import 经 process shim 交付；产物内的 __lazyImport 由该绑定承接。
  return `const __lazyImport = process.__CS_LAZY_IMPORT__;\n${body}`;
}

/**
 * 取回 DSH 检出里的运行面产物并注入模块表。
 * @param options - 检出根与取回实现。
 * @returns 已装填的模块表、React 面与插件产物。
 */
export async function loadDshRuntime(options: DshRuntimeOptions): Promise<DshRuntime> {
  const home = normalizeDshHome(options.home);
  if (home === '') throw new Error('未配置 DSH 检出路径（VITE_DSH_HOME / window.__CS_DSH_HOME__）');
  const fetchImpl = options.fetchImpl ?? ((input: string): Promise<Response> => fetch(input));
  const table = new DshClientModuleTable({}, resolveDshSpecifier, { allowedSourcePrefixes: [home] });

  const homePrefix = `${home.replace(/\\/g, '/')}/`;
  const fetchText = async (url: string): Promise<string> => {
    if (!url.replace(/\\/g, '/').startsWith(homePrefix)) {
      throw new Error(`DSH 产物地址 ${url} 越出检出根 ${home}，拒绝取回`);
    }
    let response: Response | null = null;
    let lastError: unknown = null;
    // 平台产物一次装载要取回数百个文件，偶发的连接层失败重试一次即可恢复
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        response = await fetchImpl(url);
        break;
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
    }
    if (response === null) {
      throw new Error(`fetch ${url} 失败：${lastError instanceof Error ? lastError.message : String(lastError)}`);
    }
    if (!response.ok) {
      // 探测会命中大量 404：不消费 body 会累积未读响应，最终把浏览器资源耗尽（Failed to fetch）
      await response.body?.cancel().catch(() => undefined);
      const status = response.status;
      const error = new Error(`HTTP ${String(status)} ${response.statusText} · ${url}`);
      (error as Error & { status?: number }).status = status;
      throw error;
    }
    return await response.text();
  };

  const resolver = new DshArtifactResolver({
    home,
    packageDirs: DSH_OPTIONAL_PACKAGE_DIRS,
    fetch: async (url: string): Promise<string | null> => {
      try {
        return await fetchText(url);
      } catch (error) {
        // 只有 404 视为“该候选不存在”；网络/资源错误必须上抛，避免误报成依赖缺失
        if ((error as Error & { status?: number }).status === 404) return null;
        throw error;
      }
    },
  });

  const sources = new Map<string, string>();
  const fetched: string[] = [];

  /** 登记一份产物，并递归取回它的静态依赖（静态 import 与相对 require）。 */
  const ensureArtifact = async (spec: string, artifact: DshResolvedArtifact, declared: DshRuntimeModule['format'] = 'cjs'): Promise<void> => {
    const known = sources.get(artifact.url);
    if (known !== undefined) {
      if (spec !== artifact.url) table.loadSource({ id: spec, url: artifact.url, source: known });
      return;
    }
    if (fetched.length >= MAX_MODULE_FILES) throw new Error(`DSH 产物取回超过 ${String(MAX_MODULE_FILES)} 个文件（停在 ${artifact.url}）`);
    fetched.push(artifact.url);
    const source = moduleSource(declared, artifact.url, artifact.text);
    sources.set(artifact.url, source);
    table.loadSource({ id: spec, url: artifact.url, source });
    for (const dependency of [...dshStaticSpecifiers(artifact.text), ...dshRelativeRequires(artifact.text)]) {
      if (table.canResolve(dependency)) continue;
      await ensureArtifact(dependency, await resolver.resolve(artifact.url, dependency));
    }
  };

  /** 取回一条尚未登记的相对依赖（按扩展名探测），供物化重试。 */
  const fetchMissing = async (url: string): Promise<void> => {
    if (table.hasSource(url)) throw new Error(`DSH 产物依赖 ${url} 已取回但无法物化`);
    const artifact = await resolver.resolveUrl(url);
    if (artifact === null) throw new Error(`DSH 产物依赖 ${url} 取回失败（含扩展名探测）`);
    await ensureArtifact(url, artifact);
  };

  table.setOnDemandResolver(async (spec: string, fromUrl: string): Promise<void> => {
    await ensureArtifact(spec, await resolver.resolve(fromUrl, spec));
  });

  const materialize = async (spec: string): Promise<unknown> => {
    for (let round = 0; round <= MAX_DEPENDENCY_FILES; round += 1) {
      try {
        return table.require(spec);
      } catch (error) {
        if (!(error instanceof DshMissingDependencyError)) throw error;
        if (error.spec !== '') await table.lazyImport('', error.spec);
        else await fetchMissing(error.url);
      }
    }
    throw new Error(`DSH 产物 ${spec} 的相对依赖超过 ${String(MAX_DEPENDENCY_FILES)} 个文件`);
  };

  // 平台产物先全部登记（说明符 → 地址），再逐条取回各自的静态依赖闭包：
  // 已登记的说明符不再由解析器改写，平台字始终落在清单声明的真实产物上。
  const platform: Array<{ module: DshRuntimeModule; artifact: DshResolvedArtifact }> = [];
  for (const module of DSH_RUNTIME_MODULES) {
    const failures: string[] = [];
    let artifact: DshResolvedArtifact | null = null;
    for (const path of module.paths) {
      const url = joinDshUrl(home, path);
      try {
        artifact = { url, text: await fetchText(url) };
        break;
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (artifact === null) throw new Error(`DSH 产物 ${module.spec} 取回失败：${failures.join(' | ')}`);
    platform.push({ module, artifact });
  }

  const moduleSpecs: string[] = [];
  for (const { module, artifact } of platform) {
    await ensureArtifact(module.spec, artifact, module.format);
    moduleSpecs.push(module.spec);
  }

  for (const spec of moduleSpecs) await materialize(spec);

  const versionOf = async (artifact: DshRuntimeBundle): Promise<string> => {
    for (const candidate of artifact.packageFiles) {
      try {
        const parsed = JSON.parse(await fetchText(joinDshUrl(home, candidate))) as { version?: unknown };
        return typeof parsed.version === 'string' ? parsed.version : '';
      } catch {
        // 换下一个候选
      }
    }
    return '';
  };

  /** 取回一条 bundle：按候选顺序取首个可用产物，并记录实际命中的相对路径。 */
  const loadBundle = async (artifact: DshRuntimeBundle): Promise<DshClientBundle> => {
    const failures: string[] = [];
    for (const candidate of artifact.files) {
      try {
        const source = await fetchText(joinDshUrl(home, candidate));
        return { id: artifact.id, version: await versionOf(artifact), file: candidate, source };
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    throw new Error(`DSH 客户端插件 ${artifact.id} 取回失败：${failures.join(' | ')}`);
  };

  const bundles: DshClientBundle[] = [];
  for (const artifact of DSH_RUNTIME_BUNDLES) {
    if (artifact.optional === true) {
      try {
        bundles.push(await loadBundle(artifact));
      } catch {
        // 可选产物缺失时跳过：宿主面板自身提供回退
      }
      continue;
    }
    bundles.push(await loadBundle(artifact));
  }

  const react: DshReactFace = {
    React: table.require('react'),
    ReactJsxRuntime: table.require('react/jsx-runtime'),
    ReactDom: table.require('react-dom'),
    ReactDomClient: table.require('react-dom/client'),
  };
  activateReactFace(react);

  const first = bundles[0];
  return { home, version: first === undefined ? '' : first.version, table, react, bundles };
}
