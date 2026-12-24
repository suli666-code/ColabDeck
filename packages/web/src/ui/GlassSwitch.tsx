import { motion } from 'motion/react';
import React from 'react';

export const GlassSwitch: React.FC<{
  checked: boolean;
  onChange: (next: boolean) => void;
  label: React.ReactNode;
  description?: string;
  disabled?: boolean;
  className?: string;
}> = ({ checked, onChange, label, description, disabled = false, className = '' }) => {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`glass-card-interactive flex w-full items-center justify-between gap-3 rounded-2xl px-3.5 py-2.5 text-left disabled:opacity-50 ${className}`}
    >
      <div className="min-w-0">
        <div className="text-[14px] font-medium text-[var(--text-primary)]">{label}</div>
        {description && (
          <div className="mt-0.5 text-[12.5px] text-[var(--text-muted)]">{description}</div>
        )}
      </div>

      <span
        className={`relative flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition-colors duration-200 ${
          checked
            ? 'bg-gradient-to-r from-sky-400 to-cyan-400 shadow-[inset_0_1px_1px_rgba(255,255,255,0.45),0_4px_14px_-4px_rgba(56,189,248,0.65)]'
            : 'border border-[var(--border-strong)] bg-[var(--input-bg)]'
        }`}
      >
        <motion.span
          layout
          transition={{ type: 'spring', stiffness: 520, damping: 32 }}
          className={`h-5 w-5 rounded-full bg-white shadow-[0_2px_6px_rgba(0,0,0,0.28)] ${
            checked ? 'ml-auto' : ''
          }`}
        />
      </span>
    </button>
  );
};
