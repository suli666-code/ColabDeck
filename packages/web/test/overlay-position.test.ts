import { describe, expect, it } from 'vitest';
import { placeFileOverlay } from '../src/components/files/overlay-position';

describe('file overlay placement', () => {
  const viewport = { width: 1200, height: 800 };
  const panel = { width: 260, height: 150 };

  it('opens the bottom-row confirmation above the anchor with all buttons visible', () => {
    expect(placeFileOverlay({ x: 1100, y: 790 }, panel, viewport, true))
      .toEqual({ left: 932, top: 634 });
  });

  it('opens below when there is room and clamps the left edge', () => {
    expect(placeFileOverlay({ x: 0, y: 100 }, panel, viewport, true))
      .toEqual({ left: 8, top: 106 });
  });

  it('uses actual height for tall confirmations and keeps context menus within the viewport', () => {
    expect(placeFileOverlay({ x: 1100, y: 790 }, { width: 260, height: 350 }, viewport, true).top)
      .toBe(434);
    expect(placeFileOverlay({ x: 1199, y: 799 }, panel, viewport))
      .toEqual({ left: 932, top: 642 });
  });

  it('handles a small viewport when the panel is capped to the available size', () => {
    expect(placeFileOverlay({ x: 290, y: 190 }, { width: 260, height: 184 },
      { width: 300, height: 200 }, true)).toEqual({ left: 32, top: 8 });
  });
});
