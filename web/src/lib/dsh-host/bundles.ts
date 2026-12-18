/**
 * DSH 客户端插件产物：构建期只记检出内的相对路径，运行期由 runtime.ts 按检出根取回文本。
 */

/** 一条已取回的客户端插件产物（source 逐字取自检出）。 */
export interface DshClientBundle {
  id: string;
  version: string;
  file: string;
  source: string;
}

/** 一条客户端插件产物在资产根内的位置候选：源码检出布局与 node_modules 布局都支持。 */
export interface DshRuntimeBundle {
  id: string;
  /** 产物入口候选（模块表协议：window.__ModuleLoader__.load），按序取回首个可用者。 */
  files: readonly string[];
  /** 随包版本来源候选。 */
  packageFiles: readonly string[];
  /** 可选产物：取不到时跳过（如原生目录选择器，缺省由宿主面板提供回退）。 */
  optional?: boolean;
}

/** 装载的插件产物清单。 */
export const DSH_RUNTIME_BUNDLES: readonly DshRuntimeBundle[] = [
  {
    id: '@deepseek-ai/dsh-client-ui-layout',
    files: ['packages/client/ui-layout/lib/client.js', 'node_modules/@deepseek-ai/dsh-client-ui-layout/lib/client.js'],
    packageFiles: ['packages/client/ui-layout/package.json', 'node_modules/@deepseek-ai/dsh-client-ui-layout/package.json'],
  },
  {
    id: '@deepseek-ai/dsh-client-ui-directory-picker-native',
    files: ['packages/client/ui-directory-picker-native/lib/client.js', 'node_modules/@deepseek-ai/dsh-client-ui-directory-picker-native/lib/client.js'],
    packageFiles: ['packages/client/ui-directory-picker-native/package.json', 'node_modules/@deepseek-ai/dsh-client-ui-directory-picker-native/package.json'],
    optional: true,
  },
];
