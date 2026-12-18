/** dsh-compat 对外数据契约。 */

/** 一次 DSH API 使用记录：api 为宿主路径，ref 为 DSH 出处 file:line。 */
export interface DshApiUse {
  api: string;
  ref: string;
}

/** 插件通过被 shim 的宿主 API 注册的一项贡献。 */
export interface DshContribution {
  /** 贡献所属插件名。 */
  plugin: string;
  /** 承接贡献的 DSH API，如 "tools.register"。 */
  kind: string;
  /** 贡献键：扩展字段名 / 工具名 / 命令名 / provider 名。 */
  key: string;
  /** DSH API 出处 file:line。 */
  ref: string;
  /** 注册时传入的定义对象（原样引用）。 */
  value: unknown;
}

/** 加载过程中的非致命问题。 */
export interface DshIssue {
  code: string;
  message: string;
  api?: string;
}

/** 已加载插件的可见摘要。 */
export interface DshPluginSummary {
  /** Cordis 插件元数据名（DSH 各包 src/index.ts 的 export const name）。 */
  name: string;
  /** 包清单 name。 */
  package: string;
  /** 包清单 version。 */
  version: string;
  /** Cordis 三形态（vendor/cordis/src/registry.ts:92-133）。 */
  form: "function" | "constructor" | "object";
  packageDir: string;
  entry: string;
  /** 插件声明的 inject 服务。 */
  injected: string[];
  /** 实际触达的 DSH API 与出处。 */
  api: DshApiUse[];
  contributions: DshContribution[];
  /** 当前仍挂在该插件上的事件监听器数量。 */
  listeners: number;
}

/** load() 的返回值。 */
export interface DshLoadResult {
  plugin: DshPluginSummary;
  ok: boolean;
  issues: DshIssue[];
}

/** 监听器统计。 */
export interface DshListenerReport {
  total: number;
  byPlugin: Array<{ plugin: string; total: number; events: string[] }>;
}

/** 贡献 / 副作用 / 监听器 / API 使用的统一记录器。 */
export interface DshRecorder {
  /** 登记一次 DSH API 触达。 */
  api(api: string, ref: string): void;
  /** 登记一项贡献，返回注销函数（unload 时也会调用 release）。 */
  contribute(kind: string, key: string, ref: string, value: unknown, release?: () => void): () => void;
  /** 登记一个可逆副作用，返回注销函数。 */
  track(label: string, dispose: () => unknown): () => void;
  /** 登记一个事件监听器，返回注销函数（注销后计数递减）。 */
  listener(event: string, dispose: () => void): () => void;
  /** 登记一个非致命问题。 */
  issue(code: string, message: string, api?: string): void;
}
