// @vitest-environment happy-dom
/**
 * DSH 客户端插件宿主测试：运行期取回真实产物（fetch 打到检出根）、模块表协议、
 * ESM 产物转译、slot 登记表语义、空态与真实错误态、React 岛渲染与卸载、store 投影。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPinia, setActivePinia } from 'pinia';
import { mount } from '@vue/test-utils';

import {
  DSH_HOST_MAIN_KEY, DSH_RUNTIME_BUNDLES, DSH_UNCONFIGURED_MESSAGE, DSH_UNPROVIDED_PLATFORM_WORDS,
  createDshPluginHost, loadDshPluginHost, loadDshRuntime, resolveDshHome,
} from '../../lib/dsh-host';
import type {
  DshClientBundle, DshPluginHostHandle, DshPluginHostOptions, DshReactRoot, DshRuntime,
} from '../../lib/dsh-host';
import { transpileDshEsm } from '../../lib/dsh-host/esm';
import { DshClientHost } from '../../lib/dsh-host/host';
import { DshClientModuleTable, DshMissingDependencyError } from '../../lib/dsh-host/modules';
import { DshSlotCore } from '../../lib/dsh-host/slots';
import { useDshPlugins } from '../dsh-plugins';
import DshPluginHost from '../../components/DshPluginHost.vue';

const here = dirname(fileURLToPath(import.meta.url));
const DSH_ROOT = resolve(here, '../../../../../deepseek-harness');
const LAYOUT = '@deepseek-ai/dsh-client-ui-layout';
const PICKER = '@deepseek-ai/dsh-client-ui-directory-picker-native';

/** 检出内产物入口候选。 */
const bundleFiles = (id: string): readonly string[] => {
  const artifact = DSH_RUNTIME_BUNDLES.find(candidate => candidate.id === id);
  if (artifact === undefined) throw new Error('bundle ' + id + ' missing');
  return artifact.files;
};

/** 首个在检出内存在的产物入口：源码检出与 node_modules 布局都支持。 */
const bundleFile = (id: string): string => bundleFiles(id).find(file => existsSync(resolve(DSH_ROOT, file))) ?? bundleFiles(id)[0]!;

/** 本地检出是否可用：无检出的机器跳过真实产物测试。 */
const DSH_AVAILABLE = bundleFiles(LAYOUT).some(file => existsSync(resolve(DSH_ROOT, file)));

// 真实 DSH AppFrame 用 ResizeObserver 测量容器宽度；happy-dom 未实现。
if (!('ResizeObserver' in globalThis)) {
  (globalThis as unknown as Record<string, unknown>)['ResizeObserver'] = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
}

/** 造一个合成 bundle，用来制造真实的加载失败与 pending 场景。 */
const synthetic = (id: string, factoryBody: string): DshClientBundle => ({
  id,
  version: '0.0.0-synthetic',
  file: '(synthetic)',
  source: 'window.__ModuleLoader__.load({ id: ' + JSON.stringify(id) + ', factory: (require) => { ' + factoryBody + ' } });',
});

const statusOf = (host: DshClientHost, id: string) => {
  const status = host.snapshot().plugins.find(plugin => plugin.id === id);
  if (status === undefined) throw new Error('plugin ' + id + ' missing');
  return status;
};

const newHost = (): DshClientHost => {
  const host = new DshClientHost();
  host.registerDictionary('common', { zh: { 'brand.localBuild': 'CordiSwarm · DSH 插件宿主' } });
  return host;
};

const tick = (ms = 30): Promise<void> => new Promise(resolveTick => setTimeout(resolveTick, ms));

/** 等一个条件成立（装载是异步的，等真实状态而不是固定延时）。 */
const waitFor = async (predicate: () => boolean, ms = 5000): Promise<void> => {
  const started = Date.now();
  while (!predicate() && Date.now() - started < ms) await tick(10);
};

/** Response 替身（happy-dom 不提供网络）。 */
const fakeResponse = (status: number, statusText: string, body: string): Response => ({
  ok: status >= 200 && status < 300,
  status,
  statusText,
  text: async (): Promise<string> => body,
} as unknown as Response);

/** fetch 替身：<home>/<检出内相对路径> 打到本地检出（两种分隔符都认）；其它地址 404。 */
const serveCheckout = (home: string, calls: string[]): void => {
  const root = home.split('\\').join('/');
  vi.stubGlobal('fetch', async (input: unknown): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    const normalized = url.split('\\').join('/');
    if (!normalized.startsWith(root + '/')) return fakeResponse(404, 'Not Found', '');
    const file = resolve(DSH_ROOT, normalized.slice(root.length + 1));
    if (!existsSync(file)) return fakeResponse(404, 'Not Found', '');
    return fakeResponse(200, 'OK', readFileSync(file, 'utf8'));
  });
};

/** 全部 404 的 fetch 替身。 */
const notFoundFetch = (calls: string[]): void => {
  vi.stubGlobal('fetch', async (input: unknown): Promise<Response> => {
    calls.push(String(input));
    return fakeResponse(404, 'Not Found', '');
  });
};

/** 取回记录里是否出现过该检出内相对路径。 */
const fetched = (calls: string[], relative: string): boolean =>
  calls.some(call => call.split('\\').join('/').endsWith('/' + relative));

/** 走真实运行期路径装载一次检出产物。 */
const loadRealRuntime = async (calls: string[] = []): Promise<DshRuntime> => {
  serveCheckout(DSH_ROOT, calls);
  return await loadDshRuntime({ home: DSH_ROOT });
};

/** 走真实运行期路径装载一次宿主（就绪时返回句柄）。 */
const loadRealHost = async (options: DshPluginHostOptions = {}): Promise<DshPluginHostHandle> => {
  serveCheckout(DSH_ROOT, []);
  const loaded = await loadDshPluginHost({ home: DSH_ROOT, ...options });
  if (loaded.phase !== 'ready') throw new Error('DSH 宿主未就绪：' + loaded.phase + ' ' + (loaded.error ?? ''));
  return loaded.handle;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('运行期配置', () => {
  it('未配置检出路径时进入诚实空态，且零网络请求', async () => {
    const calls: string[] = [];
    notFoundFetch(calls);
    vi.stubEnv('VITE_DSH_HOME', '');
    delete (window as unknown as Record<string, unknown>)['__CS_DSH_HOME__'];
    expect(resolveDshHome()).toBe('');
    const loaded = await loadDshPluginHost();
    expect(loaded.phase).toBe('unconfigured');
    expect(loaded.home).toBe('');
    expect(loaded.error).toBeNull();
    expect(calls).toEqual([]);
    expect(DSH_UNCONFIGURED_MESSAGE).toContain('VITE_DSH_HOME');
    expect(DSH_UNCONFIGURED_MESSAGE).toContain('__CS_DSH_HOME__');
  });

  it('检出根优先取 window.__CS_DSH_HOME__，其次 VITE_DSH_HOME', () => {
    const homeWindow = window as unknown as Record<string, unknown>;
    vi.stubEnv('VITE_DSH_HOME', '/from-env');
    homeWindow['__CS_DSH_HOME__'] = '/from-window/';
    expect(resolveDshHome()).toBe('/from-window');
    delete homeWindow['__CS_DSH_HOME__'];
    expect(resolveDshHome()).toBe('/from-env');
    vi.stubEnv('VITE_DSH_HOME', '');
    expect(resolveDshHome()).toBe('');
  });

  it('配置存在但产物 404 时给出真实 HTTP 错误', async () => {
    const calls: string[] = [];
    notFoundFetch(calls);
    const loaded = await loadDshPluginHost({ home: '/missing-dsh' });
    expect(loaded.phase).toBe('failed');
    expect(loaded.home).toBe('/missing-dsh');
    expect(loaded.error).toMatch(/HTTP 404/);
    expect(loaded.error).toContain('/missing-dsh/packages/client/ui-primitives/node_modules/react/index.js');
    expect(calls.length).toBeGreaterThan(0);
  });
});

describe('DshPluginHost.vue 空态', () => {
  beforeEach(() => { setActivePinia(createPinia()); });

  it('未配置检出路径时显示空态与配置说明，不发任何请求', async () => {
    const calls: string[] = [];
    notFoundFetch(calls);
    vi.stubEnv('VITE_DSH_HOME', '');
    delete (window as unknown as Record<string, unknown>)['__CS_DSH_HOME__'];
    const wrapper = mount(DshPluginHost, { attachTo: document.body });
    await waitFor(() => useDshPlugins().phase === 'unconfigured');
    expect(wrapper.find('.dsh-plugin-host-empty').text()).toBe(DSH_UNCONFIGURED_MESSAGE);
    expect(wrapper.find('.dsh-plugin-host-hint').text()).toContain('VITE_DSH_HOME');
    expect(wrapper.find('.dsh-plugin-host-island').element.innerHTML).toBe('');
    expect(calls).toEqual([]);
    wrapper.unmount();
  });
});

describe('模块表协议', () => {
  it('未登记说明符抛真实缺失错误', () => {
    const table = new DshClientModuleTable({});
    expect(() => table.require('@deepseek-ai/dsh-client-ui-primitives')).toThrow(
      /cannot resolve client module "@deepseek-ai\/dsh-client-ui-primitives"/,
    );
  });

  it('重复登记同一 id 抛错', () => {
    const table = new DshClientModuleTable({});
    table.load({ id: 'probe', factory: () => ({}) });
    expect(() => table.load({ id: 'probe', factory: () => ({}) })).toThrow(/already registered/);
  });

  it('相对 require 落回 URL，未取回的相对文件抛缺失依赖', () => {
    const table = new DshClientModuleTable({}, (fromUrl, specifier) => fromUrl.slice(0, fromUrl.lastIndexOf('/')) + specifier.slice(1));
    table.loadSource({ id: 'probe-dep', url: 'probe/dep-probe.js', source: 'module.exports = require("./value.js");' });
    expect(() => table.require('probe-dep')).toThrow(DshMissingDependencyError);
    table.loadSource({ id: 'probe/value.js', url: 'probe/value.js', source: 'module.exports = { marker: "dep" };' });
    expect(table.require('probe-dep')).toEqual({ marker: 'dep' });
    expect(table.require('probe-dep')).toEqual({ marker: 'dep' });
  });
});

describe('ESM 产物转译', () => {
  it('静态具名 import/export 转成 CommonJS 并可用', () => {
    const table = new DshClientModuleTable({ dep: { value: 42 } });
    const source = transpileDshEsm('import { value } from "dep";\nexport { value };\n', 'probe.js');
    table.loadSource({ id: 'esm-probe', url: 'esm-probe.js', source });
    expect(table.require('esm-probe')).toEqual({ value: 42 });
  });

  it('不支持的 ESM 语法抛真实错误', () => {
    expect(() => transpileDshEsm('export default function () {}\n', 'probe.js')).toThrow(/不支持的匿名默认导出/);
  });

  it('数组/对象字面量声明可转译', () => {
    const arr = transpileDshEsm('export const list = [\n  "a",\n  "b"\n]\n', 'probe.js');
    expect(arr).toContain('exports.list = list');
    const obj = transpileDshEsm('export const o = { a: 1, b: 2 }\n', 'probe.js');
    expect(obj).toContain('exports.o = o');
  });

  it('export class / export function 在定义结束后写入 exports', () => {
    const source = [
      'export class Info { constructor(n) { this.n = n; } }',
      'Info.prototype.tag = "x";',
      'export function normalize(v) { return v.toLowerCase(); }',
    ].join('\n');
    const out = transpileDshEsm(source, 'probe.js');
    expect(out).toContain('class Info');
    expect(out).toContain('function normalize');
    expect(out).not.toMatch(/export\s+class/);
    expect(out).not.toMatch(/export\s+function/);
    // exports 赋值必须出现在类体与原型补充之后
    expect(out.indexOf('Info.prototype.tag')).toBeLessThan(out.indexOf('exports.Info = Info;'));
    expect(out).toContain('exports.normalize = normalize;');
    const table = new DshClientModuleTable({});
    table.loadSource({ id: 'probe-export-class', url: 'probe-export-class.js', source: out });
    const mod = table.require('probe-export-class') as {
      Info: new (n: string) => { n: string };
      normalize: (v: string) => string;
    };
    expect(new mod.Info('a').n).toBe('a');
    expect(mod.normalize('AB')).toBe('ab');
  });

  it('ASI 续接判断跳过注释，不把 /** 当成除号', () => {
    const source = [
      'export const handle = zwitch("type", {',
      '  invalid,',
      '})',
      '',
      '/**',
      ' * comment',
      ' */',
      'function invalid(node) {',
      '  throw new Error(node)',
      '}',
    ].join('\n');
    const out = transpileDshEsm(source, 'probe.js');
    expect(out).toContain('const handle = zwitch');
    expect(out.indexOf('exports.handle = handle;')).toBeLessThan(out.indexOf('function invalid'));
    expect(() => new Function('module', 'exports', 'require', 'process', '__lazyImport', out)).not.toThrow();
  });
});

describe('slot 登记表', () => {
  it('未声明的 slot 拒绝登记', () => {
    const core = new DshSlotCore();
    expect(() => core.register({ name: 'sidebar' }, () => null)).toThrow(/is not declared/);
  });

  it('注销后条目与它声明的子 slot 一起塌陷', () => {
    const core = new DshSlotCore();
    const disposeRoot = core.register({ name: 'root', children: { sidebar: { kind: 'single', scope: 'root' } } }, () => null);
    expect(core.specDynamic('sidebar')?.kind).toBe('single');
    const disposeChild = core.register({ name: 'sidebar' }, () => null);
    expect(core.entriesOfSlot('sidebar')).toHaveLength(1);
    disposeChild();
    expect(core.entriesOfSlot('sidebar')).toHaveLength(0);
    expect(core.entriesOfSlot('root')).toHaveLength(1);
    disposeRoot();
    expect(core.specDynamic('sidebar')).toBeUndefined();
    expect(core.entriesOfSlot('root')).toHaveLength(0);
    disposeChild();
  });

  it('同格同优先级二次登记抛错，异优先级遮蔽并只渲染最低者', () => {
    const core = new DshSlotCore();
    core.register({ name: 'root', registrant: 'first' }, () => null);
    expect(() => core.register({ name: 'root', registrant: 'second' }, () => null))
      .toThrow(/already has a registration at priority 0 \(registered by first\)/);
    core.register({ name: 'root', priority: 1, registrant: 'third' }, () => null);
    const winners = core.entriesOfSlot('root');
    expect(winners).toHaveLength(1);
    expect(winners[0]?.registrant).toBe('first');
  });

  it('keyed/list/chain 的形状校验', () => {
    const core = new DshSlotCore();
    core.register({
      name: 'root',
      children: {
        'main': { kind: 'keyed', scope: 'root' },
        'tabs': { kind: 'list', scope: 'root' },
        'composer': { kind: 'chain', scope: 'root' },
      },
    }, () => null);
    expect(() => core.register({ name: 'main' }, () => null)).toThrow(/requires options.key/);
    expect(() => core.register({ name: 'tabs' }, () => null)).toThrow(/requires options.id/);
    expect(() => core.register({ name: 'composer' }, () => null)).toThrow(/requires options.select/);
  });

  it('崩溃登记退位，登记本身仍在台账上', () => {
    const core = new DshSlotCore();
    core.register({ name: 'root' }, () => null);
    const entry = core.entries('root')[0]!;
    expect(core.abdicate(entry)).toBe(true);
    expect(core.entriesOfSlot('root')).toHaveLength(0);
    expect(core.entries('root')).toHaveLength(1);
    expect(core.abdicate(entry)).toBe(false);
  });
});

describe.skipIf(!DSH_AVAILABLE)('真实产物装载', () => {
  it('ui-primitives 与 ui-dockkit 真实产物连同依赖按需取回', async () => {
    const calls: string[] = [];
    const runtime = await loadRealRuntime(calls);
    const primitives = runtime.table.require('@deepseek-ai/dsh-client-ui-primitives') as Record<string, unknown>;
    expect(typeof primitives['FishLogo']).toBe('function');
    expect(typeof primitives['Tooltip']).toBe('function');
    const dockkit = runtime.table.require('@deepseek-ai/dsh-client-ui-dockkit') as Record<string, unknown>;
    expect(Object.keys(dockkit).length).toBeGreaterThan(0);
    expect(fetched(calls, 'packages/client/ui-primitives/node_modules/clsx/dist/clsx.mjs')).toBe(true);
    expect(fetched(calls, 'packages/client/ui-primitives/lib/StateDot.module.css')).toBe(true);
  });

  it('执行真实 bundle 只登记 factory，require 才物化并解析平台字', () => {
    const table = new DshClientModuleTable({ react: { marker: 'seed-react' } });
    table.evaluate(readFileSync(resolve(DSH_ROOT, bundleFile(PICKER)), 'utf8'));
    expect(table.ids()).toContain(PICKER);
    expect(table.canResolve(PICKER)).toBe(true);
    expect(table.require('react')).toEqual({ marker: 'seed-react' });
    const mod = table.require(PICKER) as { inject: string[]; apply: unknown };
    expect(mod.inject).toEqual(['slots', 'uiWorkspace']);
    expect(typeof mod.apply).toBe('function');
    expect(table.require(PICKER)).toBe(mod);
    expect(DSH_UNPROVIDED_PLATFORM_WORDS).not.toContain('@deepseek-ai/dsh-client-ui-primitives');
    expect(DSH_UNPROVIDED_PLATFORM_WORDS).not.toContain('@deepseek-ai/cordis');
  });

  it('模块表解析 @deepseek-ai/cordis 的 Service，插件可 extends', async () => {
    const runtime = await loadRealRuntime();
    const cordis = runtime.table.require('@deepseek-ai/cordis') as {
      Service: new (ctx: unknown, name: string) => { name: string; ctx: unknown };
      Context?: unknown;
      symbols?: Record<string, symbol>;
    };
    expect(typeof cordis.Service).toBe('function');
    expect(typeof cordis.Context).toBe('function');
    expect(typeof cordis.symbols?.['check']).toBe('symbol');
    class ProbeService extends cordis.Service {
      static provide = 'probeService';
    }
    const ctx = { reflect: { provide: (): (() => void) => () => undefined } };
    const instance = new ProbeService(ctx as never, 'probeService');
    expect(instance.name).toBe('probeService');
    expect(instance.ctx).toBe(ctx);
  });

  it('按检出根取回真实产物：逐字一致、平台产物已物化、模块注册表非空', async () => {
    const calls: string[] = [];
    const runtime = await loadRealRuntime(calls);
    expect(runtime.home).toBe(DSH_ROOT);
    expect(runtime.bundles.length).toBe(DSH_RUNTIME_BUNDLES.length);
    for (const bundle of runtime.bundles) {
      expect(bundle.source).toBe(readFileSync(resolve(DSH_ROOT, bundle.file), 'utf8'));
      expect(bundle.source).toContain('window.__ModuleLoader__.load(');
      expect(bundle.version).toMatch(/^\d+\.\d+\.\d+/);
    }
    expect(runtime.version).toMatch(/^\d+\.\d+\.\d+/);
    const react = runtime.table.require('react') as { version?: string };
    expect(react.version).toBe('18.3.1');
    const store = runtime.table.require('@deepseek-ai/dsh-client-store') as { defineStore?: unknown; shallowEqual?: unknown };
    expect(typeof store.defineStore).toBe('function');
    expect(typeof store.shallowEqual).toBe('function');
    expect(fetched(calls, 'packages/client/ui-primitives/node_modules/react-dom/cjs/react-dom.production.min.js')).toBe(true);
    expect(fetched(calls, 'packages/client/store/node_modules/immer/dist/cjs/index.js')).toBe(true);
    expect(fetched(calls, 'packages/client/ui-layout/lib/client.js')).toBe(true);
    const handle = createDshPluginHost(runtime);
    expect(handle.host.table.ids()).toEqual([LAYOUT, PICKER]);
    handle.unmount();
  });
});

describe.skipIf(!DSH_AVAILABLE)('宿主装载真实插件', () => {
  it('ui-layout 占据 root 并声明四个子 slot', async () => {
    const handle = await loadRealHost();
    expect(statusOf(handle.host, LAYOUT).state).toBe('active');
    const root = handle.host.core.snapshot('root');
    expect(root[0]?.occupants[0]?.registrant).toBe(LAYOUT);
    expect(root[0]?.children.map(child => child.name))
      .toEqual(expect.arrayContaining(['sidebar', 'main', 'rightbar', 'shell.overlay']));
    expect(handle.host.core.specDynamic('sidebar')?.scope).toBe('root');
    handle.unmount();
  });

  it('宿主未提供的平台字导致真实失败态', async () => {
    const handle = await loadRealHost();
    handle.host.loadBundle(synthetic('probe-needs-unprovided',
      'require("@deepseek-ai/dsh-client-not-a-real-module"); return { inject: [], apply() {} };'));
    const status = statusOf(handle.host, 'probe-needs-unprovided');
    expect(status.state).toBe('failed');
    expect(status.error).toMatch(/@deepseek-ai\/dsh-client-not-a-real-module/);
    expect(handle.snapshot().error).toBe(status.error);
    handle.unmount();
  });

  it('apply 抛错进入真实失败态', async () => {
    const handle = await loadRealHost();
    handle.host.loadBundle(synthetic('probe-throws', 'return { inject: [], apply() { throw new Error("boom from apply"); } };'));
    const status = statusOf(handle.host, 'probe-throws');
    expect(status.state).toBe('failed');
    expect(status.error).toBe('boom from apply');
    handle.unmount();
  });

  it('服务缺失时 pending，服务到达后自动激活', async () => {
    const handle = await loadRealHost();
    handle.host.loadBundle(synthetic('probe-pending', 'return { inject: ["remote.settings"], apply() {} };'));
    let status = statusOf(handle.host, 'probe-pending');
    expect(status.state).toBe('pending');
    expect(status.error).toBe('pending (waiting for service: remote.settings)');
    handle.host.provide('remote.settings', {});
    status = statusOf(handle.host, 'probe-pending');
    expect(status.state).toBe('active');
    expect(status.error).toBeNull();
    handle.unmount();
  });

  it('effect 在插件卸载时反向释放', async () => {
    const handle = await loadRealHost();
    const order: string[] = [];
    const exports = {
      inject: ['slots'],
      apply(ctx: { effect: (callback: () => unknown) => void }) {
        ctx.effect(() => () => { order.push('first'); });
        ctx.effect(() => () => { order.push('second'); });
      },
    };
    handle.host.loadLocal('probe-effects', '1.0.0', exports as never);
    handle.host.dispose();
    expect(order).toEqual(['second', 'first']);
  });
});

describe.skipIf(!DSH_AVAILABLE)('React 岛渲染', () => {
  it('真实插件渲染进容器，点选工作目录由真实插件 effect 驱动，卸载调用 root.unmount()', async () => {
    let unmounts = 0;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const runtime = await loadRealRuntime();
    const client = runtime.react.ReactDomClient as { createRoot: (element: HTMLElement) => DshReactRoot };
    const handle = createDshPluginHost(runtime, {
      pickDirectory: () => Promise.resolve(null),
      seams: {
        createRoot: (element: HTMLElement): DshReactRoot => {
          const real = client.createRoot(element);
          return {
            render: (node: unknown): void => { real.render(node); },
            unmount: (): void => { unmounts += 1; real.unmount(); },
          };
        },
      },
    });
    handle.mount(container);

    const snapshot = handle.snapshot();
    expect(statusOf(handle.host, LAYOUT).state).toBe('active');
    expect(statusOf(handle.host, PICKER).state).toBe('active');
    expect(container.innerHTML).toContain('DSH 插件宿主');
    expect(container.innerHTML).toContain(LAYOUT);

    // 真实插件的组件已注册进宿主面板声明的子 slot。
    const flow = handle.host.core.entriesOfSlot('sidebar.workspaces.directoryFlow');
    expect(flow.map(entry => entry.registrant)).toEqual([PICKER]);

    const button = container.querySelector('[data-dsh-directory-flow] button');
    expect(button).not.toBeNull();
    button?.dispatchEvent(new Event('click', { bubbles: true }));
    await tick(60);
    expect(handle.snapshot().directoryPicks).toBe(1);
    expect(handle.snapshot().directoryOutcome).toBe('cancelled');
    expect(container.innerHTML).toContain('cancelled');

    handle.unmount();
    expect(unmounts).toBe(1);
    expect(handle.island.unmounted).toBe(true);
    expect(container.innerHTML).toBe('');
    expect(container.childNodes).toHaveLength(0);
    document.body.removeChild(container);
    expect(snapshot.plugins.length).toBeGreaterThanOrEqual(2);
  });

  it('渲染崩溃走真实错误态：登记退位、遮蔽者接替、插件转 failed', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const runtime = await loadRealRuntime();
    const handle = createDshPluginHost(runtime);
    handle.host.loadLocal('probe-crash', '1.0.0', {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.register({
          name: 'main',
          key: DSH_HOST_MAIN_KEY,
          priority: -1,
          inject: () => ({ hooks: { dshHost: handle.host.snapshotSource } }),
        }, () => { throw new Error('render exploded'); });
      },
    });
    handle.mount(container);
    await tick(60);
    const failed = statusOf(handle.host, 'probe-crash');
    expect(failed.state).toBe('failed');
    expect(failed.error).toContain('render exploded');
    expect(handle.snapshot().error).toContain('render exploded');
    // 崩溃登记退位后，同格的下一个存活者（宿主面板）接替渲染。
    expect(container.querySelector('[data-slot-error]')).toBeNull();
    expect(container.innerHTML).toContain('DSH 插件宿主');
    handle.unmount();
    document.body.removeChild(container);
  });
});

describe('store 装载阶段', () => {
  beforeEach(() => { setActivePinia(createPinia()); });

  it('未配置的装载结果写入空态，且不进入运行态', () => {
    const store = useDshPlugins();
    store.startLoad();
    expect(store.phase).toBe('loading');
    store.settle('unconfigured', '', '');
    expect(store.phase).toBe('unconfigured');
    expect(store.home).toBe('');
    expect(store.error).toBe('');
    expect(store.running).toBe(false);
    store.settle('failed', '/missing-dsh', 'HTTP 404 Not Found · /missing-dsh/x.js');
    expect(store.phase).toBe('failed');
    expect(store.error).toContain('HTTP 404');
  });
});

describe.skipIf(!DSH_AVAILABLE)('store 投影', () => {
  beforeEach(() => { setActivePinia(createPinia()); });

  it('apply/clear 反映真实宿主状态', async () => {
    const store = useDshPlugins();
    expect(store.running).toBe(false);
    expect(store.phase).toBe('idle');
    expect(store.plugins).toEqual([]);
    const handle = await loadRealHost();
    store.apply(handle.host.snapshot());
    expect(store.running).toBe(true);
    expect(store.plugins.map(plugin => plugin.id)).toContain(LAYOUT);
    expect(store.failures).toEqual([]);
    expect(store.error).toBe('');
    store.clear();
    expect(store.running).toBe(false);
    expect(store.phase).toBe('idle');
    expect(store.slots).toEqual([]);
    handle.unmount();
  });

  it('失败插件进入 failures 并带上真实错误', async () => {
    const store = useDshPlugins();
    const handle = await loadRealHost();
    handle.host.loadBundle(synthetic('probe-store-fail', 'return { inject: [], apply() { throw new Error("store probe failure"); } };'));
    store.apply(handle.host.snapshot());
    expect(store.failures.map(plugin => plugin.id)).toEqual(['probe-store-fail']);
    expect(store.failures[0]?.error).toBe('store probe failure');
    expect(store.error).toBe('store probe failure');
    handle.unmount();
  });
});

describe.skipIf(!DSH_AVAILABLE)('DshPluginHost.vue', () => {
  beforeEach(() => { setActivePinia(createPinia()); });

  it('配置存在时挂载渲染 React 岛，卸载清空容器并复位 store', async () => {
    const homeWindow = window as unknown as Record<string, unknown>;
    homeWindow['__CS_DSH_HOME__'] = DSH_ROOT;
    serveCheckout(DSH_ROOT, []);
    const wrapper = mount(DshPluginHost, { attachTo: document.body });
    const store = useDshPlugins();
    await waitFor(() => store.running);
    const island = wrapper.find('.dsh-plugin-host-island');
    expect(island.exists()).toBe(true);
    expect(island.element.innerHTML).toContain('DSH 插件宿主');
    expect(store.phase).toBe('ready');
    expect(store.home).toBe(DSH_ROOT);
    expect(store.plugins.map(plugin => plugin.id)).toContain(LAYOUT);

    wrapper.unmount();
    await tick(10);
    expect(island.element.innerHTML).toBe('');
    expect(store.running).toBe(false);
    delete homeWindow['__CS_DSH_HOME__'];
  });
});
