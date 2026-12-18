/** src/swarm/synthetic-experiment.ts（runExperiment）单元测试。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runExperiment } from "../src/swarm/synthetic-experiment.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import { loadConfig } from "../src/config.ts";

describe("runExperiment", () => {
  it("同 id 两次 runExperiment（不传 store）→ metrics 完全一致（确定性）", async () => {
    const a = await runExperiment("exp-test");
    const b = await runExperiment("exp-test");
    expect(JSON.stringify(a.metrics)).toBe(JSON.stringify(b.metrics));
  });

  it("默认参数下 metrics：auc 在 0.70~0.90、n=samples、ci 下界<上界", async () => {
    const samples = loadConfig().experimentSamples ?? 120;
    const r = await runExperiment("exp-test");
    expect(r.metrics.n).toBe(samples);
    expect(r.metrics.auc).toBeGreaterThanOrEqual(0.7);
    expect(r.metrics.auc).toBeLessThanOrEqual(0.9);
    expect(r.metrics.ci95[0]).toBeLessThan(r.metrics.ci95[1]);
  });

  it("默认参数 gates.pass=true 且 reasons=[]", async () => {
    const r = await runExperiment("exp-test");
    expect(r.gates.pass).toBe(true);
    expect(r.gates.reasons).toEqual([]);
  });

  it("aucMin:0.9999 时 gates.pass=false 且 reasons 非空", async () => {
    const r = await runExperiment("exp-test", { aucMin: 0.9999 });
    expect(r.gates.pass).toBe(false);
    expect(r.gates.reasons.length).toBeGreaterThan(0);
    const rOk = await runExperiment("exp-test", { aucMin: 0.9999 });
    expect(rOk.gates).toEqual(r.gates);
  });

  it("传 store 时落盘 predictions.csv / metrics.json，内容与返回 metrics 一致", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "cordis-exp-"));
    try {
      const store = new SwarmStore(dir);
      const samples = 12;
      const r = await runExperiment("exp-files", { samples, store });

      expect(r.predictionsFilePath).not.toBe("virtual");
      expect(existsSync(r.predictionsFilePath)).toBe(true);

      // predictions.csv 行数 = samples + 1（含表头）
      const csvText = readFileSync(r.predictionsFilePath, "utf8");
      const rows = csvText.split("\n").filter((l) => l.trim().length > 0);
      expect(rows).toHaveLength(samples + 1);
      expect(rows[0]).toBe("sample_id,pred,true");

      // metrics.json 可读且 auc 与返回一致
      const metricsPath = path.join(store.experimentDir("exp-files"), "metrics.json");
      expect(existsSync(metricsPath)).toBe(true);
      const saved = JSON.parse(readFileSync(metricsPath, "utf8"));
      expect(saved.metrics.auc).toBe(r.metrics.auc);
      expect(saved.id).toBe("exp-files");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});