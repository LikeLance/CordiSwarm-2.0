import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configDirOf, configFileOf, readProjectConfig, type ProjectConfig } from "./config-file.ts";

export interface RuntimeConfig {
  repoRoot: string;
  /** 项目级配置目录与主配置文件（.cordiswarm/settings.yaml）。 */
  configDir: string;
  configFile: string;
  /** 供 Runtime、插件、CLI 和 Web 投影共享的项目配置。 */
  project: ProjectConfig;
  /** 隔离作业目录根（hosts 未显式给出 workspaceRoot 时使用） */
  jobWorkspaceRoot?: string;
  python: string;
  scriptsDir: string;
  knowledgeDir: string;
  /** 可插拔技能目录：一个技能一个 .md 文件 */
  skillsDir: string;
  bridgeTimeoutMs: number;
  rpcPort: number;
  /** 蜂群持久化目录（JSONL 事件 / JSON 状态 / 实验目录） */
  storeDir: string;
  /**
   * @deprecated 使用 providers/registry.ts 的供应商系统统一管理。此字段仅为向后兼容保留。
   * DeepSeek API Key（默认来自环境变量 DEEPSEEK_API_KEY）
   */
  deepseekApiKey: string;
  /**
   * @deprecated 使用 providers/registry.ts 的供应商系统统一管理。此字段仅为向后兼容保留。
   * DeepSeek API Base URL
   */
  deepseekBaseUrl: string;
  /** 验证（validation）最大轮数 */
  validationRoundMax: number;
  /** 实验样本数 */
  experimentSamples: number;
  /** Bootstrap 迭代次数 */
  bootstrapIterations: number;
  /** 同一 Runtime 内同时在飞的模型请求上限 */
  llmConcurrency: number;
  /** 单个团队内子代理成员上限（已完成的一次性成员不占额度） */
  maxTeamSubagents: number;
  /** team_wait 默认汇合等待上限（毫秒） */
  teamWaitTimeoutMs: number;
  /** 会话轮次是否走流式（供应商或代理不支持 SSE 时可关闭，退回整段返回） */
  sessionStreaming: boolean;
  /** 默认 LLM 供应商 id（多供应商预设，见 providers/presets.ts） */
  llmProvider: string;
  /** 当前供应商模型覆盖（为空则用预设 defaultModel） */
  llmModel: string;
  /** 当前供应商协议覆盖（为空则用预设 protocol） */
  llmProtocol: string;
  /** 当前供应商 baseUrl 覆盖（为空则用预设 baseUrl） */
  llmBaseUrl: string;
  /** 本地 Ollama OpenAI 兼容 base URL */
  ollamaBaseUrl: string;
  /** ollama 可执行文件 */
  ollamaBin: string;
  /** 本地 Ollama 默认模型 */
  ollamaModel: string;
  /** 可执行作业主机与隔离工作目录 */
  hosts: JobHostConfig[];
  /** 通用 Agent 会话工作区根目录 */
  agentWorkspaceRoot: string;
  /** 文献检索工具命令模板（含 {query}/{limit} 占位符）；为空表示未配置 */
  literatureSearchCmd: string;
  /** LaTeX 编译器命令（默认 pdflatex） */
  latexCommand: string;
  /** 含中日韩文字时使用的编译器（默认 xelatex） */
  cjkLatexCommand: string;
  /** CJK 字体目录与字体文件 */
  cjkFontDir: string;
  cjkFontFile: string;
}

/** 一个可执行作业主机：按实际容量调度已有资源。 */
export interface JobHostConfig {
  id: string;
  kind: "local" | "remote";
  /** 远程主机 ssh 目标（如 user@host）；本地主机为空。 */
  sshTarget: string;
  /** 该主机的隔离作业根目录。 */
  workspaceRoot: string;
  /** 该主机允许并行执行的作业数。 */
  maxConcurrentJobs: number;
}

/** 解析 CORDISWARM_HOSTS：`id=local,kind=local,workspace=D:\\jobs,max=2;id=srv1,kind=remote,ssh=user@host,workspace=/data/jobs,max=4` */
function parseJobHosts(value: string | undefined, defaultRoot: string): JobHostConfig[] {
  const maxDefault = Number(process.env.CORDISWARM_MAX_JOBS ?? 1);
  if (!value || !value.trim()) {
    // 默认本地主机直接使用隔离作业根目录，与运行阶段的工作目录保持一致
    return [{
      id: "local",
      kind: "local",
      sshTarget: "",
      workspaceRoot: defaultRoot,
      maxConcurrentJobs: Number.isFinite(maxDefault) && maxDefault > 0 ? Math.floor(maxDefault) : 1,
    }];
  }
  return value
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const fields = new Map<string, string>();
      for (const pair of entry.split(",")) {
        const index = pair.indexOf("=");
        if (index > 0) fields.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
      }
      const id = fields.get("id");
      if (!id) throw new Error(`CORDISWARM_HOSTS 条目缺少 id：${entry}`);
      const kind = fields.get("kind") === "remote" ? "remote" : "local";
      const max = Number(fields.get("max") ?? 1);
      return {
        id,
        kind,
        sshTarget: fields.get("ssh") ?? "",
        workspaceRoot: fields.get("workspace") ?? path.join(defaultRoot, id),
        maxConcurrentJobs: Number.isFinite(max) && max > 0 ? Math.floor(max) : 1,
      };
    });
}

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * 从 startDir 向上逐级查找同时包含 "knowledge" 与 "scripts" 子目录的目录；
 * 找不到时返回 null。
 */
function findRepoRoot(startDir: string): string | null {
  let dir = startDir;
  for (;;) {
    if (existsSync(path.join(dir, "knowledge")) && existsSync(path.join(dir, "scripts"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const resolvedRoot = findRepoRoot(here) ?? process.cwd();
const defaultPython = process.env.PYTHON_BIN || (process.platform === "win32" ? "python" : "python3");
const defaultProject = readProjectConfig(resolvedRoot);
const defaultAgent = defaultProject.agentDefaultModel;
const projectNumber = (section: Record<string, unknown>, key: string, fallback: number): number => {
  const value = section[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
};
const projectString = (section: Record<string, unknown>, key: string, fallback: string): string => {
  const value = section[key];
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
};
const envNumber = (name: string): number | undefined => {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};
const envString = (name: string): string | undefined => {
  const value = process.env[name];
  return value !== undefined && value.trim() !== "" ? value : undefined;
};

export const defaultConfig: RuntimeConfig = {
  repoRoot: resolvedRoot,
  configDir: defaultProject.configDir,
  configFile: defaultProject.configFile,
  project: defaultProject,
  python: defaultPython,
  scriptsDir: path.join(resolvedRoot, "scripts"),
  knowledgeDir: path.join(resolvedRoot, "knowledge"),
  skillsDir: process.env.CORDISWARM_SKILLS_DIR ?? path.join(resolvedRoot, "knowledge", "skills"),
  bridgeTimeoutMs: process.env.BRIDGE_TIMEOUT_MS ? Number(process.env.BRIDGE_TIMEOUT_MS) : projectNumber(defaultProject.runtime, "bridgeTimeoutMs", 60000),
  rpcPort: process.env.RUNTIME_PORT ? Number(process.env.RUNTIME_PORT) : projectNumber(defaultProject.runtime, "rpcPort", 8123),
  // storeDir 依赖 repoRoot，在 loadConfig 中按 repoRoot 计算，这里给占位值
  storeDir: path.join(resolvedRoot, "runtime", "store"),
  deepseekApiKey: process.env.DEEPSEEK_API_KEY ?? "",
  deepseekBaseUrl: process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com",
  validationRoundMax: Number(process.env.VALIDATION_ROUND_MAX ?? projectNumber(defaultProject.research, "validationRoundMax", 2)),
  experimentSamples: Number(process.env.EXPERIMENT_SAMPLES ?? projectNumber(defaultProject.research, "experimentSamples", 120)),
  bootstrapIterations: Number(process.env.BOOTSTRAP_ITERATIONS ?? projectNumber(defaultProject.research, "bootstrapIterations", 1000)),
  llmConcurrency: Number(process.env.CORDISWARM_LLM_CONCURRENCY ?? projectNumber(defaultProject.runtime, "llmConcurrency", 4)),
  maxTeamSubagents: Number(process.env.CORDISWARM_MAX_TEAM_SUBAGENTS ?? projectNumber(defaultProject.runtime, "maxTeamSubagents", 4)),
  teamWaitTimeoutMs: Number(process.env.CORDISWARM_TEAM_WAIT_MS ?? projectNumber(defaultProject.runtime, "teamWaitTimeoutMs", 120000)),
  sessionStreaming: (process.env.CORDISWARM_SESSION_STREAMING ?? "1") !== "0",
  llmProvider: process.env.LLM_PROVIDER ?? defaultAgent?.provider ?? "deepseek",
  llmModel: process.env.LLM_MODEL ?? defaultAgent?.model ?? "",
  llmProtocol: process.env.LLM_PROTOCOL ?? "",
  llmBaseUrl: process.env.LLM_BASE_URL ?? "",
  ollamaBaseUrl: process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434/v1",
  ollamaBin: process.env.OLLAMA_BIN ?? "ollama",
  ollamaModel: process.env.OLLAMA_MODEL ?? "qwen3.5:4b",
  // hosts 依赖 storeDir，在 loadConfig 中按 storeDir 计算，这里给占位值
  hosts: parseJobHosts(process.env.CORDISWARM_HOSTS, path.join(resolvedRoot, "runtime", "store", "workspaces")),
  agentWorkspaceRoot: path.join(resolvedRoot, "runtime", "store", "workspaces", "sessions"),
  literatureSearchCmd: process.env.CORDISWARM_LITERATURE_CMD ?? projectString(defaultProject.research, "literatureSearchCmd", ""),
  latexCommand: process.env.CORDISWARM_LATEX_CMD ?? projectString(defaultProject.research, "latexCommand", "pdflatex"),
  cjkLatexCommand: process.env.CORDISWARM_CJK_LATEX_CMD ?? projectString(defaultProject.research, "cjkLatexCommand", "xelatex"),
  cjkFontDir: process.env.CORDISWARM_CJK_FONT_DIR ?? projectString(defaultProject.research, "cjkFontDir", process.platform === "win32" ? "C:/Windows/Fonts" : "/usr/share/fonts"),
  cjkFontFile: process.env.CORDISWARM_CJK_FONT ?? projectString(defaultProject.research, "cjkFontFile", "msyh.ttc"),
};

export function loadConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  const repoRoot = overrides.repoRoot ?? defaultConfig.repoRoot;
  const configDir = overrides.configDir ?? configDirOf(repoRoot);
  const project = readProjectConfig(repoRoot, { ...process.env, CORDISWARM_CONFIG_DIR: configDir });
  const runtimeSection = project.runtime;
  const storageSection = project.storage;
  const researchSection = project.research;
  const agentDefault = project.agentDefaultModel;
  const configuredStore = typeof storageSection.storeDir === "string" ? storageSection.storeDir : "";
  const storeDir = overrides.storeDir ?? process.env.SWARM_STORE_DIR ?? (configuredStore ? path.resolve(repoRoot, configuredStore) : path.join(repoRoot, "runtime", "store"));
  const defaultStoreDir = path.join(repoRoot, "runtime", "store");
  const configuredRoot = (value: string, fallback: string): string => {
    if (value === "") return fallback;
    const resolved = path.isAbsolute(value) ? path.normalize(value) : path.resolve(repoRoot, value);
    // 项目配置中的 runtime/store 相对路径跟随实际 storeDir，便于隔离验收。
    if (!path.isAbsolute(value)) {
      const relativeToDefaultStore = path.relative(defaultStoreDir, resolved);
      if (relativeToDefaultStore !== "" && !relativeToDefaultStore.startsWith("..") && !path.isAbsolute(relativeToDefaultStore)) {
        return path.join(storeDir, relativeToDefaultStore);
      }
      if (relativeToDefaultStore === "") return storeDir;
    }
    return resolved;
  };
  const configuredJobRoot = typeof storageSection.jobWorkspaceRoot === "string" ? storageSection.jobWorkspaceRoot : typeof runtimeSection.jobWorkspaceRoot === "string" ? runtimeSection.jobWorkspaceRoot : "";
  const configuredAgentRoot = typeof storageSection.agentWorkspaceRoot === "string" ? storageSection.agentWorkspaceRoot : "";
  const jobWorkspaceRoot =
    overrides.jobWorkspaceRoot ?? process.env.CORDISWARM_JOB_WORKSPACE ?? configuredRoot(configuredJobRoot, path.join(storeDir, "workspaces"));
  const agentWorkspaceRoot =
    overrides.agentWorkspaceRoot ?? process.env.CORDISWARM_AGENT_WORKSPACE ?? configuredRoot(configuredAgentRoot, path.join(storeDir, "workspaces", "sessions"));
  // 检测遗留 deepseek 配置字段使用，提示迁移到供应商系统
  const resolvedDeepseekKey = overrides.deepseekApiKey ?? defaultConfig.deepseekApiKey;
  const resolvedDeepseekUrl = overrides.deepseekBaseUrl ?? defaultConfig.deepseekBaseUrl;
  if (resolvedDeepseekKey || overrides.deepseekBaseUrl) {
    console.warn(
      "[config] deepseekApiKey / deepseekBaseUrl 已废弃，请迁移到 providers/registry.ts 供应商系统。" +
      "通过 llmProvider + llmBaseUrl 或供应商预设统一管理 API 凭证。"
    );
  }
  const configuredCjkFontDir = overrides.cjkFontDir ?? envString("CORDISWARM_CJK_FONT_DIR") ?? projectString(researchSection, "cjkFontDir", process.platform === "win32" ? "C:/Windows/Fonts" : "/usr/share/fonts");
  const configuredCjkFontFile = overrides.cjkFontFile ?? envString("CORDISWARM_CJK_FONT") ?? projectString(researchSection, "cjkFontFile", "msyh.ttc");
  const cjkFontDir = process.platform === "win32" && !existsSync(path.join(configuredCjkFontDir, configuredCjkFontFile))
    ? "C:/Windows/Fonts"
    : configuredCjkFontDir;

  return {
    repoRoot,
    configDir,
    configFile: configFileOf(repoRoot, { ...process.env, CORDISWARM_CONFIG_DIR: configDir }),
    project,
    python: overrides.python ?? defaultConfig.python,
    scriptsDir: overrides.scriptsDir ?? path.join(repoRoot, "scripts"),
    knowledgeDir: overrides.knowledgeDir ?? path.join(repoRoot, "knowledge"),
    skillsDir: overrides.skillsDir ?? process.env.CORDISWARM_SKILLS_DIR ?? path.join(repoRoot, "knowledge", "skills"),
    bridgeTimeoutMs: overrides.bridgeTimeoutMs ?? envNumber("BRIDGE_TIMEOUT_MS") ?? projectNumber(runtimeSection, "bridgeTimeoutMs", defaultConfig.bridgeTimeoutMs),
    rpcPort: overrides.rpcPort ?? envNumber("RUNTIME_PORT") ?? projectNumber(runtimeSection, "rpcPort", defaultConfig.rpcPort),
    storeDir,
    deepseekApiKey: resolvedDeepseekKey,
    deepseekBaseUrl: resolvedDeepseekUrl,
    validationRoundMax: overrides.validationRoundMax ?? envNumber("VALIDATION_ROUND_MAX") ?? projectNumber(researchSection, "validationRoundMax", defaultConfig.validationRoundMax),
    experimentSamples: overrides.experimentSamples ?? envNumber("EXPERIMENT_SAMPLES") ?? projectNumber(researchSection, "experimentSamples", defaultConfig.experimentSamples),
    bootstrapIterations: overrides.bootstrapIterations ?? envNumber("BOOTSTRAP_ITERATIONS") ?? projectNumber(researchSection, "bootstrapIterations", defaultConfig.bootstrapIterations),
    llmConcurrency: overrides.llmConcurrency ?? envNumber("CORDISWARM_LLM_CONCURRENCY") ?? projectNumber(runtimeSection, "llmConcurrency", defaultConfig.llmConcurrency),
    maxTeamSubagents: overrides.maxTeamSubagents ?? envNumber("CORDISWARM_MAX_TEAM_SUBAGENTS") ?? projectNumber(runtimeSection, "maxTeamSubagents", defaultConfig.maxTeamSubagents),
    teamWaitTimeoutMs: overrides.teamWaitTimeoutMs ?? envNumber("CORDISWARM_TEAM_WAIT_MS") ?? projectNumber(runtimeSection, "teamWaitTimeoutMs", defaultConfig.teamWaitTimeoutMs),
    sessionStreaming: overrides.sessionStreaming ?? defaultConfig.sessionStreaming,
    llmProvider: overrides.llmProvider ?? process.env.LLM_PROVIDER ?? agentDefault?.provider ?? defaultConfig.llmProvider,
    llmModel: overrides.llmModel ?? process.env.LLM_MODEL ?? agentDefault?.model ?? defaultConfig.llmModel,
    llmProtocol: overrides.llmProtocol ?? defaultConfig.llmProtocol,
    llmBaseUrl: overrides.llmBaseUrl ?? defaultConfig.llmBaseUrl,
    ollamaBaseUrl: overrides.ollamaBaseUrl ?? defaultConfig.ollamaBaseUrl,
    ollamaBin: overrides.ollamaBin ?? defaultConfig.ollamaBin,
    ollamaModel: overrides.ollamaModel ?? defaultConfig.ollamaModel,
    hosts: overrides.hosts ?? parseJobHosts(process.env.CORDISWARM_HOSTS, jobWorkspaceRoot),
    agentWorkspaceRoot,
    literatureSearchCmd: overrides.literatureSearchCmd ?? envString("CORDISWARM_LITERATURE_CMD") ?? projectString(researchSection, "literatureSearchCmd", defaultConfig.literatureSearchCmd),
    latexCommand: overrides.latexCommand ?? envString("CORDISWARM_LATEX_CMD") ?? projectString(researchSection, "latexCommand", defaultConfig.latexCommand),
    cjkLatexCommand: overrides.cjkLatexCommand ?? envString("CORDISWARM_CJK_LATEX_CMD") ?? projectString(researchSection, "cjkLatexCommand", defaultConfig.cjkLatexCommand),
    cjkFontDir,
    cjkFontFile: configuredCjkFontFile,
    jobWorkspaceRoot,
  };
}

export default loadConfig;