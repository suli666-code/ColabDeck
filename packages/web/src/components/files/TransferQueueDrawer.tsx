import { X } from 'lucide-react';
import React, { useMemo } from 'react';
import {
  clearCompletedTransfers,
  dismissTransfer,
  useTransfers,
} from '../../store/workbenchStore';
import { formatBytes, formatSpeed, isTransferActive, phaseLabel } from './file-utils';

export const TransferQueueDrawer: React.FC<{
  runtimeId: string | null;
  onCancelTransfer: (transferId: string) => void;
}> = ({ runtimeId, onCancelTransfer }) => {
  const transfers = useTransfers();

  const runtimeTransfers = useMemo(
    () => (runtimeId ? transfers.filter((t) => t.runtimeId === runtimeId) : []),
    [transfers, runtimeId],
  );

  if (runtimeTransfers.length === 0) return null;

  const hasFinished = runtimeTransfers.some((t) => !isTransferActive(t.status));

  return (
    <div className="shrink-0 border-t border-[var(--divider)] bg-[var(--glass-surface-1)]">
      <div className="flex items-center justify-between border-b border-[var(--divider)] px-4 py-1.5 text-[12.5px] text-[var(--text-muted)]">
        <span className="font-semibold text-[var(--text-secondary)]">
          传输队列 ({runtimeTransfers.length})
        </span>
        {hasFinished && (
          <button
            type="button"
            onClick={clearCompletedTransfers}
            className="transition hover:text-[var(--text-primary)]"
          >
            清除已完成
          </button>
        )}
      </div>

      <div className="max-h-36 divide-y divide-[var(--divider)] overflow-y-auto">
        {runtimeTransfers.map((task) => {
          const active = isTransferActive(task.status);
          const pct =
            task.status === 'completed' || task.status === 'extracting'
              ? 100
              : task.bytesTotal > 0
                ? Math.min(100, Math.round((task.bytesTransferred / task.bytesTotal) * 100))
                : task.chunksTotal > 0
                  ? Math.min(100, Math.round((task.chunksCompleted / task.chunksTotal) * 100))
                  : 0;
          const speedStr = formatSpeed(task.speedBytesPerSec);
          const barClass =
            task.status === 'completed'
              ? 'bg-[var(--accent-emerald)]'
              : task.status === 'failed'
                ? 'bg-[var(--accent-rose)]'
                : task.status === 'cancelled'
                  ? 'bg-[var(--text-muted)]'
                  : task.status === 'extracting' || task.status === 'packing'
                    ? 'animate-pulse bg-[var(--accent-amber)]'
                    : 'bg-gradient-to-r from-sky-400 to-blue-500';
          const badgeClass =
            task.status === 'completed'
              ? 'text-[var(--accent-emerald)]'
              : task.status === 'failed'
                ? 'text-[var(--accent-rose)]'
                : task.status === 'cancelled'
                  ? 'text-[var(--text-muted)]'
                  : 'text-[var(--accent-primary)]';

          return (
            <div key={task.id} className="flex items-center gap-3 px-4 py-2 text-[13.5px]">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate font-mono font-medium text-[var(--text-primary)]">
                    {task.name}
                  </span>
                  <span className="shrink-0 rounded-full bg-[var(--glass-surface-2)] px-2 py-0.5 text-[11.5px] text-[var(--text-muted)]">
                    {task.mode === 'archive_bundle' ? '打包' : '分片'}
                  </span>
                  <span className={`shrink-0 text-[12.5px] font-semibold ${badgeClass}`}>
                    {phaseLabel(task)}
                  </span>
                  {task.message && (
                    <span
                      title={task.message}
                      className={`truncate text-[12.5px] ${
                        task.status === 'failed'
                          ? 'text-[var(--accent-rose)]'
                          : 'text-[var(--text-muted)]'
                      }`}
                    >
                      · {task.message}
                    </span>
                  )}
                </div>
                <div className="mt-1.5 flex items-center gap-2.5">
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--divider)]">
                    <div
                      className={`h-full rounded-full transition-all duration-150 ${barClass}`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  <span className="shrink-0 font-mono text-[12px] text-[var(--text-muted)]">
                    {formatBytes(task.bytesTransferred, '0 B')} / {formatBytes(task.bytesTotal, '0 B')} ({pct}%)
                    {speedStr ? ` · ${speedStr}` : ''}
                  </span>
                </div>
              </div>
              <button
                type="button"
                title={active ? '取消传输' : '移除记录'}
                onClick={() => (active ? onCancelTransfer(task.id) : dismissTransfer(task.id))}
                className="shrink-0 rounded-full p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--row-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
};
