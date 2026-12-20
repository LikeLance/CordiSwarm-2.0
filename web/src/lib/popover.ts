/**
 * 浮层放置：按触发元素矩形与面板自然尺寸选择展开方向，并把面板约束在视口内。
 *
 * - 下方能容纳时向下展开；下方不足、上方能容纳时向上展开；两侧都不足时选空间更大的一侧。
 * - 面板高度超过可用空间时由 maxHeight 截断，由面板内部滚动承载剩余内容。
 * - 水平方向按 align 对齐后夹在视口边距内。
 */

export interface PopoverRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface PopoverPlacementInput {
  trigger: PopoverRect;
  panel: { width: number; height: number };
  viewport: { width: number; height: number };
  align?: 'left' | 'right';
  gap?: number;
  margin?: number;
}

export interface PopoverPlacement {
  left: number;
  top: number;
  up: boolean;
  maxHeight: number;
  /** 夹在视口内之后的面板宽度（宽面板在窄屏上不会越界）。 */
  width: number;
}

const MIN_PANEL_HEIGHT = 120;

export function placePopover(input: PopoverPlacementInput): PopoverPlacement {
  const gap = input.gap ?? 6;
  const margin = input.margin ?? 8;
  const { trigger, panel, viewport } = input;

  const spaceBelow = viewport.height - trigger.bottom - gap - margin;
  const spaceAbove = trigger.top - gap - margin;
  const fitsBelow = panel.height <= spaceBelow;
  const fitsAbove = panel.height <= spaceAbove;
  const up = fitsBelow ? false : fitsAbove ? true : spaceAbove > spaceBelow;
  // 列表可能在打开后异步增长，限高只取决于可用空间，内容较少时用自然高度。
  const available = Math.floor(up ? spaceAbove : spaceBelow);
  const maxHeight = Math.min(Math.max(0, viewport.height - margin * 2), Math.max(MIN_PANEL_HEIGHT, available));

  const width = Math.max(0, Math.min(Math.ceil(panel.width), viewport.width - margin * 2));
  const rawLeft = input.align === 'right' ? trigger.right - width : trigger.left;
  const left = Math.max(margin, Math.min(rawLeft, viewport.width - width - margin));
  const top = up
    ? Math.min(viewport.height - margin, Math.max(margin + maxHeight, trigger.top - gap))
    : Math.max(margin, Math.min(viewport.height - margin - maxHeight, trigger.bottom + gap));
  return { left, top, up, maxHeight, width };
}
