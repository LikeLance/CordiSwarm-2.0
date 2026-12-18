import { loadConfig, type RuntimeConfig } from "../config.ts";
import type { CapabilityPlugin, Provider } from "../capabilities/types.ts";
import { hashString, runExperiment } from "../swarm/synthetic-experiment.ts";
import type { SwarmStore } from "../swarm/store.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { SwarmStore as RuntimeSwarmStore, hashFileSync } from "../swarm/store.ts";
import { ProcessJobManager } from "../distributed/process-job.ts";

const sharedJobManagers = new Map<string, ProcessJobManager>();

export function setSharedProcessJobManager(storeDir: string, jobs: ProcessJobManager): void {
  sharedJobManagers.set(path.resolve(storeDir), jobs);
}
import { redactText } from "../swarm/approval.ts";
import { RuntimeError, shortId } from "../swarm/types.ts";
import type { MetricEvidence, ProcessJob, ResearchArtifact } from "../swarm/types.ts";

/**
 * M3 Task 2 的 "experiment.runner" 能力插件（Worker 角色实验能力）。
 *
 * 接收 { experimentId, seed?, samples?, iterations?, store? }，委托合成实验引擎
 * runExperiment 执行一次微型实验，供协调层/验证层调用。Provider 方法签名遵循
 * 项目索引签名 (...params: unknown[])，内部再解构，避免 strict 逆变报错。
 */
export interface ExperimentRunnerParams {
  experimentId?: unknown;
  seed?: unknown;
  samples?: unknown;
  iterations?: unknown;
  store?: unknown;
}

/** 真实作业模式参数：在隔离工作目录执行用户计划中的训练或评估命令。 */
export interface RealJobParams {
  runId?: unknown;
  experimentId?: unknown;
  executable?: unknown;
  args?: unknown;
  hostId?: unknown;
  workspacePath?: unknown;
  env?: unknown;
  startKey?: unknown;
}

/** 评估参数：读取真实评估文件并登记指标证据。 */
export interface EvaluateParams {
  runId?: unknown;
  experimentId?: unknown;
  metricsFile?: unknown;
  artifactId?: unknown;
  datasetRef?: unknown;
  evaluationCommand?: unknown;
  split?: unknown;
  seed?: unknown;
}

/** 归一化参数：缺省值来自调用方传入的计划，不猜测任务语义。 */
function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new RuntimeError("INVALID_INPUT", `${name} 必须为非空字符串`);
  }
  return value;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

/**
 * 真实实验执行器。
 *
 * - `run` 保留原有合成实验路径，作为显式测试模式。
 * - `job.*` 通过 ProcessJob 适配器执行用户计划中的真实命令，日志、状态、检查点与
 *   停止/恢复都取实际进程回执。
 * - `evaluate` 读取真实评估文件，按任务自定义指标名写入 MetricEvidence；
 *   文件缺失或不完整时如实报错。
 * - `environment` 保存环境、代码与数据版本，供产物溯源。
 */
export function createRealExperimentRunner(cfg: RuntimeConfig, injectedJobs?: ProcessJobManager): Provider {
  const store = new RuntimeSwarmStore(cfg.storeDir);
  const jobs = injectedJobs ?? sharedJobManagers.get(path.resolve(cfg.storeDir)) ?? new ProcessJobManager({ store, cfg });

  return {
    /** 启动真实作业并返回作业记录与身份。 */
    async jobRun(params: unknown): Promise<{ job: ProcessJob; environment: ResearchArtifact }> {
      const opts = (params ?? {}) as RealJobParams;
      const runId = requireString(opts.runId, "runId");
      const executable = requireString(opts.executable, "executable");
      const job = await jobs.start({
        runId,
        executable,
        args: stringArray(opts.args),
        startKey: typeof opts.startKey === "string" && opts.startKey ? opts.startKey : `${runId}:${executable}:${stringArray(opts.args).join(" ")}`,
        ...(typeof opts.experimentId === "string" ? { experimentId: opts.experimentId } : {}),
        ...(typeof opts.hostId === "string" ? { hostId: opts.hostId } : {}),
        ...(typeof opts.workspacePath === "string" ? { workspacePath: opts.workspacePath } : {}),
        ...(opts.env && typeof opts.env === "object" ? { env: opts.env as Record<string, string> } : {}),
      });
      const environment = recordEnvironment({ store, job, cfg, datasetRef: "" });
      return { job, environment };
    },

    /** 作业状态：身份核对失败时保留 unknown。 */
    jobStatus(jobId: string): { job: ProcessJob; alive: boolean; verified: boolean } {
      const probe = jobs.probe(requireString(jobId, "jobId"));
      return { job: probe.job, alive: probe.alive, verified: probe.verified };
    },

    /** 记录训练检查点引用。 */
    jobCheckpoint(jobId: string, checkpointRef: string): ProcessJob {
      return jobs.markCheckpoint(requireString(jobId, "jobId"), requireString(checkpointRef, "checkpointRef"));
    },

    /** 终止作业：状态以实际进程退出为准。 */
    async jobStop(jobId: string): Promise<ProcessJob> {
      return await jobs.stop(requireString(jobId, "jobId"));
    },

    /** 从检查点恢复作业。 */
    async jobResume(jobId: string, opts: { args?: unknown; checkpointRef?: unknown } = {}): Promise<ProcessJob> {
      return await jobs.resume(requireString(jobId, "jobId"), {
        ...(Array.isArray(opts.args) ? { args: stringArray(opts.args) } : {}),
        ...(typeof opts.checkpointRef === "string" ? { checkpointRef: opts.checkpointRef } : {}),
      });
    },

    /** 读取作业日志的一页。 */
    jobLog(jobId: string, opts: { offset?: unknown; limit?: unknown } = {}): { text: string; nextOffset: number; totalBytes: number; hasMore: boolean } {
      return jobs.readLog(requireString(jobId, "jobId"), {
        ...(typeof opts.offset === "number" ? { offset: opts.offset } : {}),
        ...(typeof opts.limit === "number" ? { limit: opts.limit } : {}),
      });
    },

    /** 评估：解析真实评估文件，按任务自定义指标写入 MetricEvidence。 */
    evaluate(params: unknown): { metrics: MetricEvidence[]; file: string; hash: string } {
      const opts = (params ?? {}) as EvaluateParams;
      const runId = requireString(opts.runId, "runId");
      const metricsFile = requireString(opts.metricsFile, "metricsFile");
      if (!existsSync(metricsFile)) {
        throw new RuntimeError("NOT_FOUND", `评估文件不存在：${metricsFile}`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(metricsFile, "utf8"));
      } catch (error) {
        throw new RuntimeError("INVALID_INPUT", `评估文件解析失败：${redactText(error instanceof Error ? error.message : String(error))}`);
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new RuntimeError("INVALID_INPUT", "评估文件顶层必须是对象（指标名 → 数值）");
      }
      const record = parsed as Record<string, unknown>;
      const meta = record.$meta as { split?: string; units?: Record<string,string> } | undefined;
      const numeric = Object.entries(record).filter(([, value]) => typeof value === "number") as Array<[string, number]>;
      if (numeric.length === 0) {
        throw new RuntimeError("INVALID_INPUT", "评估文件不完整：没有数值型指标");
      }
      const hash = hashFileSync(metricsFile);
      const metrics = numeric.map(([name, value]): MetricEvidence => ({
        id: shortId("metric"),
        runId,
        ...(typeof opts.experimentId === "string" ? { experimentId: opts.experimentId } : {}),
        artifactId: typeof opts.artifactId === "string" ? opts.artifactId : "",
        metricName: name,
        value,
        split: typeof meta?.split === "string" && meta.split.trim() ? meta.split.trim()
          : typeof opts.split === "string" && opts.split ? opts.split : "test",
        ...(typeof meta?.units?.[name] === "string" ? { unit: meta.units[name].trim() } : {}),
        datasetRef: typeof opts.datasetRef === "string" ? opts.datasetRef : "",
        evaluationCommand: typeof opts.evaluationCommand === "string" ? opts.evaluationCommand : "",
        ...(typeof opts.seed === "number" ? { seed: opts.seed } : {}),
        recordedAt: new Date().toISOString(),
      }));
      for (const metric of metrics) store.appendMetric(metric);
      store.upsertSource({
        id: shortId("src"),
        type: "dataset",
        title: path.basename(metricsFile),
        locator: metricsFile,
        hash,
        retrievedAt: new Date().toISOString(),
        accessStatus: "available",
      });
      return { metrics, file: metricsFile, hash };
    },

    /** 环境、代码与数据版本：真实值落盘，供产物溯源。 */
    environment(params: unknown): ResearchArtifact {
      const opts = (params ?? {}) as { runId?: unknown; experimentId?: unknown; workspacePath?: unknown; datasetRef?: unknown; codePaths?: unknown };
      const runId = requireString(opts.runId, "runId");
      const workspacePath = requireString(opts.workspacePath, "workspacePath");
      const job: ProcessJob = {
        id: "environment",
        runId,
        hostId: "local",
        workspacePath,
        executable: "",
        args: [],
        processIdentity: "",
        status: "succeeded",
        startKey: "",
        logRefs: [],
        startedAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      return recordEnvironment({
        store,
        job,
        cfg,
        datasetRef: typeof opts.datasetRef === "string" ? opts.datasetRef : "",
        codePaths: stringArray(opts.codePaths),
        experimentId: typeof opts.experimentId === "string" ? opts.experimentId : undefined,
      });
    },

    async shutdown(): Promise<void> {
      await jobs.shutdown();
    },
  } as Provider;
}

/** 记录一次真实执行的环境快照：解析器、平台、代码提交与数据来源。 */
function recordEnvironment(input: {
  store: RuntimeSwarmStore;
  job: ProcessJob;
  cfg: RuntimeConfig;
  datasetRef: string;
  codePaths?: string[];
  experimentId?: string;
}): ResearchArtifact {
  const workspacePath = input.job.workspacePath;
  mkdirSync(workspacePath, { recursive: true });
  const git = spawnSync("git", ["rev-parse", "HEAD"], { cwd: input.cfg.repoRoot, encoding: "utf8", windowsHide: true });
  const codeFiles = (input.codePaths ?? []).map((file) => ({
    path: file,
    exists: existsSync(file),
    ...(existsSync(file) ? { hash: hashFileSync(file) } : {}),
  }));
  const datasets = input.datasetRef
    ? input.store.readSources().filter((source) => source.locator === input.datasetRef || source.title === path.basename(input.datasetRef))
    : [];
  const file = path.join(workspacePath, "environment.json");
  writeFileSync(file, JSON.stringify({
    capturedAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    jobId: input.job.id,
    runId: input.job.runId,
    ...(input.experimentId === undefined ? {} : { experimentId: input.experimentId }),
    workspacePath,
    gitHead: git.status === 0 ? git.stdout.trim() : null,
    codeFiles,
    datasets: datasets.map((source) => ({ id: source.id, locator: source.locator, version: source.version ?? null, hash: source.hash ?? null })),
  }, null, 2), "utf8");
  // 归属信息由调用方（运行阶段）补齐后登记，避免出现无会话归属的产物
  return {
    id: shortId("art"),
    sessionId: "",
    hostId: input.job.hostId,
    workspacePath,
    runId: input.job.runId,
    ...(input.experimentId === undefined ? {} : { experimentId: input.experimentId }),
    kind: "file",
    relativePath: "environment.json",
    hash: hashFileSync(file),
    createdAt: new Date().toISOString(),
    summary: "执行环境、代码与数据版本",
  };
}

export function createExperimentRunnerPlugin(cfg?: RuntimeConfig): CapabilityPlugin {
  const config = cfg ?? loadConfig();
  // 默认阈值来自配置不适用；此处仅注入 config 供未来扩展 storeDir 场景，暂以样板代码挂钩
  void config;

  return {
    name: "experiment-runner",
    def: {
      service: "experiment.runner",
      methods: ["run", "jobRun", "jobStatus", "jobCheckpoint", "jobStop", "jobResume", "jobLog", "evaluate", "environment"],
      description: "合成微型实验执行器（显式测试模式）与真实作业执行/评估",
    },
    panel: {
      title: "实验执行",
      description: "实验作业运行、断点恢复与指标评估",
      kind: "summary",
    },
    provider: {
      ...createRealExperimentRunner(config),
      run: async (...params: unknown[]): Promise<unknown> => {
        const opts = (params[0] ?? {}) as ExperimentRunnerParams;
        const experimentId = opts.experimentId;
        if (typeof experimentId !== "string") {
          throw new Error(
            `[experiment-runner] experimentId 必须为字符串，收到: ${String(experimentId)}`,
          );
        }

        const runOpts: {
          samples?: number;
          iterations?: number;
          store?: SwarmStore;
        } = {};
        if (opts.samples !== undefined) runOpts.samples = Number(opts.samples);
        if (opts.iterations !== undefined) runOpts.iterations = Number(opts.iterations);
        if (opts.store !== undefined) runOpts.store = opts.store as SwarmStore;

        // seed 有值则用 hashString(String(seed)) 覆盖内建 seed
        if (opts.seed !== undefined) {
          (runOpts as { seed?: number }).seed = hashString(String(opts.seed));
        }

        const { metrics, gates, predictionsFile, predictionsFilePath } =
          await runExperiment(experimentId, runOpts);

        return {
          id: experimentId,
          metrics,
          gates,
          predictions: predictionsFile,
          predictionsFilePath,
        };
      },
    } as Provider,
  };
}

export default createExperimentRunnerPlugin;