import type React from 'react';

/**
 * Updates CSS custom properties directly on the DOM node so cursor-following specular sheen
 * runs at 60fps with zero React state updates or re-renders.
 */
export function handleLiquidPointerMove(e: React.PointerEvent<HTMLElement>): void {
  const rect = e.currentTarget.getBoundingClientRect();
  e.currentTarget.style.setProperty('--mx', `${e.clientX - rect.left}px`);
  e.currentTarget.style.setProperty('--my', `${e.clientY - rect.top}px`);
}
