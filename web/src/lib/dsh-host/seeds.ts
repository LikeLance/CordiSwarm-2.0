/**
 * DSH 运行面描述：检出根解析、运行期产物清单与 React 面席位。
 *
 * 这里只有路径、URL 与文案，构建期不引用 DSH 检出里的任何文件；产物由 runtime.ts
 * 在运行时 fetch 取回，再注入 DshClientModuleTable。
 */

/** DSH 检出根的窗口覆盖键。 */
export const DSH_HOME_WINDOW_KEY = '__CS_DSH_HOME__';

/** 未配置检出路径时的面板文案。 */
export const DSH_UNCONFIGURED_MESSAGE = '未配置 DSH 检出路径（VITE_DSH_HOME / window.__CS_DSH_HOME__）';

/** 未配置检出路径时的配置说明。 */
export const DSH_HOME_HINT = '在 web/.env.local 写入 VITE_DSH_HOME=<DSH 检出根>，或设置 window.__CS_DSH_HOME__=<同一路径/托管前缀>，重新构建后生效。';

declare global {
  interface Window {
    /** 运行时指定的 DSH 检出根（优先级高于构建期环境变量）。 */
    __CS_DSH_HOME__?: string;
  }
}

/** 归一化检出根：去空白与尾部斜杠；非字符串给空串。 */
export function normalizeDshHome(home: unknown): string {
  return typeof home === 'string' ? home.trim().replace(/[/\\]+$/, '') : '';
}

/**
 * 解析配置的 DSH 检出根：window.__CS_DSH_HOME__ → import.meta.env.VITE_DSH_HOME → 空。
 * @returns 去尾斜杠的根；未配置时为空串。
 */
export function resolveDshHome(): string {
  const fromWindow = typeof window === 'undefined' ? undefined : window.__CS_DSH_HOME__;
  const fromBuild = import.meta.env.VITE_DSH_HOME as string | undefined;
  return normalizeDshHome(fromWindow) || normalizeDshHome(fromBuild);
}

/** 检出根 + 检出内相对路径 → 取回 URL。 */
export function joinDshUrl(home: string, relative: string): string {
  const base = normalizeDshHome(home);
  const path = relative.replace(/^[/\\]+/, '');
  return base === '' ? path : `${base}/${path}`;
}

/** 产物内相对说明符 → 绝对 URL/路径。 */
export function resolveDshSpecifier(fromUrl: string, specifier: string): string {
  if (/^[a-zA-Z][\w+.-]*:\/\//.test(fromUrl)) return new URL(specifier, fromUrl).href;
  const cut = Math.max(fromUrl.lastIndexOf('/'), fromUrl.lastIndexOf('\\'));
  const directory = cut >= 0 ? fromUrl.slice(0, cut) : fromUrl;
  const separator = fromUrl.includes('\\') ? '\\' : '/';
  const segments = directory.split(/[/\\]/);
  for (const part of specifier.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') segments.pop();
    else segments.push(part);
  }
  return segments.join(separator);
}

/** 运行期平台模块：一个说明符对应检出内的候选路径（按序取回，首个可用者胜出）。 */
export interface DshRuntimeModule {
  spec: string;
  format: 'cjs' | 'esm';
  paths: readonly string[];
}

/** 平台模块清单：React/react-dom/scheduler 与 DSH 客户端的快照 store、slot 契约库。 */
export const DSH_RUNTIME_MODULES: readonly DshRuntimeModule[] = [
  {
    spec: 'react',
    format: 'cjs',
    paths: [
      'packages/client/ui-primitives/node_modules/react/index.js',
      'node_modules/react/index.js',
      'node_modules/.pnpm/node_modules/react/index.js',
    ],
  },
  {
    spec: 'react/jsx-runtime',
    format: 'cjs',
    paths: [
      'packages/client/ui-primitives/node_modules/react/jsx-runtime.js',
      'node_modules/react/jsx-runtime.js',
      'node_modules/.pnpm/node_modules/react/jsx-runtime.js',
    ],
  },
  {
    spec: 'scheduler',
    format: 'cjs',
    paths: [
      'packages/client/ui-primitives/node_modules/scheduler/index.js',
      'node_modules/scheduler/index.js',
      'node_modules/.pnpm/node_modules/scheduler/index.js',
    ],
  },
  {
    spec: 'react-dom',
    format: 'cjs',
    paths: [
      'packages/client/ui-primitives/node_modules/react-dom/index.js',
      'node_modules/react-dom/index.js',
      'node_modules/.pnpm/node_modules/react-dom/index.js',
    ],
  },
  {
    spec: 'react-dom/client',
    format: 'cjs',
    paths: [
      'packages/client/ui-primitives/node_modules/react-dom/client.js',
      'node_modules/react-dom/client.js',
      'node_modules/.pnpm/node_modules/react-dom/client.js',
    ],
  },
  {
    spec: 'zustand/vanilla',
    format: 'cjs',
    paths: [
      'packages/client/store/node_modules/zustand/vanilla.js',
      'node_modules/zustand/vanilla.js',
      'node_modules/.pnpm/node_modules/zustand/vanilla.js',
    ],
  },
  {
    spec: 'zustand/middleware',
    format: 'cjs',
    paths: [
      'packages/client/store/node_modules/zustand/middleware.js',
      'node_modules/zustand/middleware.js',
      'node_modules/.pnpm/node_modules/zustand/middleware.js',
    ],
  },
  {
    spec: 'zustand/shallow',
    format: 'cjs',
    paths: [
      'packages/client/store/node_modules/zustand/shallow.js',
      'node_modules/zustand/shallow.js',
      'node_modules/.pnpm/node_modules/zustand/shallow.js',
    ],
  },
  {
    spec: 'immer',
    format: 'cjs',
    paths: [
      'packages/client/store/node_modules/immer/dist/cjs/index.js',
      'node_modules/immer/dist/cjs/index.js',
      'node_modules/.pnpm/node_modules/immer/dist/cjs/index.js',
    ],
  },
  {
    spec: '@deepseek-ai/dsh-client-store',
    format: 'esm',
    paths: [
      'packages/client/store/lib/index.js',
      'node_modules/@deepseek-ai/dsh-client-store/lib/index.js',
    ],
  },
  {
    spec: '@deepseek-ai/dsh-client-ui-slots',
    format: 'esm',
    paths: [
      'packages/client/ui-slots/lib/index.js',
      'node_modules/@deepseek-ai/dsh-client-ui-slots/lib/index.js',
    ],
  },
  {
    spec: '@deepseek-ai/dsh-client-ui-primitives',
    format: 'esm',
    paths: [
      'packages/client/ui-primitives/lib/index.js',
      'node_modules/@deepseek-ai/dsh-client-ui-primitives/lib/index.js',
    ],
  },
  {
    spec: '@deepseek-ai/dsh-client-ui-dockkit',
    format: 'esm',
    paths: [
      'packages/client/ui-dockkit/lib/index.js',
      'node_modules/@deepseek-ai/dsh-client-ui-dockkit/lib/index.js',
    ],
  },
  {
    spec: '@deepseek-ai/cosmokit',
    format: 'esm',
    paths: [
      'vendor/cosmokit/lib/index.js',
      'node_modules/@deepseek-ai/cosmokit/lib/index.js',
    ],
  },
  {
    spec: '@deepseek-ai/cordis',
    format: 'esm',
    paths: [
      'vendor/cordis/lib/index.js',
      'node_modules/@deepseek-ai/cordis/lib/index.js',
    ],
  },
];

/**
 * 运行期依赖清单：说明符（或包名）→ 检出内候选包目录。
 *
 * 只登记清单，不打包进产物；裸包名按 node 解析序探测失败后按序落到这里，
 * 由模块表在首次 require 时按需续取。
 */
export const DSH_OPTIONAL_PACKAGE_DIRS: Readonly<Record<string, readonly string[]>> = {
  '@deepseek-ai/cordis': [
    'vendor/cordis',
    'node_modules/@deepseek-ai/cordis',
  ],
  '@deepseek-ai/cosmokit': [
    'vendor/cosmokit',
    'node_modules/@deepseek-ai/cosmokit',
  ],
  '@deepseek-ai/dsh-client-ui-primitives': [
    'packages/client/ui-primitives',
    'node_modules/@deepseek-ai/dsh-client-ui-primitives',
  ],
  '@deepseek-ai/dsh-client-ui-dockkit': [
    'packages/client/ui-dockkit',
    'node_modules/@deepseek-ai/dsh-client-ui-dockkit',
  ],
  clsx: [
    'packages/client/ui-primitives/node_modules/clsx',
    'packages/client/ui-dockkit/node_modules/clsx',
    'node_modules/.pnpm/node_modules/clsx',
  ],
  classnames: [
    'packages/client/ui-primitives/node_modules/classnames',
    'node_modules/.pnpm/node_modules/classnames',
  ],
  'lucide-react': [
    'packages/client/ui-primitives/node_modules/lucide-react',
    'node_modules/.pnpm/node_modules/lucide-react',
  ],
  katex: [
    'packages/client/ui-primitives/node_modules/katex',
    'node_modules/.pnpm/node_modules/katex',
  ],
  anser: [
    'packages/client/ui-primitives/node_modules/anser',
    'node_modules/.pnpm/node_modules/anser',
  ],
  shiki: [
    'packages/client/ui-primitives/node_modules/shiki',
    'node_modules/.pnpm/node_modules/shiki',
  ],
  '@shikijs/langs': [
    'packages/client/ui-primitives/node_modules/@shikijs/langs',
    'node_modules/.pnpm/node_modules/@shikijs/langs',
  ],
  'mdast-util-from-markdown': [
    'packages/client/ui-primitives/node_modules/mdast-util-from-markdown',
    'node_modules/.pnpm/node_modules/mdast-util-from-markdown',
  ],
  'mdast-util-gfm': [
    'packages/client/ui-primitives/node_modules/mdast-util-gfm',
    'node_modules/.pnpm/node_modules/mdast-util-gfm',
  ],
  'mdast-util-math': [
    'packages/client/ui-primitives/node_modules/mdast-util-math',
    'node_modules/.pnpm/node_modules/mdast-util-math',
  ],
  'micromark-core-commonmark': [
    'packages/client/ui-primitives/node_modules/micromark-core-commonmark',
    'node_modules/.pnpm/node_modules/micromark-core-commonmark',
  ],
  'micromark-extension-gfm': [
    'packages/client/ui-primitives/node_modules/micromark-extension-gfm',
    'node_modules/.pnpm/node_modules/micromark-extension-gfm',
  ],
  'micromark-extension-math': [
    'packages/client/ui-primitives/node_modules/micromark-extension-math',
    'node_modules/.pnpm/node_modules/micromark-extension-math',
  ],
  'micromark-factory-space': [
    'packages/client/ui-primitives/node_modules/micromark-factory-space',
    'node_modules/.pnpm/node_modules/micromark-factory-space',
  ],
  'micromark-util-character': [
    'packages/client/ui-primitives/node_modules/micromark-util-character',
    'node_modules/.pnpm/node_modules/micromark-util-character',
  ],
  'micromark-util-classify-character': [
    'packages/client/ui-primitives/node_modules/micromark-util-classify-character',
    'node_modules/.pnpm/node_modules/micromark-util-classify-character',
  ],
  'micromark-util-sanitize-uri': [
    'packages/client/ui-primitives/node_modules/micromark-util-sanitize-uri',
    'node_modules/.pnpm/node_modules/micromark-util-sanitize-uri',
  ],
  'micromark-util-symbol': [
    'packages/client/ui-primitives/node_modules/micromark-util-symbol',
    'node_modules/.pnpm/node_modules/micromark-util-symbol',
  ],
};

/** DSH 平台模块表里宿主未覆盖的字。 */
export const DSH_UNPROVIDED_PLATFORM_WORDS: readonly string[] = [];

/** React 面：renderer/probe 经 reactRuntime() 延迟取用，构建期不引用 React 包。 */
export interface DshReactFace {
  React: unknown;
  ReactJsxRuntime: unknown;
  ReactDom: unknown;
  ReactDomClient: unknown;
}

let activeReact: DshReactFace | null = null;

/**
 * 装填 React 面（每次运行期装载调用）。
 * @param face - 从检出取回的 React 导出。
 */
export function activateReactFace(face: DshReactFace): void {
  activeReact = face;
}

/** 当前 React 面；尚未装载时抛真实错误。 */
export function reactRuntime(): DshReactFace {
  if (activeReact === null) throw new Error('DSH React 运行时尚未装载（先调用 loadDshRuntime）');
  return activeReact;
}
