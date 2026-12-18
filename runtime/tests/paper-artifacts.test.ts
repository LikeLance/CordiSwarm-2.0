/** paper-artifacts 契约测试：结构映射、引用完整性、模板/编译器缺失与产物归属。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { latexCommands } from "./helpers/latex-stub.ts";
import { registerBuiltinCapabilities } from "../src/capabilities/builtins.ts";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { createPaperArtifactsPlugin, figureToDrawio, figureToTex } from "../src/plugins/paper-artifacts.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import type { MetricEvidence, ResearchPlan, SourceReference } from "../src/swarm/types.ts";

const SESSION = "session-paper-1";
const RUN = "run-paper-1";

const MODEL = {
  title: "多尺度分割网络",
  nodes: [
    { id: "input", label: "输入影像" },
    { id: "backbone", label: "主干网络" },
    { id: "module1", label: "多尺度注意力" },
    { id: "head", label: "预测头" },
  ],
  edges: [
    { source: "input", target: "backbone" },
    { source: "backbone", target: "module1", label: "ablation" },
    { source: "module1", target: "head" },
  ],
};

describe("paper-artifacts", () => {
  let dir: string;
  let store: SwarmStore;
  let paper: ReturnType<typeof createPaperArtifactsPlugin>["provider"];
  let workspace: string;
  let plan: ResearchPlan;
  let metrics: MetricEvidence[];
  let sources: SourceReference[];

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-paper-"));
    workspace = path.join(dir, "workspaces", RUN);
    mkdirSync(workspace, { recursive: true });
    store = new SwarmStore(path.join(dir, "store"));
    const latex = latexCommands(dir);
    paper = createPaperArtifactsPlugin(loadConfig({
      storeDir: path.join(dir, "store"),
      latexCommand: latex.latex,
      cjkLatexCommand: latex.cjk,
    })).provider;

    plan = {
      id: "plan-paper-1",
      teamId: "team-paper-1",
      sessionId: SESSION,
      version: 1,
      intentVersion: 1,
      objective: "验证多尺度注意力对遥感影像分割的提升",
      hypotheses: [{ id: "h1", statement: "多尺度注意力改善边界", rationale: "知识库 R001", sourceRefs: ["src-1"], status: "proposed" }],
      experiments: [
        {
          id: "exp-baseline",
          title: "基线",
          purpose: "baseline",
          datasetRef: "/data/loveda",
          modelRef: "/models/segformer.pth",
          codePath: "train.py",
          evaluationCommand: "python eval.py",
          metrics: ["miou"],
        },
        {
          id: "exp-compare",
          title: "对比",
          purpose: "comparison",
          datasetRef: "/data/loveda",
          modelRef: "/models/segformer.pth",
          codePath: "train.py",
          evaluationCommand: "python eval.py",
          metrics: ["miou"],
        },
      ],
      resourceAssignments: [{ id: "ra1", kind: "dataset", locator: "/data/loveda" }],
      figureStandard: "结构正确、文字清楚；交付 drawio 源文件与论文用图 PDF",
      evidenceCriteria: ["miou"],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    metrics = [
      { id: "m1", runId: RUN, experimentId: "exp-baseline", artifactId: "a1", metricName: "miou", value: 0.7812, split: "test", datasetRef: "/data/loveda", evaluationCommand: "python eval.py", recordedAt: "2026-01-01T00:00:00.000Z" },
      { id: "m2", runId: RUN, experimentId: "exp-compare", artifactId: "a2", metricName: "miou", value: 0.8123, split: "test", datasetRef: "/data/loveda", evaluationCommand: "python eval.py", recordedAt: "2026-01-01T00:00:00.000Z" },
    ];
    sources = [
      { id: "src-1", type: "literature", title: "TGRS 场景分割综述", locator: "https://example.org/survey", version: "2024", retrievedAt: "2026-01-01T00:00:00.000Z", accessStatus: "available" },
    ];
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
  });

  it("图节点/连线与模型结构一一映射，draw.io 与论文用图同结构", () => {
    const drawio = figureToDrawio(MODEL);
    for (const node of MODEL.nodes) expect(drawio).toContain(`value="${node.label}"`);
    for (const edge of MODEL.edges) {
      expect(drawio).toContain(`source="${edge.source}"`);
      expect(drawio).toContain(`target="${edge.target}"`);
    }
    expect(drawio).toContain("<mxGraphModel");
    expect(drawio.match(/vertex="1"/g)?.length).toBe(MODEL.nodes.length);
    expect(drawio.match(/edge="1"/g)?.length).toBe(MODEL.edges.length);

    const tex = figureToTex(MODEL);
    for (const node of MODEL.nodes) expect(tex).toContain("{" + node.label + "}");
    expect(tex.match(/\\draw\[->\]/g)?.length).toBe(MODEL.edges.length);
  });

  it("生成可编辑源文件与同结构论文用图并登记归属", () => {
    const produced = paper.figure({
      sessionId: SESSION,
      workspacePath: workspace,
      runId: RUN,
      planVersion: 1,
      intentVersion: 1,
      name: "architecture",
      model: MODEL,
    }) as { source: { id: string; kind: string; hash: string; summary?: string; sessionId: string; runId?: string; planVersion?: number }; export?: { id: string; kind: string; sourceRef?: string }; summary: { nodes: number; edges: number } };

    expect(produced.source.kind).toBe("drawio");
    expect(produced.source.sessionId).toBe(SESSION);
    expect(produced.source.runId).toBe(RUN);
    expect(produced.source.planVersion).toBe(1);
    expect(produced.source.hash.length).toBeGreaterThan(10);
    expect(produced.summary).toMatchObject({ nodes: MODEL.nodes.length, edges: MODEL.edges.length });
    expect(produced.export?.kind).toBe("figure");
    expect(produced.export?.sourceRef).toBe(produced.source.id);

    const drawioFile = path.join(workspace, "figures", "architecture.drawio");
    const pdfFile = path.join(workspace, "figures", "architecture.pdf");
    expect(existsSync(drawioFile)).toBe(true);
    expect(readFileSync(drawioFile, "utf8")).toContain("多尺度注意力");
    expect(existsSync(pdfFile)).toBe(true);
  }, 120_000);

  it("论文工程包含正文、结果表与引用，编译产出 PDF 与日志", () => {
    paper.figure({ sessionId: SESSION, workspacePath: workspace, runId: RUN, name: "architecture", model: MODEL });
    paper.figure({ sessionId: SESSION, workspacePath: workspace, runId: RUN, name: "module", model: { ...MODEL, title: "局部模块" } });

    const produced = paper.paper({
      sessionId: SESSION,
      workspacePath: workspace,
      runId: RUN,
      plan,
      metrics,
      sources,
      figures: [{ name: "architecture", caption: "整体结构" }, { name: "module", caption: "局部模块" }],
      templateRef: "ieee-tgrs",
    }) as { artifacts: Array<{ kind: string; relativePath: string; runId?: string }>; compile: { ok: boolean; log: string } };


    expect(produced.compile.ok).toBe(true);
    const kinds = produced.artifacts.map((artifact) => artifact.kind);
    expect(kinds).toContain("latex");
    expect(kinds).toContain("bibliography");
    expect(kinds).toContain("pdf");
    expect(produced.artifacts.every((artifact) => artifact.runId === RUN)).toBe(true);

    const tex = readFileSync(path.join(workspace, "paper", "main.tex"), "utf8");
    expect(tex).toContain("验证多尺度注意力");
    expect(tex).toContain("0.8123");
    expect(tex).toContain("\\cite{ref1}");
    expect(readFileSync(path.join(workspace, "paper", "references.bib"), "utf8")).toContain("example.org/survey");
    const pdf = readFileSync(path.join(workspace, "paper", "main.pdf"));
    expect(pdf.length).toBeGreaterThan(1000);
    expect(pdf.subarray(0, 4).toString("utf8")).toBe("%PDF");
    expect(existsSync(path.join(workspace, "paper", "compile.log"))).toBe(true);
  }, 300_000);

  it("校验实验覆盖、图稿一致与引用可追溯，缺项给出差距", () => {
    paper.figure({ sessionId: SESSION, workspacePath: workspace, runId: RUN, name: "architecture", model: MODEL });
    paper.figure({ sessionId: SESSION, workspacePath: workspace, runId: RUN, name: "module", model: { ...MODEL, title: "局部模块" } });
    paper.paper({
      sessionId: SESSION,
      workspacePath: workspace,
      runId: RUN,
      plan,
      metrics,
      sources,
      figures: [{ name: "architecture", caption: "整体结构" }, { name: "module", caption: "局部模块" }],
    });

    const ok = paper.validate({ workspacePath: workspace, plan, metrics, sources, sessionId: SESSION }) as { submissionReady: boolean; gaps: string[]; checks: Array<{ id: string; ok: boolean }> };
    expect(ok.submissionReady).toBe(true);
    expect(ok.gaps).toEqual([]);
    expect(ok.checks.map((check) => check.id)).toEqual(["experiment.coverage", "figures.editable", "citations.traceable", "conclusion.evidence", "paper.compiled", "figures.standard"]);
    expect(ok.checks.find((check) => check.id === "figures.standard")?.ok).toBe(true);
    expect(ok.checks.find((check) => check.id === "figures.standard")?.detail).toContain("论文用图 2 个");

    const partial = paper.validate({ workspacePath: workspace, plan, metrics: metrics.slice(0, 1), sources, sessionId: SESSION }) as { submissionReady: boolean; gaps: string[] };
    expect(partial.submissionReady).toBe(false);
    expect(partial.gaps.join(" ")).toContain("exp-compare");

    const noSource = paper.validate({ workspacePath: workspace, plan, metrics, sources: [], sessionId: SESSION }) as { submissionReady: boolean; gaps: string[] };
    expect(noSource.submissionReady).toBe(false);
    expect(noSource.gaps.join(" ")).toContain("引用");

    const tampered = path.join(workspace, "figures", "module.drawio");
    writeFileSync(tampered, "<mxfile/>", "utf8");
    const changed = paper.validate({ workspacePath: workspace, plan, metrics, sources, sessionId: SESSION }) as { submissionReady: boolean; gaps: string[] };
    expect(changed.submissionReady).toBe(false);
    expect(changed.gaps.join(" ")).toContain("内容摘要一致");
  }, 300_000);

  it("编译器缺失或编译失败时如实报错，不产出 PDF 产物", () => {
    const missing = createPaperArtifactsPlugin(
      loadConfig({ storeDir: path.join(dir, "store"), latexCommand: "no-such-latex-binary", cjkLatexCommand: "no-such-latex-binary" }),
    ).provider;
    expect(() => missing.figure({ sessionId: SESSION, workspacePath: workspace, name: "broken", model: MODEL })).toThrowError(/未找到 LaTeX 编译器/);

    const failing = createPaperArtifactsPlugin(
      loadConfig({ storeDir: path.join(dir, "store"), latexCommand: process.execPath, cjkLatexCommand: process.execPath }),
    ).provider;
    const produced = failing.paper({
      sessionId: SESSION,
      workspacePath: path.join(workspace, "failing"),
      runId: RUN,
      plan,
      metrics,
      sources,
      figures: [],
    }) as { artifacts: Array<{ kind: string }>; compile: { ok: boolean; code: number | null } };
    expect(produced.compile.ok).toBe(false);
    expect(produced.artifacts.some((artifact) => artifact.kind === "pdf")).toBe(false);

    const toolchain = missing.toolchain({ workspacePath: workspace }) as { available: boolean; cjk: { available: boolean } };
    expect(toolchain.available).toBe(false);
    expect(typeof toolchain.cjk.available).toBe("boolean");
  }, 300_000);

  it("产物按会话归属登记，跨会话不可见", () => {
    paper.figure({ sessionId: SESSION, workspacePath: workspace, runId: RUN, name: "architecture", model: MODEL, compile: false });
    expect(store.readArtifacts({ sessionId: SESSION })).toHaveLength(1);
    expect(store.readArtifacts({ sessionId: "other-session" })).toHaveLength(0);
    expect(store.readArtifacts({ runId: RUN })[0].kind).toBe("drawio");
  });

  it("能力在内置登记表中注册", () => {
    const registry = new CapabilityRegistry();
    registerBuiltinCapabilities(registry, loadConfig({ storeDir: path.join(dir, "store") }));
    const def = registry.describe().find((item) => item.name === "paper-artifacts")?.def;
    expect(def?.service).toBe("paper.artifacts");
    expect(def?.methods).toEqual(["toolchain", "figure", "paper", "validate"]);
  });
});