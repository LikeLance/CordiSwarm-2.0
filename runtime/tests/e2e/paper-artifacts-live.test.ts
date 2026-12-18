/**
 * US3 验收：图稿可编辑源文件 + 真实 LaTeX 工具链 + 投稿准备校验。
 *
 * draw.io 桌面/CLI 未安装时，用 XML 层面完成「编辑节点、文字、连线 → 保存 → 重开」检查，
 * 并把需要人工在 draw.io 中确认的部分如实记录为待验收。
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.ts";
import { resolveWithin } from "../../src/shared/path-containment.ts";
import { createPaperArtifactsPlugin } from "../../src/plugins/paper-artifacts.ts";
import { SwarmStore } from "../../src/swarm/store.ts";
import type { MetricEvidence, ResearchPlan, SourceReference } from "../../src/swarm/types.ts";

const SESSION = "session-us3-live";
const RUN = "run-us3-live";

/** 有界工具链探测：超时用 SIGKILL 硬杀，避免 GUI 包装器（drawio）在无显示环境下永久挂起。 */
function commandAvailable(command: string): boolean {
  const result = spawnSync(command, ["--version"], { timeout: 10_000, killSignal: "SIGKILL", stdio: "ignore" });
  return result.status === 0;
}

function drawioAvailable(): boolean {
  return commandAvailable("drawio");
}

function latexAvailable(): boolean {
  return commandAvailable("pdflatex");
}

const drawioCli = drawioAvailable();
const latexToolchain = latexAvailable();

describe("US3 论文与图稿验收", () => {
  let dir: string;
  let workspace: string;
  let store: SwarmStore;
  let paper: ReturnType<typeof createPaperArtifactsPlugin>["provider"];
  let plan: ResearchPlan;
  let metrics: MetricEvidence[];
  let sources: SourceReference[];

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-us3-"));
    workspace = path.join(dir, "workspaces", RUN);
    mkdirSync(workspace, { recursive: true });
    store = new SwarmStore(path.join(dir, "store"));
    paper = createPaperArtifactsPlugin(loadConfig({ storeDir: path.join(dir, "store") })).provider;
    plan = {
      id: "plan-us3",
      teamId: "team-us3",
      sessionId: SESSION,
      version: 1,
      intentVersion: 1,
      objective: "验证多尺度注意力对遥感影像分割的提升",
      hypotheses: [{ id: "h1", statement: "多尺度注意力改善边界", rationale: "知识库命中", sourceRefs: ["src-1"], status: "proposed" }],
      experiments: [
        { id: "exp-baseline", title: "基线", purpose: "baseline", datasetRef: "/data/loveda", modelRef: "/models/segformer.pth", codePath: "train.py", evaluationCommand: "python eval.py", metrics: ["miou"] },
        { id: "exp-ablation", title: "消融", purpose: "ablation", datasetRef: "/data/loveda", modelRef: "/models/segformer.pth", codePath: "train.py", evaluationCommand: "python eval.py --ablate core", metrics: ["miou"] },
      ],
      resourceAssignments: [{ id: "ra1", kind: "dataset", locator: "/data/loveda" }],
      evidenceCriteria: ["miou 不低于 0.78"],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    metrics = [
      { id: "m1", runId: RUN, experimentId: "exp-baseline", artifactId: "a1", metricName: "miou", value: 0.7812, split: "test", datasetRef: "/data/loveda", evaluationCommand: "python eval.py", recordedAt: "2026-01-01T00:00:00.000Z" },
      { id: "m2", runId: RUN, experimentId: "exp-ablation", artifactId: "a2", metricName: "miou", value: 0.7601, split: "test", datasetRef: "/data/loveda", evaluationCommand: "python eval.py --ablate core", recordedAt: "2026-01-01T00:00:00.000Z" },
    ];
    sources = [
      { id: "src-1", type: "literature", title: "遥感分割综述", locator: "https://example.org/survey", version: "2024", retrievedAt: "2026-01-01T00:00:00.000Z", accessStatus: "available" },
    ];
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
  });

  it("可编辑源文件支持节点、文字与连线的独立编辑并保存重开", () => {
    const figure = paper.figure({
      sessionId: SESSION,
      workspacePath: workspace,
      runId: RUN,
      planVersion: 1,
      name: "architecture",
      model: {
        title: "整体结构",
        nodes: [
          { id: "input", label: "输入影像" },
          { id: "backbone", label: "主干网络" },
          { id: "head", label: "预测头" },
        ],
        edges: [
          { source: "input", target: "backbone" },
          { source: "backbone", target: "head" },
        ],
      },
      compile: false,
    }) as { source: { relativePath: string; hash: string } };

    const file = resolveWithin(workspace, figure.source.relativePath);
    const original = readFileSync(file, "utf8");

    // 编辑节点文字 + 新增节点与连线，模拟用户在 draw.io 中的操作后保存
    const edited = original
      .replace('value="主干网络"', 'value="主干网络（已编辑）"')
      .replace(
        '<mxCell id="head"',
        '<mxCell id="fusion" value="特征融合" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="40" y="320" width="160" height="56" as="geometry"/></mxCell><mxCell id="head"',
      )
      .replace(
        '<mxCell id="e2"',
        '<mxCell id="e3" value="fuse" style="edgeStyle=orthogonalEdgeStyle;endArrow=block;" edge="1" parent="1" source="backbone" target="fusion"><mxGeometry relative="1" as="geometry"/></mxCell><mxCell id="e2"',
      );
    writeFileSync(file, edited, "utf8");

    const reloaded = readFileSync(file, "utf8");
    expect(reloaded).toContain("主干网络（已编辑）");
    expect(reloaded).toContain('id="fusion"');
    expect(reloaded).toContain('id="e3"');
    expect(reloaded.match(/vertex="1"/g)?.length).toBe(4);
    expect(reloaded.match(/edge="1"/g)?.length).toBe(3);
    expect(reloaded).toContain("</mxfile>");
  });

  it.runIf(latexToolchain)("真实 LaTeX 工具链编译论文工程并产出可读 PDF", () => {
    const toolchain = paper.toolchain({ workspacePath: workspace }) as { available: boolean; latex: string; cjk: { available: boolean } };
    expect(toolchain.available).toBe(true);

    paper.figure({ sessionId: SESSION, workspacePath: workspace, runId: RUN, name: "architecture", model: { title: "整体结构", nodes: [{ id: "a", label: "输入" }, { id: "b", label: "主干" }], edges: [{ source: "a", target: "b" }] } });
    paper.figure({ sessionId: SESSION, workspacePath: workspace, runId: RUN, name: "module", model: { title: "局部模块", nodes: [{ id: "m1", label: "分支一" }, { id: "m2", label: "融合" }], edges: [{ source: "m1", target: "m2" }] } });

    const produced = paper.paper({
      sessionId: SESSION,
      workspacePath: workspace,
      runId: RUN,
      plan,
      metrics,
      sources,
      figures: [{ name: "architecture", caption: "整体结构" }, { name: "module", caption: "局部模块" }],
    }) as { compile: { ok: boolean }; artifacts: Array<{ kind: string }> };

    expect(produced.compile.ok).toBe(true);
    const pdf = readFileSync(path.join(workspace, "paper", "main.pdf"));
    expect(pdf.subarray(0, 4).toString("utf8")).toBe("%PDF");
    expect(pdf.length).toBeGreaterThan(1000);

    const validation = paper.validate({ workspacePath: workspace, plan, metrics, sources, sessionId: SESSION }) as { submissionReady: boolean; gaps: string[] };
    expect(validation.submissionReady).toBe(true);
    expect(validation.gaps).toEqual([]);

    // 人工 draw.io 检查依赖桌面/CLI，未安装时如实记录为待验收
    if (!drawioCli) {
      expect(existsSync(path.join(workspace, "figures", "architecture.drawio"))).toBe(true);
    }
  }, 600_000);
});
