/** swarm/audit.ts 单元测试：审计检查项与报告结构。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { runAudit, aggregateAudit, verifyDocReferences, type AuditCheck } from "../src/swarm/audit.ts";

describe("aggregateAudit", () => {
  it("全部通过 → ok=true；任一失败 → ok=false", () => {
    const checks: AuditCheck[] = [
      { id: "a", label: "a", pass: true, detail: "ok" },
      { id: "b", label: "b", pass: false, detail: "bad" },
    ];
    expect(aggregateAudit(checks, { rounds: 1, completed: 1, crashes: 0, approved: 1, invalidated: 0, experiences: 1, outcomes: 1 }, "t").ok).toBe(false);
  });
});

describe("runAudit", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cordis-audit-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("3 轮全部通过审计（稳定 + 一致性 + 复现 + 经验链）", async () => {
    const cfg = loadConfig({ storeDir: dir });
    const report = await runAudit({ rounds: 3, cfg });
    expect(report.rounds).toBe(3);
    expect(report.ok).toBe(true);
    const byId = new Map(report.checks.map((c) => [c.id, c]));
    for (const id of ["no-crash", "verdict-legal", "gates-consistency", "goal-mode-consistency", "experience-recorded", "determinism-reproducible", "feedback-bounded", "intent-alignment", "doc-references"]) {
      expect(byId.get(id)?.pass, id).toBe(true);
    }
    expect(report.summary.completed).toBe(3);
    expect(report.summary.outcomes).toBeGreaterThanOrEqual(3);
  });

  it("out 传入时落盘 JSON", async () => {
    const cfg = loadConfig({ storeDir: dir });
    const out = path.join(dir, "audit-report.json");
    const report = await runAudit({ rounds: 3, cfg, out });
    expect(existsSync(out)).toBe(true);
    expect(report.ok).toBe(true);
  });
});

describe("verifyDocReferences", () => {
  it("仓库内文档存在且引用全部可解析（测试文件/报告字段/命令）", () => {
    const repoRoot = loadConfig().repoRoot;
    const res = verifyDocReferences(repoRoot);
    expect(res.pass, res.detail).toBe(true);
    // 关键报告字段必须可解析（snake_case 与报告 camelCase 规范化对齐）
    for (const f of ["comm_rounds", "makespan", "utilization", "throughput", "consistency_rate", "hung_txs", "double_commit"]) {
      expect(res.detail).not.toContain(f);
    }
  });

  it("文档缺失 → fail", () => {
    const res = verifyDocReferences(path.join(os.tmpdir(), "cordis-no-doc-" + Date.now()));
    expect(res.pass).toBe(false);
    expect(res.detail).toContain("MECHANISM-COMPLETENESS.md");
  });
});
