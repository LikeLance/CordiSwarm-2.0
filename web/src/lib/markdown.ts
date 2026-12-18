/**
 * 轻量 Markdown 解析：把模型回答拆成可渲染块。
 *
 * 只产出结构化数据，由模板渲染成元素，不拼接 HTML 字符串，
 * 因此回答里的任何标记都不会被当作标签执行。
 * 覆盖围栏代码块（含 mermaid 流程图）、标题、无序/有序列表、GFM 表格与段落，
 * 以及行内的粗体、斜体、行内代码与链接文本。
 */

/** 行内片段：文本、强调、行内代码与链接。 */
export interface InlineSegment {
  kind: "text" | "bold" | "italic" | "code" | "link";
  text: string;
  href?: string;
}

/** 表格列对齐。 */
export type TableAlign = "left" | "center" | "right";

/** 流程图节点：矩形、菱形（判断）与圆角（起止）。 */
export interface FlowNode {
  id: string;
  label: string;
  shape: "rect" | "diamond" | "round";
}

/** 流程图边：可带分支标签。 */
export interface FlowEdge {
  from: string;
  to: string;
  label?: string;
}

export interface FlowchartBlock {
  kind: "flowchart";
  direction: "TD" | "LR";
  nodes: FlowNode[];
  edges: FlowEdge[];
}

export interface LaidOutNode extends FlowNode {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LaidOutEdge extends FlowEdge {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** 流程图布局结果：画布尺寸与带坐标的节点、边。 */
export interface FlowchartLayout {
  width: number;
  height: number;
  nodes: LaidOutNode[];
  edges: LaidOutEdge[];
}

/** 块级片段：代码块、流程图、标题、列表、表格与段落。 */
export type MarkdownBlock =
  | { kind: "code"; lang: string; text: string }
  | FlowchartBlock
  | { kind: "heading"; level: number; inline: InlineSegment[] }
  | { kind: "list"; ordered: boolean; items: InlineSegment[][] }
  | { kind: "table"; header: InlineSegment[][]; align: TableAlign[]; rows: InlineSegment[][][] }
  | { kind: "paragraph"; inline: InlineSegment[] };

const INLINE_PATTERN = /(`[^`]+?`)|(\*\*[^*]+?\*\*)|(\*[^*\n]+?\*)|(\[[^\]]+?\]\([^)\s]+\))/g;

/** 解析行内标记；未闭合的标记按普通文本保留。 */
export function parseInline(text: string): InlineSegment[] {
  const segments: InlineSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(INLINE_PATTERN)) {
    const index = match.index ?? 0;
    if (index > cursor) segments.push({ kind: "text", text: text.slice(cursor, index) });
    const token = match[0];
    if (token.startsWith("`")) {
      segments.push({ kind: "code", text: token.slice(1, -1) });
    } else if (token.startsWith("**")) {
      segments.push({ kind: "bold", text: token.slice(2, -2) });
    } else if (token.startsWith("[")) {
      const split = token.indexOf("](");
      segments.push({ kind: "link", text: token.slice(1, split), href: token.slice(split + 2, -1) });
    } else {
      segments.push({ kind: "italic", text: token.slice(1, -1) });
    }
    cursor = index + token.length;
  }
  if (cursor < text.length) segments.push({ kind: "text", text: text.slice(cursor) });
  return segments.length > 0 ? segments : [{ kind: "text", text }];
}

/** 从节点声明中拆出 id、标签与形状：`A[文本]`、`B{判断}`、`C(起止)`、`A`。 */
function readNode(token: string): FlowNode | null {
  const text = token.trim();
  if (text === "") return null;
  const rect = /^([A-Za-z0-9_:-]+)\s*\[([^\]]*)\]$/.exec(text);
  if (rect) return { id: rect[1]!, label: rect[2]!.trim() || rect[1]!, shape: "rect" };
  const diamond = /^([A-Za-z0-9_:-]+)\s*\{([^}]*)\}$/.exec(text);
  if (diamond) return { id: diamond[1]!, label: diamond[2]!.trim() || diamond[1]!, shape: "diamond" };
  const round = /^([A-Za-z0-9_:-]+)\s*\(([^)]*)\)$/.exec(text);
  if (round) return { id: round[1]!, label: round[2]!.trim() || round[1]!, shape: "round" };
  const bare = /^([A-Za-z0-9_:-]+)$/.exec(text);
  return bare ? { id: bare[1]!, label: bare[1]!, shape: "rect" } : null;
}

/**
 * 解析 mermaid 流程图：支持 `flowchart TD|LR` 与 `A[标签] --> B{判断}`、`B -->|是| C`、`A --> B`。
 * 非流程图内容返回空节点与空边。
 */
export function parseFlowchart(text: string): { direction: "TD" | "LR"; nodes: FlowNode[]; edges: FlowEdge[] } {
  const lines = text.replace(/\r\n/g, "\n").split("\n").map((line) => line.trim()).filter(Boolean);
  const header = lines.length > 0 ? /^(?:flowchart|graph)\s+(TD|TB|LR|RL|BT)?/i.exec(lines[0]!) : null;
  if (!header) return { direction: "TD", nodes: [], edges: [] };
  const rawDirection = (header[1] ?? "TD").toUpperCase();
  const direction: "TD" | "LR" = rawDirection === "LR" || rawDirection === "RL" ? "LR" : "TD";

  const nodes = new Map<string, FlowNode>();
  const edges: FlowEdge[] = [];
  const registerNode = (node: FlowNode | null): FlowNode | null => {
    if (node === null) return null;
    const known = nodes.get(node.id);
    if (known === undefined) {
      nodes.set(node.id, node);
      return node;
    }
    // 后出现的显式标签覆盖裸 id 标签
    if (known.label === known.id && node.label !== node.id) {
      const merged = { ...known, label: node.label, shape: node.shape };
      nodes.set(node.id, merged);
      return merged;
    }
    return known;
  };

  for (const line of lines.slice(1)) {
    // 先剥离边标签（|是|），再解析两端节点
    const arrow = line.replace(/\|[^|]*\|/g, " ").split(/--+>|---|==+>/);
    if (arrow.length >= 2) {
      const from = registerNode(readNode(arrow[0]!.trim()));
      const to = registerNode(readNode(arrow[arrow.length - 1]!.trim()));
      if (from && to) {
        const labelMatch = /\|([^|]+)\|/.exec(line);
        edges.push({ from: from.id, to: to.id, ...(labelMatch ? { label: labelMatch[1]!.trim() } : {}) });
      }
      continue;
    }
    // 独立节点声明行（可能用 & 并列多个节点）
    for (const part of line.split("&")) registerNode(readNode(part.trim()));
  }

  return { direction, nodes: [...nodes.values()], edges };
}

/** 估算节点尺寸：按标签长度给宽度，保证文字可读且框体有最小尺寸。 */
function nodeSize(node: FlowNode): { w: number; h: number } {
  const width = Math.max(84, Math.min(220, node.label.length * 14 + 28));
  const height = node.shape === "diamond" ? 52 : 40;
  return { w: width, h: height };
}

/**
 * 分层布局：按有向边分层，TD 纵向堆叠、LR 横向排列，层内居中。
 * 返回画布尺寸与每个节点、边的坐标，由渲染层直接使用。
 */
export function layoutFlowchart(block: FlowchartBlock, opts: { gapX?: number; gapY?: number } = {}): FlowchartLayout {
  const gapX = opts.gapX ?? 32;
  const gapY = opts.gapY ?? 44;
  const outgoing = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const node of block.nodes) {
    outgoing.set(node.id, []);
    indegree.set(node.id, 0);
  }
  for (const edge of block.edges) {
    if (!outgoing.has(edge.from) || !indegree.has(edge.to)) continue;
    outgoing.get(edge.from)!.push(edge.to);
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
  }

  // 分层：入度为零的节点为第一层，逐层放宽；环内剩余节点追加到最后一层
  const level = new Map<string, number>();
  const queue = block.nodes.filter((node) => (indegree.get(node.id) ?? 0) === 0).map((node) => node.id);
  for (const id of queue) level.set(id, 0);
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const next of outgoing.get(current) ?? []) {
      const candidate = (level.get(current) ?? 0) + 1;
      if ((level.get(next) ?? -1) < candidate) {
        level.set(next, candidate);
        queue.push(next);
      }
    }
  }
  for (const node of block.nodes) if (!level.has(node.id)) level.set(node.id, 0);

  const layers = new Map<number, FlowNode[]>();
  for (const node of block.nodes) {
    const key = level.get(node.id) ?? 0;
    layers.set(key, [...(layers.get(key) ?? []), node]);
  }

  const positioned = new Map<string, LaidOutNode>();
  let primary = 16;
  for (const key of [...layers.keys()].sort((a, b) => a - b)) {
    const group = layers.get(key)!;
    const sizes = group.map((node) => nodeSize(node));
    const thickness = Math.max(...sizes.map((size) => (block.direction === "TD" ? size.h : size.w)));
    const span = sizes.reduce((sum, size) => sum + (block.direction === "TD" ? size.w : size.h), 0) + gapX * Math.max(0, group.length - 1);
    let cross = Math.max(16, Math.round((span - span) / 2) + 16);
    for (let i = 0; i < group.length; i += 1) {
      const node = group[i]!;
      const size = sizes[i]!;
      const x = block.direction === "TD" ? cross : primary;
      const y = block.direction === "TD" ? primary : cross;
      positioned.set(node.id, { ...node, x, y, w: size.w, h: size.h });
      cross += (block.direction === "TD" ? size.w : size.h) + gapX;
    }
    primary += thickness + gapY;
  }

  const laidOutNodes = [...positioned.values()];
  const width = Math.max(120, ...laidOutNodes.map((node) => node.x + node.w + 16));
  const height = Math.max(80, ...laidOutNodes.map((node) => node.y + node.h + 16));
  const edges: LaidOutEdge[] = [];
  for (const edge of block.edges) {
    const from = positioned.get(edge.from);
    const to = positioned.get(edge.to);
    if (!from || !to) continue;
    const horizontal = block.direction === "TD";
    edges.push({
      ...edge,
      x1: horizontal ? from.x + from.w / 2 : from.x + from.w,
      y1: horizontal ? from.y + from.h : from.y + from.h / 2,
      x2: horizontal ? to.x + to.w / 2 : to.x,
      y2: horizontal ? to.y : to.y + to.h / 2,
    });
  }

  return { width, height, nodes: laidOutNodes, edges };
}

/** 解析表格行：拆单元格并去掉首尾空单元。 */
function parseTableRow(row: string): InlineSegment[][] {
  const cells = row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|");
  return cells.map((cell) => parseInline(cell.trim()));
}

/** 解析分隔行的对齐声明。 */
function parseAlign(separator: string): TableAlign[] {
  return separator
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => {
      const value = cell.trim();
      const left = value.startsWith(":");
      const right = value.endsWith(":");
      if (left && right) return "center" as const;
      if (right) return "right" as const;
      return "left" as const;
    });
}

const SEPARATOR_PATTERN = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/** 解析块级结构；空文本返回空数组。 */
export function parseMarkdown(text: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";

    if (line.trimStart().startsWith("```")) {
      const lang = line.trim().slice(3).trim();
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !(lines[index] ?? "").trimStart().startsWith("```")) {
        body.push(lines[index] ?? "");
        index += 1;
      }
      index += 1;
      const content = body.join("\n");
      const flow = lang.toLowerCase() === "mermaid" ? parseFlowchart(content) : null;
      if (flow !== null && flow.nodes.length > 0) {
        blocks.push({ kind: "flowchart", direction: flow.direction, nodes: flow.nodes, edges: flow.edges });
        continue;
      }
      blocks.push({ kind: "code", lang, text: content });
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1]!.length, inline: parseInline(heading[2]!.trim()) });
      index += 1;
      continue;
    }

    const listItem = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(line);
    if (listItem) {
      const ordered = listItem[2] !== undefined;
      const items: InlineSegment[][] = [];
      while (index < lines.length) {
        const current = lines[index] ?? "";
        const item = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(current);
        if (!item || (item[2] !== undefined) !== ordered) break;
        items.push(parseInline(item[3]!.trim()));
        index += 1;
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }

    // 表格：首行含 |，下一行是分隔行，或连续多行管道表（无分隔行）
    if (line.includes("|")) {
      const next = lines[index + 1] ?? "";
      const hasSeparator = SEPARATOR_PATTERN.test(next);
      const isPipedRow = (row: string): boolean => row.includes("|") && row.trim() !== "";
      const columnCount = parseTableRow(line).length;
      const looksLikeTable = hasSeparator
        || (isPipedRow(next) && parseTableRow(next).length === columnCount);
      if (looksLikeTable) {
        const header = parseTableRow(line);
        const align = hasSeparator ? parseAlign(next) : header.map(() => "left" as const);
        const rows: InlineSegment[][][] = [];
        index += hasSeparator ? 2 : 1;
        while (index < lines.length && isPipedRow(lines[index]!) && parseTableRow(lines[index]!).length === columnCount) {
          rows.push(parseTableRow(lines[index]!));
          index += 1;
        }
        blocks.push({ kind: "table", header, align, rows });
        continue;
      }
    }

    if (line.trim() === "") {
      index += 1;
      continue;
    }

    const paragraph: string[] = [];
    while (index < lines.length) {
      const current = lines[index] ?? "";
      if (current.trim() === "" || current.trimStart().startsWith("```") || /^(#{1,6})\s+/.test(current)) break;
      if (/^\s*(?:([-*+])|(\d+)[.)])\s+/.test(current)) break;
      paragraph.push(current);
      index += 1;
    }
    blocks.push({ kind: "paragraph", inline: parseInline(paragraph.join("\n")) });
  }

  return blocks;
}
