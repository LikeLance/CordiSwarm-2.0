/** Markdown 解析契约：块级结构、行内标记与未闭合标记的容错。 */

import { describe, expect, it } from 'vitest';
import { parseInline, parseMarkdown } from '../markdown';

describe('markdown 解析', () => {
  it('围栏代码块按语言与原文保留，内部标记不解析', () => {
    const blocks = parseMarkdown('说明：\n\n```python\nprint("**not bold**")\n```\n');
    expect(blocks[0]).toMatchObject({ kind: 'paragraph' });
    expect(blocks[1]).toEqual({ kind: 'code', lang: 'python', text: 'print("**not bold**")' });
  });

  it('标题、列表与段落按顺序产出', () => {
    const blocks = parseMarkdown('# 结论\n\n- 第一项\n- 第二项\n\n1. 有序一\n2. 有序二\n\n尾段');
    expect(blocks.map((block) => block.kind)).toEqual(['heading', 'list', 'list', 'paragraph']);
    expect(blocks[0]).toMatchObject({ kind: 'heading', level: 1 });
    expect(blocks[1]).toMatchObject({ kind: 'list', ordered: false });
    expect(blocks[2]).toMatchObject({ kind: 'list', ordered: true });
  });

  it('行内标记解析为结构化片段，未闭合标记按文本保留', () => {
    expect(parseInline('**粗** 与 `code` 与 [链接](https://example.com)')).toEqual([
      { kind: 'bold', text: '粗' },
      { kind: 'text', text: ' 与 ' },
      { kind: 'code', text: 'code' },
      { kind: 'text', text: ' 与 ' },
      { kind: 'link', text: '链接', href: 'https://example.com' },
    ]);
    expect(parseInline('未闭合 **加粗')).toEqual([{ kind: 'text', text: '未闭合 **加粗' }]);
  });

  it('空文本不产出块', () => {
    expect(parseMarkdown('')).toEqual([]);
    expect(parseMarkdown('\n\n')).toEqual([]);
  });
});
