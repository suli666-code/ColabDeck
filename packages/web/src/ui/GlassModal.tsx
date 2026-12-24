import { AnimatePresence, motion } from 'motion/react';
import React, { useEffect } from 'react';

export const GlassModal: React.FC<{
  open: boolean;
  onClose: () => void;
  maxWidthClass?: string;
  className?: string;
  closeOnBackdrop?: boolean;
  children: React.ReactNode;
}> = ({
  open,
  onClose,
  maxWidthClass = 'max-w-lg',
  className = '',
  closeOnBackdrop = true,
  children,
}) => {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="glass-modal-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18, ease: 'easeOut' }}
          onMouseDown={(e) => {
            if (closeOnBackdrop && e.target === e.currentTarget) {
              onClose();
            }
          }}
          className="app-no-drag fixed inset-0 z-50 flex items-center justify-center bg-[var(--glass-backdrop)] p-5 backdrop-blur-xl"
        >
          <motion.div
            key="glass-modal-panel"
            initial={{ opacity: 0, scale: 0.955, y: 14 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.965, y: 8 }}
            transition={{ type: 'spring', stiffness: 360, damping: 30, mass: 0.85 }}
            className={`glass-elevated relative flex max-h-[88vh] w-full flex-col overflow-hidden rounded-[28px] text-[var(--text-primary)] ${maxWidthClass} ${className}`}
          >
            {children}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
