import { loadConfig, type RuntimeConfig } from "../config.ts";
import type { CapabilityPlugin } from "./types.ts";
import { CapabilityRegistry } from "./registry.ts";
import { createUserMemoryPlugin } from "../plugins/user-memory.ts";
import { createAgentToolsPlugin } from "../plugins/agent-tools.ts";
import { createCheckersPlugin } from "../plugins/checkers.ts";
import { createResearchResourcesPlugin } from "../plugins/research-resources.ts";
import { createPaperArtifactsPlugin } from "../plugins/paper-artifacts.ts";
import { createExperimentRunnerPlugin } from "../plugins/experiment-runner.ts";
import { createKbEnginePlugin } from "../plugins/kb-engine.ts";
import { createKbPrescanPlugin } from "../plugins/kb-prescan.ts";
import { createKbPrinciplesPlugin } from "../plugins/kb-principles.ts";
import { createKbRecipesPlugin } from "../plugins/kb-recipes.ts";
import { createCanvasPlugin } from "../plugins/canvas.ts";
import { createClusterPlugin } from "../plugins/cluster.ts";
import { createSessionOpsPlugin } from "../plugins/session-ops.ts";
import { createAgentTeamsPlugin } from "../plugins/agent-teams.ts";
import { createWorkspaceOpsPlugin } from "../plugins/workspace-ops.ts";
import { createSkillPlugin } from "../plugins/skill.ts";
import { createContextPlugin } from "../plugins/context.ts";
import { createJobsPlugin } from "../plugins/jobs.ts";
import { createMcpPlugin } from "../plugins/mcp.ts";
import { createResourceFetchPlugin } from "../plugins/resource-fetch.ts";
import { createFigurePlugin } from "../plugins/figure.ts";
import { createPermissionPlugin } from "../plugins/permission.ts";
import { createKnowledgeFeedbackPlugin } from "../plugins/knowledge-feedback.ts";
import { createWebPlugin } from "../plugins/web.ts";
import { createSkillImportPlugin } from "../plugins/skill-import.ts";
import { createDshCompatPlugin } from "../plugins/dsh-compat.ts";
import { createHooksPlugin } from "../plugins/hooks.ts";

export type CapabilityFactory = (cfg: RuntimeConfig) => CapabilityPlugin;

/** 内置能力的唯一登记表，server 与 swarm 共享同一装配顺序。 */
export const BUILTIN_CAPABILITY_FACTORIES: readonly CapabilityFactory[] = [
  (cfg) => createAgentToolsPlugin(cfg),
  (cfg) => createUserMemoryPlugin(cfg),
  () => createKbEnginePlugin(),
  () => createKbPrescanPlugin(),
  (cfg) => createKbPrinciplesPlugin(cfg),
  () => createKbRecipesPlugin(),
  () => createCheckersPlugin(),
  (cfg) => createExperimentRunnerPlugin(cfg),
  (cfg) => createResearchResourcesPlugin(cfg),
  (cfg) => createPaperArtifactsPlugin(cfg),
  (cfg) => createCanvasPlugin(cfg),
  () => createClusterPlugin(),
  (cfg) => createSessionOpsPlugin(cfg),
  (cfg) => createAgentTeamsPlugin(cfg),
  (cfg) => createWorkspaceOpsPlugin(cfg),
  (cfg) => createSkillPlugin(cfg),
  (cfg) => createContextPlugin(cfg),
  (cfg) => createJobsPlugin(cfg),
  (cfg) => createMcpPlugin(cfg),
  (cfg) => createResourceFetchPlugin(cfg),
  (cfg) => createFigurePlugin(cfg),
  (cfg) => createPermissionPlugin(cfg),
  (cfg) => createKnowledgeFeedbackPlugin(cfg),
  () => createWebPlugin(),
  (cfg) => createSkillImportPlugin(cfg),
  (cfg) => createHooksPlugin(cfg),
  () => createDshCompatPlugin(),
];

/** 幂等注册全部内置能力。 */
export function registerBuiltinCapabilities(
  registry: CapabilityRegistry,
  cfg: RuntimeConfig = loadConfig(),
): void {
  const existing = new Set(registry.describe().map((capability) => capability.name));
  for (const factory of BUILTIN_CAPABILITY_FACTORIES) {
    const plugin = factory(cfg);
    if (existing.has(plugin.name)) continue;
    registry.register(plugin);
    existing.add(plugin.name);
  }
}
