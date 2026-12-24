import { AnimatePresence, motion } from 'motion/react';
import React, { useEffect, useRef } from 'react';

export const GlassPopover: React.FC<{
  open: boolean;
  onClose: () => void;
  align?: 'left' | 'right';
  className?: string;
  anchorRef?: React.RefObject<HTMLElement | null>;
  children: React.ReactNode;
}> = ({ open, onClose, align = 'left', className = '', anchorRef, children }) => {
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target)) return;
      if (anchorRef?.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose, anchorRef]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          ref={panelRef}
          initial={{ opacity: 0, scale: 0.95, y: -6 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.96, y: -4 }}
          transition={{ type: 'spring', stiffness: 440, damping: 32 }}
          className={`glass-elevated app-no-drag absolute top-full z-50 mt-2.5 rounded-[22px] p-2.5 ${
            align === 'right' ? 'right-0' : 'left-0'
          } ${className}`}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
};
