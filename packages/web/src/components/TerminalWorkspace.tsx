import type {
  AcceleratorModel,
  PreemptedRuntimeNotice,
  RuntimeShape,
  RuntimeVariant,
} from '@colab-deck/shared';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal, type ITheme } from '@xterm/xterm';
import { Loader2, Plus, RotateCcw, Terminal as TerminalIcon, X } from 'lucide-react';
import { motion } from 'motion/react';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  relaunchPreemptedRuntime,
  useAccounts,
  usePreemptedNotice,
  useRelaunchingPreempted,
  useRuntimes,
  useSelectedRuntime,
  useTheme,
  type ThemeMode,
} from '../store/workbenchStore';

interface TermTab {
  id: string;
  title: string;
  sessionId: string;
  isPrimary: boolean;
  runtimeId: string;
  accountId: string;
  accountEmail: string;
  label: string;
  variant: RuntimeVariant;
  accelerator: AcceleratorModel;
  shape: RuntimeShape;
}

const DA1_RESPONSE_RE = /\x1b\[\?[\d;]*c/g;
const DA2_RESPONSE_RE = /\x1b\[>[\d;]*c/g;
const DA3_RESPONSE_RE = /\x1bP!\|[0-9a-fA-F]*\x1b\\/g;
const XTVERSION_RESPONSE_RE = /\x1bP>\|[^\x1b]*\x1b\\/g;
const DECRPM_RESPONSE_RE = /\x1b\[\??\d+;\d+\$y/g;
const OSC_COLOR_RESPONSE_RE = /\x1b\](?:4;\d+|1[012]);rgb:[^\x07\x1b]*(?:\x07|\x1b\\)/g;
const DSR_CPR_RESPONSE_RE = /\x1b\[(?:0n|\d+;\d+R)/g;

function stripTerminalAutoResponses(
  raw: string,
  opts?: { includeCursorReports?: boolean },
): string {
  if (!raw) return raw;
  let out = raw
    .replace(DA1_RESPONSE_RE, '')
    .replace(DA2_RESPONSE_RE, '')
    .replace(DA3_RESPONSE_RE, '')
    .replace(XTVERSION_RESPONSE_RE, '')
    .replace(DECRPM_RESPONSE_RE, '')
    .replace(OSC_COLOR_RESPONSE_RE, '');
  if (opts?.includeCursorReports) {
    out = out.replace(DSR_CPR_RESPONSE_RE, '');
  }
  return out;
}

const DARK_GLASS_TERMINAL_THEME: ITheme = {
  background: '#070c17',
  foreground: '#e8f0fc',
  cursor: '#5cc8ff',
  cursorAccent: '#070c17',
  selectionBackground: 'rgba(92, 200, 255, 0.28)',
  black: '#1e293b',
  red: '#fb7185',
  green: '#3ee3a8',
  yellow: '#fbbf24',
  blue: '#60a5fa',
  magenta: '#c084fc',
  cyan: '#22d3ee',
  white: '#e2e8f0',
  brightBlack: '#6e809e',
  brightRed: '#fda4af',
  brightGreen: '#6ee7b7',
  brightYellow: '#fde68a',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#67e8f9',
  brightWhite: '#ffffff',
};

const LIGHT_CRYSTAL_TERMINAL_THEME: ITheme = {
  background: '#e3ebf6',
  foreground: '#0d1526',
  cursor: '#0284c7',
  cursorAccent: '#e3ebf6',
  selectionBackground: 'rgba(2, 132, 199, 0.24)',
  black: '#0f172a',
  red: '#be123c',
  green: '#047857',
  yellow: '#b45309',
  blue: '#1d4ed8',
  magenta: '#7e22ce',
  cyan: '#0e7490',
  white: '#334155',
  brightBlack: '#475569',
  brightRed: '#e11d48',
  brightGreen: '#059669',
  brightYellow: '#d97706',
  brightBlue: '#2563eb',
  brightMagenta: '#9333ea',
  brightCyan: '#0891b2',
  brightWhite: '#1e293b',
};

function getTerminalTheme(theme: ThemeMode): ITheme {
  return theme === 'light' ? LIGHT_CRYSTAL_TERMINAL_THEME : DARK_GLASS_TERMINAL_THEME;
}

const RESIZE_DEBOUNCE_MS = 80;

const TerminalPane: React.FC<{
  tab: TermTab;
  active: boolean;
  theme: ThemeMode;
  runtimeLive: boolean;
  closingTabIdsRef: React.MutableRefObject<Set<string>>;
}> = ({ tab, active, theme, runtimeLive, closingTabIdsRef }) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const replayPendingRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const lastSentSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const runtimeLiveRef = useRef(runtimeLive);
  const themeRef = useRef(theme);
  runtimeLiveRef.current = runtimeLive;
  themeRef.current = theme;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new Terminal({
      cursorBlink: true,
      scrollback: 10000,
      fontSize: 15.5,
      lineHeight: 1.38,
      fontFamily: '"JetBrains Mono Variable", "JetBrains Mono", "Cascadia Code", Consolas, monospace',
      theme: getTerminalTheme(themeRef.current),
    });
    const fitAddon = new FitAddon();
    const linksAddon = new WebLinksAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(linksAddon);
    term.open(el);
    if (el.clientWidth > 0 && el.clientHeight > 0) {
      fitAddon.fit();
    }
    termRef.current = term;
    fitRef.current = fitAddon;
    replayPendingRef.current = 0;

    let disposed = false;
    let resizeTimer: number | null = null;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const qs = tab.isPrimary ? '' : `?sessionId=${encodeURIComponent(tab.sessionId)}`;
    const wsUrl = `${proto}//${window.location.host}/ws/terminal/${encodeURIComponent(tab.runtimeId)}${qs}`;

    const sendResizeIfChanged = (ws: WebSocket | null) => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        fitAddon.fit();
      }
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (term.cols <= 0 || term.rows <= 0) return;
      const last = lastSentSizeRef.current;
      if (!last || last.cols !== term.cols || last.rows !== term.rows) {
        lastSentSizeRef.current = { cols: term.cols, rows: term.rows };
        ws.send(JSON.stringify({ cols: term.cols, rows: term.rows }));
      }
    };

    const scheduleResize = () => {
      if (resizeTimer !== null) {
        window.clearTimeout(resizeTimer);
      }
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        try {
          if (el.clientWidth <= 0 || el.clientHeight <= 0) return;
          sendResizeIfChanged(wsRef.current);
        } catch {
          // Ignore when hidden
        }
      }, RESIZE_DEBOUNCE_MS);
    };

    const connectSocket = (attempt = 0) => {
      if (disposed) return;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        lastSentSizeRef.current = null;
        sendResizeIfChanged(ws);
      };

      ws.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(String(ev.data)) as { data?: string; replay?: boolean };
          if (typeof parsed.data === 'string') {
            if (parsed.replay) {
              replayPendingRef.current += 1;
              term.write(parsed.data, () => {
                replayPendingRef.current = Math.max(0, replayPendingRef.current - 1);
              });
            } else {
              term.write(parsed.data);
            }
            return;
          }
        } catch {
          // Fallback to raw text
        }
        term.write(String(ev.data));
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
        if (!disposed && runtimeLiveRef.current && attempt < 6) {
          reconnectTimerRef.current = window.setTimeout(() => {
            reconnectTimerRef.current = null;
            connectSocket(attempt + 1);
          }, 1200);
        }
      };
    };

    connectSocket(0);

    const dataDisp = term.onData((data) => {
      const filtered = stripTerminalAutoResponses(data, {
        includeCursorReports: replayPendingRef.current > 0,
      });
      if (filtered.length > 0 && wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ data: filtered }));
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      scheduleResize();
    });
    resizeObserver.observe(el);

    return () => {
      disposed = true;
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      resizeObserver.disconnect();
      dataDisp.dispose();
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        if (closingTabIdsRef.current.has(tab.id)) {
          closingTabIdsRef.current.delete(tab.id);
          try {
            ws.close(4000, 'tab_closed');
          } catch {
            ws.close();
          }
        } else {
          ws.close();
        }
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      lastSentSizeRef.current = null;
    };
  }, [tab.runtimeId, tab.sessionId]);

  useEffect(() => {
    if (!runtimeLive && reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, [runtimeLive]);

  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = getTerminalTheme(theme);
    }
  }, [theme]);

  useEffect(() => {
    if (active) {
      const timer = window.setTimeout(() => {
        const el = containerRef.current;
        if (el && el.clientWidth > 0 && el.clientHeight > 0) {
          fitRef.current?.fit();
          const term = termRef.current;
          const ws = wsRef.current;
          if (
            term &&
            ws?.readyState === WebSocket.OPEN &&
            term.cols > 0 &&
            term.rows > 0 &&
            (!lastSentSizeRef.current ||
              lastSentSizeRef.current.cols !== term.cols ||
              lastSentSizeRef.current.rows !== term.rows)
          ) {
            lastSentSizeRef.current = { cols: term.cols, rows: term.rows };
            ws.send(JSON.stringify({ cols: term.cols, rows: term.rows }));
          }
        }
        termRef.current?.focus();
      }, 60);
      return () => window.clearTimeout(timer);
    }
  }, [active]);

  return (
    <div
      className={`h-full w-full bg-[var(--terminal-bg)] px-3.5 py-2.5 transition-colors duration-200 ${
        active ? 'block' : 'hidden'
      }`}
    >
      <div ref={containerRef} className="h-full w-full overflow-hidden" />
    </div>
  );
};

export const TerminalWorkspace: React.FC = () => {
  const selectedRuntime = useSelectedRuntime();
  const runtimes = useRuntimes();
  const accounts = useAccounts();
  const preemptedNotice = usePreemptedNotice();
  const relaunchingPreempted = useRelaunchingPreempted();
  const theme = useTheme();

  const [tabs, setTabs] = useState<TermTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const nextTabNumByRuntimeRef = useRef<Record<string, number>>({});
  const closingTabIdsRef = useRef<Set<string>>(new Set());

  const liveIds = useMemo(
    () => new Set(runtimes.filter((r) => r.status === 'connected').map((r) => r.id)),
    [runtimes],
  );

  useEffect(() => {
    if (!selectedRuntime) return;
    setTabs((prev) => {
      const existing = prev.find((t) => t.runtimeId === selectedRuntime.id);
      if (existing) {
        setActiveTabId(existing.id);
        return prev;
      }
      nextTabNumByRuntimeRef.current[selectedRuntime.id] = Math.max(
        nextTabNumByRuntimeRef.current[selectedRuntime.id] ?? 2,
        2,
      );
      const id = `term-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
      setActiveTabId(id);
      return [
        ...prev,
        {
          id,
          title: `${selectedRuntime.accelerator} #1`,
          sessionId: 'main',
          isPrimary: true,
          runtimeId: selectedRuntime.id,
          accountId: selectedRuntime.accountId,
          accountEmail: selectedRuntime.accountEmail,
          label: selectedRuntime.label,
          variant: selectedRuntime.variant,
          accelerator: selectedRuntime.accelerator,
          shape: selectedRuntime.shape,
        },
      ];
    });
  }, [selectedRuntime]);

  const handleNewTab = () => {
    if (!selectedRuntime) return;
    const num = Math.max(2, nextTabNumByRuntimeRef.current[selectedRuntime.id] ?? 2);
    nextTabNumByRuntimeRef.current[selectedRuntime.id] = num + 1;
    const id = `term-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    const sessionId = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setTabs((prev) => [
      ...prev,
      {
        id,
        title: `${selectedRuntime.accelerator} #${num}`,
        sessionId,
        isPrimary: false,
        runtimeId: selectedRuntime.id,
        accountId: selectedRuntime.accountId,
        accountEmail: selectedRuntime.accountEmail,
        label: selectedRuntime.label,
        variant: selectedRuntime.variant,
        accelerator: selectedRuntime.accelerator,
        shape: selectedRuntime.shape,
      },
    ]);
    setActiveTabId(id);
  };

  const handleOpenPrimaryTab = () => {
    if (!selectedRuntime) return;
    const hasPrimary = tabs.some((t) => t.runtimeId === selectedRuntime.id && t.isPrimary);
    if (hasPrimary) {
      handleNewTab();
      return;
    }
    nextTabNumByRuntimeRef.current[selectedRuntime.id] = Math.max(
      nextTabNumByRuntimeRef.current[selectedRuntime.id] ?? 2,
      2,
    );
    const id = `term-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    setTabs((prev) => [
      ...prev,
      {
        id,
        title: `${selectedRuntime.accelerator} #1`,
        sessionId: 'main',
        isPrimary: true,
        runtimeId: selectedRuntime.id,
        accountId: selectedRuntime.accountId,
        accountEmail: selectedRuntime.accountEmail,
        label: selectedRuntime.label,
        variant: selectedRuntime.variant,
        accelerator: selectedRuntime.accelerator,
        shape: selectedRuntime.shape,
      },
    ]);
    setActiveTabId(id);
  };

  const handleCloseTab = (id: string) => {
    const target = tabs.find((t) => t.id === id);
    if (target && !target.isPrimary) {
      closingTabIdsRef.current.add(id);
    }
    setTabs((prev) => {
      const next = prev.filter((t) => t.id !== id);
      if (activeTabId === id) {
        setActiveTabId(next[next.length - 1]?.id ?? null);
      }
      return next;
    });
  };

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;
  const activeTabIsLive = Boolean(activeTab && liveIds.has(activeTab.runtimeId));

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
                onClick={() => setActiveTabId(tab.id)}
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
            disabled={!selectedRuntime}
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
              <p>当前未连接实例，点击顶栏「+ 新建实例」或按 Ctrl+K 快速启动。</p>
            ) : (
              <button
                type="button"
                onClick={handleOpenPrimaryTab}
                className="glass-btn-primary rounded-full px-5 py-2.5 text-[14.5px] font-semibold"
              >
                打开终端
              </button>
            )}
          </div>
        ) : (
          tabs.map((tab) => (
            <TerminalPane
              key={tab.id}
              tab={tab}
              active={tab.id === activeTabId}
              theme={theme}
              runtimeLive={liveIds.has(tab.runtimeId)}
              closingTabIdsRef={closingTabIdsRef}
            />
          ))
        )}
      </div>
    </section>
  );
};
