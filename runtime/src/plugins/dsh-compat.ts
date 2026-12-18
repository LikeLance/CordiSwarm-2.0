import { Context } from "@cordisjs/core";
import type { CapabilityPlugin } from "../capabilities/types.ts";
import type { KernelContext } from "../kernel.ts";
import { DshCompatError } from "../dsh-compat/errors.ts";
import { DshCompatHost, type DshCompatHostOptions } from "../dsh-compat/host.ts";

/**
 * DSH 插件包兼容宿主能力 "dsh-compat"（服务 dsh.host）。
 *
 * 真实动态 import @deepseek-ai/dsh-plugin-* 包，用最小 shim 桥接其调用的宿主 API，
 * 登记贡献与事件监听，卸载时按 LIFO 真实释放；未实现的 DSH API 抛 UNSUPPORTED_API。
 */
export function createDshCompatPlugin(options?: DshCompatHostOptions): CapabilityPlugin {
  let host: DshCompatHost | null = null;

  const requireHost = (): DshCompatHost => {
    if (host === null) {
      throw new DshCompatError("HOST_NOT_MOUNTED", "dsh-compat 未挂载：先 mount(\"dsh-compat\", ctx)");
    }
    return host;
  };

  const asObject = (value: unknown, method: string): Record<string, unknown> => {
    if (value === undefined || value === null) return {};
    if (typeof value !== "object" || Array.isArray(value)) {
      throw new DshCompatError("INVALID_DEFINITION", "dsh.host." + method + " 参数必须是对象");
    }
    return value as Record<string, unknown>;
  };

  return {
    name: "dsh-compat",
    def: {
      service: "dsh.host",
      methods: ["load", "list", "unload", "contributions", "listeners"],
      description: "DSH 插件包兼容宿主：真实动态 import 插件包，最小 shim 桥接宿主 API",
    },
    provider: {
      /**
       * 加载一个插件包目录。
       *
       * 入参两种形状都接受：RPC 位置参数 (packageDir, config) 与单个对象
       * { packageDir, config?, roots? }（能力调用与既有测试）。
       */
      load: (...params: unknown[]) => {
        const positional = typeof params[0] === "string";
        const input = positional
          ? { packageDir: params[0], config: params[1] }
          : asObject(params[0], "load");
        const packageDir = input.packageDir;
        if (typeof packageDir !== "string" || packageDir.trim() === "") {
          throw new DshCompatError("INVALID_DEFINITION", "dsh.host.load 需要非空 packageDir");
        }
        const roots = Array.isArray(input.roots)
          ? input.roots.filter((item): item is string => typeof item === "string")
          : undefined;
        return requireHost().load(
          roots === undefined
            ? { packageDir, config: input.config }
            : { packageDir, config: input.config, roots },
        );
      },

      /** 已加载插件摘要列表。 */
      list: () => requireHost().list(),

      /** 贡献清单：裸 name 或 { name? } 限定单个插件。 */
      contributions: (...params: unknown[]) => {
        const first = params[0];
        if (typeof first === "string") return requireHost().contributions(first);
        const input = asObject(first, "contributions");
        return typeof input.name === "string" ? requireHost().contributions(input.name) : requireHost().contributions();
      },

      /** 卸载并真实释放监听器与资源：{ name } 或裸 name。 */
      unload: (...params: unknown[]) => {
        const name = typeof params[0] === "string" ? params[0] : asObject(params[0], "unload").name;
        if (typeof name !== "string" || name.trim() === "") {
          throw new DshCompatError("INVALID_DEFINITION", "dsh.host.unload 需要非空 name");
        }
        return requireHost().unload(name.trim());
      },

      /** 监听器统计：{ total, byPlugin }。 */
      listeners: () => requireHost().listenerReport(),
    },
    mount(ctx?: KernelContext): void {
      host = new DshCompatHost(ctx === undefined ? new Context() : ctx.cordis, options);
    },
    unmount(): void {
      if (host !== null) host.dispose();
      host = null;
    },
  };
}

export default createDshCompatPlugin;
