/**
 * DSH 客户端插件宿主入口：运行期取回 DSH 检出里的真实产物 + 宿主面板，产出可挂载的 React 岛。
 */
import { DshClientHost } from './host';
import type { DshHostOptions, DshHostSnapshot } from './host';
import { createHostPanelPlugin, DSH_HOST_DICTIONARIES, DSH_HOST_PLUGIN_ID } from './probe';
import { createDshIsland } from './renderer';
import type { DshIsland, DshIslandSeams } from './renderer';
import { loadDshRuntime } from './runtime';
import type { DshRuntime } from './runtime';
import { normalizeDshHome, resolveDshHome } from './seeds';

export type { DshClientBundle } from './bundles';
export { DSH_RUNTIME_BUNDLES } from './bundles';
export type {
  DshClientContext, DshHostObservable, DshHostOptions, DshHostSnapshot, DshLocalPlugin, DshPluginStatus,
  DshSessionProjection, DshStoreInstance, DshThemeSnapshot,
} from './host';
export type { DshIsland, DshIslandSeams, DshReactRoot } from './renderer';
export type { DshRuntime, DshRuntimeOptions } from './runtime';
export type { LiveSlotNode, SlotKind, SlotRegisterOptions, SlotScope, SlotSpec, StoredEntry } from './slots';
export { DshClientHost } from './host';
export { DshClientModuleTable } from './modules';
export { loadDshRuntime } from './runtime';
export {
  DSH_HOME_HINT, DSH_HOME_WINDOW_KEY, DSH_UNCONFIGURED_MESSAGE, DSH_UNPROVIDED_PLATFORM_WORDS, resolveDshHome,
} from './seeds';
export { DshSlotCore, resolveSlotLabel, standardHookPropName } from './slots';
export { DSH_HOST_MAIN_KEY, DSH_HOST_PLUGIN_ID } from './probe';

/** 宿主侧插件版本号。 */
const DSH_HOST_PLUGIN_VERSION = '1.0.0';

/** 宿主句柄：Vue 侧只与它交互。 */
export interface DshPluginHostHandle {
  readonly host: DshClientHost;
  readonly island: DshIsland;
  /** 挂载 React 岛到容器。 */
  mount(container: HTMLElement): void;
  /** 卸载 React 岛（root.unmount()）并释放插件图。 */
  unmount(): void;
  /** 当前快照。 */
  snapshot(): DshHostSnapshot;
  /** 快照变更订阅。 */
  subscribe(listener: () => void): () => void;
  /** 写入真实会话投影（根标准源 sessions）。 */
  setSession(current: string | null, byId?: Record<string, { title?: string }>): void;
}

/** 宿主构建选项。 */
export interface DshPluginHostOptions extends DshHostOptions {
  seams?: DshIslandSeams;
}

/** 宿主装载选项：宿主选项 + 运行面解析输入。 */
export interface DshPluginHostLoadOptions extends DshPluginHostOptions {
  /** 覆盖 DSH 检出根（默认 window.__CS_DSH_HOME__ → VITE_DSH_HOME）。 */
  home?: string;
  /** 取回产物的实现（默认全局 fetch；测试可替换）。 */
  fetchImpl?: typeof fetch;
}

/** 一次宿主装载：空配置给诚实空态（不报错、不发请求），取回失败给真实错误。 */
export type DshPluginHostLoad =
  | { phase: 'unconfigured'; home: ''; error: null }
  | { phase: 'failed'; home: string; error: string }
  | { phase: 'ready'; home: string; error: null; handle: DshPluginHostHandle };

/**
 * 用已装载的运行面创建宿主并装载插件图。
 * @param runtime - loadDshRuntime 的结果。
 * @param options - 宿主选项与渲染岛注入坑位。
 * @returns 宿主句柄。
 */
export function createDshPluginHost(runtime: DshRuntime, options: DshPluginHostOptions = {}): DshPluginHostHandle {
  const host = new DshClientHost({
    table: runtime.table,
    home: runtime.home,
    version: runtime.version,
    reactVersion: String((runtime.react.React as { version?: string }).version ?? 'unknown'),
    ...(options.pickDirectory === undefined ? {} : { pickDirectory: options.pickDirectory }),
    ...(options.activeLocale === undefined ? {} : { activeLocale: options.activeLocale }),
  });
  host.registerDictionary('common', DSH_HOST_DICTIONARIES);
  for (const bundle of runtime.bundles) host.loadBundle(bundle);
  host.loadLocal(DSH_HOST_PLUGIN_ID, DSH_HOST_PLUGIN_VERSION, createHostPanelPlugin(host));
  const island = createDshIsland(host, options.seams);
  return {
    host,
    island,
    mount(container: HTMLElement): void { island.mount(container); },
    unmount(): void {
      island.unmount();
      host.dispose();
    },
    snapshot: (): DshHostSnapshot => host.snapshot(),
    subscribe: (listener: () => void): (() => void) => host.subscribe(listener),
    setSession: (current: string | null, byId?: Record<string, { title?: string }>): void => {
      host.setSession(current, byId ?? {});
    },
  };
}

/**
 * 解析配置并装载宿主：空配置返回空态；产物取回或解析失败返回真实错误。
 * @param options - 装载选项。
 * @returns 装载结果（含就绪时的宿主句柄）。
 */
export async function loadDshPluginHost(options: DshPluginHostLoadOptions = {}): Promise<DshPluginHostLoad> {
  const home = normalizeDshHome(options.home ?? resolveDshHome());
  if (home === '') return { phase: 'unconfigured', home: '', error: null };
  try {
    const runtime = await loadDshRuntime({
      home,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    });
    return { phase: 'ready', home, error: null, handle: createDshPluginHost(runtime, options) };
  } catch (error) {
    return { phase: 'failed', home, error: error instanceof Error ? error.message : String(error) };
  }
}
