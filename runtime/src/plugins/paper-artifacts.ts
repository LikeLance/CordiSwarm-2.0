import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveWithin } from "../shared/path-containment.ts";
import { spawnSync } from "node:child_process";
import type { RuntimeConfig } from "../config.ts";
import type { CapabilityPlugin, Provider } from "../capabilities/types.ts";
import { SwarmStore, hashFileSync } from "../swarm/store.ts";
import { redactText } from "../swarm/approval.ts";
import { RuntimeError, shortId } from "../swarm/types.ts";
import type { MetricEvidence, ResearchArtifact, ResearchPlan, SourceReference } from "../swarm/types.ts";

/** 图稿输入：真实模型的整体或局部结构。 */
export interface FigureModel {
  title: string;
  nodes: Array<{ id: string; label: string; group?: string }>;
  edges: Array<{ source: string; target: string; label?: string }>;
}

/** 校验项结果：每一项都对应可核查的证据。 */
export interface PaperCheck {
  id: string;
  description: string;
  ok: boolean;
  detail: string;
}

export interface PaperValidation {
  submissionReady: boolean;
  checks: PaperCheck[];
  gaps: string[];
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function texEscape(value: string): string {
  return value
    .replace(/\\/g, "\\textbackslash{}")
    .replace(/([&%$#_{}])/g, "\\$1")
    .replace(/~/g, "\\textasciitilde{}")
    .replace(/\^/g, "\\textasciicircum{}");
}

/** 图结构 → 可编辑 draw.io 源文件（节点、文字、连线均可独立编辑）。 */
export function figureToDrawio(model: FigureModel): string {
  const cells: string[] = ['<mxCell id="0"/>', '<mxCell id="1" parent="0"/>'];
  const columnWidth = 200;
  const rowHeight = 110;
  const perRow = Math.max(1, Math.min(4, model.nodes.length));
  model.nodes.forEach((node, index) => {
    const column = index % perRow;
    const row = Math.floor(index / perRow);
    cells.push(
      `<mxCell id="${xmlEscape(node.id)}" value="${xmlEscape(node.label)}" style="rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;strokeColor=#6c8ebf;" vertex="1" parent="1">` +
        `<mxGeometry x="${40 + column * columnWidth}" y="${40 + row * rowHeight}" width="160" height="56" as="geometry"/></mxCell>`,
    );
  });
  model.edges.forEach((edge, index) => {
    cells.push(
      `<mxCell id="e${index + 1}" value="${xmlEscape(edge.label ?? "")}" style="edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;endArrow=block;" edge="1" parent="1" source="${xmlEscape(edge.source)}" target="${xmlEscape(edge.target)}">` +
        '<mxGeometry relative="1" as="geometry"/></mxCell>',
    );
  });
  return [
    '<mxfile host="cordiswarm" agent="CordiSwarm" version="1.0">',
    `  <diagram id="${xmlEscape(model.title)}" name="${xmlEscape(model.title)}">`,
    '    <mxGraphModel dx="900" dy="700" grid="1" gridSize="10" page="1" pageWidth="1100" pageHeight="850" math="0" shadow="0">',
    '      <root>',
    cells.map((cell) => `        ${cell}`).join("\n"),
    '      </root>',
    '    </mxGraphModel>',
    '  </diagram>',
    '</mxfile>',
    "",
  ].join("\n");
}

/** 同一结构 → 论文用图（TikZ），编译为 PDF 供 LaTeX 引用。 */
export function figureToTex(model: FigureModel, preamble: string[] = []): string {
  const label = (id: string): string => `n${id.replace(/[^a-zA-Z0-9]/g, "_")}`;
  const nodes = model.nodes
    .map((node, index) => {
      const position = index === 0 ? "" : `, right=12mm of ${label(model.nodes[index - 1]!.id)}`;
      return `  \\node[box${position}] (${label(node.id)}) {${texEscape(node.label)}};`;
    })
    .join("\n");
  const edges = model.edges
    .map((edge) => `  \\draw[->] (${label(edge.source)}) -- ${edge.label ? `node[above, font=\\scriptsize]{${texEscape(edge.label)}} ` : ""}(${label(edge.target)});`)
    .join("\n");
  return [
    "\\documentclass[tikz,border=6pt]{standalone}",
    ...preamble,
    "\\usepackage{tikz}",
    "\\usetikzlibrary{positioning,arrows.meta}",
    "\\begin{document}",
    "\\begin{tikzpicture}[",
    "  box/.style={draw, rounded corners, align=center, font=\\small, minimum height=9mm, inner sep=4pt, fill=blue!6},",
    "  >=Latex, node distance=8mm",
    "]",
    nodes,
    edges,
    "\\end{tikzpicture}",
    "\\end{document}",
    "",
  ].join("\n");
}

/**
 * 论文产物能力。
 *
 * - 依据真实模型结构生成整体与局部 draw.io 源文件，并从同一结构编译论文用图，
 *   保存结构摘要与源文件/导出图的对应关系。
 * - 依据真实指标、来源与计划生成 LaTeX 正文、结果表与参考文献，调用参数化编译器
 *   产出 PDF 与编译日志；模板或编译器缺失时如实报错。
 * - 校验实验覆盖、图与模型一致性、引用可追溯与编译完整性，通过后给出投稿准备状态。
 */

/** 核心区分度指标名：用于判断一组实验是否取得非退化结果。 */
const CORE_METRIC_PATTERN = /(f1|accuracy|acc|dice|iou|auc|precision|recall|mae|rmse|loss)/i;

const PAPER_PURPOSE_LABEL: Record<string, string> = {
  baseline: "基线",
  comparison: "对比",
  ablation: "消融",
  main: "主实验",
};

function round4(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 10000) / 10000 : 0;
}

/**
 * 结论段：按实验分组给出可读结论。
 * 每组先说明证据条数与主要指标；核心指标全为 0 时明说未取得区分度，避免把阴性结果写成方法学结论。
 */
export function conclusionParagraphs(metrics: MetricEvidence[], plan: ResearchPlan): string[] {
  const groups = new Map<string, MetricEvidence[]>();
  for (const metric of metrics) {
    const key = metric.experimentId ?? metric.datasetRef;
    groups.set(key, [...(groups.get(key) ?? []), metric]);
  }
  const titleOf = (key: string): string => {
    const experiment = plan.experiments.find((item) => item.id === key);
    if (!experiment) return key;
    return `${PAPER_PURPOSE_LABEL[experiment.purpose] ?? "实验"}：${experiment.title}`;
  };

  const paragraphs: string[] = [];
  let effective = 0;
  for (const [key, items] of groups) {
    const core = items.filter((metric) => CORE_METRIC_PATTERN.test(metric.metricName));
    const picked = (core.length > 0 ? core : items).slice(0, 4);
    const isEffective = picked.some((metric) => Number.isFinite(metric.value) && metric.value !== 0);
    if (isEffective) effective += 1;
    const detail = picked.map((metric) => `${metric.metricName}=${round4(metric.value)}`).join("，");
    const verdict = isEffective ? "取得非退化结果" : "核心指标均为 0，未取得有效区分度";
    const body = `本组在 ${items[0]?.datasetRef ?? "数据集"} 上记录 ${items.length} 项指标，主要指标：${detail || "无"}；${verdict}。`;
    paragraphs.push(`\\paragraph{${texEscape(titleOf(key))}} ${texEscape(body)}`);
  }

  const overview =
    effective > 0
      ? `全文共 ${groups.size} 组实验、${metrics.length} 条真实指标证据，其中 ${effective} 组取得非退化结果。`
      : `全文共 ${groups.size} 组实验、${metrics.length} 条真实指标证据，全部组别的核心指标均为 0，本轮属于阴性结果，不足以支撑方法学结论。`;
  return [texEscape(overview), ...paragraphs];
}

/** 证据文件名：与实验阶段的指标落盘命名保持一致。 */
export function evidenceFileOf(metric: MetricEvidence): string {
  return metric.experimentId === undefined ? "metrics.json" : `metrics-${metric.experimentId}.json`;
}

/** 附录：指标 → 评估命令 → 证据文件的溯源表，供投稿与复核使用。 */
export function traceAppendix(metrics: MetricEvidence[], plan: ResearchPlan): string[] {
  const titleOf = (experimentId: string | undefined): string => {
    const experiment = plan.experiments.find((item) => item.id === experimentId);
    return experiment === undefined ? (experimentId ?? "-") : `${PAPER_PURPOSE_LABEL[experiment.purpose] ?? "实验"}：${experiment.title}`;
  };
  const rows = metrics
    .map((metric) => [
      texEscape(titleOf(metric.experimentId)),
      texEscape(metric.metricName),
      texEscape(metric.evaluationCommand),
      `\texttt{${texEscape(evidenceFileOf(metric))}}`,
    ].join(" & ") + " \\")
    .join("\n");
  return [
    "\\appendix",
    "\\section{证据溯源}",
    texEscape(
      `本文全部指标来自本机真实执行；下表给出「实验 / 指标 / 评估命令 / 证据文件」的对应关系，证据文件位于运行工作区，按行内命令可复算同一口径。`,
    ),
    "\\begin{table}[h]",
    "  \\centering",
    "  \\small",
    `  \\caption{证据溯源（${metrics.length} 条）}`,
    "  \\begin{tabular}{llll}",
    "    \\toprule",
    "    实验 & 指标 & 评估命令 & 证据文件 \\\\",
    "    \\midrule",
    rows || "    （无指标） \\\\",
    "    \\bottomrule",
    "  \\end{tabular}",
    "\\end{table}",
  ];
}

/** 复现清单：计划、评估命令、证据文件与指标记录，写入工作区供他人复跑。 */
export function reproduceManifest(input: {
  runId?: string;
  planVersion?: number;
  plan: ResearchPlan;
  metrics: MetricEvidence[];
}): Record<string, unknown> {
  return {
    runId: input.runId ?? null,
    planVersion: input.planVersion ?? null,
    planId: input.plan.id,
    objective: input.plan.objective,
    datasets: [...new Set(input.plan.resourceAssignments.filter((item) => item.kind === "dataset").map((item) => item.locator))],
    experiments: input.plan.experiments.map((experiment) => ({
      id: experiment.id,
      title: experiment.title,
      purpose: experiment.purpose,
      evaluationCommand: experiment.evaluationCommand,
      args: experiment.args ?? [],
      metrics: experiment.metrics,
      evidenceFile: `metrics-${experiment.id}.json`,
    })),
    metrics: input.metrics.map((metric) => ({
      experimentId: metric.experimentId ?? null,
      name: metric.metricName,
      value: metric.value,
      split: metric.split,
      datasetRef: metric.datasetRef,
      evaluationCommand: metric.evaluationCommand,
      evidenceFile: evidenceFileOf(metric),
      artifactId: metric.artifactId,
      ...(metric.seed === undefined ? {} : { seed: metric.seed }),
    })),
    generatedAt: new Date().toISOString(),
  };
}

export function createPaperArtifactsPlugin(cfg: RuntimeConfig): CapabilityPlugin {
  const store = new SwarmStore(cfg.storeDir);
  const latexCommand = cfg.latexCommand.trim() || "pdflatex";
  const cjkLatexCommand = cfg.cjkLatexCommand.trim() || "xelatex";
  const cjkFontDir = cfg.cjkFontDir.replace(/\\/g, "/").replace(/\/+$/, "");
  const cjkFontFile = cfg.cjkFontFile.trim() || "msyh.ttc";
  const cjkFontPath = `${cjkFontDir}/${cjkFontFile}`;
  const cjkAvailable = existsSync(cjkFontPath);
  const cjkBoldFile = "msyhbd.ttc";
  const cjkBoldAvailable = existsSync(`${cjkFontDir}/${cjkBoldFile}`);

  const hasCjk = (value: string): boolean => /[\u3400-\u9fff]/.test(value);
  /** 含中日韩文字时使用 xelatex + xeCJK，并按文件路径加载可用字体。 */
  const preambleFor = (value: string): string[] => {
    if (!hasCjk(value) || !cjkAvailable) return [];
    const options = [`Path=${cjkFontDir}/`, ...(cjkBoldAvailable ? [`BoldFont=${cjkBoldFile}`] : [])].join(",");
    return [
      "\\usepackage{xeCJK}",
      `\\setCJKmainfont{${cjkFontFile}}[${options}]`,
    ];
  };
  const compilerFor = (value: string): string => (hasCjk(value) && cjkAvailable ? cjkLatexCommand : latexCommand);

  const runLatex = (
    executable: string,
    args: string[],
    cwd: string,
    logName: string,
    timeoutMs = 180_000,
  ): { ok: boolean; code: number | null; stdout: string; stderr: string; log?: string } => {
    // Windows 上以包装脚本（.cmd/.bat）指定的编译器需要经 shell 启动，并对其中的含空格参数加引号。
    const shellLaunched = /\.(cmd|bat)$/i.test(executable);
    const result = spawnSync(
      executable,
      shellLaunched ? args.map((arg) => (/[ \t]/.test(arg) ? `"${arg}"` : arg)) : args,
      { cwd, timeout: timeoutMs, encoding: "utf8", windowsHide: true, ...(shellLaunched ? { shell: true } : {}) },
    );
    if (result.error) {
      const code = (result.error as NodeJS.ErrnoException).code;
      throw new RuntimeError(
        "RESOURCE_UNAVAILABLE",
        code === "ENOENT" ? `未找到 LaTeX 编译器：${executable}` : `LaTeX 调用失败：${redactText(result.error.message)}`,
      );
    }
    // 编译日志作为可核查证据保留：把 TeX 引擎的 .log 复制为 compile.log
    const engineLog = path.join(cwd, `${logName}.log`);
    const logFile = path.join(cwd, "compile.log");
    if (existsSync(engineLog)) copyFileSync(engineLog, logFile);
    const log = existsSync(logFile) ? readFileSync(logFile, "utf8") : undefined;
    return {
      ok: result.status === 0,
      code: result.status,
      stdout: redactText(result.stdout ?? ""),
      stderr: redactText(result.stderr ?? ""),
      ...(log === undefined ? {} : { log: redactText(log) }),
    };
  };

  const register = (artifact: Omit<ResearchArtifact, "id" | "createdAt" | "hash"> & { id?: string; hash?: string }): ResearchArtifact => {
    const file = resolveWithin(artifact.workspacePath, artifact.relativePath);
    const record: ResearchArtifact = {
      ...artifact,
      id: artifact.id ?? shortId("art"),
      hash: artifact.hash ?? (existsSync(file) ? hashFileSync(file) : ""),
      bytes: existsSync(file) ? readFileSync(file).length : 0,
      createdAt: new Date().toISOString(),
    };
    return store.registerArtifact(record);
  };

  const provider: Provider = {
    /** 工具链探测：编译器与模板资源是否可用。 */
    toolchain(input: { workspacePath: string }): { latex: string; available: boolean; detail: string; cjk: { compiler: string; font: string; available: boolean } } {
      try {
        const result = runLatex(latexCommand, ["--version"], input.workspacePath, "probe", 30_000);
        return {
          latex: latexCommand,
          available: result.ok,
          detail: firstLine(result.stdout || result.stderr),
          cjk: { compiler: cjkLatexCommand, font: cjkFontPath, available: cjkAvailable },
        };
      } catch (error) {
        return {
          latex: latexCommand,
          available: false,
          detail: redactText(error instanceof Error ? error.message : String(error)),
          cjk: { compiler: cjkLatexCommand, font: cjkFontPath, available: cjkAvailable },
        };
      }
    },

    /** 生成图稿：draw.io 源文件 + 论文用图，保存结构摘要与对应关系。 */
    figure(input: {
      sessionId: string;
      workspacePath: string;
      runId?: string;
      teamId?: string;
      experimentId?: string;
      intentVersion?: number;
      planVersion?: number;
      name: string;
      model: FigureModel;
      compile?: boolean;
    }): { source: ResearchArtifact; export?: ResearchArtifact; summary: { nodes: number; edges: number; digest: string } } {
      if (!Array.isArray(input.model?.nodes) || input.model.nodes.length === 0) {
        throw new RuntimeError("INVALID_INPUT", "图稿需要非空节点集合");
      }
      const dir = path.join(input.workspacePath, "figures");
      mkdirSync(dir, { recursive: true });
      const base = path.join("figures", input.name);
      const drawioFile = path.join(input.workspacePath, `${base}.drawio`);
      writeFileSync(drawioFile, figureToDrawio(input.model), "utf8");
      const digest = hashFileSync(drawioFile);
      const source = register({
        sessionId: input.sessionId,
        hostId: "local",
        workspacePath: input.workspacePath,
        kind: "drawio",
        relativePath: `${base}.drawio`,
        hash: digest,
        ...(input.runId === undefined ? {} : { runId: input.runId }),
        ...(input.teamId === undefined ? {} : { teamId: input.teamId }),
        ...(input.experimentId === undefined ? {} : { experimentId: input.experimentId }),
        ...(input.intentVersion === undefined ? {} : { intentVersion: input.intentVersion }),
        ...(input.planVersion === undefined ? {} : { planVersion: input.planVersion }),
        summary: `${input.model.title}：${input.model.nodes.length} 个节点 / ${input.model.edges.length} 条连线`,
      });

      let exported: ResearchArtifact | undefined;
      if (input.compile !== false) {
        const texFile = path.join(input.workspacePath, `${base}.tex`);
        const figureTex = figureToTex(input.model, preambleFor(JSON.stringify(input.model)));
        writeFileSync(texFile, figureTex, "utf8");
        const result = runLatex(compilerFor(figureTex), ["-interaction=nonstopmode", "-halt-on-error", `${input.name}.tex`], dir, input.name);
        const pdfFile = path.join(dir, `${input.name}.pdf`);
        if (!existsSync(pdfFile)) {
          throw new RuntimeError(
            "RESOURCE_UNAVAILABLE",
            `图稿编译失败（exit=${result.code ?? "null"}）：${(result.log ?? result.stdout).slice(-400)}`,
          );
        }
        exported = register({
          sessionId: input.sessionId,
          hostId: "local",
          workspacePath: input.workspacePath,
          kind: "figure",
          relativePath: `${base}.pdf`,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          ...(input.teamId === undefined ? {} : { teamId: input.teamId }),
          ...(input.planVersion === undefined ? {} : { planVersion: input.planVersion }),
          ...(input.intentVersion === undefined ? {} : { intentVersion: input.intentVersion }),
          sourceRef: source.id,
          summary: `${input.model.title} 论文用图（与源文件同结构）`,
        });
      }

      return {
        source,
        ...(exported === undefined ? {} : { export: exported }),
        summary: { nodes: input.model.nodes.length, edges: input.model.edges.length, digest },
      };
    },

    /** 生成并编译论文工程：正文、结果表、参考文献、PDF 与编译日志。 */
    paper(input: {
      sessionId: string;
      workspacePath: string;
      runId?: string;
      teamId?: string;
      intentVersion?: number;
      planVersion?: number;
      plan: ResearchPlan;
      metrics: MetricEvidence[];
      sources: SourceReference[];
      figures: Array<{ name: string; caption: string }>;
      templateRef?: string;
      compile?: boolean;
    }): { artifacts: ResearchArtifact[]; compile: { ok: boolean; code: number | null; log: string } } {
      const template = input.templateRef ?? input.plan.templateRef ?? "ieee-tgrs";
      const cls = template.includes("tgrs") || template.includes("ieee") ? "IEEEtran" : "article";
      const projectDir = path.join(input.workspacePath, "paper");
      mkdirSync(projectDir, { recursive: true });

      const figureInclude = input.figures
        .map((figure) => [
          "\\begin{figure}[t]",
          "  \\centering",
          `  \\includegraphics[width=\\linewidth]{../figures/${figure.name}.pdf}`,
          `  \\caption{${texEscape(figure.caption)}}`,
          `  \\label{fig:${figure.name}}`,
          "\\end{figure}",
        ].join("\n"))
        .join("\n\n");

      const metricRows = input.metrics
        .map((metric) => `${texEscape(metric.metricName)} & ${texEscape(metric.split)} & ${metric.value.toFixed(4)} & ${texEscape(metric.datasetRef)} \\\\`)
        .join("\n");

      const citations = input.sources.map((source, index) => ({ key: `ref${index + 1}`, source }));
      const bibliography = citations
        .map((item) => [
          `@misc{${item.key},`,
          `  title = {${item.source.title}},`,
          `  howpublished = {\\url{${item.source.locator.replace(/[{}]/g, "")}}},`,
          `  note = {${item.source.version ?? "访问于 " + item.source.retrievedAt}},`,
          "}",
        ].join("\n"))
        .join("\n\n");

      const citeText = citations.length > 0
        ? `本文的方法与实验设置参考了已有工作\\cite{${citations.map((item) => item.key).join(",")}}。`
        : "本文的方法与实验设置来自本次运行的真实产物。";

      const bodyForCjk = [input.plan.objective, ...input.plan.hypotheses.map((item) => item.statement), ...input.plan.experiments.map((item) => item.title)].join(" ");
      const mainTex = [
        cls === "IEEEtran" ? "\\documentclass[journal]{IEEEtran}" : "\\documentclass[11pt]{article}",
        ...preambleFor(bodyForCjk),
        "\\usepackage{graphicx}",
        "\\usepackage{booktabs}",
        "\\usepackage{url}",
        "\\usepackage[utf8]{inputenc}",
        "\\begin{document}",
        `\\title{${texEscape(input.plan.objective)}}`,
        "\\author{CordiSwarm}",
        "\\maketitle",
        "\\begin{abstract}",
        `本文围绕\\emph{${texEscape(input.plan.objective)}}开展实验，依据 ${input.metrics.length} 条真实评估指标与 ${input.sources.length} 条可追溯来源给出结论。`,
        "\\end{abstract}",
        "\\section{引言}",
        `\\`,
        texEscape(input.plan.objective) + "。" + citeText,
        "\\section{方法}",
        texEscape(input.plan.hypotheses.map((item) => `${item.statement}（依据：${item.rationale}）`).join("；")) || "按已批准计划实现。",
        "\\section{实验}",
        texEscape(input.plan.experiments.map((item) => `[${item.purpose}] ${item.title}`).join("；")),
        figureInclude,
        "\\begin{table}[t]",
        "  \\centering",
        `  \\caption{真实评估结果（${input.metrics.length} 条指标证据）}`,
        "  \\begin{tabular}{llrl}",
        "    \\toprule",
        "    指标 & 划分 & 数值 & 数据来源 \\\\",
        "    \\midrule",
        metricRows || "    （无指标） \\\\",
        "    \\bottomrule",
        "  \\end{tabular}",
        "\\end{table}",
        "\\section{结论}",
        ...(input.metrics.length > 0
          ? conclusionParagraphs(input.metrics, input.plan)
          : [texEscape("实验尚未产出可引用的指标证据。")]),
        citations.length > 0 ? "\\bibliographystyle{plain}" : "",
        citations.length > 0 ? "\\bibliography{references}" : "",
        "\\end{document}",
        "",
      ].filter((line) => line !== undefined).join("\n");

      writeFileSync(path.join(projectDir, "main.tex"), mainTex, "utf8");
      writeFileSync(path.join(projectDir, "references.bib"), bibliography, "utf8");
      // 复现清单：与论文同源的真实命令与证据文件，便于他人复算同一口径
      writeFileSync(
        path.join(input.workspacePath, "reproduce.json"),
        JSON.stringify(reproduceManifest({ plan: input.plan, metrics: input.metrics, ...(input.runId === undefined ? {} : { runId: input.runId }), ...(input.planVersion === undefined ? {} : { planVersion: input.planVersion }) }), null, 2),
        "utf8",
      );

      const artifacts: ResearchArtifact[] = [];
      const base = {
        sessionId: input.sessionId,
        hostId: "local",
        workspacePath: input.workspacePath,
        ...(input.runId === undefined ? {} : { runId: input.runId }),
        ...(input.teamId === undefined ? {} : { teamId: input.teamId }),
        ...(input.planVersion === undefined ? {} : { planVersion: input.planVersion }),
        ...(input.intentVersion === undefined ? {} : { intentVersion: input.intentVersion }),
      };
      artifacts.push(register({ ...base, kind: "latex", relativePath: "paper/main.tex", summary: "论文正文（LaTeX 工程）" }));
      artifacts.push(register({ ...base, kind: "bibliography", relativePath: "paper/references.bib", summary: `参考文献 ${citations.length} 条` }));
      artifacts.push(register({ ...base, kind: "file", relativePath: "reproduce.json", summary: `复现清单（${input.plan.experiments.length} 组实验 / ${input.metrics.length} 条指标）` }));

      if (input.compile === false) {
        return { artifacts, compile: { ok: false, code: null, log: "未请求编译" } };
      }

      const compiler = compilerFor(mainTex);
      const first = runLatex(compiler, ["-interaction=nonstopmode", "-halt-on-error", "main.tex"], projectDir, "main");
      let second = first;
      if (first.ok && citations.length > 0) {
        second = runLatex(compiler, ["-interaction=nonstopmode", "main.tex"], projectDir, "main");
      }
      const logFile = path.join(projectDir, "compile.log");
      if (existsSync(logFile)) {
        artifacts.push(register({ ...base, kind: "log", relativePath: "paper/compile.log", summary: "LaTeX 编译日志" }));
      }
      const pdfFile = path.join(projectDir, "main.pdf");
      if (existsSync(pdfFile)) {
        artifacts.push(register({ ...base, kind: "pdf", relativePath: "paper/main.pdf", summary: "论文 PDF" }));
      }
      return {
        artifacts,
        compile: { ok: second.ok, code: second.code, log: redactText((second.log ?? second.stdout ?? "").slice(-4000)) },
      };
    },

    /** 投稿准备校验：实验覆盖、图与模型一致、引用可追溯、工程可编译。 */
    validate(input: {
      workspacePath: string;
      plan: ResearchPlan;
      metrics: MetricEvidence[];
      sources: SourceReference[];
      sessionId: string;
    }): PaperValidation {
      const checks: PaperCheck[] = [];
      const covered = new Set(input.metrics.map((metric) => metric.experimentId).filter(Boolean));
      const missingExperiments = input.plan.experiments.filter((experiment) => !covered.has(experiment.id));
      checks.push({
        id: "experiment.coverage",
        description: "计划中的每个实验都有真实指标证据",
        ok: missingExperiments.length === 0,
        detail: missingExperiments.length === 0
          ? `${input.plan.experiments.length} 个实验均有指标`
          : `缺少指标：${missingExperiments.map((item) => item.id).join("，")}`,
      });

      const figures = store.readArtifacts({ sessionId: input.sessionId }).filter((artifact) => artifact.kind === "drawio");
      const missingFigures = figures.filter((artifact) => {
        const file = resolveWithin(input.workspacePath, artifact.relativePath);
        return !existsSync(file) || hashFileSync(file) !== artifact.hash;
      });
      checks.push({
        id: "figures.editable",
        description: "图稿源文件存在且内容摘要一致",
        ok: figures.length >= 2 && missingFigures.length === 0,
        detail: figures.length === 0 ? "缺少图稿源文件" : `${figures.length} 个源文件，${missingFigures.length} 个不一致`,
      });

      const paperDir = path.join(input.workspacePath, "paper");
      const mainTex = path.join(paperDir, "main.tex");
      const bib = path.join(paperDir, "references.bib");
      const tex = existsSync(mainTex) ? readFileSync(mainTex, "utf8") : "";
      const citeKeys = [...tex.matchAll(/\\cite\{([^}]+)\}/g)].flatMap((match) => match[1].split(",").map((item) => item.trim()));
      const bibText = existsSync(bib) ? readFileSync(bib, "utf8") : "";
      const missingCitations = citeKeys.filter((key) => !bibText.includes(`{${key},`));
      const sourceLocators = new Set(input.sources.map((source) => source.locator));
      const untraceable = [...bibText.matchAll(/howpublished = \{\\url\{([^}]+)\}\}/g)]
        .map((match) => match[1])
        .filter((locator) => !sourceLocators.has(locator));
      checks.push({
        id: "citations.traceable",
        description: "正文引用都能在参考文献中找到，且参考文献可追溯到来源记录",
        ok: citeKeys.length > 0 && missingCitations.length === 0 && untraceable.length === 0,
        detail: citeKeys.length === 0
          ? "正文没有引用"
          : `引用 ${citeKeys.length} 处，缺失条目 ${missingCitations.length} 个，无法追溯 ${untraceable.length} 个`,
      });

      checks.push({
        id: "conclusion.evidence",
        description: "结论只引用真实指标证据",
        ok: input.metrics.length > 0 && input.metrics.every((metric) => Number.isFinite(metric.value)),
        detail: `${input.metrics.length} 条指标证据`,
      });

      const pdf = path.join(paperDir, "main.pdf");
      const pdfBytes = existsSync(pdf) ? readFileSync(pdf).length : 0;
      checks.push({
        id: "paper.compiled",
        description: "LaTeX 工程编译成功并产出论文 PDF",
        ok: existsSync(mainTex) && pdfBytes > 1000,
        detail: `main.pdf 字节数 ${pdfBytes}`,
      });

      const vectorFigures = store
        .readArtifacts({ sessionId: input.sessionId })
        .filter((artifact) => artifact.kind === "figure" && existsSync(path.join(input.workspacePath, artifact.relativePath)));
      const standard = input.plan.figureStandard ?? "";
      checks.push({
        id: "figures.standard",
        description: "配图符合已确认的降级标准（可编辑源文件与论文用图同时存在）",
        ok: figures.length >= 2 && vectorFigures.length >= 2,
        detail: `源文件 ${figures.length} 个 / 论文用图 ${vectorFigures.length} 个；标准：${standard === "" ? "按默认降级标准（结构正确、文字清楚）" : standard.slice(0, 60)}`,
      });

      const gaps = checks.filter((check) => !check.ok).map((check) => `${check.description}：${check.detail}`);
      return { submissionReady: gaps.length === 0, checks, gaps };
    },
  } as Provider;

  return {
    name: "paper-artifacts",
    def: {
      service: "paper.artifacts",
      methods: ["toolchain", "figure", "paper", "validate"],
      description: "科研图稿、LaTeX 论文工程与投稿校验",
    },
    panel: {
      title: "论文工程",
      description: "科研配图、LaTeX 工程与投稿校验",
      kind: "summary",
    },
    provider,
  };
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim().slice(0, 200) ?? "";
}

export default createPaperArtifactsPlugin;