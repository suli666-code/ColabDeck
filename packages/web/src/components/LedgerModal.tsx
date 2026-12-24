import { REFERENCE_CCU_RATES, type LedgerSummary, type UsageSession } from '@colab-deck/shared';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  RefreshCw,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import {
  pushToast,
  refreshCcu,
  useActiveAccount,
  useLedgerSummary,
  useRefreshingCcu,
  useRuntimes,
} from '../store/workbenchStore';
import { GlassDailyBarChart } from '../ui/GlassCharts';
import { GlassModal } from '../ui/GlassModal';
import { balanceStatus, formatBalance } from './ccu';

function getCurrentLocalMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number);
  if (!Number.isFinite(y) || !Number.isFinite(m)) return getCurrentLocalMonth();
  const next = new Date(y, m - 1 + delta, 1);
  return `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}`;
}

function formatLocalMonth(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso.slice(0, 7);
  const dt = new Date(ms);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
}

function formatDuration(startedAt: string, endedAt: string | null, nowMs: number): string {
  const startMs = Date.parse(startedAt);
  const endMs = endedAt ? Date.parse(endedAt) : nowMs;
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return '--';
  const totalMin = Math.max(0, Math.floor((endMs - startMs) / 60_000));
  if (totalMin < 1) return '<1m';
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function formatStartShort(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const dt = new Date(ms);
  const mo = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  return `${mo}-${d} ${hh}:${mm}`;
}

function formatStopReason(reason: string | null, endedAt: string | null): {
  label: string;
  tone: 'live' | 'normal' | 'warn';
} {
  if (!endedAt) return { label: '运行中', tone: 'live' };
  const raw = (reason ?? '').toLowerCase();
  if (!raw || raw === 'completed' || raw === 'manual_release' || raw === 'user_release') {
    return { label: '手动释放', tone: 'normal' };
  }
  if (raw.includes('preempt') || raw.includes('reclaim') || raw.includes('not_found') || raw.includes('disconnect')) {
    return { label: '远端回收', tone: 'warn' };
  }
  if (raw.includes('idle')) {
    return { label: '空闲释放', tone: 'normal' };
  }
  if (raw.includes('error') || raw.includes('fail')) {
    return { label: '异常终止', tone: 'warn' };
  }
  return { label: '已结束', tone: 'normal' };
}

export const LedgerModal: React.FC<{ open: boolean; onClose: () => void }> = ({
  open,
  onClose,
}) => {
  const globalSummary = useLedgerSummary();
  const activeAccount = useActiveAccount();
  const runtimes = useRuntimes();
  const refreshingCcu = useRefreshingCcu();

  const currentMonth = useMemo(() => getCurrentLocalMonth(), []);
  const [selectedMonth, setSelectedMonth] = useState<string>(currentMonth);
  const [monthSummary, setMonthSummary] = useState<LedgerSummary | null>(null);
  const [sessions, setSessions] = useState<UsageSession[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [exporting, setExporting] = useState<'csv' | 'json' | null>(null);

  const loadMonthData = useCallback(async (month: string) => {
    const [sumRes, sessRes] = await Promise.all([
      api.getLedgerSummary(month).catch(() => null),
      api.listSessions(200).catch(() => null),
    ]);
    if (sumRes) setMonthSummary(sumRes.summary);
    if (sessRes) setSessions(sessRes.sessions);
    setNowMs(Date.now());
  }, []);

  useEffect(() => {
    if (!open) return;
    void loadMonthData(selectedMonth);
  }, [open, selectedMonth, runtimes, loadMonthData]);

  useEffect(() => {
    if (!open || !activeAccount?.id) return;
    void refreshCcu(false);
  }, [open, activeAccount?.id]);

  // Keep running session durations and estimated consumption fresh every 15s while open
  useEffect(() => {
    if (!open || runtimes.length === 0) return;
    const timer = window.setInterval(() => {
      void loadMonthData(selectedMonth);
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [open, runtimes.length, selectedMonth, loadMonthData]);

  const handleExport = async (format: 'csv' | 'json') => {
    setExporting(format);
    try {
      const res = await fetch(`/api/ledger/export?format=${format}`);
      if (!res.ok) throw new Error(`导出失败 (HTTP ${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `colab-deck-ledger-${selectedMonth}.${format}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      pushToast('success', `已导出 ${a.download}`);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '导出账单失败');
    } finally {
      setExporting(null);
    }
  };

  const summary =
    monthSummary && monthSummary.month === selectedMonth
      ? monthSummary
      : selectedMonth === currentMonth
        ? globalSummary
        : null;

  const monthSessions = useMemo(
    () => sessions.filter((s) => formatLocalMonth(s.startedAt) === selectedMonth),
    [sessions, selectedMonth],
  );

  const isFutureBlocked = selectedMonth >= currentMonth;
  const acceleratorEntries = Object.entries(summary?.byAccelerator ?? {}).sort(
    (a, b) => b[1].ccu - a[1].ccu,
  );

  return (
    <GlassModal open={open} onClose={onClose} maxWidthClass="max-w-4xl">
      {/* Minimal Header */}
      <div className="glass-header flex flex-wrap items-center justify-between gap-3 px-6 py-4">
        <div className="flex items-center gap-3.5">
          <h2 className="text-[19px] font-bold tracking-tight text-[var(--text-primary)]">
            算力账单
          </h2>
          <div className="glass-pill inline-flex items-center gap-1 rounded-full px-1.5 py-1">
            <button
              type="button"
              onClick={() => setSelectedMonth((m) => shiftMonth(m, -1))}
              title="上个月"
              className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--text-secondary)] transition hover:bg-[var(--row-hover)] hover:text-[var(--text-primary)]"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="min-w-[80px] text-center font-mono text-[13.5px] font-semibold text-[var(--text-primary)]">
              {selectedMonth}
            </span>
            <button
              type="button"
              disabled={isFutureBlocked}
              onClick={() => setSelectedMonth((m) => shiftMonth(m, 1))}
              title="下个月"
              className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--text-secondary)] transition hover:bg-[var(--row-hover)] hover:text-[var(--text-primary)] disabled:opacity-30"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={exporting !== null}
            onClick={() => void handleExport('csv')}
            className="glass-btn inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium disabled:opacity-50"
          >
            <Download className="h-4 w-4" />
            CSV
          </button>
          <button
            type="button"
            disabled={exporting !== null}
            onClick={() => void handleExport('json')}
            className="glass-btn inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium disabled:opacity-50"
          >
            <Download className="h-4 w-4" />
            JSON
          </button>
          <button
            type="button"
            onClick={onClose}
            className="ml-1 flex h-9 w-9 items-center justify-center rounded-full text-[var(--text-muted)] transition hover:bg-[var(--row-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-[18px] w-[18px]" />
          </button>
        </div>
      </div>

      {/* Single-page Frameless Flowing Layout */}
      <div className="flex-1 overflow-y-auto px-7 py-6">
        {/* 1. Core Metric Strip (no nested boxes, hairline dividers only) */}
        <section className="grid grid-cols-1 gap-6 pb-7 sm:grid-cols-3 sm:gap-0 sm:divide-x sm:divide-[var(--divider)]">
          <div className="sm:pr-6">
            <div className="flex items-center justify-between text-[13px] font-medium text-[var(--text-muted)]">
              <span>当前账号余额</span>
              <button
                type="button"
                disabled={!activeAccount || refreshingCcu}
                onClick={() => void refreshCcu()}
                className="inline-flex items-center gap-1 text-[12.5px] font-medium text-[var(--accent-primary)] transition hover:brightness-115 disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshingCcu ? 'animate-spin' : ''}`} />
                刷新
              </button>
            </div>
            <div
              className={`mt-2 font-mono text-[30px] font-bold leading-none tracking-tight ${
                activeAccount?.ccuRefreshError
                  ? 'text-[var(--accent-amber)]'
                  : 'text-[var(--accent-emerald)]'
              }`}
            >
              {formatBalance(activeAccount)}
            </div>
            <div
              className={`mt-2 truncate text-[12.5px] ${
                activeAccount?.ccuRefreshError
                  ? 'text-[var(--accent-amber)]'
                  : 'text-[var(--text-muted)]'
              }`}
              title={activeAccount?.email}
            >
              {activeAccount?.email ?? '未登录'} · {balanceStatus(activeAccount)}
            </div>
          </div>

          <div className="sm:px-6">
            <div className="text-[13px] font-medium text-[var(--text-muted)]">
              {selectedMonth} 累计消耗
            </div>
            <div className="mt-2 font-mono text-[30px] font-bold leading-none tracking-tight text-[var(--text-primary)]">
              {summary ? summary.totalConsumedCcu.toFixed(2) : '--'}{' '}
              <span className="text-[16px] font-normal text-[var(--text-muted)]">CU</span>
            </div>
            <div className="mt-2 text-[12.5px] text-[var(--text-muted)]">
              共 {monthSessions.length} 次会话 · 含运行中实时预估
            </div>
          </div>

          <div className="sm:pl-6">
            <div className="text-[13px] font-medium text-[var(--text-muted)]">实时总消耗速率</div>
            <div className="mt-2 font-mono text-[30px] font-bold leading-none tracking-tight text-[var(--text-primary)]">
              {summary ? summary.activeBurnRateHourly.toFixed(2) : '--'}{' '}
              <span className="text-[16px] font-normal text-[var(--text-muted)]">CU/hr</span>
            </div>
            <div className="mt-2 text-[12.5px] text-[var(--text-muted)]">
              {runtimes.length > 0 ? `当前 ${runtimes.length} 台实例运行中` : '暂无运行中实例'}
            </div>
          </div>
        </section>

        {/* 2. Daily SVG Trend + Inline Accelerator Pills */}
        <section className="border-t border-[var(--divider)] py-6">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2.5">
            <h3 className="text-[15.5px] font-semibold text-[var(--text-primary)]">
              每日消耗趋势
            </h3>
            {acceleratorEntries.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                {acceleratorEntries.map(([acc, stats]) => (
                  <span
                    key={acc}
                    className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--glass-surface-1)] px-3 py-1 font-mono text-[12.5px]"
                  >
                    <span className="font-semibold text-[var(--text-primary)]">{acc}</span>
                    <span className="text-[var(--accent-primary)]">{stats.ccu.toFixed(2)} CU</span>
                    <span className="text-[var(--text-muted)]">· {stats.hours.toFixed(1)}h</span>
                  </span>
                ))}
              </div>
            )}
          </div>

          <GlassDailyBarChart data={summary?.dailySeries ?? []} height={196} />
        </section>

        {/* 3. Minimal Frameless Session Stream */}
        <section className="border-t border-[var(--divider)] pt-6">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="text-[15.5px] font-semibold text-[var(--text-primary)]">
              会话明细
            </h3>
            <span className="font-mono text-[13px] text-[var(--text-muted)]">
              {monthSessions.length} 条记录
            </span>
          </div>

          {monthSessions.length === 0 ? (
            <div className="py-10 text-center text-[14px] text-[var(--text-muted)]">
              {selectedMonth} 暂无算力使用记录
            </div>
          ) : (
            <div className="divide-y divide-[var(--divider)]">
              {monthSessions.map((s) => {
                const status = formatStopReason(s.stopReason, s.endedAt);
                const duration = formatDuration(s.startedAt, s.endedAt, nowMs);
                const startMs = Date.parse(s.startedAt);
                const liveEstCcu =
                  !s.endedAt && !Number.isNaN(startMs)
                    ? Math.max(0, (nowMs - startMs) / 3600_000) * (REFERENCE_CCU_RATES[s.accelerator] ?? 1.0)
                    : null;

                return (
                  <div
                    key={s.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-2xl px-2.5 py-3 text-[14px] transition-colors hover:bg-[var(--row-hover)]"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <span className="shrink-0 rounded-full bg-[var(--accent-primary-soft)] px-2.5 py-0.5 font-mono text-[12.5px] font-semibold text-[var(--accent-primary)]">
                        {s.accelerator}
                      </span>
                      <div className="min-w-0">
                        <div className="truncate font-medium text-[var(--text-primary)]">
                          {s.accountEmail}
                        </div>
                        <div className="font-mono text-[12.5px] text-[var(--text-muted)]">
                          {formatStartShort(s.startedAt)} · 时长 {duration}
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-4">
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[12.5px] font-medium ${
                          status.tone === 'live'
                            ? 'bg-[var(--accent-emerald-soft)] text-[var(--accent-emerald)]'
                            : status.tone === 'warn'
                              ? 'bg-[var(--accent-amber-soft)] text-[var(--accent-amber)]'
                              : 'bg-[var(--glass-surface-1)] text-[var(--text-secondary)]'
                        }`}
                      >
                        {status.tone === 'live' && (
                          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--accent-emerald)]" />
                        )}
                        {status.label}
                      </span>
                      <span
                        className={`min-w-[84px] text-right font-mono text-[14.5px] font-semibold ${
                          s.endedAt ? 'text-[var(--text-primary)]' : 'text-[var(--accent-emerald)]'
                        }`}
                      >
                        {s.endedAt
                          ? `${s.consumedCcu.toFixed(2)} CU`
                          : `~${(liveEstCcu ?? 0).toFixed(2)} CU`}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </GlassModal>
  );
};
