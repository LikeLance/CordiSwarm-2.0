import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  PROTOCOL_RUN_SEED,
  buildProtocolAgents,
  buildProtocolScenarios,
  runProtocolEvolution,
} from "../../src/distributed/protocol-evolution.ts";

function tempOutputDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "cordiswarm-protocol-evolution-"));
}

describe("protocol-evolution", () => {
  it("builds the required heterogeneous agents and task scenarios", () => {
    const agents = buildProtocolAgents();
    const scenarios = buildProtocolScenarios();

    expect(agents.map((agent) => agent.role)).toEqual(["planner", "executor", "critic"]);
    expect(new Set(agents.map((agent) => agent.framework)).size).toBe(3);
    expect(scenarios).toHaveLength(3);
    expect(scenarios.map((scenario) => scenario.semantic)).toEqual([
      "sequential-planning",
      "parallel-build",
      "streaming-review",
    ]);
  });

  it("runs the default experiment and writes a reproducible report", () => {
    const report = runProtocolEvolution();
    const reportPath = path.join(process.cwd(), "reports", "protocol-evolution-report.json");

    expect(report.config.seed).toBe(PROTOCOL_RUN_SEED);
    expect(report.config.run_command).toBe(
      "cd runtime && node node_modules/typescript/bin/tsc -p tsconfig.json && node dist/distributed/protocol-evolution.js",
    );
    expect(report.evolution_trajectory).toHaveLength(5);
    expect(report.scenarios).toHaveLength(3);
    expect(report.comparison.message_compression_rate).toBeGreaterThan(0);
    expect(report.comparison.semantic_accuracy_delta).toBeGreaterThan(0);
    expect(report.comparison.latency_reduction_rate).toBeGreaterThan(0);
    expect(report.comparison.parallelism_delta).toBeGreaterThan(0);
    expect(existsSync(reportPath)).toBe(true);
    expect(JSON.parse(readFileSync(reportPath, "utf8"))).toEqual(report);
  });

  it("keeps the same seed reproducible and lets different seeds affect metrics", () => {
    const firstDir = tempOutputDir();
    const secondDir = tempOutputDir();
    const thirdDir = tempOutputDir();

    try {
      const first = runProtocolEvolution({ seed: 123, outDir: firstDir });
      const second = runProtocolEvolution({ seed: 123, outDir: secondDir });
      const third = runProtocolEvolution({ seed: 124, outDir: thirdDir });

      expect(second).toEqual(first);
      expect(third.generated_at).not.toBe(first.generated_at);
      expect(third.comparison).not.toEqual(first.comparison);
      expect(third.scenarios).not.toEqual(first.scenarios);
    } finally {
      rmSync(firstDir, { recursive: true, force: true });
      rmSync(secondDir, { recursive: true, force: true });
      rmSync(thirdDir, { recursive: true, force: true });
    }
  });

  it("supports a short run and rejects invalid experiment parameters", () => {
    const outDir = tempOutputDir();

    try {
      const report = runProtocolEvolution({ rounds: 1, outDir });
      expect(report.evolution_trajectory).toHaveLength(2);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }

    expect(() => runProtocolEvolution({ seed: -1 })).toThrow(/非负整数/);
    expect(() => runProtocolEvolution({ rounds: 0 })).toThrow(/1-20/);
    expect(() => runProtocolEvolution({ rounds: 21 })).toThrow(/1-20/);
  });

  it("supports a configured scenario that keeps text encoding for simple planning", () => {
    const outDir = tempOutputDir();
    const scenario = {
      ...buildProtocolScenarios()[0],
      id: "scenario:text-fallback",
      structuredFields: ["goal"],
      dependencyUrgency: 0.1,
      computeParallelism: 0.2,
      misunderstanding: { ambiguity: 0.1, missingField: 0.1, latentDrift: 0.1 },
    };

    try {
      const report = runProtocolEvolution({ seed: 7, rounds: 1, outDir, scenarios: [scenario] });
      expect(report.config.scenario_count).toBe(1);
      expect(report.scenarios[0]?.encoding).toBe("text");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
