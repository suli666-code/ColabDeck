import { isLightTheme } from '@colab-deck/shared';
import { Check, Moon, Sun, Terminal as TerminalIcon } from 'lucide-react';
import { motion } from 'motion/react';
import React, { useEffect } from 'react';
import {
  setDarkTerminalOnLight,
  setPreviewTheme,
  setTheme,
  useDarkTerminalOnLight,
  useEffectiveTheme,
  useTheme,
} from '../store/workbenchStore';
import {
  DARK_THEMES,
  LIGHT_THEMES,
  getThemeDefinition,
  type ThemeDefinition,
  type ThemePreviewTexture,
} from '../themes/themeCatalog';
import { GlassPopover } from '../ui/GlassPopover';

function buildPreviewBackground(
  canvas: string,
  texture: ThemePreviewTexture,
  accents: [string, string, string],
): React.CSSProperties {
  switch (texture) {
    case 'aurora':
      return {
        background: `radial-gradient(65% 95% at 15% 15%, ${accents[0]}40 0%, transparent 70%), radial-gradient(60% 85% at 88% 20%, ${accents[2]}38 0%, transparent 70%), radial-gradient(70% 80% at 60% 100%, ${accents[1]}32 0%, transparent 72%), ${canvas}`,
      };
    case 'rose-aurora':
      return {
        background: `radial-gradient(65% 95% at 15% 15%, ${accents[0]}45 0%, transparent 70%), radial-gradient(60% 85% at 85% 18%, ${accents[2]}3e 0%, transparent 70%), radial-gradient(70% 80% at 55% 100%, ${accents[1]}28 0%, transparent 72%), ${canvas}`,
      };
    case 'dots':
      return {
        backgroundColor: canvas,
        backgroundImage: 'radial-gradient(rgba(255,255,255,0.16) 0.9px, transparent 0.9px)',
        backgroundSize: '8px 8px',
      };
    case 'scanline':
      return {
        backgroundColor: canvas,
        backgroundImage:
          'repeating-linear-gradient(0deg, rgba(255, 176, 32, 0.14) 0px, rgba(255, 176, 32, 0.14) 1px, transparent 1px, transparent 3px)',
      };
    case 'mist':
      return {
        background: `radial-gradient(70% 90% at 20% 20%, ${accents[0]}26 0%, transparent 70%), radial-gradient(60% 80% at 85% 85%, ${accents[1]}22 0%, transparent 70%), ${canvas}`,
      };
    case 'paper':
      return {
        backgroundColor: canvas,
        backgroundImage: 'radial-gradient(rgba(92, 78, 52, 0.12) 0.75px, transparent 0.75px)',
        backgroundSize: '7px 7px',
      };
    case 'grid':
      return {
        backgroundColor: canvas,
        backgroundImage:
          'linear-gradient(to right, rgba(76, 79, 105, 0.11) 1px, transparent 1px), linear-gradient(to bottom, rgba(76, 79, 105, 0.11) 1px, transparent 1px)',
        backgroundSize: '10px 10px',
      };
  }
}

const ThemeSwatchCard: React.FC<{
  item: ThemeDefinition;
  selected: boolean;
  onSelect: () => void;
  onHover: () => void;
}> = ({ item, selected, onSelect, onHover }) => {
  const { preview } = item;
  return (
    <button
      type="button"
      onClick={onSelect}
      onMouseEnter={onHover}
      onFocus={onHover}
      className={`group relative flex flex-col overflow-hidden border p-1.5 text-left transition-all duration-150 ${
        preview.radiusClass
      } ${
        selected
          ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] shadow-[0_0_0_1px_var(--accent-primary)]'
          : 'border-[var(--border-subtle)] bg-[var(--glass-surface-1)] hover:border-[var(--border-hover)] hover:bg-[var(--glass-surface-2)]'
      }`}
    >
      {/* Miniature Canvas + Material Island Mockup */}
      <div
        style={{
          ...buildPreviewBackground(preview.canvas, preview.texture, preview.accents),
          borderColor: preview.border,
        }}
        className={`relative flex h-10 w-full items-center gap-1.5 overflow-hidden border px-2 ${preview.radiusClass}`}
      >
        <div
          style={{
            backgroundColor: preview.surface,
            borderColor: preview.border,
          }}
          className={`flex h-6 flex-1 items-center justify-between border px-1.5 ${preview.radiusClass}`}
        >
          <span
            style={{ backgroundColor: preview.text }}
            className="h-1 w-7 rounded-full opacity-55"
          />
          <span className="flex items-center gap-1">
            {preview.accents.map((color) => (
              <span
                key={color}
                style={{ backgroundColor: color }}
                className="h-1.5 w-1.5 rounded-full"
              />
            ))}
          </span>
        </div>

        {selected && (
          <span className="absolute right-1 top-1 flex h-4 w-4 items-center justify-center rounded-full bg-[var(--accent-primary)] text-white shadow-sm">
            <Check className="h-2.5 w-2.5 stroke-[3]" />
          </span>
        )}
      </div>

      {/* Labels */}
      <div className="mt-1.5 flex items-center justify-between gap-1 px-0.5">
        <span className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
          {item.name}
        </span>
        <span className="shrink-0 rounded bg-[var(--input-bg)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-muted)]">
          {item.materialTag}
        </span>
      </div>
    </button>
  );
};

export const ThemePickerPopover: React.FC<{
  open: boolean;
  onClose: () => void;
  anchorRef: React.RefObject<HTMLElement | null>;
}> = ({ open, onClose, anchorRef }) => {
  const committedTheme = useTheme();
  const effectiveTheme = useEffectiveTheme();
  const darkTerminalOnLight = useDarkTerminalOnLight();
  const isPreviewing = effectiveTheme !== committedTheme;
  const activeMeta = getThemeDefinition(effectiveTheme);
  const lightActive = isLightTheme(effectiveTheme);

  // Ensure hover preview always clears when the popover closes or unmounts
  useEffect(() => {
    if (!open) {
      setPreviewTheme(null);
    }
    return () => {
      setPreviewTheme(null);
    };
  }, [open]);

  const handleClose = () => {
    setPreviewTheme(null);
    onClose();
  };

  const handleSelect = (id: ThemeDefinition['id']) => {
    setTheme(id);
    onClose();
  };

  return (
    <GlassPopover
      open={open}
      onClose={handleClose}
      align="right"
      anchorRef={anchorRef}
      className="w-[396px] p-3"
    >
      {/* Header */}
      <div className="mb-2.5 flex items-center justify-between gap-2 px-0.5">
        <span className="text-[13.5px] font-semibold text-[var(--text-primary)]">外观主题</span>
        <span
          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11.5px] font-medium ${
            isPreviewing
              ? 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]'
              : 'bg-[var(--glass-surface-2)] text-[var(--text-muted)]'
          }`}
        >
          {isPreviewing ? `预览：${activeMeta.name}` : activeMeta.name}
        </span>
      </div>

      {/* Galleries wrapped so mouseleave restores committed theme */}
      <div onMouseLeave={() => setPreviewTheme(null)} className="space-y-3">
        <div>
          <div className="mb-1.5 flex items-center gap-1.5 px-0.5 text-[11.5px] font-semibold text-[var(--text-muted)]">
            <Moon className="h-3.5 w-3.5" />
            <span>深色主题</span>
            <span className="ml-auto font-mono text-[11px] opacity-70">{DARK_THEMES.length}</span>
          </div>
          <div className="grid grid-cols-2 gap-2">
            {DARK_THEMES.map((item) => (
              <ThemeSwatchCard
                key={item.id}
                item={item}
                selected={committedTheme === item.id}
                onHover={() => setPreviewTheme(item.id)}
                onSelect={() => handleSelect(item.id)}
              />
            ))}
          </div>
        </div>

        <div>
          <div className="mb-1.5 flex items-center gap-1.5 px-0.5 text-[11.5px] font-semibold text-[var(--text-muted)]">
            <Sun className="h-3.5 w-3.5" />
            <span>浅色主题</span>
            <span className="ml-auto font-mono text-[11px] opacity-70">{LIGHT_THEMES.length}</span>
          </div>
          <div className="grid grid-cols-2 gap-2">
            {LIGHT_THEMES.map((item) => (
              <ThemeSwatchCard
                key={item.id}
                item={item}
                selected={committedTheme === item.id}
                onHover={() => setPreviewTheme(item.id)}
                onSelect={() => handleSelect(item.id)}
              />
            ))}
          </div>
        </div>
      </div>

      {/* Footer: Dark terminal override on light themes */}
      <div className="mt-3 border-t border-[var(--divider)] pt-2.5">
        <button
          type="button"
          role="switch"
          aria-checked={darkTerminalOnLight}
          onClick={() => setDarkTerminalOnLight(!darkTerminalOnLight)}
          className="flex w-full items-center justify-between gap-3 rounded-xl px-1.5 py-1.5 text-left transition-colors hover:bg-[var(--row-hover)]"
        >
          <div className="flex min-w-0 items-center gap-2">
            <TerminalIcon className="h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
            <div className="min-w-0">
              <div className="text-[12.5px] font-medium text-[var(--text-primary)]">
                浅色下保持深色终端
              </div>
              <div className="text-[11px] text-[var(--text-muted)]">
                {lightActive ? '已自动匹配对应色系深色终端' : '切换浅色主题时自动生效'}
              </div>
            </div>
          </div>

          <span
            style={
              darkTerminalOnLight
                ? {
                    background: 'var(--switch-active-bg)',
                    boxShadow: 'var(--switch-active-shadow)',
                  }
                : undefined
            }
            className={`relative flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-all duration-200 ${
              darkTerminalOnLight
                ? ''
                : 'border border-[var(--border-strong)] bg-[var(--input-bg)]'
            }`}
          >
            <motion.span
              layout
              transition={{ type: 'spring', stiffness: 520, damping: 32 }}
              className={`h-4 w-4 rounded-full bg-white shadow-[0_1px_4px_rgba(0,0,0,0.28)] ${
                darkTerminalOnLight ? 'ml-auto' : ''
              }`}
            />
          </span>
        </button>
      </div>
    </GlassPopover>
  );
};
