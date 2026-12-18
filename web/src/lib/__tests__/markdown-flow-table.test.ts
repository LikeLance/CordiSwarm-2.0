/** 表格与流程图解析契约 */
import { describe, expect, it } from 'vitest';
import { layoutFlowchart, parseFlowchart, parseMarkdown } from '../markdown';

describe('markdown 表格与流程图', () => {
  it('解析 GFM 表格（含对齐）', () => {
    const md = '| 指标 | 值 |\n|---|---:|\n| AUC | 0.91 |\n| F1 | 0.88 |\n';
    const blocks = parseMarkdown(md);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.kind).toBe('table');
    if (blocks[0]!.kind !== 'table') return;
    expect(blocks[0].header.map((c) => c.map((s) => s.text).join(''))).toEqual(['指标', '值']);
    expect(blocks[0].align).toEqual(['left', 'right']);
    expect(blocks[0].rows).toHaveLength(2);
    expect(blocks[0].rows[0]![0]!.map((s) => s.text).join('')).toBe('AUC');
  });

  it('无分隔行的管道表也识别为表格', () => {
    const md = '| a | b |\n| 1 | 2 |\n| 3 | 4 |\n';
    const blocks = parseMarkdown(md);
    expect(blocks[0]!.kind).toBe('table');
  });

  it('mermaid 围栏解析为 flowchart 节点与边', () => {
    const md = '```mermaid\nflowchart TD\n  A[开始] --> B{是否通过}\n  B -->|是| C[结束]\n  B -->|否| D[修订]\n```\n';
    const blocks = parseMarkdown(md);
    expect(blocks[0]!.kind).toBe('flowchart');
    if (blocks[0]!.kind !== 'flowchart') return;
    expect(blocks[0].nodes.length).toBeGreaterThanOrEqual(3);
    expect(blocks[0].edges.length).toBeGreaterThanOrEqual(2);
    const layout = layoutFlowchart(blocks[0]);
    expect(layout.width).toBeGreaterThan(100);
    expect(layout.nodes.every((n) => n.w > 0 && n.h > 0)).toBe(true);
  });

  it('非流程图围栏仍为 code', () => {
    const blocks = parseMarkdown('```python\nprint(1)\n```\n');
    expect(blocks[0]).toMatchObject({ kind: 'code', lang: 'python' });
  });

  it('parseFlowchart 对 sequenceDiagram 返回空节点', () => {
    const flow = parseFlowchart('sequenceDiagram\nA->>B: hi');
    expect(flow.nodes).toHaveLength(0);
  });
});
