export const THEME_IDS = [
  'dark',
  'obsidian',
  'retro',
  'everforest',
  'light',
  'paper',
  'latte',
  'rose-dawn',
] as const;

export type ThemeId = (typeof THEME_IDS)[number];

export type ThemePolarity = 'dark' | 'light';

export interface DesktopThemeChrome {
  polarity: ThemePolarity;
  backgroundColor: string;
  symbolColor: string;
}

export const DESKTOP_THEME_CHROME: Record<ThemeId, DesktopThemeChrome> = {
  dark: { polarity: 'dark', backgroundColor: '#070b16', symbolColor: '#f1f6ff' },
  obsidian: { polarity: 'dark', backgroundColor: '#090a0d', symbolColor: '#f4f5f7' },
  retro: { polarity: 'dark', backgroundColor: '#0e0b07', symbolColor: '#f7e4b4' },
  everforest: { polarity: 'dark', backgroundColor: '#1e2524', symbolColor: '#e6dec8' },
  light: { polarity: 'light', backgroundColor: '#e8eff8', symbolColor: '#0d1526' },
  paper: { polarity: 'light', backgroundColor: '#f3eee0', symbolColor: '#1c1b18' },
  latte: { polarity: 'light', backgroundColor: '#e6e9ef', symbolColor: '#3c3f58' },
  'rose-dawn': { polarity: 'light', backgroundColor: '#f6eee4', symbolColor: '#474263' },
};

const THEME_ID_SET: ReadonlySet<string> = new Set(THEME_IDS);

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string' && THEME_ID_SET.has(value);
}

export function isLightTheme(theme: ThemeId): boolean {
  return DESKTOP_THEME_CHROME[theme].polarity === 'light';
}
