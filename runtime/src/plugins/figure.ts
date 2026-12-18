import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { RuntimeConfig } from "../config.ts";
import type { CapabilityPlugin, Provider } from "../capabilities/types.ts";
import { SwarmStore, hashFileSync } from "../swarm/store.ts";
import { redactText } from "../swarm/approval.ts";
import { RuntimeError, shortId } from "../swarm/types.ts";
import type { ResearchArtifact } from "../swarm/types.ts";

/** 图稿落在会话工作区的固定子目录。 */
const FIGURES_DIR = "figures";
/** slug 长度上限。 */
const SLUG_MAX = 64;
/** 分层间距与列间距。 */
const LAYER_GAP = 90;
const LANE_GAP = 160;
const NODE_WIDTH = 160;
const NODE_HEIGHT = 56;
const MARGIN_X = 40;
const MARGIN_Y = 40;
/** mxGraph 顶层图幅。 */
const PAGE_WIDTH = 1100;
const PAGE_HEIGHT = 850;
/** 自动布局的节点种类：参与分层的默认类型。 */
const DEFAULT_NODE_KIND = "default";
/** 外部命令行不可用时的错误码。 */
const UNAVAILABLE = "RESOURCE_UNAVAILABLE";
/** drawio 导出等待上限。 */
const EXPORT_TIMEOUT_MS = 120_000;

export type FigureDirection = "vertical" | "horizontal";
export type FigureExportFormat = "svg" | "png" | "pdf";

/** 一个待绘制节点。 */
export interface FigureNode {
  id: string;
  label: string;
  kind?: string;
  sublabel?: string;
}

/** 一条待绘制连线。 */
export interface FigureEdge {
  from: string;
  to: string;
  label?: string;
}

export interface FigureOutlineInput {
  sessionId: string;
  name: string;
  direction: FigureDirection;
  nodes: FigureNode[];
  edges: FigureEdge[];
}

export interface FigureWriteInput {
  sessionId: string;
  name: string;
  xml: string;
}

export interface FigureStored {
  artifactId: string;
  path: string;
  bytes: number;
  nodeCount: number;
  edgeCount: number;
}

export interface FigureReadResult {
  xml: string;
  bytes: number;
}

export interface FigureLatexResult {
  path: string;
  content: string;
}

export interface FigureCheckResult {
  ok: boolean;
  issues: string[];
}

export interface FigureExportResult {
  path: string;
  bytes: number;
}

export interface FigurePluginOptions {
  /** drawio 可执行文件所在目录（目录拼进 PATH，可执行文件名固定为 drawio）。 */
  drawioBinDir?: string;
}

/** 解析结果：节点/连线数与空标签数，全部来自 XML 真实单元。 */
interface ParsedGraph {
  nodeCount: number;
  edgeCount: number;
  emptyLabels: number;
  accepted: number;
  vertexIds: string[];
}

/** 节点种类 → mxGraph 样式。 */
const NODE_STYLES: Record<string, string> = {
  [DEFAULT_NODE_KIND]: "rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;strokeColor=#6c8ebf;",
  input: "rounded=1;whiteSpace=wrap;html=1;fillColor=#d5e8d4;strokeColor=#82b366;",
  output: "rounded=1;whiteSpace=wrap;html=1;fillColor=#ffe6cc;strokeColor=#d79b00;",
  hidden: "rounded=1;whiteSpace=wrap;html=1;fillColor=#f5f5f5;strokeColor=#666666;fontColor=#333333;",
  group: "rounded=1;whiteSpace=wrap;html=1;fillColor=#e1d5e7;strokeColor=#9673a6;",
  op: "rounded=0;whiteSpace=wrap;html=1;fillColor=#dae8fc;strokeColor=#6c8ebf;",
  loss: "rhombus;whiteSpace=wrap;html=1;fillColor=#f8cecc;strokeColor=#b85450;",
};

/** XML 属性值转义。 */
function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** XML 属性值反转义。 */
function xmlUnescape(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** 去除 html=1 标签后再判断标签是否为空。 */
function visibleLabel(value: string): string {
  return xmlUnescape(value).replace(/<[^>]*>/g, "").trim();
}

/** name → 会话内安全 slug；无法生成 slug 时按无效输入拒绝。 */
function slugify(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX);
  if (slug === "") throw new RuntimeError("INVALID_INPUT", `图名无法生成文件名：${name}`);
  return slug;
}

/** 取会话 id：缺失、空白或非字符串按无效输入拒绝。 */
function requireSessionId(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new RuntimeError("INVALID_INPUT", "figure.workshop 需要 sessionId");
  }
  return value.trim();
}

/** 取单个对象参数；缺失或不是对象时按无效输入拒绝。 */
function asObject(value: unknown, method: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new RuntimeError("INVALID_INPUT", `${method} 需要一个参数对象`);
  }
  return value as Record<string, unknown>;
}

/** 取一个对象的字符串字段，缺失或非字符串回落为空串。 */
function textField(source: Record<string, unknown>, key: string): string {
  const value = source[key];
  return typeof value === "string" ? value : "";
}

/** 取一个对象的可选字符串字段，空白视为缺失。 */
function optionalField(source: Record<string, unknown>, key: string): string | undefined {
  const value = typeof source[key] === "string" ? (source[key] as string).trim() : "";
  return value === "" ? undefined : value;
}

/** 节点 id 直接写入 XML 属性，必须是安全标识符。 */
function requireNodeId(value: unknown, index: number): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new RuntimeError("INVALID_INPUT", `第 ${index + 1} 个节点缺少 id`);
  }
  const id = value.trim();
  if (!/^[a-zA-Z0-9_.:-]+$/.test(id)) {
    throw new RuntimeError("INVALID_INPUT", `节点 id 含非法字符：${id}`);
  }
  return id;
}

/** 规范化节点参数：id 唯一、标签非空。 */
function normalizeNodes(raw: unknown): FigureNode[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new RuntimeError("INVALID_INPUT", "figure.workshop.outline 需要非空 nodes");
  }
  const nodes: FigureNode[] = [];
  const seen = new Set<string>();
  raw.forEach((item, index) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new RuntimeError("INVALID_INPUT", `第 ${index + 1} 个节点不是对象`);
    }
    const source = item as Record<string, unknown>;
    const id = requireNodeId(source.id, index);
    if (seen.has(id)) throw new RuntimeError("INVALID_INPUT", `节点 id 重复：${id}`);
    seen.add(id);
    const label = typeof source.label === "string" ? source.label.trim() : "";
    if (label === "") throw new RuntimeError("INVALID_INPUT", `节点标签为空：${id}`);
    const kind = optionalField(source, "kind") ?? DEFAULT_NODE_KIND;
    const sublabel = optionalField(source, "sublabel");
    nodes.push({ id, label, kind, ...(sublabel === undefined ? {} : { sublabel }) });
  });
  return nodes;
}

/** 规范化连线参数：两端节点必须存在。 */
function normalizeEdges(raw: unknown, nodes: FigureNode[]): FigureEdge[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new RuntimeError("INVALID_INPUT", "edges 必须是数组");
  const known = new Set(nodes.map((node) => node.id));
  return raw.map((item, index) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new RuntimeError("INVALID_INPUT", `第 ${index + 1} 条连线不是对象`);
    }
    const source = item as Record<string, unknown>;
    const from = typeof source.from === "string" ? source.from.trim() : "";
    const to = typeof source.to === "string" ? source.to.trim() : "";
    if (!known.has(from)) throw new RuntimeError("INVALID_INPUT", `连线起点不存在：${from === "" ? "(空)" : from}`);
    if (!known.has(to)) throw new RuntimeError("INVALID_INPUT", `连线终点不存在：${to === "" ? "(空)" : to}`);
    const label = optionalField(source, "label");
    return { from, to, ...(label === undefined ? {} : { label }) };
  });
}

/**
 * 分层布局：先按入度排出处理顺序（环上的节点排在最后），再逐个节点把每条边的
 * 终点推到严格更下一层，因此除环上的回边外，每条边都向下或同层；
 * 同一层的节点在纵向（vertical）或横向（horizontal）等距排开，间距固定。
 */
function layout(nodes: FigureNode[], edges: FigureEdge[], direction: FigureDirection): Map<string, { x: number; y: number }> {
  const remaining = new Map(nodes.map((node) => [node.id, 0]));
  for (const edge of edges) remaining.set(edge.to, (remaining.get(edge.to) ?? 0) + 1);
  const layerOf = new Map(nodes.map((node) => [node.id, 0]));
  const order: string[] = [];
  const pending = nodes.map((node) => node.id);
  while (pending.length > 0) {
    const index = pending.findIndex((id) => (remaining.get(id) ?? 0) === 0);
    if (index < 0) break;
    const [id] = pending.splice(index, 1);
    order.push(id);
    for (const edge of edges) {
      if (edge.from !== id) continue;
      remaining.set(edge.to, (remaining.get(edge.to) ?? 0) - 1);
    }
  }
  for (const id of pending) order.push(id);
  for (const id of order) {
    const layer = layerOf.get(id) ?? 0;
    for (const edge of edges) {
      if (edge.from !== id || edge.to === id) continue;
      if ((layerOf.get(edge.to) ?? 0) <= layer) layerOf.set(edge.to, layer + 1);
    }
  }
  const laneIndex = new Map<string, number>();
  const positions = new Map<string, { x: number; y: number }>();
  for (const node of nodes) {
    const layer = layerOf.get(node.id) ?? 0;
    const key = `${layer}`;
    const lane = laneIndex.get(key) ?? 0;
    laneIndex.set(key, lane + 1);
    positions.set(
      node.id,
      direction === "vertical"
        ? { x: MARGIN_X + layer * (NODE_WIDTH + LAYER_GAP), y: MARGIN_Y + lane * (NODE_HEIGHT + LANE_GAP) }
        : { x: MARGIN_X + lane * (NODE_WIDTH + LANE_GAP), y: MARGIN_Y + layer * (NODE_HEIGHT + LAYER_GAP) },
    );
  }
  return positions;
}

/** 节点 → mxCell；sublabel 以 html=1 的第二行呈现，整体只有一个可编辑值。 */
function nodeCell(node: FigureNode, position: { x: number; y: number }): string {
  const style = NODE_STYLES[node.kind ?? DEFAULT_NODE_KIND] ?? NODE_STYLES[DEFAULT_NODE_KIND];
  const value = node.sublabel === undefined ? node.label : `${node.label}<br><span style="font-size:10px">${node.sublabel}</span>`;
  return (
    `<mxCell id="${xmlEscape(node.id)}" value="${xmlEscape(value)}" style="${style}" vertex="1" parent="1">` +
    `<mxGeometry x="${position.x}" y="${position.y}" width="${NODE_WIDTH}" height="${NODE_HEIGHT}" as="geometry"/></mxCell>`
  );
}

/** 连线 → mxCell；标签写在 value 上，端点用 from/to 的节点 id。 */
function edgeCell(edge: FigureEdge, index: number): string {
  const value = edge.label === undefined ? "" : xmlEscape(edge.label);
  return (
    `<mxCell id="edge-${index + 1}" value="${value}" style="edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;endArrow=block;" ` +
    `edge="1" parent="1" source="${xmlEscape(edge.from)}" target="${xmlEscape(edge.to)}">` +
    '<mxGeometry relative="1" as="geometry"/></mxCell>'
  );
}

/** 完整 mxGraph XML：mxfile → diagram → mxGraphModel → root。 */
function buildDrawioXml(input: { name: string; direction: FigureDirection; nodes: FigureNode[]; edges: FigureEdge[] }): string {
  const positions = layout(input.nodes, input.edges, input.direction);
  const cells: string[] = [
    '<mxCell id="0"/>',
    '<mxCell id="1" parent="0"/>',
    ...input.nodes.map((node) => nodeCell(node, positions.get(node.id) ?? { x: MARGIN_X, y: MARGIN_Y })),
    ...input.edges.map((edge, index) => edgeCell(edge, index)),
  ];
  const title = xmlEscape(input.name);
  return [
    '<mxfile host="cordiswarm" agent="CordiSwarm" version="1.0">',
    `  <diagram id="${title}" name="${title}">`,
    `    <mxGraphModel dx="${PAGE_WIDTH}" dy="${PAGE_HEIGHT}" grid="1" gridSize="10" page="1" pageWidth="${PAGE_WIDTH}" pageHeight="${PAGE_HEIGHT}" math="0" shadow="0">`,
    "      <root>",
    cells.map((cell) => `        ${cell}`).join("\n"),
    "      </root>",
    "    </mxGraphModel>",
    "  </diagram>",
    "</mxfile>",
    "",
  ].join("\n");
}

/** 根节点结构校验：mxfile / diagram / mxGraphModel / root 四层齐全且有 id 0、1 两个基础单元。 */
function validateStructure(xml: string): void {
  if (typeof xml !== "string" || xml.trim() === "") {
    throw new RuntimeError("INVALID_INPUT", "write 需要非空 xml");
  }
  if (!xml.includes("<mxfile") || !xml.includes("</mxfile>")) {
    throw new RuntimeError("INVALID_INPUT", "XML 缺少 mxfile 根节点");
  }
  if (!xml.includes("<diagram") || !xml.includes("<mxGraphModel") || !xml.includes("<root>") || !xml.includes("</root>")) {
    throw new RuntimeError("INVALID_INPUT", "XML 缺少 diagram/mxGraphModel/root 结构");
  }
  if (!/<mxCell\s+id="0"/.test(xml) || !/<mxCell\s+id="1"[^>]*parent="0"/.test(xml)) {
    throw new RuntimeError("INVALID_INPUT", "XML 根层缺少 id 0 与 id 1 基础单元");
  }
  if (!/vertex="1"/.test(xml)) {
    throw new RuntimeError("INVALID_INPUT", "XML 不含任何节点单元");
  }
}

/** 从 XML 真实统计节点/连线与空标签；结构非法时按无效输入拒绝。 */
function parseGraph(xml: string): ParsedGraph {
  validateStructure(xml);
  const vertexRegex = /<mxCell\b[^>]*\bvertex="1"[^>]*>/g;
  const edgeRegex = /<mxCell\b[^>]*\bedge="1"[^>]*>/g;
  const valueRegex = /\bvalue="([^"]*)"/;
  const idRegex = /\bid="([^"]*)"/;
  const vertexIds: string[] = [];
  let emptyLabels = 0;
  let accepted = 0;
  let match = vertexRegex.exec(xml);
  while (match !== null) {
    const cell = match[0];
    const id = idRegex.exec(cell)?.[1] ?? "";
    vertexIds.push(xmlUnescape(id));
    if (visibleLabel(valueRegex.exec(cell)?.[1] ?? "") === "") emptyLabels += 1;
    else accepted += 1;
    match = vertexRegex.exec(xml);
  }
  const edgeCount = xml.match(edgeRegex)?.length ?? 0;
  if (accepted === 0) throw new RuntimeError("INVALID_INPUT", "XML 不含带标签的节点单元");
  return { nodeCount: vertexIds.length, edgeCount, emptyLabels, accepted, vertexIds };
}

/**
 * 画图能力 "figure"：把神经网络整体/局部结构精细化为可编辑的 draw.io 源文件，
 * 并从同一份源生成 LaTeX 图片段与 drawio 命令行导出产物。
 *
 * - 文件只落在会话工作区的 figures/ 目录，越界与符号链接逃逸按 ACCESS_DENIED 拒绝。
 * - 源文件与导出文件都登记为会话产物，check 以真实文件与登记记录给出问题清单。
 * - 导出调用 PATH 里的 drawio（可用 drawioBinDir 提供查找目录），命令行缺失或失败时按 RESOURCE_UNAVAILABLE
 *   带出原始 stderr，不伪造导出成功。
 */
export function createFigurePlugin(cfg: RuntimeConfig, options: FigurePluginOptions = {}): CapabilityPlugin {
  const store = new SwarmStore(cfg.storeDir);
  const workspaceRoot = cfg.agentWorkspaceRoot;
  const configuredBinDir = options.drawioBinDir?.trim() ?? "";
  const drawioBinDir = configuredBinDir === "" ? "" : configuredBinDir;

  /** 会话工作目录：与 agent.tools 使用同一路径规则。 */
  const sessionRoot = (sessionId: unknown): string => {
    if (typeof sessionId !== "string" || sessionId.trim() === "") {
      throw new RuntimeError("INVALID_INPUT", "figure.workshop 需要 sessionId");
    }
    const safe = sessionId.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
    const root = path.join(workspaceRoot, safe);
    mkdirSync(root, { recursive: true });
    return root;
  };

  /** 图稿文件路径：只允许 slug 文件名，分隔符、绝对路径与符号链接逃逸都拒绝。 */
  const resolveFigure = (sessionId: unknown, name: unknown, extension: string): { root: string; absolute: string; relative: string } => {
    if (typeof name !== "string" || name.trim() === "") {
      throw new RuntimeError("INVALID_INPUT", "figure.workshop 需要 name");
    }
    const raw = name.trim();
    if (raw.includes("/") || raw.includes("\\") || path.isAbsolute(raw) || /^\.+$/.test(raw)) {
      throw new RuntimeError("ACCESS_DENIED", `图稿名称越界：${raw}`);
    }
    const slug = slugify(raw);
    const root = sessionRoot(sessionId);
    const absolute = path.resolve(root, FIGURES_DIR, `${slug}${extension}`);
    const figuresRoot = path.join(root, FIGURES_DIR);
    const realRoot = existsSync(figuresRoot) ? realpathSync(figuresRoot) : figuresRoot;
    const probe = existsSync(absolute) ? realpathSync(absolute) : absolute;
    if (probe !== realRoot && !probe.startsWith(realRoot + path.sep)) {
      throw new RuntimeError("ACCESS_DENIED", `图稿路径越界：${name}`);
    }
    return { root, absolute, relative: `${FIGURES_DIR}/${slug}${extension}` };
  };

  /** 登记产物：会话工作区 + 相对路径 + 内容哈希。 */
  const register = (input: {
    sessionId: string;
    root: string;
    absolutePath: string;
    relativePath: string;
    kind: ResearchArtifact["kind"];
    summary: string;
  }): ResearchArtifact => {
    const artifact: ResearchArtifact = {
      id: shortId("art"),
      sessionId: input.sessionId,
      hostId: "local",
      workspacePath: input.root,
      kind: input.kind,
      relativePath: input.relativePath,
      hash: hashFileSync(input.absolutePath),
      bytes: statSync(input.absolutePath).size,
      createdAt: new Date().toISOString(),
      summary: input.summary,
    };
    return store.registerArtifact(artifact);
  };

  const sessionArtifacts = (sessionId: unknown): ResearchArtifact[] => {
    if (typeof sessionId !== "string" || sessionId.trim() === "") {
      throw new RuntimeError("INVALID_INPUT", "figure.workshop 需要 sessionId");
    }
    return store.readArtifacts({ sessionId: sessionId.trim() });
  };

  const requireXmlFile = (sessionId: unknown, name: unknown): { root: string; absolute: string; relative: string } => {
    const target = resolveFigure(sessionId, name, ".drawio");
    if (!existsSync(target.absolute) || !statSync(target.absolute).isFile()) {
      throw new RuntimeError("NOT_FOUND", `图稿不存在：${target.relative}`);
    }
    return target;
  };

  const requireDirection = (value: unknown): FigureDirection => {
    if (value === "vertical" || value === "horizontal") return value;
    throw new RuntimeError("INVALID_INPUT", "direction 必须是 vertical 或 horizontal");
  };

  const requireCaption = (value: unknown): string => {
    const caption = typeof value === "string" ? value.trim() : "";
    if (caption === "") throw new RuntimeError("INVALID_INPUT", "figure.workshop.latex 需要非空 caption");
    return caption;
  };

  const requireLabel = (value: unknown): string => {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string") throw new RuntimeError("INVALID_INPUT", "label 必须是字符串");
    return value.trim().replace(/\s+/g, "-");
  };

  /** 图宽：只允许 0.1–2 之间的缩放倍数，或 1–50 之间的厘米宽度。 */
  const formatWidth = (value: unknown): string => {
    if (value === undefined || value === null) return "0.9\\linewidth";
    if (typeof value === "number" && Number.isFinite(value) && value > 0.1 && value <= 2) {
      return `${value}\\linewidth`;
    }
    if (typeof value === "number" && Number.isFinite(value) && value > 2 && value <= 50) {
      return `${value}cm`;
    }
    throw new RuntimeError("INVALID_INPUT", "width 必须是 0.1–2 的倍数或 2–50 的厘米宽度");
  };

  /** 引用的图文件：优先已导出的 pdf → svg → png，都没有时给出待导出的 pdf 目标。 */
  const includegraphicsTarget = (sessionId: unknown, name: unknown): string => {
    const slug = slugify(typeof name === "string" ? name : "");
    const root = sessionRoot(sessionId);
    for (const extension of [".pdf", ".svg", ".png"]) {
      if (existsSync(path.resolve(root, FIGURES_DIR, `${slug}${extension}`))) {
        return `${FIGURES_DIR}/${slug}${extension}`;
      }
    }
    return `${FIGURES_DIR}/${slug}.pdf`;
  };

  /** 调 drawio 命令行导出；可执行文件缺失、退出码非零或没有产物文件都按不可用拒绝。 */
  const runDrawio = (input: { cwd: string; absolute: string; outputPath: string; format: FigureExportFormat }): void => {
    // shell 派发要求参数不含元字符；路径类参数来自会话工作区内部，命中即拒绝。
    const meta = /["&|;<>^`\r\n%$]/;
    const args = ["--export", "--format", input.format, "--output", input.outputPath, input.absolute].map((arg) => {
      if (meta.test(arg)) throw new RuntimeError(UNAVAILABLE, `drawio 导出参数含 shell 元字符，已拒绝：${arg}`);
      return arg;
    });
    // 可执行文件名固定为 drawio，drawioBinDir 只提供查找目录；shell 派发使 Windows 上 .cmd/.bat 启动器也能直接使用
    const env = drawioBinDir === ""
      ? process.env
      : { ...process.env, PATH: `${drawioBinDir}${path.delimiter}${process.env.PATH ?? ""}` };
    const run = spawnSync("drawio", args, { cwd: input.cwd, encoding: "utf8", timeout: EXPORT_TIMEOUT_MS, windowsHide: true, shell: true, env });
    const stderr = redactText(String(run.stderr ?? "")).trim();
    const stdout = redactText(String(run.stdout ?? "")).trim();
    const fail = (detail: string): never => {
      throw new RuntimeError(UNAVAILABLE, "drawio 导出不可用（drawio）：" + detail);
    };
    if (run.error) fail(stderr !== "" ? stderr : run.error.message);
    if (run.status !== 0) fail(stderr !== "" ? stderr : stdout !== "" ? stdout : `退出码 ${run.status ?? "(无)"}`);
    if (!existsSync(input.outputPath) || statSync(input.outputPath).size === 0) {
      fail(stderr !== "" ? stderr : `未生成导出文件：${input.outputPath}`);
    }
  };

  const provider: Provider = {
    /** 结构清单 → 自动布局的 mxGraph XML，落盘 figures/<slug>.drawio 并登记产物。 */
    outline(...params: unknown[]): FigureStored {
      const input = asObject(params[0], "figure.workshop.outline") as unknown as FigureOutlineInput;
      const sessionId = input.sessionId;
      const name = typeof input.name === "string" ? input.name : "";
      const direction = requireDirection(input.direction);
      const nodes = normalizeNodes(input.nodes);
      const edges = normalizeEdges(input.edges, nodes);
      const target = resolveFigure(sessionId, name, ".drawio");
      const xml = buildDrawioXml({ name: name.trim(), direction, nodes, edges });
      mkdirSync(path.dirname(target.absolute), { recursive: true });
      writeFileSync(target.absolute, xml, "utf8");
      const artifact = register({
        sessionId,
        root: target.root,
        absolutePath: target.absolute,
        relativePath: target.relative,
        kind: "drawio",
        summary: `图稿 ${target.relative}：${nodes.length} 节点 / ${edges.length} 连线（${direction}）`,
      });
      return {
        artifactId: artifact.id,
        path: target.relative,
        bytes: artifact.bytes ?? statSync(target.absolute).size,
        nodeCount: nodes.length,
        edgeCount: edges.length,
      };
    },

    /** 外部 XML → 校验根节点结构后落盘并登记产物。 */
    write(...params: unknown[]): FigureStored {
      const input = asObject(params[0], "figure.workshop.write") as unknown as FigureWriteInput;
      const sessionId = input.sessionId;
      const xml = input.xml;
      if (typeof xml !== "string" || xml.trim() === "") {
        throw new RuntimeError("INVALID_INPUT", "figure.workshop.write 需要非空 xml");
      }
      const target = resolveFigure(sessionId, input.name, ".drawio");
      const graph = parseGraph(xml);
      mkdirSync(path.dirname(target.absolute), { recursive: true });
      writeFileSync(target.absolute, xml, "utf8");
      const artifact = register({
        sessionId,
        root: target.root,
        absolutePath: target.absolute,
        relativePath: target.relative,
        kind: "drawio",
        summary: `图稿 ${target.relative}：${graph.nodeCount} 节点 / ${graph.edgeCount} 连线（外部 XML）`,
      });
      return {
        artifactId: artifact.id,
        path: target.relative,
        bytes: artifact.bytes ?? statSync(target.absolute).size,
        nodeCount: graph.nodeCount,
        edgeCount: graph.edgeCount,
      };
    },

    /** 读回图稿 XML 原文与字节数。 */
    read(...params: unknown[]): FigureReadResult {
      const input = asObject(params[0], "figure.workshop.read");
      const target = requireXmlFile(input.sessionId, input.name);
      const xml = readFileSync(target.absolute, "utf8");
      return { xml, bytes: statSync(target.absolute).size };
    },

    /** 生成 LaTeX figure 片段：\includegraphics + \caption + \label，落盘并登记产物。 */
    latex(...params: unknown[]): FigureLatexResult {
      const input = asObject(params[0], "figure.workshop.latex");
      const sessionId = typeof input.sessionId === "string" ? input.sessionId : "";
      const name = input.name;
      requireXmlFile(sessionId, name);
      const caption = requireCaption(input.caption);
      const label = requireLabel(input.label);
      const width = formatWidth(input.width);
      const target = resolveFigure(sessionId, name, ".tex");
      const targetPath = includegraphicsTarget(sessionId, name).replace(/\\/g, "/");
      const lines = [
        "\\begin{figure}[htbp]",
        "  \\centering",
        `  \\includegraphics[width=${width}]{${targetPath}}`,
        `  \\caption{${caption}}`,
        ...(label === "" ? [] : [`  \\label{fig:${label}}`]),
        "\\end{figure}",
        "",
      ];
      const content = lines.join("\n");
      mkdirSync(path.dirname(target.absolute), { recursive: true });
      writeFileSync(target.absolute, content, "utf8");
      const artifact = register({
        sessionId,
        root: target.root,
        absolutePath: target.absolute,
        relativePath: target.relative,
        kind: "latex",
        summary: `LaTeX 图片段 ${target.relative}，引用 ${targetPath}`,
      });
      return { path: artifact.relativePath, content };
    },

    /** 机械门：真实统计 XML、核对产物登记与导出状态，返回问题清单。 */
    check(...params: unknown[]): FigureCheckResult {
      const input = asObject(params[0], "figure.workshop.check");
      const sessionId = input.sessionId;
      const name = input.name;
      const target = resolveFigure(sessionId, name, ".drawio");
      const issues: string[] = [];
      const artifacts = sessionArtifacts(sessionId);
      const registered = (relative: string): boolean =>
        artifacts.some((artifact) => artifact.relativePath.replace(/\\/g, "/") === relative);

      let graph: ParsedGraph | null = null;
      if (!existsSync(target.absolute) || !statSync(target.absolute).isFile()) {
        issues.push(`图稿文件缺失：${target.relative}`);
      } else {
        const xml = readFileSync(target.absolute, "utf8");
        try {
          graph = parseGraph(xml);
          if (graph.emptyLabels > 0) issues.push(`${graph.emptyLabels} 个节点标签为空`);
        } catch (error) {
          issues.push(`XML 结构非法：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (!registered(target.relative)) issues.push(`图稿未登记为产物：${target.relative}`);
      const exports = [".svg", ".png", ".pdf"].filter((extension) => {
        const candidate = resolveFigure(sessionId, name, extension);
        return existsSync(candidate.absolute) && statSync(candidate.absolute).size > 0 && registered(candidate.relative);
      });
      if (exports.length === 0) issues.push("尚无已登记导出图（svg/png/pdf）");
      if (graph !== null && graph.nodeCount > 1 && graph.edgeCount === 0) issues.push("存在多个节点但没有任何连线");
      return { ok: issues.length === 0, issues };
    },

    /** 调 drawio 导出 svg/png/pdf；成功后登记导出产物。 */
    export(...params: unknown[]): FigureExportResult {
      const input = asObject(params[0], "figure.workshop.export");
      const sessionId = requireSessionId(input.sessionId);
      const format = input.format;
      if (format !== "svg" && format !== "png" && format !== "pdf") {
        throw new RuntimeError("INVALID_INPUT", "format 必须是 svg、png 或 pdf");
      }
      const source = requireXmlFile(sessionId, input.name);
      const target = resolveFigure(sessionId, input.name, `.${format}`);
      mkdirSync(path.dirname(target.absolute), { recursive: true });
      runDrawio({ cwd: path.dirname(source.absolute), absolute: source.absolute, outputPath: target.absolute, format });
      const artifact = register({
        sessionId,
        root: target.root,
        absolutePath: target.absolute,
        relativePath: target.relative,
        kind: format === "pdf" ? "pdf" : "figure",
        summary: `drawio 导出图 ${target.relative}`,
      });
      return { path: artifact.relativePath, bytes: artifact.bytes ?? statSync(target.absolute).size };
    },
  };

  return {
    name: "figure",
    def: {
      service: "figure.workshop",
      methods: ["outline", "write", "read", "latex", "check", "export"],
      description: "神经网络图稿：draw.io 源文件、LaTeX 片段与 drawio 导出",
    },
    panel: {
      title: "图稿工坊",
      description: "神经网络整体与局部结构的 draw.io 与 LaTeX 产物",
      kind: "summary",
      source: "figure.workshop.check",
    },
    provider,
  };
}

export default createFigurePlugin;
