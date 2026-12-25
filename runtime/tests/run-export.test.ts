import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server.ts";
import { createRunRecord } from "../src/swarm/research-run.ts";
import type { ResearchPlan, Session } from "../src/swarm/types.ts";

const SESSION_ID = "session-export-test";
const RUN_ID = "run-export-test";
const PLAN_ID = "plan-export-test";

function makePlan(): ResearchPlan {
  return {
    id: PLAN_ID,
    teamId: "team-export-test",
    sessionId: SESSION_ID,
    version: 1,
    intentVersion: 1,
    objective: "验证结果导出",
    hypotheses: [],
    experiments: [{
      id: "exp-baseline",
      title: "基线实验",
      purpose: "baseline",
      datasetRef: "dataset-a",
      modelRef: "model-a",
      codePath: "train.py",
      evaluationCommand: "python train.py",
      metrics: ["accuracy"],
    }],
    resourceAssignments: [],
    evidenceCriteria: ["experiment.metrics"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("swarm.run.export", () => {
  let dir = "";
  let handle: ServerHandle;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-run-export-"));
    resetResearchServices();
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        agentWorkspaceRoot: path.join(dir, "workspaces"),
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "jobs"), maxConcurrentJobs: 1 }],
      }),
    });
    const workspacePath = path.join(dir, "selected-workspace");
    const session: Session = {
      id: SESSION_ID,
      mode: "research",
      teamId: "team-export-test",
      title: "导出验收",
      workspacePath,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    handle.services.store.upsertSession(session);
    handle.services.store.upsertPlan(makePlan());
    const run = createRunRecord({
      teamId: "team-export-test",
      sessionId: SESSION_ID,
      planId: PLAN_ID,
      planVersion: 1,
      intentVersion: 1,
      now: "2026-01-01T00:00:00.000Z",
    });
    handle.services.store.createRun({ ...run, id: RUN_ID, status: "completed", stage: "deliver" });
    handle.services.store.appendMetric({
      id: "metric-export-1",
      runId: RUN_ID,
      experimentId: "exp-baseline",
      artifactId: "artifact-evidence",
      metricName: "accuracy",
      value: 0.91,
      unit: "1",
      split: "test",
      datasetRef: "dataset-a",
      evaluationCommand: "python train.py",
      recordedAt: "2026-01-01T00:00:00.000Z",
    });
    const executionsDir = path.join(handle.services.store.dir, "executions");
    const metric = handle.services.store.readMetrics({ runId: RUN_ID })[0]!;
    mkdirSync(executionsDir, { recursive: true });
    writeFileSync(path.join(executionsDir, `${RUN_ID}.json`), JSON.stringify({
      executions: [{
        attempt: 1,
        experimentId: "exp-baseline",
        purpose: "baseline",
        jobId: "job-export-test",
        status: "succeeded",
        exitCode: 0,
        metrics: [metric],
        artifacts: [],
        command: "python train.py",
      }],
      resources: {},
      attempts: { "exp-baseline": 1 },
      failures: {},
    }), "utf8");
  });

  afterEach(async () => {
    await handle.close();
    resetResearchServices();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  async function exportAs(format: "md" | "csv" | "pdf" | "docx") {
    const response = await fetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "swarm.run.export", params: { sessionId: SESSION_ID, runId: RUN_ID, format } }),
    });
    return await response.json() as { ok: boolean; error?: string; result?: { absolutePath: string; artifact: { id: string; relativePath: string; sessionId: string; runId: string } } };
  }

  it("生成四种文件并登记到当前会话产物", async () => {
    const markdown = await exportAs("md");
    expect(markdown.ok, markdown.error).toBe(true);
    expect(markdown.result?.artifact).toMatchObject({ sessionId: SESSION_ID, runId: RUN_ID, relativePath: `exports/实验结果-${RUN_ID}.md` });
    expect(existsSync(markdown.result!.absolutePath)).toBe(true);
    expect(readFileSync(markdown.result!.absolutePath, "utf8")).toContain("accuracy = 0.91 1");

    const csv = await exportAs("csv");
    expect(csv.ok, csv.error).toBe(true);
    expect(readFileSync(csv.result!.absolutePath, "utf8")).toContain('"exp-baseline","基线实验","succeeded","accuracy","0.91","1"');

    const pdf = await exportAs("pdf");
    expect(pdf.ok, pdf.error).toBe(true);
    expect(readFileSync(pdf.result!.absolutePath).subarray(0, 4).toString("ascii")).toBe("%PDF");

    const docx = await exportAs("docx");
    expect(docx.ok, docx.error).toBe(true);
    expect(readFileSync(docx.result!.absolutePath).subarray(0, 2).toString("ascii")).toBe("PK");

    const artifacts = handle.services.store.readArtifacts({ sessionId: SESSION_ID, runId: RUN_ID });
    expect(artifacts.map(item => item.relativePath)).toEqual([
      `exports/实验结果-${RUN_ID}.md`,
      `exports/实验结果-${RUN_ID}.csv`,
      `exports/实验结果-${RUN_ID}.pdf`,
      `exports/实验结果-${RUN_ID}.docx`,
    ]);
  });

  it("拒绝跨会话导出运行结果", async () => {
    const response = await fetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "swarm.run.export", params: { sessionId: "session-other", runId: RUN_ID, format: "md" } }),
    });
    const reply = await response.json() as { ok: boolean; code?: string };
    expect(reply).toMatchObject({ ok: false, code: "ACCESS_DENIED" });
  });
});
