export function placeFileOverlay(
  anchor: { x: number; y: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  flipAbove = false,
): { left: number; top: number } {
  const margin = 8;
  const gap = flipAbove ? 6 : 0;
  const below = anchor.y + gap;
  const top = flipAbove && below + size.height > viewport.height - margin
    ? anchor.y - gap - size.height
    : below;
  return {
    left: Math.max(margin, Math.min(anchor.x, viewport.width - size.width - margin)),
    top: Math.max(margin, Math.min(top, viewport.height - size.height - margin)),
  };
}
