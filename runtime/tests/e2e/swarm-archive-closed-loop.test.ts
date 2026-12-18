import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../../src/config.ts";
import { resolveWithin } from "../../src/shared/path-containment.ts";
import { startServer, type ServerHandle } from "../../src/server.ts";
import { DeterministicBrain } from "../../src/swarm/brain.ts";
import { SwarmCoordinator } from "../../src/swarm/coordinator.ts";
import { SwarmStore } from "../../src/swarm/store.ts";
import type { SwarmArchive } from "../../src/swarm/types.ts";

interface RpcReply<T = unknown> {
  ok: boolean;
  result?: T;
  error?: string;
}

describe("真实 RPC 存档闭环", () => {
  let dir: string;
  let handle: ServerHandle;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-e2e-archive-"));
    const cfg = loadConfig({
      storeDir: dir,
      experimentSamples: 24,
      bootstrapIterations: 80,
    });
    const coordinator = new SwarmCoordinator({
      cfg,
      store: new SwarmStore(dir),
      brain: new DeterministicBrain(),
    });
    handle = await startServer({ port: 0, coordinator, cfg });
  });

  afterEach(async () => {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function rpc<T>(method: string, params: unknown = {}): Promise<RpcReply<T>> {
    const response = await fetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as RpcReply<T>;
  }

  it("真实执行 create_team → dispatch → archive 并核对全链路", async () => {
    const goal = "真实 RPC 存档闭环校验";
    const created = await rpc<{ team: { id: string; goal: string }; tasks: Array<{ role: string; teamId: string }> }>(
      "swarm.create_team",
      { goal },
    );
    expect(created.ok).toBe(true);
    expect(created.result?.team.goal).toBe(goal);
    expect(created.result?.tasks).toHaveLength(3);
    expect(new Set(created.result?.tasks.map((task) => task.role))).toEqual(new Set(["explorer", "worker", "validator"]));

    const teamId = created.result!.team.id;
    const dispatched = await rpc<{ verdict: string; experiment?: { id: string; metrics: { n: number }; gates: { pass: boolean } } }>(
      "swarm.dispatch",
      { teamId },
    );
    expect(dispatched.ok).toBe(true);
    expect(["approved", "invalidated"]).toContain(dispatched.result?.verdict);
    expect(dispatched.result?.experiment?.id).toBeTruthy();

    const archived = await rpc<SwarmArchive>("swarm.archive");
    expect(archived.ok).toBe(true);
    const archive = archived.result!;
    const team = archive.teams.find((item) => item.id === teamId)!;
    const tasks = archive.tasks.filter((item) => item.teamId === teamId);
    const attempts = archive.attempts.filter((item) => item.teamId === teamId);
    const outcome = archive.outcomes.find((item) => item.teamId === teamId)!;
    const experience = archive.experiences.find((item) => item.teamId === teamId)!;
    const experimentId = dispatched.result!.experiment!.id;
    const experiment = archive.experiments.find((item) => item.id === experimentId)!;
    const eventTypes = archive.events.map((event) => event.type);

    expect(archive.integrity.ok).toBe(true);
    expect(team.goal).toBe(goal);
    expect(team.roles.explorer).toBe(tasks.find((task) => task.role === "explorer")?.id);
    expect(team.roles.worker).toBe(tasks.find((task) => task.role === "worker")?.id);
    expect(team.roles.validator).toBe(tasks.find((task) => task.role === "validator")?.id);
    expect(attempts.map((attempt) => attempt.role)).toEqual(expect.arrayContaining(["explorer", "worker", "validator"]));
    expect(eventTypes).toEqual(expect.arrayContaining(["swarm:team_created", "swarm:experiment_done", "swarm:gate_result"]));
    expect(outcome.goal).toBe(goal);
    expect(experience.outcomeId).toBe(outcome.id);
    expect(experience.experimentId).toBe(experimentId);
    expect(experiment.valid).toBe(true);
    expect(experiment.input).toEqual({ id: experimentId, samples: 24, iterations: 80, seed: expect.any(Number), aucMin: 0.7, ciLowerMin: 0.6 });
    expect(experiment.metrics?.n).toBe(experiment.predictionCount);
    expect(experiment.gates?.pass).toBe(outcome.verdict === "approved");
    expect(archive.latest.teamId).toBe(teamId);
    expect(archive.latest.experiment?.id).toBe(experimentId);
    expect(archive.latest.outcome?.id).toBe(outcome.id);
    expect(archive.integrity.files.filter((file) => file.required).every((file) => file.exists && file.readable && file.valid)).toBe(true);
    const experimentDir = resolveWithin(dir, "experiments", experimentId);
    expect(existsSync(path.join(experimentDir, "input.json"))).toBe(true);
    expect(existsSync(path.join(experimentDir, "metrics.json"))).toBe(true);
    expect(existsSync(path.join(experimentDir, "predictions.csv"))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(experimentDir, "input.json"), "utf8"))).toEqual(experiment.input);
    expect(JSON.parse(readFileSync(path.join(experimentDir, "metrics.json"), "utf8"))).toMatchObject({
      id: experimentId,
      input: "input.json",
      predictions: "predictions.csv",
      metrics: experiment.metrics,
      gates: experiment.gates,
    });
    expect(readFileSync(path.join(experimentDir, "predictions.csv"), "utf8").trim().split(/\r?\n/)).toHaveLength(experiment.predictionCount + 1);
  });
});
