import { describe, expect, it } from "vitest";
import { placePopover } from "../popover";

const viewport = { width: 1440, height: 900 };

describe("placePopover", () => {
  it("opens downward when the panel fits below the trigger", () => {
    const placement = placePopover({
      trigger: { top: 200, bottom: 228, left: 100, right: 180 },
      panel: { width: 240, height: 300 },
      viewport,
    });
    expect(placement.up).toBe(false);
    expect(placement.top).toBe(234);
    expect(placement.maxHeight).toBeGreaterThanOrEqual(300);
  });

  it("flips upward when the space below is short but the panel fits above", () => {
    const placement = placePopover({
      trigger: { top: 840, bottom: 868, left: 100, right: 180 },
      panel: { width: 240, height: 300 },
      viewport,
    });
    expect(placement.up).toBe(true);
    expect(placement.top).toBe(834);
    expect(placement.top - placement.maxHeight).toBeGreaterThanOrEqual(0);
  });

  it("keeps a tall model list inside the viewport and scrolls inside the panel", () => {
    const placement = placePopover({
      trigger: { top: 860, bottom: 888, left: 700, right: 800 },
      panel: { width: 260, height: 1400 },
      viewport,
    });
    expect(placement.up).toBe(true);
    expect(placement.maxHeight).toBeLessThanOrEqual(860 - 6 - 8);
    expect(placement.top - placement.maxHeight).toBeGreaterThanOrEqual(8);
    expect(placement.top).toBeLessThanOrEqual(viewport.height - 8);
  });

  it("clamps the panel horizontally for both alignments", () => {
    const right = placePopover({
      trigger: { top: 300, bottom: 328, left: 1380, right: 1432 },
      panel: { width: 300, height: 200 },
      viewport,
    });
    expect(right.left).toBe(viewport.width - 300 - 8);

    const aligned = placePopover({
      trigger: { top: 300, bottom: 328, left: 1380, right: 1432 },
      panel: { width: 300, height: 200 },
      viewport,
      align: "right",
    });
    expect(aligned.left).toBe(1432 - 300);
  });

  it("clamps a wide panel to the viewport width on narrow screens", () => {
    const placement = placePopover({
      trigger: { top: 300, bottom: 328, left: 40, right: 140 },
      panel: { width: 760, height: 300 },
      viewport: { width: 420, height: 900 },
    });
    expect(placement.width).toBe(420 - 16);
    expect(placement.left).toBe(8);
  });
});
