import { DESKTOP_THEME_CHROME, THEME_IDS, isLightTheme, isThemeId } from '@colab-deck/shared';
import { describe, expect, it } from 'vitest';
import { DARK_THEMES, LIGHT_THEMES, THEME_CATALOG } from '../src/themes/themeCatalog';
import { getTerminalTheme } from '../src/themes/terminalThemes';

function relativeLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

describe('cross-material theme registry & terminal palettes', () => {
  it('registers exactly 4 dark and 4 light themes across shared chrome and web catalog', () => {
    expect(THEME_IDS).toHaveLength(8);
    expect(DARK_THEMES).toHaveLength(4);
    expect(LIGHT_THEMES).toHaveLength(4);
    expect(THEME_CATALOG).toHaveLength(8);

    const catalogIds = THEME_CATALOG.map((t) => t.id);
    expect(new Set(catalogIds)).toEqual(new Set(THEME_IDS));

    for (const id of THEME_IDS) {
      expect(DESKTOP_THEME_CHROME[id]).toBeDefined();
      expect(DESKTOP_THEME_CHROME[id].backgroundColor).toMatch(/^#[0-9a-f]{6}$/i);
      expect(DESKTOP_THEME_CHROME[id].symbolColor).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it('validates theme IDs safely', () => {
    for (const id of THEME_IDS) {
      expect(isThemeId(id)).toBe(true);
    }
    expect(isThemeId('unknown')).toBe(false);
    expect(isThemeId('')).toBe(false);
    expect(isThemeId(null)).toBe(false);
    expect(isThemeId(123)).toBe(false);
  });

  it('assigns distinct dark/light terminal backgrounds matching each theme polarity', () => {
    const lightBgs = new Set<string>();
    const darkBgs = new Set<string>();

    for (const id of THEME_IDS) {
      const term = getTerminalTheme(id, false);
      expect(term.background).toBeDefined();
      const lum = relativeLuminance(term.background!);
      if (isLightTheme(id)) {
        expect(lum).toBeGreaterThan(0.75);
        lightBgs.add(term.background!);
      } else {
        expect(lum).toBeLessThan(0.2);
        darkBgs.add(term.background!);
      }
    }

    expect(lightBgs.size).toBe(4);
    expect(darkBgs.size).toBe(4);
  });

  it('switches all light themes to color-matched dark terminals when darkTerminalOnLight is enabled', () => {
    for (const id of THEME_IDS) {
      const base = getTerminalTheme(id, false);
      const overridden = getTerminalTheme(id, true);
      if (isLightTheme(id)) {
        expect(overridden.background).not.toBe(base.background);
        expect(relativeLuminance(overridden.background!)).toBeLessThan(0.2);
      } else {
        expect(overridden.background).toBe(base.background);
      }
    }
  });
});
