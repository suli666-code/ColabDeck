import type { PreemptedRuntimeNotice, RuntimeInstance } from '@colab-deck/shared';
import { Loader2, Plus, RotateCcw, Terminal as TerminalIcon, X } from 'lucide-react';
import { motion } from 'motion/react';
import React, { lazy, Suspense, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  relaunchPreemptedRuntime,
  setSelectedRuntimeId,
  useAccounts,
  useDarkTerminalOnLight,
  useEffectiveTheme,
  usePreemptedNotice,
  useRelaunchingPreempted,
  useRuntimes,
  useSelectedRuntime,
} from '../store/workbenchStore';
import type { TermTab } from './TerminalPane';

const TerminalPane = lazy(() => import('./TerminalPane'));

function makeTab(runtime: RuntimeInstance, num: number): TermTab {
  const key = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  return {
    id: `term-${key}`,
    title: `${runtime.accelerator} #${num}`,
    sessionId: num === 1 ? 'main' : `tab-${key}`,
    isPrimary: num === 1,
    runtimeId: runtime.id,
    accountId: runtime.accountId,
    accountEmail: runtime.accountEmail,
    label: runtime.label,
    variant: runtime.variant,
    accelerator: runtime.accelerator,
    shape: runtime.shape,
  };
}

export const TerminalWorkspace: React.FC = () => {
  const selectedRuntime = useSelectedRuntime();
  const runtimes = useRuntimes();
  const accounts = useAccounts();
  const preemptedNotice = usePreemptedNotice();
  const relaunchingPreempted = useRelaunchingPreempted();
  const theme = useEffectiveTheme();
  const darkTerminalOnLight = useDarkTerminalOnLight();

  const [tabs, setTabs] = useState<TermTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const nextTabNumByRuntimeRef = useRef<Record<string, number>>({});
  const closingTabIdsRef = useRef<Set<string>>(new Set());

  const liveIds = useMemo(
    () => new Set(runtimes.filter((r) => r.status === 'connected').map((r) => r.id)),
    [runtimes],
  );

  const lastRuntimeIdRef = useRef<string | null>(null);
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;
  const activeTabIsLive = Boolean(activeTab && liveIds.has(activeTab.runtimeId));

  // Only change tabs on a runtime switch. Token refreshes and Drive mounts
  // also deliver new RuntimeInstance objects for the current selection.
  useLayoutEffect(() => {
    const id = selectedRuntime?.id ?? null;
    if (lastRuntimeIdRef.current === id) return;
    lastRuntimeIdRef.current = id;
    if (!selectedRuntime || activeTab?.runtimeId === id) return;

    const existing = tabs.find((tab) => tab.runtimeId === id);
    if (existing) {
      setActiveTabId(existing.id);
    } else if (selectedRuntime.status === 'connected') {
      const tab = makeTab(selectedRuntime, 1);
      setTabs((prev) => [...prev, tab]);
      setActiveTabId(tab.id);
    }
  }, [selectedRuntime, tabs, activeTab]);

  const selectTab = (tab: TermTab) => {
    setActiveTabId(tab.id);
    if (liveIds.has(tab.runtimeId)) setSelectedRuntimeId(tab.runtimeId);
  };

  const handleNewTab = () => {
    if (selectedRuntime?.status !== 'connected') return;
    const hasPrimary = tabs.some((tab) => tab.runtimeId === selectedRuntime.id && tab.isPrimary);
    const num = hasPrimary ? nextTabNumByRuntimeRef.current[selectedRuntime.id] ?? 2 : 1;
    if (hasPrimary) nextTabNumByRuntimeRef.current[selectedRuntime.id] = num + 1;
    const tab = makeTab(selectedRuntime, num);
    setTabs((prev) => [...prev, tab]);
    setActiveTabId(tab.id);
  };

  const handleCloseTab = (id: string) => {
    const target = tabs.find((t) => t.id === id);
    if (!target) return;
    if (!target.isPrimary) closingTabIdsRef.current.add(id);
    const next = tabs.filter((t) => t.id !== id);
    setTabs(next);
    if (activeTabId === id) {
      const fallback = next.findLast((t) => t.runtimeId === target.runtimeId) ?? next.at(-1);
      if (fallback) selectTab(fallback);
      else setActiveTabId(null);
    }
  };

  const handleRelaunchFromTab = async (tab: TermTab) => {
    const notice: PreemptedRuntimeNotice =
      preemptedNotice && preemptedNotice.runtimeId === tab.runtimeId
        ? preemptedNotice
        : {
            runtimeId: tab.runtimeId,
            accountId: tab.accountId,
            accountEmail: tab.accountEmail,
            label: tab.label,
            variant: tab.variant,
            accelerator: tab.accelerator,
            shape: tab.shape,
            preemptedAt: new Date().toISOString(),
            reason: '实例已断开',
          };
    await relaunchPreemptedRuntime(notice);
  };

  return (
    <section className="glass-island flex h-full w-full flex-col overflow-hidden rounded-[24px]">
      {/* Minimal Terminal Tab Strip (example quick commands removed) */}
      <div className="glass-header flex h-[46px] shrink-0 items-center justify-between gap-2 px-3.5">
        <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto">
          <TerminalIcon className="mr-1 h-[18px] w-[18px] shrink-0 text-[var(--accent-primary)]" />
          {tabs.map((tab) => {
            const isLive = liveIds.has(tab.runtimeId);
            const active = activeTabId === tab.id;
            return (
              <div
                key={tab.id}
                aria-current={active ? 'true' : undefined}
                onClick={() => selectTab(tab)}
                className={`relative flex shrink-0 cursor-pointer items-center gap-2 rounded-full px-3.5 py-1 text-[13.5px] transition-colors ${
                  active
                    ? 'font-semibold text-[var(--text-primary)]'
                    : 'text-[var(--text-muted)] hover:bg-[var(--row-hover)] hover:text-[var(--text-secondary)]'
                }`}
              >
                {active && (
                  <motion.span
                    layoutId="active-term-tab"
                    transition={{ type: 'spring', stiffness: 450, damping: 34 }}
                    className="pointer-events-none absolute inset-0 rounded-full border border-[var(--glass-active-pill-border)] bg-[var(--glass-active-pill)] shadow-[var(--glass-highlight-sm)]"
                  />
                )}
                <span className="relative z-10 flex items-center gap-2">
                  <span>{tab.title}</span>
                  {!isLive && (
                    <span className="rounded-full bg-[var(--accent-amber-soft)] px-2 py-0.2 text-[11.5px] font-semibold text-[var(--accent-amber)]">
                      离线
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleCloseTab(tab.id);
                    }}
                    className="rounded-full p-0.5 text-[var(--text-muted)] hover:bg-[var(--row-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </span>
              </div>
            );
          })}
          <button
            type="button"
            disabled={selectedRuntime?.status !== 'connected'}
            onClick={handleNewTab}
            title="新建终端标签"
            className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--text-muted)] transition hover:bg-[var(--row-hover)] hover:text-[var(--text-primary)] disabled:opacity-35"
          >
            <Plus className="h-[18px] w-[18px]" />
          </button>
        </div>
      </div>

      {/* Disconnected Tab Recovery Notice */}
      {activeTab && !activeTabIsLive && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--accent-amber)]/25 bg-[var(--accent-amber-soft)] px-4 py-2 text-[13.5px] text-[var(--accent-amber)]">
          <span>实例已断开，断线前的完整输出已保留；重开后将自动挂载持久工作区。</span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={relaunchingPreempted}
              onClick={() => void handleRelaunchFromTab(activeTab)}
              className="inline-flex items-center gap-1.5 rounded-full bg-[var(--accent-amber)] px-3 py-1 text-[12.5px] font-semibold text-slate-950 transition hover:brightness-110 disabled:opacity-60"
            >
              {relaunchingPreempted ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RotateCcw className="h-3.5 w-3.5" />
              )}
              一键重开并恢复
            </button>
            <button
              type="button"
              onClick={() => handleCloseTab(activeTab.id)}
              className="glass-btn rounded-full px-3 py-1 text-[12.5px]"
            >
              关闭标签
            </button>
          </div>
        </div>
      )}

      {/* Terminal Body */}
      <div className="relative min-h-0 flex-1 bg-[var(--terminal-bg)] shadow-[var(--terminal-well-shadow)] transition-colors duration-200">
        {tabs.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3.5 p-6 text-center text-[15px] text-[var(--text-muted)]">
            <div className="glass-pill flex h-14 w-14 items-center justify-center rounded-2xl">
              <TerminalIcon className="h-6 w-6 text-[var(--accent-primary)] opacity-85" />
            </div>
            {accounts.length === 0 ? (
              <p>请先点击左上角「登录 Google」，授权后即可一键开卡并连接终端。</p>
            ) : !selectedRuntime ? (
              <p>当前未连接实例，点击顶栏「+ 新建实例」即可启动。</p>
            ) : (
              <button
                type="button"
                onClick={handleNewTab}
                disabled={selectedRuntime.status !== 'connected'}
                className="glass-btn-primary rounded-full px-5 py-2.5 text-[14.5px] font-semibold"
              >
                打开终端
              </button>
            )}
          </div>
        ) : (
          <Suspense fallback={<div className="p-4 text-sm text-[var(--text-muted)]">正在加载终端…</div>}>
            {tabs.map((tab) => (
              <TerminalPane
                key={tab.id}
                tab={tab}
                active={tab.id === activeTabId}
                theme={theme}
                darkTerminalOnLight={darkTerminalOnLight}
                runtimeLive={liveIds.has(tab.runtimeId)}
                closingTabIdsRef={closingTabIdsRef}
              />
            ))}
          </Suspense>
        )}
      </div>
    </section>
  );
};
