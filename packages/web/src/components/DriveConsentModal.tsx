import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  HardDrive,
  Settings2,
  XCircle,
} from 'lucide-react';
import React, { useState } from 'react';
import { api } from '../api/client';
import {
  clearPendingDriveAuth,
  pushToast,
  usePendingDriveAuth,
  useRuntimes,
} from '../store/workbenchStore';
import { GlassModal } from '../ui/GlassModal';

export const DriveConsentModal: React.FC<{
  onOpenDriveSetup?: (accountId?: string | null) => void;
}> = ({ onOpenDriveSetup }) => {
  const pendingDriveAuth = usePendingDriveAuth();
  const runtimes = useRuntimes();
  const [busy, setBusy] = useState(false);

  const targetRuntime = pendingDriveAuth
    ? (runtimes.find((r) => r.id === pendingDriveAuth.runtimeId) ?? null)
    : null;

  const handleContinue = async () => {
    if (!pendingDriveAuth) return;
    setBusy(true);
    try {
      await api.continueDriveAuth(pendingDriveAuth.runtimeId);
      clearPendingDriveAuth(pendingDriveAuth.runtimeId, pendingDriveAuth.consentUrl);
      pushToast('success', 'Google Drive 已成功挂载到 /content/drive');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '继续挂载失败');
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    if (!pendingDriveAuth) return;
    setBusy(true);
    try {
      await api.cancelDriveAuth(pendingDriveAuth.runtimeId);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '取消挂载失败');
    } finally {
      clearPendingDriveAuth(pendingDriveAuth.runtimeId, pendingDriveAuth.consentUrl);
      setBusy(false);
    }
  };

  const handleGoConfigureAutoMount = async () => {
    const accountId = targetRuntime?.accountId ?? null;
    await handleCancel();
    onOpenDriveSetup?.(accountId);
  };

  return (
    <GlassModal
      open={Boolean(pendingDriveAuth)}
      onClose={() => void handleCancel()}
      maxWidthClass="max-w-xl"
    >
      {pendingDriveAuth && (
        <div className="p-6">
          <div className="glass-header flex items-center gap-3 pb-4">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-[var(--accent-emerald-soft)] text-[var(--accent-emerald)]">
              <HardDrive className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-[18px] font-bold text-[var(--text-primary)]">
                Google Drive 临时挂载授权
              </h3>
              <p className="text-[13px] text-[var(--text-muted)]">
                {targetRuntime ? `${targetRuntime.accountEmail} · ${targetRuntime.label}` : pendingDriveAuth.runtimeId}
              </p>
            </div>
          </div>

          {pendingDriveAuth.fallbackFromRclone && (
            <div className="mt-4 flex items-start gap-2.5 rounded-2xl border border-[var(--accent-amber)]/35 bg-[var(--accent-amber-soft)] px-4 py-3 text-[13px] text-[var(--accent-amber)]">
              <AlertTriangle className="mt-0.5 h-[18px] w-[18px] shrink-0" />
              <div>
                <div className="font-semibold">自动挂载失败，已切换为官方授权</div>
                {pendingDriveAuth.fallbackReason && (
                  <div className="mt-0.5 opacity-90">{pendingDriveAuth.fallbackReason}</div>
                )}
              </div>
            </div>
          )}

          <div className="mt-4 space-y-3 text-[14px] text-[var(--text-secondary)]">
            <p>1. 点击下方链接在新标签页中允许 Google Drive 访问权限：</p>
            <a
              href={pendingDriveAuth.consentUrl}
              target="_blank"
              rel="noreferrer"
              className="flex items-center justify-between rounded-2xl border border-[var(--accent-primary)]/35 bg-[var(--accent-primary-soft)] px-4 py-3 font-mono text-[13px] text-[var(--accent-primary)] transition hover:brightness-110"
            >
              <span className="truncate">{pendingDriveAuth.consentUrl}</span>
              <ExternalLink className="ml-2.5 h-[18px] w-[18px] shrink-0" />
            </a>
            <p className="text-[13.5px] text-[var(--text-muted)]">
              2. 完成授权后后台会自动检测挂载；也可点击下方「我已完成授权」立即确认。
            </p>
          </div>

          <div className="mt-6 flex flex-wrap items-center justify-between gap-2.5">
            {onOpenDriveSetup ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleGoConfigureAutoMount()}
                className="glass-btn inline-flex h-[40px] items-center gap-1.5 rounded-full px-4 text-[13px] font-medium text-[var(--accent-emerald)]"
              >
                <Settings2 className="h-4 w-4" />
                配置自动挂载
              </button>
            ) : (
              <span />
            )}

            <div className="flex items-center gap-2.5">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleCancel()}
                className="glass-btn inline-flex h-[40px] items-center gap-1.5 rounded-full px-4 text-[13.5px] font-medium"
              >
                <XCircle className="h-4 w-4" />
                取消
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleContinue()}
                className="glass-btn-emerald inline-flex h-[40px] items-center gap-1.5 rounded-full px-5 text-[13.5px] font-semibold disabled:opacity-60"
              >
                <CheckCircle2 className="h-4 w-4" />
                {busy ? '正在挂载...' : '我已完成授权'}
              </button>
            </div>
          </div>
        </div>
      )}
    </GlassModal>
  );
};
