import type { RuntimeConfig } from "../config.ts";
import type { CapabilityPlugin } from "../capabilities/types.ts";
import { SwarmStore } from "../swarm/store.ts";
import { RuntimeError, shortId } from "../swarm/types.ts";
import { accessModeOfSandbox, isSessionApproval, isSessionSandbox, resolveSessionPermission } from "../swarm/types.ts";
import type { Session, SessionApproval, SessionSandbox } from "../swarm/types.ts";

/**
 * 会话权限双旋钮能力 "permission"：沙箱模式 × 审批策略。
 *
 * - get 返回当前权限与可选预设；缺省由既有 accessMode 推导。
 * - set 写入两个旋钮，并把既有 accessMode 同步为对应取值（read-only→readonly，
 *   其余→workspace-write），旧调用方与旧字段继续可用。
 */

/** 双旋钮预设：沙箱模式与审批策略的组合。 */
const PERMISSION_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  description: string;
  sandbox: SessionSandbox;
  approval: SessionApproval;
}> = [
  {
    id: "read-only",
    label: "只读",
    description: "只探查会话工作区，不暴露写入与命令工具。",
    sandbox: "read-only",
    approval: "ask",
  },
  {
    id: "workspace-write",
    label: "工作区可写",
    description: "允许在会话工作区内写入与执行命令，高风险操作需要审批。",
    sandbox: "workspace-write",
    approval: "ask",
  },
  {
    id: "workspace-write-never",
    label: "工作区免审批",
    description: "允许在会话工作区内写入与执行命令，不发起审批请求。",
    sandbox: "workspace-write",
    approval: "never",
  },
  {
    id: "danger-full-access",
    label: "完全访问",
    description: "允许工作区外路径，高风险操作需要审批。",
    sandbox: "danger-full-access",
    approval: "ask",
  },
];

export function createPermissionPlugin(cfg: RuntimeConfig): CapabilityPlugin {
  const store = new SwarmStore(cfg.storeDir);

  const requireSession = (sessionId: unknown): Session => {
    if (typeof sessionId !== "string" || sessionId.trim() === "") {
      throw new RuntimeError("INVALID_INPUT", "permission.policy 需要 sessionId");
    }
    const session = store.readSession(sessionId);
    if (!session) throw new RuntimeError("NOT_FOUND", `会话不存在：${sessionId}`);
    return session;
  };

  const provider: Record<string, (...params: unknown[]) => unknown> = {
    /** 当前权限：沙箱模式、审批策略与可选预设。 */
    get: (...params: unknown[]) => {
      const session = requireSession(params[0]);
      return {
        ...resolveSessionPermission(session),
        presets: PERMISSION_PRESETS.map((preset) => ({
          id: preset.id,
          label: preset.label,
          description: preset.description,
        })),
      };
    },

    /** 调整权限：写入沙箱模式与审批策略，并同步既有 accessMode。 */
    set: (...params: unknown[]) => {
      const session = requireSession(params[0]);
      const patch = params[1] !== null && typeof params[1] === "object" && !Array.isArray(params[1])
        ? (params[1] as Record<string, unknown>)
        : {};
      const requestedSandbox = patch.sandbox;
      const requestedApproval = patch.approval;
      if (requestedSandbox === undefined && requestedApproval === undefined) {
        throw new RuntimeError("INVALID_INPUT", "permission.policy.set 需要 sandbox 或 approval");
      }
      if (requestedSandbox !== undefined && !isSessionSandbox(String(requestedSandbox))) {
        throw new RuntimeError("INVALID_INPUT", `未知的沙箱模式：${String(requestedSandbox)}`);
      }
      if (requestedApproval !== undefined && !isSessionApproval(String(requestedApproval))) {
        throw new RuntimeError("INVALID_INPUT", `未知的审批策略：${String(requestedApproval)}`);
      }
      const current = resolveSessionPermission(session);
      const sandbox = requestedSandbox === undefined ? current.sandbox : (requestedSandbox as SessionSandbox);
      const approval = requestedApproval === undefined ? current.approval : (requestedApproval as SessionApproval);
      const updated: Session = {
        ...session,
        sandbox,
        approval,
        accessMode: accessModeOfSandbox(sandbox),
        updatedAt: new Date().toISOString(),
      };
      store.upsertSession(updated);
      store.appendMessage({
        id: shortId("msg"),
        sessionId: updated.id,
        kind: "status",
        content: `权限已更新：沙箱 ${sandbox}，审批 ${approval}。`,
        receivedAt: new Date().toISOString(),
      });
      return { permission: { sandbox, approval } };
    },
  };

  return {
    name: "permission",
    def: {
      service: "permission.policy",
      methods: ["get", "set"],
      description: "会话沙箱模式与审批策略",
    },
    panel: {
      title: "权限",
      description: "会话沙箱模式与审批策略",
      kind: "summary",
    },
    provider,
  };
}

export default createPermissionPlugin;
