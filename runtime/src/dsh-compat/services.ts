import { DshCompatError, errorText, unsupportedApi } from "./errors.ts";
import { createFsService } from "./fs-service.ts";
import {
  createLlmService, createSessionsService, createSettingsService, createSystemPromptService,
  createUserQuestionsService, createWebServerService,
} from "./host-services.ts";
import type { DshRoots } from "./roots.ts";
import { createShellService } from "./shell-service.ts";
import { createSubprocessService } from "./subprocess-service.ts";
import type { DshRecorder } from "./types.ts";

/** DSH Loader 条目（vendor/loader/src/config/entry.ts：options / disabled / fiber / parent.tree）。 */
export interface DshLoaderEntry {
  id: string;
  options: { name: string; group?: boolean; disabled?: boolean; config?: unknown };
  disabled: boolean;
  fiber: { state: number };
  parent: { tree: DshLoaderTree };
}

/** DSH Loader 树：ctx.baseUrl 供入口解析取锚点（vendor/loader/src/config/tree.ts:27）。 */
export interface DshLoaderTree {
  ctx: { baseUrl?: string };
  entries(): DshLoaderEntry[];
  create(): never;
  resolve(): never;
  await(): never;
}

/** DSH FiberState.ACTIVE（vendor/cordis/src/fiber.ts:147-152，ACTIVE = 2）。 */
export const DSH_FIBER_ACTIVE = 2;

/** 由宿主维护的 ctx.loader：entries() 列出全部已加载包；注册表型 API 明确抛 UNSUPPORTED_API（vendor/loader/src/index.ts:65）。 */
export function createLoaderTree(list: () => DshLoaderEntry[], baseUrl: string): DshLoaderTree {
  return {
    ctx: { baseUrl },
    entries: () => list(),
    create: () => {
      throw unsupportedApi("ctx.loader.create", "vendor/loader/src/index.ts:65");
    },
    resolve: () => {
      throw unsupportedApi("ctx.loader.resolve", "vendor/loader/src/index.ts:65");
    },
    await: () => {
      throw unsupportedApi("ctx.loader.await", "vendor/loader/src/index.ts:65");
    },
  };
}

/** 未提供 shim 的 DSH 宿主服务与出处；访问即抛 UNSUPPORTED_API。 */
export const DSH_UNSUPPORTED_SERVICES: Record<string, string> = {
  terminals: "packages/terminal/terminal/src/index.ts:116",
  lsp: "packages/lsp/lsp/src/index.ts:87",
  agentLoop: "packages/core/agent-loop/src/index.ts:384",
  subagents: "packages/subagent/subagent/src/index.ts:199",
  jobs: "packages/jobs/jobs/src/index.ts:70",
  approval: "packages/interaction/user-approval/src/index.ts:148",
  permissionPresets: "packages/interaction/user-approval/src/index.ts:189",
  clientModules: "packages/client/modules/src/index.ts:518",
  workspaceRegistry: "packages/workspace/workspace/src/index.ts:114",
  credentials: "packages/credentials/credentials/src/index.ts:172",
  sandbox: "packages/sandbox/sandbox/src/index.ts:161",
  goals: "packages/goal/goal/src/index.ts:251",
  sessionProjections: "packages/session/session-projection/src/index.ts:208",
  settings: "packages/settings/settings/src/index.ts:350",
  storage: "packages/storage/storage/src/index.ts:54",
  planMode: "packages/plan/plan-mode/src/index.ts:184",
  codeRuntime: "packages/code-runtime/code-runtime/src/index.ts:122",
  attachments: "packages/attachment/attachment-local/src/index.ts:174",
  webhookRuntime: "packages/webhook/webhook/src/index.ts:73",
  workflowEngine: "packages/workflow/workflow/src/index.ts:159",
  provide: "vendor/cordis/src/context.ts:99-145",
  accessor: "vendor/cordis/src/context.ts:99-145",
  extend: "vendor/cordis/src/context.ts:99-145",
  isolate: "vendor/cordis/src/context.ts:99-145",
  intercept: "vendor/cordis/src/context.ts:99-145",
  mixin: "vendor/cordis/src/context.ts:99-145",
};

function definitionName(definition: unknown): string | undefined {
  if (definition === null || typeof definition !== "object") return undefined;
  const name = (definition as { name?: unknown }).name;
  return typeof name === "string" && name.trim() !== "" ? name : undefined;
}

/** 递归冻结一份结构化克隆（packages/llm/deepseek-llm-api-extensions/src/index.ts:32-38）。 */
function freezeJson<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Array.isArray(value) ? value : Object.values(value as Record<string, unknown>)) {
      freezeJson(child);
    }
    Object.freeze(value);
  }
  return value;
}

/** 收敛全部 acceptance 回调后再上报失败（packages/llm/deepseek-llm-api-extensions/src/index.ts:41-48）。 */
async function acceptAll(callbacks: Array<() => unknown>): Promise<void> {
  const outcomes = await Promise.allSettled(callbacks.map((callback) => Promise.resolve().then(callback)));
  const failures = outcomes
    .filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected")
    .map((outcome) => outcome.reason as unknown);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "DeepSeek LLM API extension acceptance failed");
}

interface ErasedExtensionProvider {
  prepare(request: unknown): unknown;
}

/** shim 服务表入参。 */
export interface DshShimServiceOptions {
  /** 文件系统 / 子进程 / shell 允许根（会话工作区）。 */
  roots: DshRoots;
  /** 更早加载的插件通过 Service 提供的能力：跨插件可见。 */
  provided?: Map<string, unknown>;
}

/**
 * 为一个插件实例构造 shim 宿主服务表（服务名 → 实现）。
 * 每实现一项都在上方注释标注 DSH API 名与出处 file:line。
 */
export function createShimServices(
  recorder: DshRecorder,
  loader: DshLoaderTree,
  options: DshShimServiceOptions,
): Map<string, unknown> {
  const services = new Map<string, unknown>();
  const extensionProviders = new Map<string, ErasedExtensionProvider>();

  // ctx.fs —— packages/fs/fs/src/index.ts:86-278（FileSystem 抽象面全量落地）
  // ctx.settings —— packages/settings/settings/src/index.ts:350（命名空间落盘 + installSection 卡片登记）
  services.set("settings", createSettingsService(recorder));

  // ctx.webServer —— packages/host/webserver/src/index.ts:124（路由登记，由 Runtime HTTP 链派发）
  services.set("webServer", createWebServerService(recorder));

  // ctx.sessions —— packages/core/session/src/index.ts:897（真实会话服务的只读投影）
  services.set("sessions", createSessionsService(recorder));

  // ctx.llm —— packages/llm/llm/src/index.ts:342（供应商读取面）
  services.set("llm", createLlmService(recorder));

  // ctx.systemPrompt —— packages/core/system-prompt/src/index.ts:416（片段注册面）
  services.set("systemPrompt", createSystemPromptService(recorder));

  // ctx.userQuestions —— packages/interaction/user-questions/src/index.ts:67（服务在位；无提问通道时 ask 抛 UNSUPPORTED_API）
  services.set("userQuestions", createUserQuestionsService(recorder));

  services.set("fs", createFsService({ roots: options.roots, recorder }));

  // ctx.subprocess —— packages/subprocess/subprocess/src/index.ts:115-154
  services.set("subprocess", createSubprocessService({ roots: options.roots, recorder }));

  // ctx.shell —— packages/shell/shell/src/index.ts:64-99
  services.set("shell", createShellService({ roots: options.roots, recorder }));

  // 更早加载的 Service 型插件提供的能力 —— vendor/cordis/src/service.ts:57（ctx.provide）
  for (const [name, value] of options.provided ?? []) services.set(name, value);

  // ctx.loader —— vendor/loader/src/index.ts:65（entries/create/resolve/await 注册表）
  services.set("loader", loader);

  // ctx.agents —— packages/core/agent/src/index.ts:256；宿主未注册 agent 时 get 返回 undefined（同名 API 语义）
  const agents = new Map<string, unknown>();
  services.set("agents", {
    get: (id: unknown) => {
      recorder.api("ctx.agents.get", "packages/core/agent/src/index.ts:256");
      return typeof id === "string" ? agents.get(id) : undefined;
    },
    list: () => {
      throw unsupportedApi("ctx.agents.list", "packages/core/agent/src/index.ts:256");
    },
  });

  // ctx.deepseekLlmApiExtensions —— packages/llm/deepseek-llm-api-extensions/src/index.ts:66（Service）/:79（register）/:108（prepare）
  services.set("deepseekLlmApiExtensions", {
    register: (field: unknown, provider: unknown) => {
      recorder.api("ctx.deepseekLlmApiExtensions.register", "packages/llm/deepseek-llm-api-extensions/src/index.ts:79");
      const fieldName = typeof field === "string" ? field : "";
      if (fieldName.length === 0 || fieldName.trim() !== fieldName) {
        throw new DshCompatError(
          "INVALID_DEFINITION",
          "deepseekLlmApiExtensions.register: field 必须是非空白且已 trim 的字符串",
        );
      }
      if (extensionProviders.has(fieldName)) {
        throw new DshCompatError("INVALID_DEFINITION", "deepseekLlmApiExtensions.register: 字段 " + JSON.stringify(fieldName) + " 已注册");
      }
      extensionProviders.set(fieldName, provider as ErasedExtensionProvider);
      return recorder.contribute(
        "deepseekLlmApiExtensions.register",
        fieldName,
        "packages/llm/deepseek-llm-api-extensions/src/index.ts:79",
        provider,
        () => {
          extensionProviders.delete(fieldName);
        },
      );
    },
    prepare: async (request: unknown) => {
      recorder.api("ctx.deepseekLlmApiExtensions.prepare", "packages/llm/deepseek-llm-api-extensions/src/index.ts:108");
      const signal = (request as { signal?: AbortSignal } | null)?.signal;
      signal?.throwIfAborted?.();
      const fields: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      const callbacks: Array<() => unknown> = [];
      for (const [field, provider] of extensionProviders) {
        const result = (await provider.prepare(request)) as { value: unknown; accept?: () => unknown } | undefined;
        if (result === undefined) continue;
        fields[field] = freezeJson(structuredClone(result.value));
        if (typeof result.accept === "function") callbacks.push(result.accept.bind(result));
      }
      Object.freeze(fields);
      let acceptance: Promise<void> | undefined;
      return {
        fields,
        accept: () => (acceptance ??= acceptAll(callbacks)),
      };
    },
  });

  // ctx.tools —— packages/core/tools/src/index.ts:820（Service ToolRuntime）/:1027（register）/:1061（restrict）
  services.set("tools", {
    register: (definition: unknown) => {
      recorder.api("ctx.tools.register", "packages/core/tools/src/index.ts:1027");
      const name = definitionName(definition);
      if (name === undefined) {
        throw new DshCompatError("INVALID_DEFINITION", "tools.register: ToolDefinition 需要非空 name");
      }
      return recorder.contribute("tools.register", name, "packages/core/tools/src/index.ts:1027", definition);
    },
    get: () => {
      throw unsupportedApi("ctx.tools.get", "packages/core/tools/src/index.ts:820");
    },
    restrict: () => {
      throw unsupportedApi("ctx.tools.restrict", "packages/core/tools/src/index.ts:1061");
    },
  });

  // ctx.commands —— packages/interaction/commands/src/index.ts:272（Service）/:280（register）/:310（list）
  services.set("commands", {
    register: (definition: unknown) => {
      recorder.api("ctx.commands.register", "packages/interaction/commands/src/index.ts:280");
      const name = definitionName(definition);
      if (name === undefined) {
        throw new DshCompatError("INVALID_DEFINITION", "commands.register: CommandDefinition 需要非空 name");
      }
      return recorder.contribute("commands.register", name, "packages/interaction/commands/src/index.ts:280", definition);
    },
    list: () => {
      throw unsupportedApi("ctx.commands.list", "packages/interaction/commands/src/index.ts:310");
    },
  });

  // ctx.skills —— packages/skill/skill/src/index.ts:376（Service）/:392（registerProvider）
  services.set("skills", {
    registerProvider: (create: unknown) => {
      recorder.api("ctx.skills.registerProvider", "packages/skill/skill/src/index.ts:392");
      if (typeof create !== "function") {
        throw new DshCompatError("INVALID_DEFINITION", "skills.registerProvider 需要 provider 工厂函数");
      }
      let provider: unknown;
      try {
        provider = (create as (control: unknown) => unknown)({});
      } catch (error) {
        recorder.issue(
          "PROVIDER_FACTORY_FAILED",
          "skills.registerProvider 工厂执行失败：" + errorText(error),
          "ctx.skills.registerProvider",
        );
        return () => {};
      }
      const name = definitionName(provider);
      return recorder.contribute(
        "skills.registerProvider",
        name === undefined ? "<anonymous>" : name,
        "packages/skill/skill/src/index.ts:392",
        provider,
      );
    },
  });

  return services;
}
