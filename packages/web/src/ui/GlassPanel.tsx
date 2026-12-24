import React from 'react';

export const GlassPanel: React.FC<{
  variant?: 'island' | 'card' | 'subtle';
  className?: string;
  children: React.ReactNode;
}> = ({ variant = 'island', className = '', children }) => {
  const base =
    variant === 'island'
      ? 'glass-island rounded-2xl'
      : variant === 'card'
        ? 'glass-card rounded-xl'
        : 'rounded-xl border border-[var(--border-subtle)] bg-[var(--glass-surface-1)]';
  return <div className={`${base} ${className}`}>{children}</div>;
};
