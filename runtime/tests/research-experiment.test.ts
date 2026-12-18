/** experiment-runner 真实作业与评估契约测试。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { createExperimentRunnerPlugin } from "../src/plugins/experiment-runner.ts";
import { SwarmStore } from "../src/swarm/store.ts";

const RUN_ID = "run-exp-1";

describe("experiment-runner", () => {
  let dir: string;
  let store: SwarmStore;
  let runner: ReturnType<typeof createExperimentRunnerPlugin>["provider"];
  let workspace: string;

  async function waitFor<T>(fn: () => T | undefined, timeoutMs = 30_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = fn();
      if (value !== undefined) return value;
      if (Date.now() > deadline) throw new Error("waitFor 超时");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-exp-"));
    store = new SwarmStore(path.join(dir, "store"));
    workspace = path.join(dir, "workspaces", RUN_ID);
    mkdirSync(workspace, { recursive: true });
    runner = createExperimentRunnerPlugin(
      loadConfig({
        storeDir: path.join(dir, "store"),
        jobWorkspaceRoot: path.join(dir, "workspaces"),
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "workspaces"), maxConcurrentJobs: 2 }],
      }),
    ).provider;
  });

  afterEach(async () => {
    try {
      await runner?.shutdown?.();
    } catch {
      // 插件不暴露 shutdown 时忽略
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("显式测试模式：合成实验路径保持可用", async () => {
    const result = (await runner.run({ experimentId: "exp-test-mode", samples: 24, iterations: 40, store })) as {
      metrics: { auc: number };
      gates: { pass: boolean };
      predictions: string;
    };
    expect(result.metrics.auc).toBeGreaterThan(0);
    expect(typeof result.gates.pass).toBe("boolean");
    expect(result.predictions).toContain("exp-test-mode");
  });

  it("真实作业模式：启动实际训练命令并保存环境/代码版本", async () => {
    const trainer = path.join(workspace, "train.mjs");
    writeFileSync(
      trainer,
      "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[2], JSON.stringify({ miou: 0.8123, f1: 0.77 }));",
      "utf8",
    );

    const started = (await runner["jobRun"]({
      runId: RUN_ID,
      experimentId: "exp-1",
      executable: process.execPath,
      args: [trainer, "metrics.json"],
      workspacePath: RUN_ID,
      startKey: "exp-1-run",
    })) as { job: { id: string; status: string; hostId: string }; environment: { relativePath: string; runId?: string } };

    expect(started.job.status).toBe("running");
    expect(started.job.hostId).toBe("local");
    expect(started.environment.relativePath).toBe("environment.json");

    const finished = await waitFor(() => {
      const status = runner["jobStatus"](started.job.id) as { job: { status: string; exitCode?: number | null } };
      return ["succeeded", "failed"].includes(status.job.status) ? status : undefined;
    });
    expect(finished.job.status).toBe("succeeded");
    expect(finished.job.exitCode).toBe(0);

    const environment = JSON.parse(
      (await import("node:fs")).readFileSync(path.join(workspace, "environment.json"), "utf8"),
    ) as { node: string; platform: string; jobId: string; gitHead: string | null };
    expect(environment.node).toBe(process.version);
    expect(environment.jobId).toBe(started.job.id);
    expect(environment.platform).toContain(process.platform);
  });

  it("评估：按任务自定义指标写入 MetricEvidence", async () => {
    const metricsFile = path.join(workspace, "metrics.json");
    writeFileSync(metricsFile, JSON.stringify({ miou: 0.8123, f1: 0.77, loss: 0.31 }), "utf8");

    const evaluated = runner.evaluate({
      runId: RUN_ID,
      experimentId: "exp-1",
      metricsFile,
      datasetRef: "/data/loveda",
      evaluationCommand: "python eval.py --metric miou",
      split: "test",
      seed: 7,
    }) as { metrics: Array<{ metricName: string; value: number; split: string; seed?: number }> };

    expect(evaluated.metrics.map((metric) => metric.metricName).sort()).toEqual(["f1", "loss", "miou"]);
    expect(evaluated.metrics.find((metric) => metric.metricName === "miou")?.value).toBeCloseTo(0.8123, 4);
    expect(evaluated.metrics.every((metric) => metric.split === "test")).toBe(true);
    expect(store.readMetrics({ runId: RUN_ID })).toHaveLength(3);
  });

  it("评估文件缺失、损坏或缺少数值指标时如实报错", () => {
    const missing = () => runner.evaluate({ runId: RUN_ID, metricsFile: path.join(workspace, "nope.json") });
    expect(missing).toThrowError(/不存在/);

    const broken = path.join(workspace, "broken.json");
    writeFileSync(broken, "{ not json", "utf8");
    expect(() => runner.evaluate({ runId: RUN_ID, metricsFile: broken })).toThrowError(/解析失败/);

    const empty = path.join(workspace, "empty.json");
    writeFileSync(empty, JSON.stringify({ note: "no metrics" }), "utf8");
    expect(() => runner.evaluate({ runId: RUN_ID, metricsFile: empty })).toThrowError(/不完整/);
  });

  it("真实作业失败时保留退出码与日志", async () => {
    const failing = path.join(workspace, "fail.mjs");
    writeFileSync(failing, "console.error('boom'); process.exit(2);", "utf8");
    const started = (await runner["jobRun"]({
      runId: RUN_ID,
      executable: process.execPath,
      args: [failing],
      workspacePath: RUN_ID,
      startKey: "exp-fail",
    })) as { job: { id: string } };

    const finished = await waitFor(() => {
      const status = runner["jobStatus"](started.job.id) as { job: { status: string; exitCode?: number | null } };
      return status.job.status === "failed" ? status : undefined;
    });
    expect(finished.job.exitCode).toBe(2);

    const log = runner["jobLog"](started.job.id, {}) as { text: string };
    expect(log.text).toContain("boom");
  });

  it("重复启动防护与停止回执", async () => {
    const long = path.join(workspace, "long.mjs");
    writeFileSync(long, "setTimeout(() => {}, 30000);", "utf8");
    const first = (await runner["jobRun"]({
      runId: RUN_ID,
      executable: process.execPath,
      args: [long],
      workspacePath: RUN_ID,
      startKey: "same-key",
    })) as { job: { id: string } };
    const second = (await runner["jobRun"]({
      runId: RUN_ID,
      executable: process.execPath,
      args: [long],
      workspacePath: RUN_ID,
      startKey: "same-key",
    })) as { job: { id: string } };
    expect(second.job.id).toBe(first.job.id);

    const stopped = (await runner["jobStop"](first.job.id)) as { status: string };
    expect(stopped.status).toBe("stopped");
    const after = runner["jobStatus"](first.job.id) as { alive: boolean };
    expect(after.alive).toBe(false);
  });
});