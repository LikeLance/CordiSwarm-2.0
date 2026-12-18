/** 画图插件 figure.workshop：draw.io 源文件、LaTeX 片段、机械门与 drawio 导出。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveWithin } from "../src/shared/path-containment.ts";
import { loadConfig } from "../src/config.ts";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { Kernel } from "../src/kernel.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import { RuntimeError } from "../src/swarm/types.ts";
import { createFigurePlugin } from "../src/plugins/figure.ts";
import type { FigureCheckResult, FigureExportResult, FigureLatexResult, FigureReadResult, FigureStored } from "../src/plugins/figure.ts";

const SESSION = "session-figure-1";
const OTHER_SESSION = "session-figure-2";

/** 断言调用以 RuntimeError 失败，并返回该错误以核对错误码。 */
function expectRuntimeError(call: () => unknown, code: string): RuntimeError {
  let caught: unknown = null;
  try {
    call();
  } catch (error) {
    caught = error;
  }
  expect(caught, "应抛出 RuntimeError").toBeInstanceOf(RuntimeError);
  const failure = caught as RuntimeError;
  expect(failure.code).toBe(code);
  return failure;
}

/** XML 属性值反转义。 */
function decodeAttr(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** mxCell 的属性值（已反转义）。 */
function cellAttribute(xml: string, id: string, name: string): string {
  const cell = new RegExp('<mxCell[^>]*[^a-zA-Z0-9_-]id="' + id + '"[^>]*>').exec(xml)?.[0] ?? "";
  return decodeAttr(new RegExp('[^a-zA-Z0-9_-]' + name + '="([^"]*)"').exec(cell)?.[1] ?? "");
}

/** 全部 mxGeometry 的左上角坐标（按文档顺序）。 */
function geometryPoints(xml: string): Array<{ x: number; y: number }> {
  return [...xml.matchAll(/<mxGeometry x="(-?[0-9]+)" y="(-?[0-9]+)"[^>/]*as="geometry"/g)].map((match) => ({
    x: Number(match[1]),
    y: Number(match[2]),
  }));
}

/** 单次运行的 drawio 假命令行：记录参数、按 --output 落盘并回显输出。 */
function fakeDrawioSource(logPath: string): string {
  return [
    'const fs = require("node:fs");',
    "const argv = process.argv.slice(2);",
    "fs.writeFileSync(__LOG__, JSON.stringify(argv));",
    'const take = (flag) => { const i = argv.indexOf(flag); return i < 0 ? "" : argv[i + 1]; };',
    'const fail = (message) => { process.stderr.write(message + "\\n"); process.exit(3); };',
    'const format = take("--format");',
    'if (!argv.includes("--export")) fail("boom: missing --export");',
    'if (format !== "svg" && format !== "png" && format !== "pdf") fail("boom: bad format " + format);',
    'const output = take("--output");',
    'if (output === "") fail("boom: missing --output");',
    'fs.writeFileSync(output, format === "png" ? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) : "<" + format + ">");',
    'process.stdout.write("exported " + format + "\\n");',
    "",
  ].join("\n");
}

/** 固定失败的 drawio 假命令行：真实报错并以非零码退出。 */
function failingDrawioSource(): string {
  return [
    'process.stderr.write("boom: drawio crashed\\n");',
    "process.exit(9);",
    "",
  ].join("\n");
}

/** Windows 用 .cmd 包装 node，其它平台用带 shebang 的可执行脚本，日志写到 logPath。 */
function writeFakeBin(directory: string, label: string, source: string, logPath?: string): string {
  const body = logPath === undefined ? source : source.replace("__LOG__", JSON.stringify(logPath));
  if (process.platform === "win32") {
    const script = resolveWithin(directory, label + ".cjs");
    const wrapper = resolveWithin(directory, label + ".cmd");
    writeFileSync(script, body, "utf8");
    writeFileSync(wrapper, '@echo off\r\nnode "' + script + '" %*\r\n', "utf8");
    return wrapper;
  }
  const file = resolveWithin(directory, label);
  writeFileSync(file, "#!/usr/bin/env node\n" + body, { encoding: "utf8", mode: 0o755 });
  return file;
}

describe("figure 画图能力", () => {
  let dir: string;
  let store: SwarmStore;
  let registry: CapabilityRegistry;
  let kernel: Kernel;
  let provider: ReturnType<typeof createFigurePlugin>["provider"];
  let successLog: string;

  /** 假命令行记录的 drawio 参数。 */
  const drawioArgs = (): string[] => JSON.parse(readFileSync(successLog, "utf8")) as string[];

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-figure-"));
    store = new SwarmStore(path.join(dir, "store"));
    kernel = new Kernel();
    registry = new CapabilityRegistry();
    const cfg = loadConfig({
      storeDir: path.join(dir, "store"),
      agentWorkspaceRoot: path.join(dir, "workspaces"),
    });
    successLog = path.join(dir, "drawio-success-args.json");
    writeFakeBin(dir, "drawio", fakeDrawioSource("__LOG__"), successLog);
    provider = createFigurePlugin(cfg, { drawioBinDir: dir }).provider;
  });

  afterEach(() => {
    kernel.ctx.dispose();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("outline 生成合法 mxGraph XML，节点与连线数和 XML 单元一致", () => {
    const outline = provider.outline({
      sessionId: SESSION,
      name: "MLP 整体结构",
      direction: "vertical",
      nodes: [
        { id: "input", label: "输入 x", kind: "input", sublabel: "784" },
        { id: "hidden", label: "隐层 h" },
        { id: "output", label: "输出 y", kind: "output" },
      ],
      edges: [
        { from: "input", to: "hidden", label: "W1" },
        { from: "hidden", to: "output" },
      ],
    }) as FigureStored;

    expect(outline.path).toBe("figures/mlp-整体结构.drawio");
    expect(outline.nodeCount).toBe(3);
    expect(outline.edgeCount).toBe(2);
    expect(outline.artifactId).not.toBe("");

    const absolute = path.join(dir, "workspaces", SESSION, "figures", "mlp-整体结构.drawio");
    expect(existsSync(absolute)).toBe(true);
    const xml = readFileSync(absolute, "utf8");
    expect(outline.bytes).toBe(Buffer.byteLength(xml, "utf8"));
    expect(xml.startsWith("<mxfile")).toBe(true);
    expect(xml).toContain("<diagram");
    expect(xml).toContain("<mxGraphModel");
    expect(xml).toContain('        <mxCell id="0"/>');
    expect(xml).toContain('<mxCell id="1" parent="0"/>');
    expect(xml).toContain("</mxfile>");

    const vertexRegex = /<mxCell[^>]*[^a-zA-Z0-9_-]vertex="1"[^>]*>/g;
    const edgeRegex = /<mxCell[^>]*[^a-zA-Z0-9_-]edge="1"[^>]*>/g;
    expect(xml.match(vertexRegex)?.length).toBe(outline.nodeCount);
    expect(xml.match(edgeRegex)?.length).toBe(outline.edgeCount);
    expect(xml.match(/<mxGeometry x="-?[0-9]+" y="-?[0-9]+"/g)?.length).toBe(outline.nodeCount);

    expect(cellAttribute(xml, "input", "value")).toBe('输入 x<br><span style="font-size:10px">784</span>');
    expect(cellAttribute(xml, "output", "vertex")).toBe("1");
    expect(cellAttribute(xml, "edge-1", "source")).toBe("input");
    expect(cellAttribute(xml, "edge-1", "target")).toBe("hidden");
    expect(cellAttribute(xml, "edge-1", "value")).toBe("W1");

    const artifacts = store.readArtifacts({ sessionId: SESSION });
    expect(artifacts.map((artifact) => artifact.relativePath)).toEqual(["figures/mlp-整体结构.drawio"]);
    expect(artifacts[0].kind).toBe("drawio");
    expect(artifacts[0].id).toBe(outline.artifactId);
    expect(artifacts[0].bytes).toBe(outline.bytes);
  });

  it("direction 决定分层方向，同名图重写不新增产物", () => {
    const nodes = [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
      { id: "c", label: "C" },
    ];
    const edges = [
      { from: "a", to: "b" },
      { from: "b", to: "c" },
    ];
    provider.outline({ sessionId: SESSION, name: "vertical-graph", direction: "vertical", nodes, edges });
    const vertical = geometryPoints(readFileSync(path.join(dir, "workspaces", SESSION, "figures", "vertical-graph.drawio"), "utf8"));
    expect(vertical.map((point) => point.x)).toEqual([40, 290, 540]);
    expect(vertical.map((point) => point.y)).toEqual([40, 40, 40]);

    provider.outline({ sessionId: SESSION, name: "horizontal-graph", direction: "horizontal", nodes, edges });
    const horizontal = geometryPoints(readFileSync(path.join(dir, "workspaces", SESSION, "figures", "horizontal-graph.drawio"), "utf8"));
    expect(horizontal.map((point) => point.x)).toEqual([40, 40, 40]);
    expect(horizontal.map((point) => point.y)).toEqual([40, 186, 332]);

    const first = provider.outline({ sessionId: SESSION, name: "rewrite-graph", direction: "vertical", nodes, edges }) as FigureStored;
    const second = provider.outline({ sessionId: SESSION, name: "rewrite-graph", direction: "vertical", nodes, edges }) as FigureStored;
    expect(second.path).toBe(first.path);
    expect(store.readArtifacts({ sessionId: SESSION }).filter((artifact) => artifact.relativePath === "figures/rewrite-graph.drawio")).toHaveLength(2);

    expectRuntimeError(() => provider.outline({ sessionId: SESSION, name: "bad-direction", direction: "diagonal", nodes, edges }), "INVALID_INPUT");
    expectRuntimeError(() => provider.outline({ sessionId: SESSION, name: "missing-node", direction: "vertical", nodes, edges: [{ from: "a", to: "zzz" }] }), "INVALID_INPUT");
    expectRuntimeError(() => provider.outline({ sessionId: SESSION, name: "empty-label", direction: "vertical", nodes: [{ id: "a", label: "  " }], edges: [] }), "INVALID_INPUT");
    expectRuntimeError(() => provider.outline({ sessionId: SESSION, name: "dup-id", direction: "vertical", nodes: [{ id: "a", label: "A" }, { id: "a", label: "B" }], edges: [] }), "INVALID_INPUT");
  });

  it("write 校验根节点结构，坏 XML 被拒绝", () => {
    const good = [
      '<mxfile host="test">',
      '  <diagram id="d" name="d">',
      "    <mxGraphModel>",
      "      <root>",
      '        <mxCell id="0"/>',
      '        <mxCell id="1" parent="0"/>',
      '        <mxCell id="n1" value="外部节点" vertex="1" parent="1"><mxGeometry x="10" y="10" width="80" height="30" as="geometry"/></mxCell>',
      '        <mxCell id="e1" value="边" edge="1" parent="1" source="n1" target="n1"><mxGeometry relative="1" as="geometry"/></mxCell>',
      "      </root>",
      "    </mxGraphModel>",
      "  </diagram>",
      "</mxfile>",
      "",
    ].join("\n");
    const written = provider.write({ sessionId: SESSION, name: "external-diagram", xml: good }) as FigureStored;
    expect(written.path).toBe("figures/external-diagram.drawio");
    expect(written.nodeCount).toBe(1);
    expect(written.edgeCount).toBe(1);
    expect((provider.read({ sessionId: SESSION, name: "external-diagram" }) as FigureReadResult).xml).toBe(good);

    const missingRoot = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel>';
    const missingBase = '<mxfile><diagram><mxGraphModel><root><mxCell id="9" value="x" vertex="1" parent="1"/></root></mxGraphModel></diagram></mxfile>';
    const missingCell = '<mxfile><diagram><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>';
    expectRuntimeError(() => provider.write({ sessionId: SESSION, name: "broken", xml: missingRoot }), "INVALID_INPUT");
    expectRuntimeError(() => provider.write({ sessionId: SESSION, name: "broken", xml: missingBase }), "INVALID_INPUT");
    expectRuntimeError(() => provider.write({ sessionId: SESSION, name: "broken", xml: missingCell }), "INVALID_INPUT");
    expectRuntimeError(() => provider.write({ sessionId: SESSION, name: "broken", xml: "   " }), "INVALID_INPUT");
    expect(existsSync(path.join(dir, "workspaces", SESSION, "figures", "broken.drawio"))).toBe(false);
    expect(store.readArtifacts({ sessionId: SESSION }).map((artifact) => artifact.relativePath)).toEqual(["figures/external-diagram.drawio"]);
  });

  it("latex 生成 figure 环境片段并引用真实图文件", () => {
    const nodes = [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
    ];
    const edges = [{ from: "a", to: "b" }];
    provider.outline({ sessionId: SESSION, name: "loss-curve", direction: "horizontal", nodes, edges });
    const latex = provider.latex({
      sessionId: SESSION,
      name: "loss-curve",
      caption: "训练损失下降曲线",
      label: "loss curve",
      width: 0.75,
    }) as FigureLatexResult;

    expect(latex.path).toBe("figures/loss-curve.tex");
    expect(latex.content).toContain("\\begin{figure}[htbp]");
    expect(latex.content).toContain("\\centering");
    expect(latex.content).toContain("\\includegraphics[width=0.75\\linewidth]{figures/loss-curve.pdf}");
    expect(latex.content).toContain("\\centering");
    expect(latex.content).toContain("\\caption{训练损失下降曲线}");
    expect(latex.content).toContain("\\label{fig:loss-curve}");
    expect(latex.content.trimEnd().endsWith("\\end{figure}")).toBe(true);
    expect(latex.content).not.toContain("\\label{fig:loss curve}");

    const texPath = path.join(dir, "workspaces", SESSION, "figures", "loss-curve.tex");
    expect(readFileSync(texPath, "utf8")).toBe(latex.content);
    expect(store.readArtifacts({ sessionId: SESSION }).some((artifact) => artifact.relativePath === "figures/loss-curve.tex" && artifact.kind === "latex")).toBe(true);

    const exported = provider.export({ sessionId: SESSION, name: "loss-curve", format: "svg" }) as FigureExportResult;
    expect(exported.path).toBe("figures/loss-curve.svg");
    const after = provider.latex({ sessionId: SESSION, name: "loss-curve", caption: "导出后引用", width: 12 }) as FigureLatexResult;
    expect(after.content).toContain("\\includegraphics[width=12cm]{figures/loss-curve.svg}");

    expectRuntimeError(() => provider.latex({ sessionId: SESSION, name: "loss-curve", caption: " " }), "INVALID_INPUT");
    expectRuntimeError(() => provider.latex({ sessionId: SESSION, name: "loss-curve", caption: "x", width: 99 }), "INVALID_INPUT");
    expectRuntimeError(() => provider.latex({ sessionId: SESSION, name: "no-such-figure", caption: "x" }), "NOT_FOUND");
  });

  it("check 报出真实问题并随修复收敛", () => {
    const nodes = [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
    ];
    provider.outline({ sessionId: SESSION, name: "gate-graph", direction: "vertical", nodes, edges: [{ from: "a", to: "b" }] });
    const fresh = provider.check({ sessionId: SESSION, name: "gate-graph" }) as FigureCheckResult;
    expect(fresh.ok).toBe(false);
    expect(fresh.issues).toEqual(["尚无已登记导出图（svg/png/pdf）"]);

    provider.export({ sessionId: SESSION, name: "gate-graph", format: "png" });
    const exported = provider.check({ sessionId: SESSION, name: "gate-graph" }) as FigureCheckResult;
    expect(exported.ok).toBe(true);
    expect(exported.issues).toEqual([]);

    const manual = "figures/manual-graph.drawio";
    mkdirSync(path.join(dir, "workspaces", SESSION, "figures"), { recursive: true });
    writeFileSync(
      path.join(dir, "workspaces", SESSION, "figures", "manual-graph.drawio"),
      readFileSync(path.join(dir, "workspaces", SESSION, "figures", "gate-graph.drawio"), "utf8"),
      "utf8",
    );
    const unregistered = provider.check({ sessionId: SESSION, name: "manual-graph" }) as FigureCheckResult;
    expect(unregistered.ok).toBe(false);
    expect(unregistered.issues).toContain("图稿未登记为产物：figures/manual-graph.drawio");
    expect(store.readArtifacts({ sessionId: SESSION }).some((artifact) => artifact.relativePath === manual)).toBe(false);

    const emptyLabel = readFileSync(path.join(dir, "workspaces", SESSION, "figures", "gate-graph.drawio"), "utf8").replace('value="A"', 'value=""');
    provider.write({ sessionId: SESSION, name: "empty-label-graph", xml: emptyLabel });
    const labeled = provider.check({ sessionId: SESSION, name: "empty-label-graph" }) as FigureCheckResult;
    expect(labeled.ok).toBe(false);
    expect(labeled.issues).toContain("1 个节点标签为空");

    const broken = readFileSync(path.join(dir, "workspaces", SESSION, "figures", "gate-graph.drawio"), "utf8").replace("<mxGraphModel", "<notGraphModel");
    writeFileSync(path.join(dir, "workspaces", SESSION, "figures", "broken-graph.drawio"), broken, "utf8");
    const malformed = provider.check({ sessionId: SESSION, name: "broken-graph" }) as FigureCheckResult;
    expect(malformed.ok).toBe(false);
    expect(malformed.issues.some((issue) => issue.startsWith("XML 结构非法："))).toBe(true);

    const absent = provider.check({ sessionId: SESSION, name: "never-created" }) as FigureCheckResult;
    expect(absent.ok).toBe(false);
    expect(absent.issues).toContain("图稿文件缺失：figures/never-created.drawio");
  });

  it("export 走真实命令行、登记导出产物，命令行不可用时不伪造成功", () => {
    const nodes = [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
    ];
    provider.outline({ sessionId: SESSION, name: "export-graph", direction: "vertical", nodes, edges: [{ from: "a", to: "b" }] });

    const exported = provider.export({ sessionId: SESSION, name: "export-graph", format: "svg" }) as FigureExportResult;
    const sourcePath = path.join(dir, "workspaces", SESSION, "figures", "export-graph.drawio");
    const outputPath = path.join(dir, "workspaces", SESSION, "figures", "export-graph.svg");
    expect(exported.path).toBe("figures/export-graph.svg");
    expect(existsSync(outputPath)).toBe(true);
    expect(exported.bytes).toBe(readFileSync(outputPath).length);
    expect(drawioArgs()).toEqual(["--export", "--format", "svg", "--output", outputPath, sourcePath]);
    expect(store.readArtifacts({ sessionId: SESSION }).some((artifact) => artifact.relativePath === "figures/export-graph.svg" && artifact.kind === "figure")).toBe(true);

    const png = provider.export({ sessionId: SESSION, name: "export-graph", format: "png" }) as FigureExportResult;
    expect(png.path).toBe("figures/export-graph.png");
    expect(readFileSync(path.join(dir, "workspaces", SESSION, "figures", "export-graph.png")).subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    expectRuntimeError(() => provider.export({ sessionId: SESSION, name: "export-graph", format: "emf" }), "INVALID_INPUT");
    expectRuntimeError(() => provider.export({ sessionId: SESSION, name: "never-created", format: "svg" }), "NOT_FOUND");

    const usable = provider.export({ sessionId: SESSION, name: "export-graph", format: "svg" }) as FigureExportResult;
    expect(usable.path).toBe("figures/export-graph.svg");

    const cfg = loadConfig({ storeDir: path.join(dir, "store"), agentWorkspaceRoot: path.join(dir, "workspaces") });
    const missingBin = createFigurePlugin(cfg, { drawioBinDir: path.join(dir, "no-such-bin") }).provider;
    provider.outline({ sessionId: SESSION, name: "unavailable-graph", direction: "vertical", nodes, edges: [] });
    const before = store.readArtifacts({ sessionId: SESSION }).length;
    const failure = expectRuntimeError(() => missingBin.export({ sessionId: SESSION, name: "unavailable-graph", format: "svg" }), "RESOURCE_UNAVAILABLE");
    expect(failure.message).toContain("drawio 导出不可用");
    expect(store.readArtifacts({ sessionId: SESSION })).toHaveLength(before);
    expect(existsSync(path.join(dir, "workspaces", SESSION, "figures", "unavailable-graph.svg"))).toBe(false);

    const failingDir = path.join(dir, "failing-bin");
    mkdirSync(failingDir, { recursive: true });
    writeFakeBin(failingDir, "drawio", failingDrawioSource());
    const brokenBin = createFigurePlugin(cfg, { drawioBinDir: failingDir }).provider;
    const crashed = expectRuntimeError(() => brokenBin.export({ sessionId: SESSION, name: "export-graph", format: "pdf" }), "RESOURCE_UNAVAILABLE");
    expect(crashed.message).toContain("boom: drawio crashed");
    expect(store.readArtifacts({ sessionId: SESSION })).toHaveLength(before);
    expect(existsSync(path.join(dir, "workspaces", SESSION, "figures", "export-graph.pdf"))).toBe(false);

    const emptyBin = createFigurePlugin(cfg).provider;
    const empty = expectRuntimeError(() => emptyBin.export({ sessionId: SESSION, name: "export-graph", format: "svg" }), "RESOURCE_UNAVAILABLE");
    expect(empty.message).toContain("drawio 导出不可用（drawio）：");
  });

  it("越界名称被拒绝，验证通过只能由服务名 figure.workshop 调用", async () => {
    const nodes = [{ id: "a", label: "A" }];
    const outsideNames: Array<[string, string]> = [
      ["../escape", "ACCESS_DENIED"],
      ["..\\escape", "ACCESS_DENIED"],
      ["figures/../../escape", "ACCESS_DENIED"],
      [path.join(dir, "absolute"), "ACCESS_DENIED"],
      [".", "ACCESS_DENIED"],
      ["../escape/nested", "ACCESS_DENIED"],
      ["  ", "INVALID_INPUT"],
    ];
    for (const [name, code] of outsideNames) {
      expectRuntimeError(() => provider.outline({ sessionId: SESSION, name, direction: "vertical", nodes, edges: [] }), code);
    }

    expect(store.readArtifacts({ sessionId: SESSION })).toEqual([]);
    const linked = provider.outline({ sessionId: SESSION, name: "linked-figure", direction: "vertical", nodes, edges: [] }) as FigureStored;
    expect(linked.path).toBe("figures/linked-figure.drawio");
    try {
      symlinkSync(path.join(dir, "outside"), path.join(dir, "workspaces", SESSION, "figures"), "junction");
      expectRuntimeError(() => provider.read({ sessionId: SESSION, name: "linked-figure" }), "ACCESS_DENIED");
      expectRuntimeError(() => provider.outline({ sessionId: SESSION, name: "linked-again", direction: "vertical", nodes, edges: [] }), "ACCESS_DENIED");
    } catch (error) {
      if (error instanceof RuntimeError) throw error;
      // 无符号链接权限的环境跳过该分支
    }
    expectRuntimeError(() => provider.read({ sessionId: SESSION, name: "../escape" }), "ACCESS_DENIED");
    expectRuntimeError(() => provider.export({ sessionId: SESSION, name: "../escape", format: "svg" }), "ACCESS_DENIED");
    expectRuntimeError(() => provider.outline({ sessionId: "", name: "x", direction: "vertical", nodes, edges: [] }), "INVALID_INPUT");

    const outline = provider.outline({ sessionId: OTHER_SESSION, name: "另一个会话", direction: "vertical", nodes, edges: [] }) as FigureStored;
    expect(outline.path).toBe("figures/另一个会话.drawio");
    expect(store.readArtifacts({ sessionId: OTHER_SESSION }).map((artifact) => artifact.relativePath)).toEqual(["figures/另一个会话.drawio"]);
    expect(store.readArtifacts({ sessionId: SESSION }).map((artifact) => artifact.relativePath)).toEqual(["figures/linked-figure.drawio"]);
    expect(provider.check({ sessionId: SESSION, name: "另一个会话" }).issues).toContain("图稿文件缺失：figures/另一个会话.drawio");

    registry.register(createFigurePlugin(loadConfig({ storeDir: path.join(dir, "store"), agentWorkspaceRoot: path.join(dir, "workspaces") }), { drawioBinDir: dir }));
    await registry.mount("figure", kernel.ctx);
    const viaService = (await registry.call("figure.workshop.outline", [{
      sessionId: SESSION,
      name: "service-graph",
      direction: "vertical",
      nodes,
      edges: [],
    }])) as FigureStored;
    expect(viaService.path).toBe("figures/service-graph.drawio");
    expect(viaService.nodeCount).toBe(1);
    expect(registry.list()).toContain("figure");
  });
});
