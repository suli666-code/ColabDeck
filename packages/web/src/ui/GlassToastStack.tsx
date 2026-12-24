import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import React from 'react';
import { dismissToast, useToasts } from '../store/workbenchStore';

export const GlassToastStack: React.FC = () => {
  const toasts = useToasts();

  return (
    <div className="app-no-drag pointer-events-none fixed bottom-5 right-5 z-[60] flex max-w-md flex-col items-end gap-2.5">
      <AnimatePresence initial={false}>
        {toasts.map((t) => {
          const icon =
            t.kind === 'error' ? (
              <XCircle className="h-[18px] w-[18px] shrink-0 text-[var(--accent-rose)]" />
            ) : t.kind === 'warning' ? (
              <AlertTriangle className="h-[18px] w-[18px] shrink-0 text-[var(--accent-amber)]" />
            ) : t.kind === 'success' ? (
              <CheckCircle2 className="h-[18px] w-[18px] shrink-0 text-[var(--accent-emerald)]" />
            ) : (
              <Info className="h-[18px] w-[18px] shrink-0 text-[var(--accent-primary)]" />
            );
          return (
            <motion.div
              key={t.id}
              layout
              initial={{ opacity: 0, x: 26, scale: 0.94 }}
              animate={{ opacity: 1, x: 0, scale: 1 }}
              exit={{ opacity: 0, x: 20, scale: 0.95 }}
              transition={{ type: 'spring', stiffness: 420, damping: 32 }}
              className="glass-elevated pointer-events-auto relative flex items-center gap-3 rounded-2xl px-4 py-3 text-[14px] text-[var(--text-primary)]"
            >
              {icon}
              <span className="leading-snug">{t.text}</span>
              <button
                type="button"
                onClick={() => dismissToast(t.id)}
                className="ml-1 rounded-xl p-1 text-[var(--text-muted)] transition hover:bg-[var(--row-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </motion.div>
          );
        })}
      </AnimatePresence>
    </div>
  );
};
