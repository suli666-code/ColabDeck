import {
  CheckCircle2,
  HardDrive,
  KeyRound,
  RefreshCw,
  ShieldAlert,
  Star,
  Trash2,
  UserCheck,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import {
  pushToast,
  refreshAll,
  refreshCcu,
  useAccounts,
  useDriveCredentials,
  useRefreshingCcu,
  useSettings,
} from '../store/workbenchStore';
import { GlassModal } from '../ui/GlassModal';
import { GlassSegmented } from '../ui/GlassSegmented';
import { GlassSelect } from '../ui/GlassSelect';
import { GlassSwitch } from '../ui/GlassSwitch';
import { handleLiquidPointerMove } from '../ui/liquidSheen';
import { formatBalance } from './ccu';

type AccountsTab = 'accounts' | 'drive';

export const AccountsModal: React.FC<{
  open: boolean;
  onClose: () => void;
  initialDriveTargetAccountId?: string | null;
  onConsumeDriveTarget?: () => void;
}> = ({ open, onClose, initialDriveTargetAccountId, onConsumeDriveTarget }) => {
  const accounts = useAccounts();
  const driveCredentials = useDriveCredentials();
  const settings = useSettings();
  const refreshingCcu = useRefreshingCcu();

  const [tab, setTab] = useState<AccountsTab>('accounts');
  const [busy, setBusy] = useState(false);

  const [targetAccountId, setTargetAccountId] = useState<string>('__global__');
  const [credLabel, setCredLabel] = useState('');
  const [setAsDefault, setSetAsDefault] = useState(true);
  const [driveBusy, setDriveBusy] = useState(false);

  const [oauthClientId, setOauthClientId] = useState('');
  const [oauthClientSecret, setOauthClientSecret] = useState('');
  const [oauthBusy, setOauthBusy] = useState(false);

  const pollTimersRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    return () => {
      for (const id of pollTimersRef.current) window.clearInterval(id);
      pollTimersRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (!open || initialDriveTargetAccountId === undefined) return;
    setTargetAccountId(initialDriveTargetAccountId ?? '__global__');
    setTab('drive');
    onConsumeDriveTarget?.();
  }, [open, initialDriveTargetAccountId, onConsumeDriveTarget]);

  const defaultCred = driveCredentials.find((c) => c.isDefault) ?? null;
  const oauthConfigured = Boolean(
    settings?.colabOAuthConfigured || settings?.driveOAuthConfigured,
  );
  const oauthClientMask =
    settings?.colabOAuthClientIdMask || settings?.driveOAuthClientIdMask || '';

  const targetScopeOptions = useMemo(
    () => [
      { value: '__global__', label: '全局通用主云盘', sublabel: '所有未单独绑定账号自动复用' },
      ...accounts.map((a) => ({
        value: a.id,
        label: `仅绑定：${a.email}`,
        sublabel: a.name,
      })),
    ],
    [accounts],
  );

  const focusDriveConfigFor = (accountId: string | null) => {
    setTargetAccountId(accountId ?? '__global__');
    setSetAsDefault(accountId === null || !defaultCred);
    setTab('drive');
  };

  const handleAddAccount = async () => {
    setBusy(true);
    try {
      const { state, authUrl } = await api.startOAuth();
      window.open(authUrl, '_blank', 'noopener,noreferrer');
      pushToast('info', '已在浏览器打开 Google 登录，请在完成授权后返回');

      const poll = window.setInterval(async () => {
        try {
          const st = await api.getOAuthStatus(state);
          if (st.status === 'completed') {
            window.clearInterval(poll);
            pollTimersRef.current.delete(poll);
            setBusy(false);
            await refreshAll();
            pushToast('success', `登录成功：${st.account?.email}`);
          } else if (st.status === 'failed') {
            window.clearInterval(poll);
            pollTimersRef.current.delete(poll);
            setBusy(false);
            pushToast('error', st.error || 'OAuth 登录失败');
          }
        } catch {
          window.clearInterval(poll);
          pollTimersRef.current.delete(poll);
          setBusy(false);
        }
      }, 1500);
      pollTimersRef.current.add(poll);
    } catch (err) {
      setBusy(false);
      pushToast('error', err instanceof Error ? err.message : '启动登录失败');
    }
  };

  const handleStartDriveOAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setDriveBusy(true);
    try {
      const scopedAccountId = targetAccountId === '__global__' ? null : targetAccountId;
      const { state, authUrl } = await api.startDriveOAuth({
        accountId: scopedAccountId,
        label: credLabel.trim() || undefined,
        isDefault: scopedAccountId === null ? true : setAsDefault,
      });
      window.open(authUrl, '_blank', 'noopener,noreferrer');
      pushToast('info', '已在浏览器打开 Google Drive 授权页，请点击“允许”完成一次性授权');

      const poll = window.setInterval(async () => {
        try {
          const st = await api.getDriveOAuthStatus(state);
          if (st.status === 'completed') {
            window.clearInterval(poll);
            pollTimersRef.current.delete(poll);
            setDriveBusy(false);
            setCredLabel('');
            await refreshAll();
            pushToast(
              'success',
              `Drive 一次性授权完成：${st.credential?.driveEmail || st.credential?.label}`,
            );
          } else if (st.status === 'failed') {
            window.clearInterval(poll);
            pollTimersRef.current.delete(poll);
            setDriveBusy(false);
            pushToast('error', st.error || 'Drive OAuth 授权失败');
          }
        } catch {
          window.clearInterval(poll);
          pollTimersRef.current.delete(poll);
          setDriveBusy(false);
        }
      }, 1500);
      pollTimersRef.current.add(poll);
    } catch (err) {
      setDriveBusy(false);
      pushToast('error', err instanceof Error ? err.message : '无法启动 Drive OAuth 授权');
    }
  };

  const handleSaveOAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    const idTrimmed = oauthClientId.trim();
    const secTrimmed = oauthClientSecret.trim();
    if (!idTrimmed || !secTrimmed) {
      pushToast('warning', '请填写完整的 OAuth Client ID 与 Client Secret');
      return;
    }
    setOauthBusy(true);
    try {
      await api.updateSettings({
        colabOAuthClientId: idTrimmed,
        colabOAuthClientSecret: secTrimmed,
        driveOAuthClientId: idTrimmed,
        driveOAuthClientSecret: secTrimmed,
      });
      setOauthClientId('');
      setOauthClientSecret('');
      await api.refreshAllCcu().catch(() => undefined);
      await refreshAll();
      pushToast('success', 'OAuth 客户端配置已加密保存，正在刷新账号令牌');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '保存 OAuth 客户端配置失败');
    } finally {
      setOauthBusy(false);
    }
  };

  const handleSetDefaultCred = async (id: string) => {
    try {
      await api.updateDriveCredential(id, { isDefault: true });
      await refreshAll();
      pushToast('success', '已更新全局默认云盘凭据');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '设置默认凭据失败');
    }
  };

  const handleDeleteCred = async (id: string) => {
    try {
      await api.deleteDriveCredential(id);
      await refreshAll();
      pushToast('info', '已删除云盘凭据');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '删除凭据失败');
    }
  };

  return (
    <GlassModal open={open} onClose={onClose} maxWidthClass="max-w-3xl">
      {/* Header */}
      <div className="glass-header flex flex-wrap items-center justify-between gap-3 px-6 py-4">
        <h2 className="text-[18px] font-bold tracking-tight text-[var(--text-primary)]">
          账号与云盘中心
        </h2>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={busy || refreshingCcu}
            onClick={() => void refreshCcu()}
            className="glass-btn inline-flex h-[38px] items-center gap-1.5 rounded-full px-3.5 text-[13.5px] font-medium disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${refreshingCcu ? 'animate-spin' : ''}`} />
            刷新 CU
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleAddAccount()}
            className="glass-btn-primary inline-flex h-[38px] items-center gap-1.5 rounded-full px-4 text-[13.5px] font-semibold disabled:opacity-50"
          >
            <UserPlus className="h-4 w-4" />
            添加账号
          </button>
          <button
            type="button"
            onClick={onClose}
            className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--text-muted)] transition hover:bg-[var(--row-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-[18px] w-[18px]" />
          </button>
        </div>
      </div>

      {/* Segmented Navigation Bar */}
      <div className="border-b border-[var(--divider)] px-6 py-3">
        <GlassSegmented<AccountsTab>
          layoutId="accounts-modal-tab"
          size="sm"
          value={tab}
          onChange={setTab}
          options={[
            {
              value: 'accounts',
              label: 'Google 账号',
              icon: <Users className="h-4 w-4" />,
              badge: (
                <span className="rounded-full bg-[var(--glass-surface-2)] px-2 py-0.2 font-mono text-[11.5px] text-[var(--text-muted)]">
                  {accounts.length}
                </span>
              ),
            },
            {
              value: 'drive',
              label: '云盘自动挂载',
              icon: <HardDrive className="h-4 w-4" />,
              badge:
                driveCredentials.length > 0 || !oauthConfigured ? (
                  <span className="inline-flex items-center gap-1.5">
                    {driveCredentials.length > 0 && (
                      <span className="rounded-full bg-[var(--accent-emerald-soft)] px-2 py-0.2 font-mono text-[11.5px] text-[var(--accent-emerald)]">
                        {driveCredentials.length}
                      </span>
                    )}
                    {!oauthConfigured && (
                      <span className="h-2 w-2 rounded-full bg-[var(--accent-amber)]" />
                    )}
                  </span>
                ) : undefined,
            },
          ]}
        />
      </div>

      {/* Body */}
      <div className="flex-1 space-y-4 overflow-y-auto p-6 text-[14px]">
        {tab === 'accounts' && (
          <>
            {accounts.map((acct) => {
              const ccu = acct.ccu;
              const dedicatedCred = driveCredentials.find((c) => c.accountId === acct.id) ?? null;
              const effectiveCred = dedicatedCred ?? defaultCred;
              return (
                <div
                  key={acct.id}
                  onPointerMove={handleLiquidPointerMove}
                  className={`liquid-sheen rounded-[22px] border p-5 transition ${
                    acct.isActive
                      ? 'border-[var(--glass-active-pill-border)] bg-[var(--glass-active-pill)] shadow-[var(--glass-highlight-sm)]'
                      : 'glass-card'
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[16px] font-bold text-[var(--text-primary)]">
                          {acct.name}
                        </span>
                        <span className="rounded-full bg-[var(--accent-primary-soft)] px-2.5 py-0.5 font-mono text-[12px] font-semibold text-[var(--accent-primary)]">
                          {ccu?.subscriptionTier ?? 'NONE'}
                        </span>
                        {acct.isActive && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-emerald-soft)] px-2.5 py-0.5 text-[12px] font-medium text-[var(--accent-emerald)]">
                            <UserCheck className="h-3.5 w-3.5" />
                            当前主账号
                          </span>
                        )}
                        {acct.status === 'reauth_required' && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-amber-soft)] px-2.5 py-0.5 text-[12px] font-medium text-[var(--accent-amber)]">
                            <ShieldAlert className="h-3.5 w-3.5" />
                            需要重新登录
                          </span>
                        )}
                        {acct.status === 'error' && (
                          <span
                            title={acct.statusMessage || undefined}
                            className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-rose-soft)] px-2.5 py-0.5 text-[12px] font-medium text-[var(--accent-rose)]"
                          >
                            <ShieldAlert className="h-3.5 w-3.5" />
                            认证异常
                          </span>
                        )}
                        {effectiveCred ? (
                          <span
                            title={effectiveCred.statusMessage || undefined}
                            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[12px] font-medium ${
                              effectiveCred.status === 'error'
                                ? 'bg-[var(--accent-rose-soft)] text-[var(--accent-rose)]'
                                : dedicatedCred
                                  ? 'bg-[var(--accent-emerald-soft)] text-[var(--accent-emerald)]'
                                  : 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]'
                            }`}
                          >
                            <HardDrive className="h-3.5 w-3.5" />
                            {effectiveCred.status === 'error'
                              ? '云盘凭据失效'
                              : dedicatedCred
                                ? '专属云盘'
                                : '默认云盘'}
                          </span>
                        ) : (
                          <span className="rounded-full bg-[var(--glass-surface-2)] px-2.5 py-0.5 text-[12px] text-[var(--text-muted)]">
                            未配置自动挂载
                          </span>
                        )}
                      </div>
                      <div className="mt-1 truncate font-mono text-[13px] text-[var(--text-muted)]">
                        {acct.email}
                      </div>
                      {acct.statusMessage && (
                        <div className="mt-1 text-[13px] text-[var(--accent-rose)]">
                          {acct.statusMessage}
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => focusDriveConfigFor(acct.id)}
                        className="glass-btn h-9 rounded-full px-3.5 text-[13px] font-medium"
                      >
                        {effectiveCred?.status === 'error' ? '重授云盘' : '配置云盘'}
                      </button>
                      {!acct.isActive && (
                        <button
                          type="button"
                          onClick={() => void api.activateAccount(acct.id)}
                          className="glass-btn h-9 rounded-full px-3.5 text-[13px] font-medium"
                        >
                          设为当前
                        </button>
                      )}
                      <button
                        type="button"
                        title="移除账号"
                        onClick={() => void api.deleteAccount(acct.id)}
                        className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--text-muted)] transition hover:bg-[var(--accent-rose-soft)] hover:text-[var(--accent-rose)]"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>

                  <div className="mt-4 flex items-baseline justify-between border-t border-[var(--divider)] pt-3.5 text-[13px]">
                    <span className="text-[12.5px] text-[var(--text-muted)]">账号余额</span>
                    <span
                      className={`font-mono text-[17px] font-bold ${
                        acct.ccuRefreshError
                          ? 'text-[var(--accent-amber)]'
                          : 'text-[var(--accent-emerald)]'
                      }`}
                    >
                      {formatBalance(acct)}
                    </span>
                  </div>
                </div>
              );
            })}

            {accounts.length === 0 && (
              <div className="py-12 text-center text-[14.5px] text-[var(--text-muted)]">
                尚未绑定任何 Google 账号，点击右上角「添加账号」开始使用。
              </div>
            )}
          </>
        )}

        {tab === 'drive' && (
          <div className="space-y-4">
            {driveCredentials.length > 0 && (
              <div className="space-y-2.5">
                <div className="text-[12.5px] font-semibold text-[var(--text-muted)]">
                  已保存凭据 ({driveCredentials.length})
                </div>
                {driveCredentials.map((cred) => {
                  const ownerAcct = cred.accountId
                    ? accounts.find((a) => a.id === cred.accountId)
                    : null;
                  return (
                    <div
                      key={cred.id}
                      className={`flex items-center justify-between gap-3 rounded-2xl border px-4 py-3 text-[13.5px] ${
                        cred.status === 'error'
                          ? 'border-[var(--accent-rose)]/35 bg-[var(--accent-rose-soft)]'
                          : 'glass-card'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-[var(--text-primary)]">
                            {cred.label}
                          </span>
                          <span className="rounded-full bg-[var(--glass-surface-2)] px-2 py-0.5 font-mono text-[11.5px] text-[var(--text-secondary)]">
                            {cred.source === 'oauth' ? 'Drive OAuth' : 'rclone 导入'}
                          </span>
                          {cred.isDefault && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-emerald-soft)] px-2 py-0.5 text-[11.5px] font-semibold text-[var(--accent-emerald)]">
                              <Star className="h-3 w-3" />
                              全局默认
                            </span>
                          )}
                          {cred.status === 'error' ? (
                            <span className="rounded-full bg-[var(--accent-rose-soft)] px-2 py-0.5 text-[11.5px] font-semibold text-[var(--accent-rose)]">
                              已失效
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--accent-emerald)]">
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              可用
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate text-[12.5px] text-[var(--text-muted)]">
                          {ownerAcct ? `绑定账号：${ownerAcct.email}` : '全局默认兜底'}
                          {cred.driveEmail ? ` · 云盘：${cred.driveEmail}` : ''}
                        </div>
                        {cred.statusMessage && (
                          <div className="mt-0.5 text-[12.5px] text-[var(--accent-rose)]">
                            {cred.statusMessage}
                          </div>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        {!cred.isDefault && (
                          <button
                            type="button"
                            onClick={() => void handleSetDefaultCred(cred.id)}
                            className="glass-btn h-8 rounded-full px-3 text-[12.5px] font-medium"
                          >
                            设为默认
                          </button>
                        )}
                        <button
                          type="button"
                          title="删除此凭据"
                          onClick={() => void handleDeleteCred(cred.id)}
                          className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--text-muted)] transition hover:bg-[var(--accent-rose-soft)] hover:text-[var(--accent-rose)]"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <form
              onSubmit={(e) => void handleStartDriveOAuth(e)}
              className="glass-card space-y-4 rounded-[22px] p-5"
            >
              <div className="flex items-center gap-2 text-[14.5px] font-semibold text-[var(--text-primary)]">
                <HardDrive className="h-4 w-4 text-[var(--accent-primary)]" />
                <span>Drive OAuth 授权</span>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1.5 block text-[13px] font-medium text-[var(--text-secondary)]">
                    绑定范围
                  </label>
                  <GlassSelect
                    value={targetAccountId}
                    onChange={setTargetAccountId}
                    options={targetScopeOptions}
                  />
                </div>

                <div>
                  <label className="mb-1.5 block text-[13px] font-medium text-[var(--text-secondary)]">
                    凭据备注（可选）
                  </label>
                  <input
                    type="text"
                    value={credLabel}
                    onChange={(e) => setCredLabel(e.target.value)}
                    placeholder="例如：主研究号 MyDrive"
                    className="glass-input h-[42px] w-full rounded-2xl px-3.5 text-[14px]"
                  />
                </div>
              </div>

              {targetAccountId !== '__global__' && (
                <GlassSwitch
                  checked={setAsDefault}
                  onChange={setSetAsDefault}
                  label="同时设为全局默认兜底"
                  description="其他未单独绑定云盘的账号将自动挂载此云盘"
                />
              )}

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={driveBusy}
                  className="glass-btn-primary h-[42px] rounded-full px-5 text-[14px] font-semibold disabled:opacity-60"
                >
                  {driveBusy ? '等待浏览器授权...' : '浏览器一键授权 Drive'}
                </button>
              </div>
            </form>

            <div
              className={`glass-card rounded-[22px] p-5 ${
                !oauthConfigured ? 'border-[var(--accent-amber)]/40' : ''
              }`}
            >
              <div className="flex items-center gap-2.5">
                {oauthConfigured ? (
                  <KeyRound className="h-5 w-5 shrink-0 text-[var(--accent-emerald)]" />
                ) : (
                  <ShieldAlert className="h-5 w-5 shrink-0 text-[var(--accent-amber)]" />
                )}
                <div className="text-[15px] font-semibold text-[var(--text-primary)]">
                  {oauthConfigured
                    ? `OAuth 客户端已配置 (${oauthClientMask})`
                    : '尚未配置 OAuth Client ID / Secret'}
                </div>
              </div>

              <form onSubmit={(e) => void handleSaveOAuth(e)} className="mt-4 space-y-3">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <input
                    type="text"
                    value={oauthClientId}
                    onChange={(e) => setOauthClientId(e.target.value)}
                    placeholder="Google OAuth Client ID (*.apps.googleusercontent.com)"
                    className="glass-input h-[42px] rounded-2xl px-3.5 font-mono text-[13px]"
                  />
                  <input
                    type="password"
                    value={oauthClientSecret}
                    onChange={(e) => setOauthClientSecret(e.target.value)}
                    placeholder="Google OAuth Client Secret"
                    className="glass-input h-[42px] rounded-2xl px-3.5 font-mono text-[13px]"
                  />
                </div>
                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={oauthBusy}
                    className="glass-btn-primary h-[42px] rounded-full px-5 text-[14px] font-semibold disabled:opacity-60"
                  >
                    {oauthBusy ? '保存中...' : '保存并刷新令牌'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </div>
    </GlassModal>
  );
};
