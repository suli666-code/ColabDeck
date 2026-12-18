import type { AccountSummary } from '@colab-deck/shared';

export function formatBalance(account: AccountSummary | null): string {
  if (!account?.ccu) return '--';
  return `${account.ccuRefreshError ? '上次 ' : ''}${account.ccu.paidComputeUnitsBalance.toFixed(2)} CU`;
}

export function balanceStatus(account: AccountSummary | null): string {
  if (!account) return '未选择账号';
  const { ccu, ccuRefreshError } = account;
  if (!ccu) return ccuRefreshError ?? '等待首次刷新';
  const time = new Date(ccu.fetchedAt).toLocaleString('zh-CN', { hour12: false });
  return ccuRefreshError ? `${ccuRefreshError} · 上次成功 ${time}` : `更新于 ${time}`;
}
