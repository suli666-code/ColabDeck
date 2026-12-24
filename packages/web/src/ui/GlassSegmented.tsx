import { motion } from 'motion/react';
import React from 'react';

export interface GlassSegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  disabled?: boolean;
}

export function GlassSegmented<T extends string>({
  options,
  value,
  onChange,
  layoutId,
  size = 'sm',
  className = '',
}: {
  options: Array<GlassSegmentedOption<T>>;
  value: T;
  onChange: (next: T) => void;
  layoutId: string;
  size?: 'xs' | 'sm' | 'md';
  className?: string;
}) {
  const padClass =
    size === 'xs'
      ? 'px-3 py-1 text-[13px]'
      : size === 'md'
        ? 'px-4 py-2 text-[14.5px]'
        : 'px-3.5 py-1.5 text-[13.5px]';

  return (
    <div
      className={`inline-flex items-center gap-0.5 rounded-full border border-[var(--border-subtle)] bg-[var(--input-bg)] p-1 shadow-[inset_0_1px_2px_rgba(0,0,0,0.14)] ${className}`}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            disabled={opt.disabled}
            onClick={() => onChange(opt.value)}
            className={`relative inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full font-medium whitespace-nowrap transition-colors disabled:opacity-45 ${padClass} ${
              active
                ? 'text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
            }`}
          >
            {active && (
              <motion.span
                layoutId={layoutId}
                transition={{ type: 'spring', stiffness: 460, damping: 34 }}
                className="pointer-events-none absolute inset-0 rounded-full border border-[var(--glass-active-pill-border)] bg-[var(--glass-active-pill)] shadow-[var(--glass-highlight-sm)]"
              />
            )}
            <span className="relative z-10 inline-flex items-center gap-1.5">
              {opt.icon}
              <span>{opt.label}</span>
              {opt.badge}
            </span>
          </button>
        );
      })}
    </div>
  );
}
