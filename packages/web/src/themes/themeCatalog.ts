import type { ThemeId, ThemePolarity } from '@colab-deck/shared';

export type ThemePreviewTexture =
  | 'aurora'
  | 'dots'
  | 'scanline'
  | 'mist'
  | 'paper'
  | 'grid'
  | 'rose-aurora';

export interface ThemeDefinition {
  id: ThemeId;
  name: string;
  englishName: string;
  polarity: ThemePolarity;
  materialTag: string;
  description: string;
  preview: {
    canvas: string;
    surface: string;
    border: string;
    text: string;
    accents: [string, string, string];
    radiusClass: string;
    texture: ThemePreviewTexture;
  };
  darkTerminalBg?: string;
}

export const THEME_CATALOG: readonly ThemeDefinition[] = [
  {
    id: 'dark',
    name: '液态极光',
    englishName: 'Aurora Glass',
    polarity: 'dark',
    materialTag: '液态玻璃',
    description: '极光光晕与高通透磨砂悬浮岛',
    preview: {
      canvas: '#070b16',
      surface: 'rgba(22, 34, 62, 0.72)',
      border: 'rgba(125, 211, 252, 0.38)',
      text: '#f1f6ff',
      accents: ['#5cc8ff', '#3ee3a8', '#b69bff'],
      radiusClass: 'rounded-lg',
      texture: 'aurora',
    },
  },
  {
    id: 'obsidian',
    name: '曜石极简',
    englishName: 'Obsidian Matte',
    polarity: 'dark',
    materialTag: '哑光极简',
    description: 'Linear 风深黑哑光与细线点阵',
    preview: {
      canvas: '#090a0d',
      surface: '#12141a',
      border: 'rgba(255, 255, 255, 0.14)',
      text: '#f4f5f7',
      accents: ['#818cf8', '#34d399', '#f59e0b'],
      radiusClass: 'rounded-[5px]',
      texture: 'dots',
    },
  },
  {
    id: 'retro',
    name: '复古琥珀',
    englishName: 'Retro CRT',
    polarity: 'dark',
    materialTag: 'CRT 复古',
    description: '琥珀荧光与微扫描线硬朗切角',
    preview: {
      canvas: '#0e0b07',
      surface: '#19140d',
      border: 'rgba(255, 176, 32, 0.36)',
      text: '#f7e4b4',
      accents: ['#ffb020', '#b8bb26', '#fb4934'],
      radiusClass: 'rounded-[2px]',
      texture: 'scanline',
    },
  },
  {
    id: 'everforest',
    name: '森雾护眼',
    englishName: 'Everforest',
    polarity: 'dark',
    materialTag: '陶土护眼',
    description: '低对比深苔绿哑光，久盯不刺眼',
    preview: {
      canvas: '#1e2524',
      surface: '#2a3330',
      border: 'rgba(167, 192, 128, 0.28)',
      text: '#e6dec8',
      accents: ['#83c092', '#dbbc7f', '#e67e80'],
      radiusClass: 'rounded-md',
      texture: 'mist',
    },
  },
  {
    id: 'light',
    name: '冰晶浅色',
    englishName: 'Crystal Light',
    polarity: 'light',
    materialTag: '冰晶玻璃',
    description: '明亮清透的冰蓝磨砂玻璃质感',
    preview: {
      canvas: '#e8eff8',
      surface: 'rgba(255, 255, 255, 0.82)',
      border: 'rgba(14, 165, 233, 0.32)',
      text: '#0d1526',
      accents: ['#0284c7', '#059669', '#6d28d9'],
      radiusClass: 'rounded-lg',
      texture: 'aurora',
    },
    darkTerminalBg: '#070c17',
  },
  {
    id: 'paper',
    name: '暖纸墨韵',
    englishName: 'Warm Paper',
    polarity: 'light',
    materialTag: '宣纸墨韵',
    description: 'Flexoki 暖米纸感与青黛朱砂墨色',
    preview: {
      canvas: '#f3eee0',
      surface: '#faf6eb',
      border: 'rgba(28, 27, 24, 0.16)',
      text: '#1c1b18',
      accents: ['#24837b', '#af3029', '#bc5215'],
      radiusClass: 'rounded-[5px]',
      texture: 'paper',
    },
    darkTerminalBg: '#100f0f',
  },
  {
    id: 'latte',
    name: '瑞士粉彩',
    englishName: 'Swiss Latte',
    polarity: 'light',
    materialTag: '瑞士网格',
    description: '冷白层次哑光与极细建筑网格',
    preview: {
      canvas: '#e6e9ef',
      surface: '#ffffff',
      border: 'rgba(76, 79, 105, 0.16)',
      text: '#3c3f58',
      accents: ['#1e66f5', '#40a02b', '#8839ef'],
      radiusClass: 'rounded-[6px]',
      texture: 'grid',
    },
    darkTerminalBg: '#1e1e2e',
  },
  {
    id: 'rose-dawn',
    name: '晨露蔷薇',
    englishName: 'Rosé Dawn',
    polarity: 'light',
    materialTag: '暖雾玻璃',
    description: '柔雾绯粉丝绒玻璃与松青点缀',
    preview: {
      canvas: '#f6eee4',
      surface: 'rgba(255, 250, 243, 0.84)',
      border: 'rgba(180, 99, 122, 0.3)',
      text: '#474263',
      accents: ['#b4637a', '#286983', '#ea9d34'],
      radiusClass: 'rounded-lg',
      texture: 'rose-aurora',
    },
    darkTerminalBg: '#191724',
  },
];

export const DARK_THEMES: readonly ThemeDefinition[] = THEME_CATALOG.filter(
  (t) => t.polarity === 'dark',
);

export const LIGHT_THEMES: readonly ThemeDefinition[] = THEME_CATALOG.filter(
  (t) => t.polarity === 'light',
);

const THEME_MAP = new Map<ThemeId, ThemeDefinition>(THEME_CATALOG.map((t) => [t.id, t]));

export function getThemeDefinition(id: ThemeId): ThemeDefinition {
  return THEME_MAP.get(id) ?? THEME_CATALOG[0];
}
