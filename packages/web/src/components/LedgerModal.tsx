import type { UsageSession } from '@colab-deck/shared';
import { Download, Flame, Receipt, RefreshCw, X } from 'lucide-react';
import React, { useEffect, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { api } from '../api/client';
import { useColabDeck } from '../api/ColabDeckContext';
import { balanceStatus, formatBalance } from './ccu';

export const LedgerModal: React.FC<{ open: boolean; onClose: () => void }> = ({
  open,
  onClose,
}) => {
  const { ledgerSummary, activeAccount, runtimes, refreshCcu, refreshingCcu } = useColabDeck();
  const [sessions, setSessions] = useState<UsageSession[]>([]);

  useEffect(() => {
    if (open && activeAccount?.id) void refreshCcu(false);
  }, [open, activeAccount?.id, refreshCcu]);

  useEffect(() => {
    if (!open) return;
    void api
      .listSessions(200)
      .then((res) => setSessions(res.sessions))
      .catch(() => undefined);
  }, [open, runtimes]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-xs">
      <div className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-lg border border-slate-200 bg-white shadow-2xl">
        <div className="fs-header flex items-center justify-between px-4 py-3 text-sm">
          <div className="flex items-center gap-2">
            <Receipt className="h-5 w-5 text-emerald-600" />
            <div>
              <div className="text-base font-semibold text-slate-900">算力消耗账单统计</div>
              <div className="text-[13px] text-slate-600">
                余额来自当前 Colab 账号，消耗统计汇总本机所有账号
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <a
              href="/api/ledger/export?format=csv"
              className="inline-flex items-center gap-1.5 rounded border border-slate-300 bg-white px-3 py-1.5 text-[13px] font-medium text-slate-800 hover:border-blue-500"
            >
              <Download className="h-3.5 w-3.5" />
              CSV
            </a>
            <a
              href="/api/ledger/export?format=json"
              className="inline-flex items-center gap-1.5 rounded border border-slate-300 bg-white px-3 py-1.5 text-[13px] font-medium text-slate-800 hover:border-blue-500"
            >
              <Download className="h-3.5 w-3.5" />
              JSON
            </a>
            <button
              type="button"
              onClick={onClose}
              className="rounded p-1 text-slate-500 hover:bg-slate-200 hover:text-slate-900"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto bg-[#f8fafc] p-4 text-sm">
          {/* KPI Summary */}
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <div className="rounded-md border border-slate-200 bg-white p-3.5">
              <div className="flex items-center justify-between text-[13px] text-slate-600">
                <span>当前账号余额</span>
                <button
                  type="button"
                  disabled={!activeAccount || refreshingCcu}
                  onClick={() => void refreshCcu()}
                  className="inline-flex items-center gap-1 text-blue-600 hover:text-blue-800 disabled:opacity-60"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${refreshingCcu ? 'animate-spin' : ''}`} />
                  {refreshingCcu ? '刷新中' : '刷新'}
                </button>
              </div>
              <div className={`mt-1.5 font-mono text-2xl font-bold ${activeAccount?.ccuRefreshError ? 'text-amber-700' : 'text-emerald-700'}`}>
                {formatBalance(activeAccount)}
              </div>
              <div className="mt-1 truncate text-xs text-slate-500" title={activeAccount?.email}>{activeAccount?.email}</div>
              <div className={`mt-1 text-xs ${activeAccount?.ccuRefreshError ? 'text-amber-700' : 'text-slate-500'}`}>
                {balanceStatus(activeAccount)}
              </div>
            </div>

            <div className="rounded-md border border-slate-200 bg-white p-3.5">
              <div className="text-[13px] text-slate-600">{ledgerSummary?.month ?? '本月'} 本机消耗</div>
              <div className="mt-1.5 font-mono text-2xl font-bold text-slate-900">
                {ledgerSummary?.totalConsumedCcu.toFixed(2) ?? '--'} CU
              </div>
              <div className="mt-1 text-xs text-slate-500">含运行中会话的预估用量</div>
            </div>

            <div className="rounded-md border border-slate-200 bg-white p-3.5">
              <div className="flex items-center justify-between text-[13px] text-slate-600">
                <span>当前总消耗速率</span>
                <Flame className="h-4 w-4 text-amber-600" />
              </div>
              <div className="mt-1.5 font-mono text-2xl font-bold text-slate-900">
                {ledgerSummary?.activeBurnRateHourly ?? '--'}{' '}
                <span className="text-sm font-normal text-slate-600">CU/hr</span>
              </div>
              <div className="mt-1 text-xs text-slate-500">缺少实时速率时按卡型估算</div>
            </div>
          </div>

          {/* Chart & Breakdown */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            <div className="rounded-md border border-slate-200 bg-white p-3.5 lg:col-span-7">
              <div className="mb-2 text-sm font-semibold text-slate-900">每日 CCU 消耗</div>
              <div className="h-44">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={ledgerSummary?.dailySeries ?? []}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                    <XAxis dataKey="date" stroke="#475569" fontSize={12} />
                    <YAxis stroke="#475569" fontSize={12} />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: '#ffffff',
                        borderColor: '#cbd5e1',
                        color: '#0f172a',
                        fontSize: '12px',
                        borderRadius: '6px',
                      }}
                    />
                    <Bar dataKey="ccu" name="消耗 CCU" fill="#2563eb" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="rounded-md border border-slate-200 bg-white p-3.5 lg:col-span-5">
              <div className="mb-2 text-sm font-semibold text-slate-900">按卡型拆解</div>
              <div className="space-y-2">
                {Object.entries(ledgerSummary?.byAccelerator ?? {}).map(([acc, stats]) => (
                  <div
                    key={acc}
                    className="flex items-center justify-between rounded border border-slate-200 bg-slate-50 px-3 py-2 text-[13px]"
                  >
                    <div>
                      <span className="font-semibold text-slate-900">{acc}</span>
                      <span className="ml-2 text-slate-600">
                        {stats.sessions} 次 · {stats.hours}h
                      </span>
                    </div>
                    <span className="font-mono font-bold text-emerald-700">{stats.ccu} CU</span>
                  </div>
                ))}
                {Object.keys(ledgerSummary?.byAccelerator ?? {}).length === 0 && (
                  <div className="py-8 text-center text-[13px] text-slate-500">本月暂无消耗记录</div>
                )}
              </div>
            </div>
          </div>

          {/* Sessions Table */}
          <div className="overflow-hidden rounded-md border border-slate-200 bg-white">
            <div className="border-b border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm font-semibold text-slate-900">
              历史会话明细 ({sessions.length})
            </div>
            <div className="max-h-56 overflow-y-auto">
              <table className="w-full text-left text-[13px]">
                <thead className="sticky top-0 border-b border-slate-200 bg-slate-100 text-slate-700">
                  <tr>
                    <th className="py-2 pl-3 pr-2 font-semibold">开始时间</th>
                    <th className="px-2 py-2 font-semibold">账号</th>
                    <th className="px-2 py-2 font-semibold">卡型</th>
                    <th className="px-2 py-2 font-semibold">消耗 CCU</th>
                    <th className="py-2 pl-2 pr-3 font-semibold">释放原因</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {sessions.map((s) => (
                    <tr key={s.id}>
                      <td className="py-2 pl-3 pr-2 font-mono text-slate-800">
                        {new Date(s.startedAt).toLocaleString('zh-CN')}
                      </td>
                      <td className="px-2 py-2 text-slate-700">{s.accountEmail}</td>
                      <td className="px-2 py-2">
                        <span className="rounded border border-blue-200 bg-blue-50 px-2 py-0.5 font-mono text-xs font-medium text-blue-800">
                          {s.accelerator}
                        </span>
                      </td>
                      <td className="px-2 py-2 font-mono font-semibold text-emerald-700">
                        {s.endedAt ? s.consumedCcu.toFixed(2) : '计费中...'}
                      </td>
                      <td className="py-2 pl-2 pr-3 text-slate-700">
                        {s.stopReason ?? (s.endedAt ? 'completed' : 'running')}
                      </td>
                    </tr>
                  ))}
                  {sessions.length === 0 && (
                    <tr>
                      <td colSpan={5} className="py-6 text-center text-sm text-slate-500">
                        暂无历史算力会话
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
