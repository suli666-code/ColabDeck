import { Check, ChevronDown } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import React, { useEffect, useRef, useState } from 'react';

export interface GlassSelectOption {
  value: string;
  label: string;
  sublabel?: string;
}

export const GlassSelect: React.FC<{
  value: string;
  onChange: (value: string) => void;
  options: GlassSelectOption[];
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}> = ({ value, onChange, options, placeholder = '请选择', disabled = false, className = '' }) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const selected = options.find((opt) => opt.value === value) ?? null;

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div ref={rootRef} className={`relative ${className}`}>
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        className="glass-input flex h-[42px] w-full items-center justify-between gap-2 rounded-2xl px-3.5 text-left text-[14px] text-[var(--text-primary)] disabled:opacity-50"
      >
        <span className={`truncate ${selected ? '' : 'text-[var(--text-muted)]'}`}>
          {selected ? selected.label : placeholder}
        </span>
        <ChevronDown
          className={`h-[17px] w-[17px] shrink-0 text-[var(--text-muted)] transition-transform duration-200 ${
            open ? 'rotate-180 text-[var(--accent-primary)]' : ''
          }`}
        />
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: -6, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4, scale: 0.97 }}
            transition={{ type: 'spring', stiffness: 460, damping: 34 }}
            className="glass-elevated absolute left-0 right-0 top-full z-50 mt-2 max-h-64 overflow-y-auto rounded-[20px] p-1.5"
          >
            {options.map((opt) => {
              const active = opt.value === value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                  className={`flex w-full items-center justify-between gap-2.5 rounded-xl px-3 py-2.5 text-left text-[14px] transition-colors ${
                    active
                      ? 'bg-[var(--glass-active-pill)] font-medium text-[var(--text-primary)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--row-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="truncate">{opt.label}</div>
                    {opt.sublabel && (
                      <div className="truncate font-mono text-[12.5px] text-[var(--text-muted)]">
                        {opt.sublabel}
                      </div>
                    )}
                  </div>
                  {active && <Check className="h-[17px] w-[17px] shrink-0 text-[var(--accent-primary)]" />}
                </button>
              );
            })}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
