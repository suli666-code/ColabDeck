import {
  CheckCircle2,
  FileCode2,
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
import { balanceStatus, formatBalance } from './ccu';

type AccountsTab = 'accounts' | 'drive' | 'oauth';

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

  const [driveMode, setDriveMode] = useState<'rclone' | 'oauth'>('oauth');
  const [targetAccountId, setTargetAccountId] = useState<string>('__global__');
  const [credLabel, setCredLabel] = useState('');
  const [setAsDefault, setSetAsDefault] = useState(true);
  const [rcloneConfigText, setRcloneConfigText] = useState('');
  const [rcloneRemoteName, setRcloneRemoteName] = useState('');
  const [driveClientId, setDriveClientId] = useState('');
  const [driveClientSecret, setDriveClientSecret] = useState('');
  const [driveBusy, setDriveBusy] = useState(false);

  const [colabClientId, setColabClientId] = useState('');
  const [colabClientSecret, setColabClientSecret] = useState('');
  const [colabOAuthBusy, setColabOAuthBusy] = useState(false);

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

  const handleImportRclone = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rcloneConfigText.trim()) {
      pushToast('warning', '请先粘贴 rclone.conf 或 rclone authorize 输出的 Token');
      return;
    }
    setDriveBusy(true);
    try {
      const scopedAccountId = targetAccountId === '__global__' ? null : targetAccountId;
      await api.importDriveRclone({
        accountId: scopedAccountId,
        label: credLabel.trim() || undefined,
        remoteName: rcloneRemoteName.trim() || undefined,
        configText: rcloneConfigText,
        isDefault: scopedAccountId === null ? true : setAsDefault,
      });
      setRcloneConfigText('');
      setRcloneRemoteName('');
      setCredLabel('');
      await refreshAll();
      pushToast('success', '已保存 Google Drive 自动挂载凭据，新建实例将自动挂载云盘');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '导入 rclone 凭据失败');
    } finally {
      setDriveBusy(false);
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
        clientId: driveClientId.trim() || undefined,
        clientSecret: driveClientSecret.trim() || undefined,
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
            setDriveClientId('');
            setDriveClientSecret('');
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

  const handleSaveColabOAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    const idTrimmed = colabClientId.trim();
    const secTrimmed = colabClientSecret.trim();
    if (!idTrimmed || !secTrimmed) {
      pushToast('warning', '请填写完整的 Colab OAuth Client ID 与 Client Secret');
      return;
    }
    setColabOAuthBusy(true);
    try {
      await api.updateSettings({
        colabOAuthClientId: idTrimmed,
        colabOAuthClientSecret: secTrimmed,
      });
      setColabClientId('');
      setColabClientSecret('');
      await api.refreshAllCcu().catch(() => undefined);
      await refreshAll();
      pushToast('success', 'Colab OAuth 客户端配置已加密保存，正在刷新账号令牌');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '保存 Colab OAuth 客户端配置失败');
    } finally {
      setColabOAuthBusy(false);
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
        <div>
          <h2 className="text-[18px] font-bold tracking-tight text-[var(--text-primary)]">
            账号与云盘中心
          </h2>
          <p className="mt-0.5 text-[13px] text-[var(--text-muted)]">
            所有令牌与密钥均通过 AES-256-GCM 加密保存在本地数据库
          </p>
        </div>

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
                driveCredentials.length > 0 ? (
                  <span className="rounded-full bg-[var(--accent-emerald-soft)] px-2 py-0.2 font-mono text-[11.5px] text-[var(--accent-emerald)]">
                    {driveCredentials.length}
                  </span>
                ) : undefined,
            },
            {
              value: 'oauth',
              label: 'OAuth 客户端密钥',
              icon: <KeyRound className="h-4 w-4" />,
              badge: !settings?.colabOAuthConfigured ? (
                <span className="h-2 w-2 rounded-full bg-[var(--accent-amber)]" />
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

                  <div className="mt-4 grid grid-cols-2 gap-3 border-t border-[var(--divider)] pt-3.5 text-[13px] sm:grid-cols-4">
                    <div>
                      <div className="text-[12px] text-[var(--text-muted)]">账号余额</div>
                      <div
                        className={`mt-1 font-mono text-[17px] font-bold ${
                          acct.ccuRefreshError
                            ? 'text-[var(--accent-amber)]'
                            : 'text-[var(--accent-emerald)]'
                        }`}
                      >
                        {formatBalance(acct)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[12px] text-[var(--text-muted)]">消耗速率</div>
                      <div className="mt-1 font-mono text-[14.5px] font-semibold text-[var(--text-primary)]">
                        {ccu && !acct.ccuRefreshError ? `${ccu.consumptionRateHourly} CU/hr` : '--'}
                      </div>
                    </div>
                    <div>
                      <div className="text-[12px] text-[var(--text-muted)]">预计续航</div>
                      <div className="mt-1 font-mono text-[14.5px] font-semibold text-[var(--text-primary)]">
                        {!ccu || acct.ccuRefreshError
                          ? '--'
                          : ccu.consumptionRateHourly > 0
                            ? `${ccu.estimatedHoursRemaining ?? 0}h`
                            : '待机'}
                      </div>
                    </div>
                    <div>
                      <div className="text-[12px] text-[var(--text-muted)]">可用卡型</div>
                      <div className="mt-1 truncate font-mono text-[13px] font-medium text-[var(--text-secondary)]">
                        {(ccu?.eligibleAccelerators ?? ['T4', 'CPU']).join(', ')}
                      </div>
                    </div>
                    <div
                      className={`col-span-2 text-[12px] sm:col-span-4 ${
                        acct.ccuRefreshError ? 'text-[var(--accent-amber)]' : 'text-[var(--text-muted)]'
                      }`}
                    >
                      {balanceStatus(acct)}
                    </div>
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
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--input-bg)] px-4 py-3 text-[13px] text-[var(--text-secondary)]">
              Drive OAuth 使用 <code className="font-mono text-[var(--accent-primary)]">google-drive-ocamlfuse</code> 自动挂载{' '}
              <code className="font-mono">/content/drive/MyDrive</code>，持久工作区位于{' '}
              <code className="font-mono">/content/workspace</code>。
            </div>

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

            <div className="glass-card space-y-4 rounded-[22px] p-5">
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

              <GlassSegmented<'oauth' | 'rclone'>
                layoutId="drive-cred-mode-tab"
                size="xs"
                value={driveMode}
                onChange={setDriveMode}
                options={[
                  { value: 'oauth', label: 'Drive OAuth 授权（推荐）', icon: <KeyRound className="h-3.5 w-3.5" /> },
                  { value: 'rclone', label: '导入 rclone.conf / Token', icon: <FileCode2 className="h-3.5 w-3.5" /> },
                ]}
              />

              {driveMode === 'rclone' ? (
                <form onSubmit={(e) => void handleImportRclone(e)} className="space-y-3">
                  <p className="text-[12.5px] text-[var(--text-muted)]">
                    本机执行 <code className="rounded bg-[var(--input-bg)] px-1.5 py-0.5 font-mono text-[var(--accent-emerald)]">rclone authorize &quot;drive&quot;</code> 后粘贴输出 JSON 或完整配置段。
                  </p>
                  <textarea
                    rows={4}
                    value={rcloneConfigText}
                    onChange={(e) => setRcloneConfigText(e.target.value)}
                    placeholder="粘贴 rclone authorize 输出的 JSON，或完整 [gdrive] 配置段落..."
                    className="glass-input w-full rounded-2xl p-3.5 font-mono text-[13px]"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2.5">
                    <input
                      type="text"
                      value={rcloneRemoteName}
                      onChange={(e) => setRcloneRemoteName(e.target.value)}
                      placeholder="可选：指定 remote 名称"
                      className="glass-input h-[42px] w-60 rounded-2xl px-3.5 text-[13.5px]"
                    />
                    <button
                      type="submit"
                      disabled={driveBusy}
                      className="glass-btn-emerald h-[42px] rounded-full px-5 text-[14px] font-semibold disabled:opacity-60"
                    >
                      {driveBusy ? '保存中...' : '保存并启用自动挂载'}
                    </button>
                  </div>
                </form>
              ) : (
                <form onSubmit={(e) => void handleStartDriveOAuth(e)} className="space-y-3">
                  <p className="text-[12.5px] text-[var(--text-muted)]">
                    使用自建 Google Cloud Desktop OAuth 客户端（需启用 Google Drive API）。
                    {settings?.driveOAuthConfigured && (
                      <span className="ml-1 font-medium text-[var(--accent-emerald)]">
                        已配置 ({settings.driveOAuthClientIdMask})，留空沿用。
                      </span>
                    )}
                  </p>
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <input
                      type="text"
                      value={driveClientId}
                      onChange={(e) => setDriveClientId(e.target.value)}
                      placeholder={
                        settings?.driveOAuthConfigured
                          ? `已保存 (${settings.driveOAuthClientIdMask})，留空沿用`
                          : 'Drive OAuth Client ID'
                      }
                      className="glass-input h-[42px] rounded-2xl px-3.5 font-mono text-[13px]"
                    />
                    <input
                      type="password"
                      value={driveClientSecret}
                      onChange={(e) => setDriveClientSecret(e.target.value)}
                      placeholder={
                        settings?.driveOAuthConfigured
                          ? '已加密保存，留空沿用'
                          : 'Drive OAuth Client Secret'
                      }
                      className="glass-input h-[42px] rounded-2xl px-3.5 font-mono text-[13px]"
                    />
                  </div>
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
              )}
            </div>
          </div>
        )}

        {tab === 'oauth' && (
          <div className="space-y-4">
            <div
              className={`glass-card rounded-[22px] p-5 ${
                !settings?.colabOAuthConfigured ? 'border-[var(--accent-amber)]/40' : ''
              }`}
            >
              <div className="flex items-start gap-3">
                {settings?.colabOAuthConfigured ? (
                  <KeyRound className="mt-0.5 h-5 w-5 shrink-0 text-[var(--accent-emerald)]" />
                ) : (
                  <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-[var(--accent-amber)]" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="text-[15px] font-semibold text-[var(--text-primary)]">
                    {settings?.colabOAuthConfigured
                      ? `Colab OAuth 客户端已配置 (${settings.colabOAuthClientIdMask})`
                      : '尚未配置 Colab OAuth Client ID / Secret'}
                  </div>
                  <div className="mt-1 text-[13px] text-[var(--text-muted)]">
                    凭据加密存储在本地 SQLite 数据库（也可写入 %LOCALAPPDATA%\colab-deck\.env）
                  </div>
                </div>
              </div>

              <form onSubmit={(e) => void handleSaveColabOAuth(e)} className="mt-5 space-y-3">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <input
                    type="text"
                    value={colabClientId}
                    onChange={(e) => setColabClientId(e.target.value)}
                    placeholder="Google OAuth Client ID (*.apps.googleusercontent.com)"
                    className="glass-input h-[42px] rounded-2xl px-3.5 font-mono text-[13px]"
                  />
                  <input
                    type="password"
                    value={colabClientSecret}
                    onChange={(e) => setColabClientSecret(e.target.value)}
                    placeholder="Google OAuth Client Secret"
                    className="glass-input h-[42px] rounded-2xl px-3.5 font-mono text-[13px]"
                  />
                </div>
                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={colabOAuthBusy}
                    className="glass-btn-primary h-[42px] rounded-full px-5 text-[14px] font-semibold disabled:opacity-60"
                  >
                    {colabOAuthBusy ? '保存中...' : '保存并刷新令牌'}
                  </button>
                </div>
              </form>
            </div>

            <div className="glass-card rounded-[22px] p-5 text-[14px]">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-[var(--text-primary)]">Drive OAuth 状态</span>
                <span
                  className={`rounded-full px-3 py-1 font-mono text-[12.5px] font-medium ${
                    settings?.driveOAuthConfigured
                      ? 'bg-[var(--accent-emerald-soft)] text-[var(--accent-emerald)]'
                      : 'bg-[var(--glass-surface-2)] text-[var(--text-muted)]'
                  }`}
                >
                  {settings?.driveOAuthConfigured ? settings.driveOAuthClientIdMask : '未单独配置'}
                </span>
              </div>
              <p className="mt-2 text-[13px] text-[var(--text-muted)]">
                如需更新 Drive OAuth 客户端密钥，请切换至「云盘自动挂载」页签填写并授权。
              </p>
            </div>
          </div>
        )}
      </div>
    </GlassModal>
  );
};
