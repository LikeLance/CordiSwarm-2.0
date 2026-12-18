import type { RuntimeConfig } from "../config.ts";
import type { CapabilityPlugin } from "../capabilities/types.ts";
import { browseDirectories, removeWorkspace, renameWorkspace } from "../workspace/manager.ts";
import { RuntimeError } from "../swarm/types.ts";

/**
 * 工作区行操作能力 "workspace-ops"：重命名、从注册表移除与目录浏览。
 *
 * 只经工作区注册表读写；移除只清注册条目，磁盘目录与其下会话都保留。
 */
export function createWorkspaceOpsPlugin(cfg: RuntimeConfig): CapabilityPlugin {
  const requireId = (workspaceId: unknown): string => {
    if (typeof workspaceId !== "string" || workspaceId.trim() === "") {
      throw new RuntimeError("INVALID_INPUT", "workspace.ops 需要 workspaceId");
    }
    return workspaceId.trim();
  };

  return {
    name: "workspace-ops",
    def: {
      service: "workspace.ops",
      methods: ["rename", "remove", "browse"],
      description: "工作区行操作：重命名、从注册表移除与目录浏览",
    },
    panel: {
      title: "工作区操作",
      description: "工作区重命名、移除与目录浏览",
      kind: "summary",
      source: "workspace.ops.browse",
    },
    provider: {
      /** 重命名注册表中的工作区：只改显示名，磁盘目录不动。 */
      rename: (...params: unknown[]) => {
        const name = params[1];
        if (typeof name !== "string") {
          throw new RuntimeError("INVALID_INPUT", "workspace.ops.rename 需要 name");
        }
        return { workspace: renameWorkspace(requireId(params[0]), name, cfg) };
      },

      /** 从注册表移除工作区：该工作区下的会话保留并转为未归属。 */
      remove: (...params: unknown[]) => {
        removeWorkspace(requireId(params[0]), cfg);
        return { ok: true };
      },

      /** 目录浏览：只列一层子目录，供「添加工作区」选择。 */
      browse: (...params: unknown[]) => {
        const target = params[0];
        if (target !== undefined && target !== null && typeof target !== "string") {
          throw new RuntimeError("INVALID_INPUT", "workspace.ops.browse 需要 path 字符串");
        }
        return browseDirectories(typeof target === "string" ? target : undefined, cfg);
      },
    },
  };
}
